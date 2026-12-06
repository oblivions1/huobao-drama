#!/usr/bin/env bash
# 魔塔 AMD GPU Notebook（23核/200G/192G · ROCm 7.2）一键准备 Wan2.2-I2V-A14B
# 用法：在 Notebook 终端执行
#   bash /mnt/workspace/modelscope-wan22-videos/setup_amd.sh
set -euo pipefail

WS="${WORKSPACE:-/mnt/workspace}"
CODE_DIR="${CODE_DIR:-$WS/modelscope-wan22-videos}"
REPO_DIR="${WAN22_REPO_DIR:-$WS/Wan2.2}"
MODEL_DIR="${WAN22_CKPT_DIR:-$WS/models/Wan2.2-I2V-A14B}"
VENV_DIR="${VENV_DIR:-$WS/venvs/wan22}"

mkdir -p "$WS/models" "$WS/venvs" "$CODE_DIR/data/outputs" "$CODE_DIR/data/inputs"

echo "==> 1) 校验 ROCm torch（必须用系统预装，勿 pip 装 CUDA 版）"
python - <<'PY'
import torch
print("torch", torch.__version__)
print("cuda_available", torch.cuda.is_available())
if hasattr(torch.version, "hip"):
    print("hip", torch.version.hip)
assert torch.cuda.is_available(), "GPU 不可用：检查是否选了 AMD GPU 环境并已启动"
print("device0", torch.cuda.get_device_name(0))
print("vram_gb", round(torch.cuda.get_device_properties(0).total_memory / 1024**3, 1))
PY

echo "==> 2) 克隆 Wan2.2（若已存在则跳过）"
if [[ ! -d "$REPO_DIR/.git" ]]; then
  git clone --depth 1 https://github.com/Wan-Video/Wan2.2.git "$REPO_DIR"
else
  echo "repo exists: $REPO_DIR"
fi

echo "==> 3) venv 复用系统 site-packages（保留 ROCm torch）"
if [[ ! -d "$VENV_DIR" ]]; then
  python -m venv --system-site-packages "$VENV_DIR"
fi
# shellcheck disable=SC1091
source "$VENV_DIR/bin/activate"
python -m pip install -U pip
# 去掉 torch 行，避免装成 CUDA 包
REQ="$REPO_DIR/requirements.txt"
if [[ -f "$REQ" ]]; then
  grep -viE '^(torch|torchvision|torchaudio)\b' "$REQ" > /tmp/wan22-req-notorch.txt || true
  pip install -r /tmp/wan22-req-notorch.txt || pip install -r "$REQ" --no-deps || true
fi
pip install -r "$CODE_DIR/requirements.txt"
pip install modelscope || true

echo "==> 4) 从魔搭下载 Wan2.2-I2V-A14B（HF 常不通，走 modelscope）"
if [[ ! -f "$MODEL_DIR/config.json" && ! -f "$MODEL_DIR/configuration.json" ]]; then
  # 磁盘紧张时提示：A14B 很大，确保 /mnt/workspace 配额够用
  modelscope download --model Wan-AI/Wan2.2-I2V-A14B --local_dir "$MODEL_DIR"
else
  echo "model exists: $MODEL_DIR"
fi

echo "==> 5) 写环境文件"
cat > "$CODE_DIR/.env.amd" <<EOF
SELFHOST_ENGINE=wan22
SELFHOST_API_KEY=sk-research
SELFHOST_HOST=0.0.0.0
SELFHOST_PORT=8787
SELFHOST_DEFAULT_MODEL=wan2.2-i2v-a14b
WAN22_REPO_DIR=$REPO_DIR
WAN22_CKPT_DIR=$MODEL_DIR
SELFHOST_DATA_DIR=$CODE_DIR/data
PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
HSA_ENABLE_SDMA=0
EOF

echo "==> 完成"
echo "启动："
echo "  source $VENV_DIR/bin/activate"
echo "  set -a; source $CODE_DIR/.env.amd; set +a"
echo "  cd $CODE_DIR && python server.py"
echo "火宝 selfhost Base URL 填： http://<Notebook公网或SSH隧道>:8787/v1"
echo "API Key： sk-research"
echo "模型： wan2.2-i2v-a14b"
