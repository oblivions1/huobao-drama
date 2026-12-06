#!/usr/bin/env bash
# AMD Radeon Cloud Notebook（约 48G 显存）一键准备 Wan2.2-TI2V-5B
# 用法（在 Jupyter Terminal）：
#   bash /workspace/modelscope-wan22-videos/setup_radeon48.sh
set -euo pipefail

WS="${WORKSPACE:-/workspace}"
CODE_DIR="${CODE_DIR:-$WS/modelscope-wan22-videos}"
REPO_DIR="${WAN22_REPO_DIR:-$WS/Wan2.2}"
MODEL_DIR="${WAN22_CKPT_DIR:-$WS/models/Wan2.2-TI2V-5B}"
VENV_DIR="${VENV_DIR:-$WS/venvs/wan22}"

mkdir -p "$WS/models" "$WS/venvs" "$CODE_DIR/data/outputs" "$CODE_DIR/data/inputs"

echo "==> 1) 校验 ROCm torch（勿 pip 安装 CUDA 版 torch）"
python - <<'PY'
import torch
print("torch", torch.__version__)
print("available", torch.cuda.is_available())
print("hip", getattr(torch.version, "hip", None))
assert torch.cuda.is_available(), "GPU 不可用"
vram = torch.cuda.get_device_properties(0).total_memory / 1024**3
print("device", torch.cuda.get_device_name(0))
print("vram_GB", round(vram, 1))
if vram < 20:
    raise SystemExit("显存过小，不建议跑 Wan2.2 TI2V-5B")
if vram < 70:
    print("提示: 当前显存适合 TI2V-5B；不要下 I2V-A14B")
PY

echo "==> 2) 准备 Wan2.2 代码"
if [[ -f "$REPO_DIR/generate.py" ]]; then
  echo "repo exists: $REPO_DIR"
elif [[ -f "$WS/Wan2.2.tgz" ]]; then
  echo "从上传包解压 $WS/Wan2.2.tgz"
  rm -rf "$REPO_DIR"
  tar -xzf "$WS/Wan2.2.tgz" -C "$WS"
  [[ -f "$REPO_DIR/generate.py" ]] || { echo "Wan2.2.tgz 解压后缺少 generate.py"; exit 1; }
else
  echo "未找到 $REPO_DIR/generate.py，也没有 $WS/Wan2.2.tgz"
  echo "请先本机上传 Wan2.2.tgz 到 /workspace，或手动放入代码后重跑。"
  exit 1
fi


echo "==> 3) venv（--system-site-packages 保留 ROCm torch）"
if [[ ! -d "$VENV_DIR" ]]; then
  python -m venv --system-site-packages "$VENV_DIR"
fi
# shellcheck disable=SC1091
source "$VENV_DIR/bin/activate"
python -m pip install -U pip
REQ="$REPO_DIR/requirements.txt"
if [[ -f "$REQ" ]]; then
  grep -viE '^(torch|torchvision|torchaudio)\b' "$REQ" > /tmp/wan22-req-notorch.txt || true
  pip install -r /tmp/wan22-req-notorch.txt || true
fi
pip install -r "$CODE_DIR/requirements.txt"
pip install "modelscope" || true

echo "==> 4) 下载 Wan2.2-TI2V-5B（走 ModelScope）"
if [[ ! -f "$MODEL_DIR/config.json" && ! -f "$MODEL_DIR/configuration.json" ]]; then
  modelscope download --model Wan-AI/Wan2.2-TI2V-5B --local_dir "$MODEL_DIR"
else
  echo "model exists: $MODEL_DIR"
fi

echo "==> 5) 写 .env.radeon48"
cat > "$CODE_DIR/.env.radeon48" <<EOF
SELFHOST_ENGINE=wan22
SELFHOST_API_KEY=sk-research
SELFHOST_HOST=0.0.0.0
SELFHOST_PORT=8787
SELFHOST_DEFAULT_MODEL=wan2.2-ti2v-5b
WAN22_REPO_DIR=$REPO_DIR
WAN22_CKPT_DIR=$MODEL_DIR
SELFHOST_DATA_DIR=$CODE_DIR/data
# 48G 可不强制 t5_cpu；若 OOM 再设 WAN22_FORCE_T5_CPU=1
WAN22_FORCE_T5_CPU=0
PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
HSA_ENABLE_SDMA=0
EOF

# 兼容旧启动习惯
cp -f "$CODE_DIR/.env.radeon48" "$CODE_DIR/.env.amd"

echo "==> 完成"
echo "启动："
echo "  source $VENV_DIR/bin/activate"
echo "  set -a; source $CODE_DIR/.env.radeon48; set +a"
echo "  cd $CODE_DIR && python server.py"
echo "火宝：provider=selfhost  Key=sk-research  模型=wan2.2-ti2v-5b"
echo "Base URL：经 SSH 隧道或平台公网映射到本机 8787，例如 http://127.0.0.1:8787/v1"
