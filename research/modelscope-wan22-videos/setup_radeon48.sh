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

echo "==> 2) 克隆 Wan2.2（优先国内可达镜像，GitHub 直连常极慢）"
clone_wan22() {
  local dest="$1"
  local urls=(
    "https://ghfast.top/https://github.com/Wan-Video/Wan2.2.git"
    "https://gitclone.com/github.com/Wan-Video/Wan2.2"
    "https://github.com/Wan-Video/Wan2.2.git"
  )
  local url
  for url in "${urls[@]}"; do
    echo "try: $url"
    rm -rf "$dest"
    if git clone --depth 1 "$url" "$dest"; then
      return 0
    fi
  done
  # 再退：codeload tar（有时比 git 协议稳）
  echo "try: codeload tarball"
  rm -rf "$dest" /tmp/Wan2.2.tgz /tmp/Wan2.2-src
  mkdir -p /tmp/Wan2.2-src
  if curl -L --retry 8 --retry-delay 2 -o /tmp/Wan2.2.tgz \
      "https://ghfast.top/https://codeload.github.com/Wan-Video/Wan2.2/tar.gz/refs/heads/main" \
    || curl -L --retry 8 --retry-delay 2 -o /tmp/Wan2.2.tgz \
      "https://codeload.github.com/Wan-Video/Wan2.2/tar.gz/refs/heads/main"; then
    tar -xzf /tmp/Wan2.2.tgz -C /tmp/Wan2.2-src
    local extracted
    extracted="$(find /tmp/Wan2.2-src -maxdepth 1 -type d -name 'Wan2.2-*' | head -n1)"
    if [[ -n "$extracted" && -f "$extracted/generate.py" ]]; then
      mv "$extracted" "$dest"
      return 0
    fi
  fi
  return 1
}
if [[ ! -f "$REPO_DIR/generate.py" ]]; then
  clone_wan22 "$REPO_DIR" || { echo "Wan2.2 代码下载失败"; exit 1; }
else
  echo "repo exists: $REPO_DIR"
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
