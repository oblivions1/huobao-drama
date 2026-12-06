# 魔塔 AMD：Wan2.2-I2V-A14B + OpenAI Videos 兼容服务

研究用自建视频后端。火宝设置里选 **provider=`selfhost`**，对接本服务的 `/v1/videos`。

## 机器

- 魔搭 **AMD GPU 环境**：23 核 / 200G 内存 / **192G 显存** / ROCm 7.2
- 权重与代码只放 **`/mnt/workspace`**（关机后其它目录会丢）
- 无 Docker、HuggingFace 常不通 → 权重用 **ModelScope** 下载
- **必须复用系统 ROCm torch**，不要 `pip install torch`（会装成 CUDA）

## 一键准备

把本目录拷到 Notebook 的 `/mnt/workspace/modelscope-wan22-videos`，然后：

```bash
bash /mnt/workspace/modelscope-wan22-videos/setup_amd.sh
```

会：校验 GPU → 克隆 Wan2.2 → 建 venv（`--system-site-packages`）→ 下载 `Wan-AI/Wan2.2-I2V-A14B` → 写 `.env.amd`。

A14B 权重很大，注意 workspace 配额（约 100GB）。不够就只下 I2V-A14B，不要同时堆 H3/5B。

## 启动

```bash
source /mnt/workspace/venvs/wan22/bin/activate
set -a; source /mnt/workspace/modelscope-wan22-videos/.env.amd; set +a
cd /mnt/workspace/modelscope-wan22-videos
python server.py
```

健康检查：`curl http://127.0.0.1:8787/healthz`

## 火宝对接

| 项 | 值 |
|---|---|
| provider | `selfhost` |
| Base URL | `http://<可达地址>:8787/v1` |
| API Key | `sk-research`（或你在 `.env.amd` 改的） |
| 模型 | `wan2.2-i2v-a14b` |

本地联调可不占 GPU：

```bash
SELFHOST_ENGINE=mock SELFHOST_API_KEY=sk-research python server.py
```

## 推理说明

- 主模型 **I2V-A14B**：必须带首帧/图（火宝 `image`）
- 单条约 **8–15 分钟** / 约 5 秒片（研究级，非商用速度）
- 单卡串行，服务内已加锁，勿并发砸多任务
- 开源权重**没有** Seedance 那种「拒真人参考图」硬门；肖像权仍自负

## 接口

- `GET /v1/models`
- `POST /v1/videos`（body 与 WorkBuddy 同形：`prompt` / `image` / `seconds` / `aspect_ratio` …）
- `GET /v1/videos/{id}`
- `GET /v1/videos/{id}/content?t=...`

## 可选：TI2V-5B

24G CUDA 环境或想快速试跑时，另下 `Wan-AI/Wan2.2-TI2V-5B`，火宝模型填 `wan2.2-ti2v-5b`，并把 `WAN22_CKPT_DIR` 指到 5B 目录。
