#!/usr/bin/env python3
"""
魔塔 / 自建 OpenAI Videos 兼容服务（研究用）。

协议对齐火宝 selfhost / WorkBuddy：
  GET  /v1/models
  POST /v1/videos
  GET  /v1/videos/{id}
  GET  /v1/videos/{id}/content

引擎：
  - ENGINE=mock（默认）：不占 GPU，立刻排队 → 数秒后返回占位 mp4，用于联调火宝
  - ENGINE=wan22：调用本目录 wan22_runner.py，默认 Wan2.2-I2V-A14B
"""
from __future__ import annotations

import base64
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

APP_ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("SELFHOST_DATA_DIR", str(APP_ROOT / "data"))).resolve()
OUTPUT_DIR = DATA_DIR / "outputs"
INPUT_DIR = DATA_DIR / "inputs"
for d in (DATA_DIR, OUTPUT_DIR, INPUT_DIR):
    d.mkdir(parents=True, exist_ok=True)

API_KEY = os.environ.get("SELFHOST_API_KEY", "sk-research").strip() or "sk-research"
ENGINE = os.environ.get("SELFHOST_ENGINE", "mock").strip().lower() or "mock"
PUBLIC_BASE = os.environ.get("SELFHOST_PUBLIC_BASE", "").rstrip("/")
MOCK_SECONDS = float(os.environ.get("SELFHOST_MOCK_SECONDS", "3"))
WAN_CKPT = os.environ.get(
    "WAN22_CKPT_DIR",
    str(Path("/mnt/workspace/models/Wan2.2-I2V-A14B")),
)
WAN_REPO = os.environ.get("WAN22_REPO_DIR", str(Path("/mnt/workspace/Wan2.2")))
DEFAULT_MODEL = os.environ.get("SELFHOST_DEFAULT_MODEL", "wan2.2-i2v-a14b")

# 单卡串行：A14B 占满显存，禁止并发推理
_infer_lock = threading.Lock()
_jobs: dict[str, dict[str, Any]] = {}
_jobs_lock = threading.Lock()

app = FastAPI(title="Selfhost Videos API", version="0.1.0")


class VideoCreate(BaseModel):
    model: str = Field(default=DEFAULT_MODEL)
    prompt: str
    seconds: int | float | str = 5
    resolution: Optional[str] = "720P"
    aspect_ratio: Optional[str] = "16:9"
    image: Optional[str] = None
    last_image: Optional[str] = None
    reference_images: Optional[list[str]] = None
    reference_videos: Optional[list[str]] = None
    reference_audios: Optional[list[str]] = None
    enable_audio: Optional[bool] = None


def _auth(authorization: Optional[str]) -> None:
    if not authorization:
        raise HTTPException(401, detail="Missing Authorization")
    token = authorization.removeprefix("Bearer ").strip()
    if token != API_KEY:
        raise HTTPException(401, detail="Invalid API key")


def _new_id() -> str:
    return f"vid_{uuid.uuid4().hex[:16]}"


def _job_public(job: dict[str, Any]) -> dict[str, Any]:
    out = {
        "id": job["id"],
        "object": "video",
        "model": job["model"],
        "status": job["status"],
        "seconds": str(job.get("seconds", 5)),
        "created_at": job.get("created_at"),
        "progress": job.get("progress", 0),
    }
    if job["status"] == "completed":
        out["url"] = f"/v1/videos/{job['id']}/content?t={job['token']}"
    if job["status"] == "failed" and job.get("error"):
        out["error"] = {"code": "engine_error", "message": job["error"]}
    return out


def _parse_data_url(url: str) -> tuple[bytes, str]:
    m = re.match(r"^data:([^;,]+);base64,(.+)$", url, re.I | re.S)
    if not m:
        raise ValueError("invalid data URL")
    mime = m.group(1).lower()
    raw = base64.b64decode(m.group(2))
    ext = ".bin"
    if "png" in mime:
        ext = ".png"
    elif "jpeg" in mime or "jpg" in mime:
        ext = ".jpg"
    elif "webp" in mime:
        ext = ".webp"
    elif "mp4" in mime:
        ext = ".mp4"
    return raw, ext


def _save_media(url: str, dest_stem: Path) -> Path:
    if url.startswith("data:"):
        raw, ext = _parse_data_url(url)
        path = dest_stem.with_suffix(ext)
        path.write_bytes(raw)
        return path
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("only http(s) or data URL supported")
    ext = Path(parsed.path).suffix or ".bin"
    path = dest_stem.with_suffix(ext)
    with httpx.Client(timeout=120.0, follow_redirects=True) as client:
        resp = client.get(url)
        resp.raise_for_status()
        path.write_bytes(resp.content)
    return path


def _write_placeholder_mp4(path: Path, seconds: int) -> None:
    """尽量用 ffmpeg；没有则写最小可识别占位文件。"""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        cmd = [
            ffmpeg, "-y",
            "-f", "lavfi", "-i", f"color=c=black:s=704x1280:d={max(1, seconds)}",
            "-f", "lavfi", "-i", f"anullsrc=r=44100:cl=stereo",
            "-c:v", "libx264", "-t", str(max(1, seconds)),
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
            str(path),
        ]
        subprocess.run(cmd, check=False, capture_output=True)
        if path.exists() and path.stat().st_size > 0:
            return
    # 无 ffmpeg 时写空壳，火宝下载仍可完成联调（播放器可能打不开）
    path.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64)


def _size_for_ratio(aspect_ratio: str, model: str) -> str:
    ar = (aspect_ratio or "16:9").strip()
    mid = (model or "").lower()
    # TI2V-5B 官方 720P 为 1280*704 / 704*1280
    if "5b" in mid or "ti2v" in mid:
        if ar in ("9:16", "3:4"):
            return "704*1280"
        return "1280*704"
    # I2V-A14B：官方常用 1280*720 / 720*1280
    if ar in ("9:16", "3:4"):
        return "720*1280"
    if ar in ("1:1",):
        return "960*960"
    return "1280*720"


def _resolve_torch_python() -> str:
    """找到能 import torch 的解释器；Radeon 上 venv 常继承不到 ROCm torch。"""
    candidates = [
        os.environ.get("WAN22_PYTHON", "").strip(),
        os.environ.get("PYTHON", "").strip(),
        sys.executable,
        "/usr/bin/python3",
        "python3",
        "python",
    ]
    seen: set[str] = set()
    for cand in candidates:
        if not cand or cand in seen:
            continue
        seen.add(cand)
        try:
            probe = subprocess.run(
                [cand, "-c", "import torch; print(torch.__version__)"],
                capture_output=True,
                text=True,
                timeout=60,
            )
            if probe.returncode == 0 and probe.stdout.strip():
                return cand
        except Exception:
            continue
    raise RuntimeError(
        "找不到带 torch 的 Python。请在环境中设置 WAN22_PYTHON=/path/to/python"
    )


_TORCH_PYTHON: Optional[str] = None


def _torch_python() -> str:
    global _TORCH_PYTHON
    if not _TORCH_PYTHON:
        _TORCH_PYTHON = _resolve_torch_python()
    return _TORCH_PYTHON


def _run_wan22(job_id: str, body: VideoCreate, image_path: Optional[Path], out_mp4: Path) -> None:
    runner = APP_ROOT / "wan22_runner.py"
    if not runner.exists():
        raise RuntimeError(f"missing runner: {runner}")
    size = _size_for_ratio(body.aspect_ratio or "16:9", body.model)
    seconds = int(float(body.seconds))
    py = _torch_python()
    cmd = [
        py,
        str(runner),
        "--ckpt-dir", WAN_CKPT,
        "--repo-dir", WAN_REPO,
        "--model", body.model,
        "--prompt", body.prompt,
        "--size", size,
        "--seconds", str(max(3, min(15, seconds))),
        "--output", str(out_mp4),
    ]
    if image_path:
        cmd.extend(["--image", str(image_path)])
    env = os.environ.copy()
    env["WAN22_PYTHON"] = py
    env["PYTHON"] = py
    env.setdefault("PYTORCH_HIP_ALLOC_CONF", "expandable_segments:True")
    env.setdefault("HSA_ENABLE_SDMA", "0")
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "wan22 failed").strip()
        raise RuntimeError(err[-4000:])
    if not out_mp4.exists() or out_mp4.stat().st_size < 32:
        raise RuntimeError("wan22 produced empty output")


def _worker(job_id: str, payload: dict[str, Any]) -> None:
    body = VideoCreate.model_validate(payload["body"])
    with _jobs_lock:
        _jobs[job_id]["status"] = "in_progress"
        _jobs[job_id]["progress"] = 5

    work = INPUT_DIR / job_id
    work.mkdir(parents=True, exist_ok=True)
    out_mp4 = OUTPUT_DIR / f"{job_id}.mp4"
    image_path: Optional[Path] = None

    try:
        if body.image:
            image_path = _save_media(body.image, work / "first")
        if ENGINE == "mock":
            time.sleep(MOCK_SECONDS)
            _write_placeholder_mp4(out_mp4, int(float(body.seconds)))
        else:
            with _infer_lock:
                with _jobs_lock:
                    _jobs[job_id]["progress"] = 15
                _run_wan22(job_id, body, image_path, out_mp4)
        with _jobs_lock:
            _jobs[job_id]["status"] = "completed"
            _jobs[job_id]["progress"] = 100
            _jobs[job_id]["output"] = str(out_mp4)
    except Exception as e:  # noqa: BLE001 — 任务失败写入 job
        with _jobs_lock:
            _jobs[job_id]["status"] = "failed"
            _jobs[job_id]["error"] = str(e)
            _jobs[job_id]["progress"] = 100


@app.get("/healthz")
def healthz():
    return {
        "ok": True,
        "engine": ENGINE,
        "default_model": DEFAULT_MODEL,
        "ckpt": WAN_CKPT if ENGINE == "wan22" else None,
    }


@app.get("/v1/models")
def list_models(authorization: Optional[str] = Header(default=None)):
    _auth(authorization)
    models = [
        {"id": "wan2.2-i2v-a14b", "object": "model", "owned_by": "selfhost"},
        {"id": "wan2.2-ti2v-5b", "object": "model", "owned_by": "selfhost"},
        {"id": "research-i2v", "object": "model", "owned_by": "selfhost"},
    ]
    return {"object": "list", "data": models}


@app.post("/v1/videos")
async def create_video(body: VideoCreate, authorization: Optional[str] = Header(default=None)):
    _auth(authorization)
    if not (body.prompt or "").strip():
        raise HTTPException(400, detail="prompt required")
    job_id = _new_id()
    token = secrets.token_urlsafe(12)
    job = {
        "id": job_id,
        "token": token,
        "model": body.model or DEFAULT_MODEL,
        "status": "queued",
        "seconds": int(float(body.seconds)),
        "created_at": int(time.time()),
        "progress": 0,
        "output": None,
        "error": None,
    }
    with _jobs_lock:
        _jobs[job_id] = job
    threading.Thread(
        target=_worker,
        args=(job_id, {"body": body.model_dump()}),
        daemon=True,
    ).start()
    return _job_public(job)


@app.get("/v1/videos/{video_id}")
def get_video(video_id: str, authorization: Optional[str] = Header(default=None)):
    _auth(authorization)
    with _jobs_lock:
        job = _jobs.get(video_id)
    if not job:
        raise HTTPException(404, detail="video not found")
    return _job_public(job)


@app.get("/v1/videos/{video_id}/content")
def get_content(video_id: str, t: Optional[str] = None, authorization: Optional[str] = Header(default=None)):
    # content 允许 query token 或 Bearer，方便火宝直接下载相对 URL
    with _jobs_lock:
        job = _jobs.get(video_id)
    if not job:
        raise HTTPException(404, detail="video not found")
    authed = False
    if t and t == job.get("token"):
        authed = True
    elif authorization:
        try:
            _auth(authorization)
            authed = True
        except HTTPException:
            authed = False
    if not authed:
        raise HTTPException(401, detail="Invalid content token")
    if job["status"] != "completed" or not job.get("output"):
        raise HTTPException(409, detail="video not ready")
    path = Path(job["output"])
    if not path.exists():
        raise HTTPException(404, detail="file missing")
    return FileResponse(path, media_type="video/mp4", filename=f"{video_id}.mp4")


@app.exception_handler(Exception)
async def on_error(request: Request, exc: Exception):
    if isinstance(exc, HTTPException):
        return JSONResponse(status_code=exc.status_code, content={"error": {"message": exc.detail}})
    return JSONResponse(status_code=500, content={"error": {"message": str(exc)}})


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("SELFHOST_HOST", "0.0.0.0")
    port = int(os.environ.get("SELFHOST_PORT", "8787"))
    uvicorn.run("server:app", host=host, port=port, reload=False)
