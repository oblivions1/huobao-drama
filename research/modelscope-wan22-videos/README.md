# 自建 Wan2.2 Videos API（火宝 `selfhost`）

研究用 OpenAI Videos 兼容服务：`/v1/videos`。

## 你现在这台：AMD Radeon Cloud · 约 48G 显存（推荐）

主模型用 **`Wan2.2-TI2V-5B`**，不要下 A14B。

### 1. 把代码放到 `/workspace`

在 Jupyter **Terminal**：

```bash
cd /workspace
git clone --depth 1 https://github.com/oblivions1/huobao-drama.git
cp -a huobao-drama/research/modelscope-wan22-videos /workspace/
bash /workspace/modelscope-wan22-videos/setup_radeon48.sh
```

脚本会：验 GPU → 克隆 Wan2.2（优先镜像）→ venv（复用 ROCm torch）→ 下 `Wan-AI/Wan2.2-TI2V-5B` → 写 `.env.radeon48`。

若卡在 `Cloning into ... Wan2.2`：云上 GitHub 经常不可用，**不要再 git clone**。

本机已备好上传包：
- `research/Wan2.2.tgz`（代码，约 8MB）
- `research/modelscope-wan22-videos.tgz`（服务脚本）

Jupyter 上传到 `/workspace` 后：

```bash
# 先 Ctrl+C 停掉卡住的 clone
cd /workspace
rm -rf Wan2.2 modelscope-wan22-videos
tar -xzf Wan2.2.tgz
tar -xzf modelscope-wan22-videos.tgz
bash /workspace/modelscope-wan22-videos/setup_radeon48.sh
```

有 `Wan2.2/generate.py` 时脚本不再联网拉代码。

### 2. 启动服务

```bash
source /workspace/venvs/wan22/bin/activate
set -a; source /workspace/modelscope-wan22-videos/.env.radeon48; set +a
cd /workspace/modelscope-wan22-videos
python server.py
```

检查：`curl http://127.0.0.1:8787/healthz`

### 3. 火宝对接

| 项 | 值 |
|---|---|
| provider | `selfhost` |
| Base URL | `http://127.0.0.1:8787/v1`（需 SSH 隧道把远端 8787 转到本机） |
| API Key | `sk-research` |
| 模型 | `wan2.2-ti2v-5b` |

SSH 隧道示例（本机 PowerShell）：

```powershell
ssh -N -L 8787:127.0.0.1:8787 <平台给你的 SSH 账号>
```

TI2V-5B 支持文生与图生；竖屏用 `704*1280`（服务会按 `aspect_ratio` 选）。单条约分钟级出约 5 秒片。

若 OOM，编辑 `.env.radeon48` 设 `WAN22_FORCE_T5_CPU=1` 后重启。

---

## 魔塔 192G 空闲时（可选 A14B）

```bash
bash /mnt/workspace/modelscope-wan22-videos/setup_amd.sh
```

主模型 `wan2.2-i2v-a14b`，路径默认 `/mnt/workspace`。192G 拥挤开不了就继续用上面的 48G + 5B。

---

## 本地 mock 联调（不占 GPU）

```bash
SELFHOST_ENGINE=mock SELFHOST_API_KEY=sk-research python server.py
```

## 接口

- `GET /v1/models`
- `POST /v1/videos`
- `GET /v1/videos/{id}`
- `GET /v1/videos/{id}/content?t=...`
