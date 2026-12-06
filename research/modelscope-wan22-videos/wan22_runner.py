#!/usr/bin/env python3
"""
在魔塔 AMD Notebook 上调用 Wan2.2 官方 generate.py。

默认：Wan2.2-I2V-A14B（图生视频；无图则退化为文生，若任务不支持会报错）。
副模型：Wan2.2-TI2V-5B（文/图统一）。
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path


def resolve_task(model: str, has_image: bool) -> str:
    mid = (model or "").lower().replace("_", "-")
    if "5b" in mid or "ti2v" in mid:
        return "ti2v-5B"
    if "i2v" in mid or "a14b" in mid:
        return "i2v-A14B"
    # research-i2v 默认走 A14B
    return "i2v-A14B" if has_image else "i2v-A14B"


def default_ckpt_for_task(task: str, ckpt_dir: Path) -> Path:
    if ckpt_dir.exists():
        return ckpt_dir
    workspace = Path("/mnt/workspace/models")
    mapping = {
        "i2v-A14B": workspace / "Wan2.2-I2V-A14B",
        "ti2v-5B": workspace / "Wan2.2-TI2V-5B",
    }
    return mapping.get(task, ckpt_dir)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--ckpt-dir", required=True)
    parser.add_argument("--repo-dir", required=True)
    parser.add_argument("--model", default="wan2.2-i2v-a14b")
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--size", default="1280*720")
    parser.add_argument("--seconds", type=int, default=5)
    parser.add_argument("--image", default="")
    parser.add_argument("--output", required=True)
    parser.add_argument("--sample-steps", type=int, default=0, help="0=用官方默认")
    args = parser.parse_args()

    repo = Path(args.repo_dir)
    generate = repo / "generate.py"
    if not generate.exists():
        print(f"generate.py not found under {repo}", file=sys.stderr)
        return 2

    has_image = bool(args.image and Path(args.image).exists())
    task = resolve_task(args.model, has_image)
    ckpt = default_ckpt_for_task(task, Path(args.ckpt_dir))
    if not ckpt.exists():
        print(f"checkpoint missing: {ckpt}", file=sys.stderr)
        return 3

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)

    # 优先用带 ROCm torch 的解释器（Radeon Cloud 镜像固定在 /opt/venv）
    py = (
        os.environ.get("WAN22_PYTHON")
        or os.environ.get("PYTHON")
        or ("/opt/venv/bin/python3" if Path("/opt/venv/bin/python3").exists() else "")
        or sys.executable
    )
    cmd = [
        py,
        str(generate),
        "--task", task,
        "--size", args.size,
        "--ckpt_dir", str(ckpt),
        "--prompt", args.prompt,
        "--save_file", str(out),
        "--offload_model", "True",
        "--convert_model_dtype",
    ]
    # 48G+ 默认可不挂 t5_cpu；OOM 时在环境里设 WAN22_FORCE_T5_CPU=1
    if os.environ.get("WAN22_FORCE_T5_CPU", "0") == "1":
        cmd.extend(["--t5_cpu"])

    if has_image:
        cmd.extend(["--image", args.image])
    elif task == "i2v-A14B":
        print("i2v-A14B requires --image", file=sys.stderr)
        return 4

    if args.sample_steps > 0:
        cmd.extend(["--sample_steps", str(args.sample_steps)])

    # seconds：官方帧数由 size/fps 决定；这里仅透传环境变量供后续扩展
    env = os.environ.copy()
    env["WAN22_TARGET_SECONDS"] = str(args.seconds)

    print("Running:", " ".join(cmd), flush=True)
    proc = subprocess.run(cmd, cwd=str(repo), env=env)
    return int(proc.returncode)


if __name__ == "__main__":
    raise SystemExit(main())
