/**
 * WorkBuddy（经 CPA 反代）OpenAI Videos 兼容生视频 Adapter。
 *
 * 协议（CPA :8317 → Hub :8788）：
 * - POST /v1/videos          创建任务 → 202 { id, status, … }
 * - GET  /v1/videos/{id}     轮询；完成后带相对路径 url=/v1/videos/{id}/content?…
 *
 * 支持模型（截掉可选 wb/ 前缀）：
 * - kling-video-v3：文/图生视频；3–15s；720P/1080P/4K；比例 16:9/9:16/1:1；无参考素材
 * - minimax-video-h3：文/图生视频；4–15s；768P/2K；可参考图/音/视频（与首尾帧互斥）
 *
 * 相对 content URL 会按 config.baseUrl 的 origin 拼成绝对地址，供 downloadVideo 拉取。
 */
import type {
  AIConfig,
  ProviderRequest,
  VideoGenerationRecord,
  VideoGenResponse,
  VideoPollResponse,
  VideoProviderAdapter,
} from './types'
import { joinProviderUrl } from './url'

const KLING = 'kling-video-v3'
const MINIMAX_H3 = 'minimax-video-h3'
const SUPPORTED = new Set([KLING, MINIMAX_H3])
const DEFAULT_MODEL = KLING

const KLING_RATIOS = new Set(['16:9', '9:16', '1:1'])
const MINIMAX_RATIOS = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])

const KLING_LIMITS = { images: 0, videos: 0, audios: 0, total: 0, prompt: 2500, minSec: 3, maxSec: 15 } as const
const MINIMAX_LIMITS = { images: 9, videos: 3, audios: 3, total: 12, prompt: 2000, minSec: 4, maxSec: 15 } as const

function clean(value?: string | null): string {
  return String(value || '').trim()
}

function parseUrlArray(raw?: string | null): string[] {
  if (!raw) return []
  try {
    const value = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value
      .filter((url): url is string => typeof url === 'string')
      .map(url => url.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** WorkBuddy 输入图接受 data URL 或公网 http(s)；参考音/视频同理（data 由 Hub 预上传）。 */
function isAllowedMediaUrl(url: string): boolean {
  return isHttpUrl(url) || /^data:(image|video|audio)\/[a-z0-9.+-]+;base64,/i.test(url)
}

function assertMediaUrls(kind: string, urls: string[]) {
  for (const url of urls) {
    if (!isAllowedMediaUrl(url)) {
      throw new Error(
        `WorkBuddy ${kind} 仅支持 data URL 或可公网访问的 HTTP(S) URL（本地 static 路径需由生成层先归一化）`,
      )
    }
  }
}

/** 去掉 CPA openai-compat 的 wb/ / workbuddy/ 前缀，得到 Hub 侧真实模型 id。 */
export function normalizeWorkbuddyModel(raw?: string | null): string {
  let model = clean(raw)
  const lower = model.toLowerCase()
  for (const prefix of ['wb/', 'wb:', 'workbuddy/', 'workbuddy:']) {
    if (lower.startsWith(prefix)) {
      model = model.slice(prefix.length).trim()
      break
    }
  }
  return model
}

function providerOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin
  } catch {
    return clean(baseUrl).replace(/\/v1\/?$/i, '').replace(/\/+$/, '')
  }
}

function errorMessage(result: any, fallback: string): string {
  const err = result?.error
  if (typeof err === 'string' && err.trim()) return err.trim()
  if (err && typeof err === 'object') {
    const code = err.code ? `[${err.code}] ` : ''
    const msg = err.message || err.msg || ''
    if (msg || err.code) return `${code}${msg || fallback}`.trim()
  }
  if (typeof result?.detail === 'string' && result.detail.trim()) return result.detail.trim()
  if (typeof result?.message === 'string' && result.message.trim()) return result.message.trim()
  return fallback
}

export class WorkbuddyVideoAdapter implements VideoProviderAdapter {
  provider = 'workbuddy'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const model = normalizeWorkbuddyModel(record.model || config.model || DEFAULT_MODEL)
    if (!SUPPORTED.has(model)) {
      throw new Error(`WorkBuddy 仅支持 ${KLING} 或 ${MINIMAX_H3}，当前: ${model}`)
    }

    const prompt = clean(record.prompt)
    if (!prompt) throw new Error('WorkBuddy 要求必须提供 prompt')

    const limits = model === KLING ? KLING_LIMITS : MINIMAX_LIMITS
    if (prompt.length > limits.prompt) {
      throw new Error(`提示词超长：${model} 上限 ${limits.prompt} 字符，当前 ${prompt.length}`)
    }

    const firstFrame = clean(record.firstFrameUrl || record.imageUrl)
    const lastFrame = clean(record.lastFrameUrl)
    const refImages = parseUrlArray(record.referenceImageUrls)
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)

    if (model === KLING) {
      if (refImages.length || refVideos.length || refAudios.length) {
        throw new Error('kling-video-v3 不支持参考图/音/视频，请改用首尾帧或文生视频')
      }
    } else {
      const hasKeyframe = Boolean(firstFrame || lastFrame)
      const hasReference = Boolean(refImages.length || refVideos.length || refAudios.length)
      if (hasKeyframe && hasReference) {
        throw new Error('minimax-video-h3 的首/尾帧与参考素材互斥，请只保留一类')
      }
      const total = refImages.length + refVideos.length + refAudios.length
      if (refImages.length > limits.images || refVideos.length > limits.videos
        || refAudios.length > limits.audios || total > limits.total) {
        throw new Error(
          `参考素材超限：图片≤${limits.images}、视频≤${limits.videos}、音频≤${limits.audios}、合计≤${limits.total}`,
        )
      }
      if (refAudios.length && !refImages.length && !refVideos.length && !firstFrame) {
        throw new Error('minimax-video-h3 参考音频需同时提供参考图或参考视频')
      }
    }

    if (lastFrame && !firstFrame) {
      throw new Error('尾帧需要同时提供首帧')
    }

    const mediaUrls = [
      ...(firstFrame ? [firstFrame] : []),
      ...(lastFrame ? [lastFrame] : []),
      ...refImages,
      ...refVideos,
      ...refAudios,
    ]
    assertMediaUrls('媒体', mediaUrls)

    const body: Record<string, unknown> = {
      model,
      prompt,
      seconds: this.normalizeSeconds(record.duration, model),
      resolution: this.normalizeResolution(record.resolution, model),
    }

    // 图生视频由输入图决定比例，不要再发 aspect_ratio
    if (!firstFrame) {
      body.aspect_ratio = this.normalizeRatio(record.aspectRatio, model)
    }

    if (firstFrame) body.image = firstFrame
    if (lastFrame) body.last_image = lastFrame
    if (refImages.length) body.reference_images = refImages
    if (refVideos.length) body.reference_videos = refVideos
    if (refAudios.length) body.reference_audios = refAudios

    // kling 可开关音频；minimax 常开，仍透传 generateAudio 由上游忽略或告警
    if (record.generateAudio !== null && record.generateAudio !== undefined) {
      body.enable_audio = Boolean(record.generateAudio)
    }

    return {
      url: joinProviderUrl(config.baseUrl, '/v1', '/videos'),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body,
    }
  }

  parseGenerateResponse(result: any, config?: AIConfig): VideoGenResponse {
    const taskId = result?.id ?? result?.task_id ?? result?.video_id
    if (taskId == null || taskId === '') {
      throw new Error(errorMessage(result, 'WorkBuddy 响应中缺少任务 id'))
    }
    const status = clean(result?.status).toLowerCase()
    const videoUrl = this.resolveContentUrl(this.extractVideoUrl(result), config)
    if (videoUrl && (status === 'completed' || status === 'succeeded')) {
      const duration = Number(result?.seconds)
      return {
        isAsync: false,
        taskId: String(taskId),
        videoUrl,
        ...(Number.isFinite(duration) ? { duration } : {}),
      }
    }
    return { isAsync: true, taskId: String(taskId) }
  }

  buildPollRequest(config: AIConfig, taskId: string): ProviderRequest {
    return {
      url: joinProviderUrl(config.baseUrl, '/v1', `/videos/${encodeURIComponent(taskId)}`),
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: undefined,
    }
  }

  parsePollResponse(result: any, config?: AIConfig): VideoPollResponse {
    const status = clean(result?.status).toLowerCase()
    switch (status) {
      case 'queued':
      case 'pending':
      case 'waiting':
      case 'submitting':
        return { status: 'pending' }
      case 'in_progress':
      case 'processing':
      case 'running':
        return { status: 'processing' }
      case 'completed':
      case 'succeeded': {
        const videoUrl = this.resolveContentUrl(this.extractVideoUrl(result), config)
        if (!videoUrl) {
          return { status: 'failed', error: errorMessage(result, 'WorkBuddy 任务完成但缺少 url') }
        }
        const duration = Number(result?.seconds)
        return {
          status: 'completed',
          videoUrl,
          ...(Number.isFinite(duration) ? { duration } : {}),
        }
      }
      case 'failed':
      case 'cancelled':
      case 'canceled':
      case 'rejected':
      case 'lost':
      case 'error':
        return { status: 'failed', error: errorMessage(result, 'WorkBuddy 视频生成失败') }
      default:
        if (result?.error || result?.detail || result?.message) {
          return { status: 'failed', error: errorMessage(result, 'WorkBuddy 任务查询失败') }
        }
        return { status: 'processing' }
    }
  }

  extractVideoUrl(result: any): string | null {
    const url = result?.url || result?.video_url || result?.output?.url
    return typeof url === 'string' && url.trim() ? url.trim() : null
  }

  /** 把 Hub 返回的相对 /v1/videos/.../content 拼成 CPA 绝对地址。 */
  resolveContentUrl(url: string | null, config?: AIConfig): string | null {
    if (!url) return null
    if (isHttpUrl(url)) return url
    if (!url.startsWith('/')) return url
    const origin = providerOrigin(config?.baseUrl || '')
    if (!origin) return url
    return `${origin}${url}`
  }

  private normalizeSeconds(duration: number | null | undefined, model: string): number {
    const limits = model === KLING ? KLING_LIMITS : MINIMAX_LIMITS
    const raw = duration === null || duration === undefined ? limits.minSec : Number(duration)
    if (!Number.isFinite(raw)) return 5
    return Math.min(limits.maxSec, Math.max(limits.minSec, Math.round(raw)))
  }

  private normalizeResolution(resolution: string | null | undefined, model: string): string {
    const raw = clean(resolution).toUpperCase()
    if (model === KLING) {
      if (raw === '1080P' || raw === '1K') return '1080P'
      if (raw === '4K' || raw === '2K') return raw === '4K' ? '4K' : '1080P'
      return '720P'
    }
    // minimax-video-h3：火宝 720p→768P，1080p→2K
    if (raw === '1080P' || raw === '2K') return '2K'
    return '768P'
  }

  private normalizeRatio(ratio: string | null | undefined, model: string): string {
    const value = clean(ratio) || (model === MINIMAX_H3 ? '16:9' : '16:9')
    if (model === KLING) {
      if (!KLING_RATIOS.has(value)) {
        throw new Error('kling-video-v3 仅支持 16:9、9:16 或 1:1')
      }
      return value
    }
    if (value === 'adaptive') return '16:9'
    if (!MINIMAX_RATIOS.has(value)) {
      throw new Error('minimax-video-h3 宽高比不支持该值')
    }
    return value
  }
}
