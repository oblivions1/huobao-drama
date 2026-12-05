/**
 * Agnes Video 2.5 / 2.5 Flash 视频生成 Adapter。
 *
 * 官方协议（OpenAI Videos 兼容创建 + Agnes 专用查询）：
 * - POST /v1/videos
 * - GET  /agnesapi?video_id=&model_name=
 *
 * 支持模型：
 * - agnes-video-2.5-flash（仅 720P；参考图 ≤5、参考音频 ≤3；不支持参考视频）
 * - agnes-video-2.5（720P / 1080P / 1K / 2K；参考视频可用）
 *
 * 轮询 token 使用 `video_id\u001emodel`，避免多模型配置下恢复任务时 model_name 错位。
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

const FLASH_MODEL = 'agnes-video-2.5-flash'
const FULL_MODEL = 'agnes-video-2.5'
const SUPPORTED_MODELS = new Set([FLASH_MODEL, FULL_MODEL])
const DEFAULT_MODEL = FLASH_MODEL
const POLL_SEP = '\u001e'

const FLASH_REF_LIMITS = { images: 5, audios: 3, videos: 0 } as const
const FULL_REF_LIMITS = { images: 5, audios: 3, videos: 3 } as const

const VALID_RATIOS = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])
const FULL_SIZES = new Set(['720P', '1080P', '1K', '2K'])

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

function clean(value?: string | null): string {
  return String(value || '').trim()
}

function isFlashModel(model: string): boolean {
  return model.toLowerCase() === FLASH_MODEL
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** Agnes 接受公网 http(s)，以及生成层把本地 static 转成的 data URL。 */
function isAllowedMediaUrl(url: string): boolean {
  return isHttpUrl(url) || /^data:(image|video|audio)\/[a-z0-9.+-]+;base64,/i.test(url)
}

function assertMediaUrls(kind: string, urls: string[]) {
  for (const url of urls) {
    if (!isAllowedMediaUrl(url)) {
      throw new Error(
        `Agnes ${kind} 仅支持 data URL 或可公网访问的 HTTP(S) URL（本地 static 路径需由生成层先归一化）`,
      )
    }
  }
}

function encodePollToken(videoId: string, model: string): string {
  return `${videoId}${POLL_SEP}${model}`
}

export function decodeAgnesPollToken(taskId: string, fallbackModel = DEFAULT_MODEL): { videoId: string; model: string } {
  const sep = taskId.indexOf(POLL_SEP)
  if (sep >= 0) {
    return {
      videoId: taskId.slice(0, sep),
      model: taskId.slice(sep + 1) || fallbackModel,
    }
  }
  return { videoId: taskId, model: fallbackModel }
}

function agnesOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin
  } catch {
    return clean(baseUrl).replace(/\/v1\/?$/i, '').replace(/\/+$/, '')
  }
}

function errorMessage(result: any, fallback: string): string {
  if (typeof result?.detail === 'string' && result.detail.trim()) return result.detail.trim()
  if (Array.isArray(result?.detail)) {
    const parts = result.detail
      .map((item: any) => {
        if (typeof item === 'string') return item
        if (item?.msg) return String(item.msg)
        return JSON.stringify(item)
      })
      .filter(Boolean)
    if (parts.length) return parts.join('; ')
  }
  const err = result?.error
  if (typeof err === 'string' && err.trim()) return err.trim()
  if (err && typeof err === 'object') {
    const msg = err.message || err.msg || err.code
    if (msg) return String(msg)
  }
  if (typeof result?.message === 'string' && result.message.trim()) return result.message.trim()
  return fallback
}

export class AgnesVideoAdapter implements VideoProviderAdapter {
  provider = 'agnes'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const model = clean(record.model || config.model || DEFAULT_MODEL)
    if (!SUPPORTED_MODELS.has(model)) {
      throw new Error(`Agnes 仅支持 ${FLASH_MODEL} 或 ${FULL_MODEL}，当前: ${model}`)
    }

    const prompt = clean(record.prompt)
    if (!prompt) throw new Error('Agnes 要求必须提供 prompt')

    const firstFrame = clean(record.firstFrameUrl || record.imageUrl)
    const lastFrame = clean(record.lastFrameUrl)
    const refImages = parseUrlArray(record.referenceImageUrls)
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)
    const flash = isFlashModel(model)
    const limits = flash ? FLASH_REF_LIMITS : FULL_REF_LIMITS

    const hasKeyframe = Boolean(firstFrame || lastFrame)
    const hasReference = Boolean(refImages.length || refVideos.length || refAudios.length)

    if (hasKeyframe && hasReference) {
      throw new Error('Agnes 的 keyframe（首尾帧）不能与 reference（参考图/音/视频）混用')
    }
    if (flash && refVideos.length) {
      throw new Error('agnes-video-2.5-flash 不支持参考视频（videos）')
    }
    if (refImages.length > limits.images) {
      throw new Error(`Agnes 参考图片最多 ${limits.images} 张`)
    }
    if (refAudios.length > limits.audios) {
      throw new Error(`Agnes 参考音频最多 ${limits.audios} 段`)
    }
    if (refVideos.length > limits.videos) {
      throw new Error(`Agnes 参考视频最多 ${limits.videos} 段`)
    }

    let mode: 'text' | 'keyframe' | 'reference' = 'text'
    if (hasKeyframe) mode = 'keyframe'
    else if (hasReference) mode = 'reference'

    if (mode === 'keyframe' && !firstFrame && !lastFrame) {
      throw new Error('Agnes keyframe 模式需要 first_frame 或 last_frame')
    }
    if (mode === 'reference' && !refImages.length && !refAudios.length && !refVideos.length) {
      throw new Error('Agnes reference 模式需要 images / audios / videos 至少一类')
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
      mode,
      seconds: this.normalizeSeconds(record.duration),
      size: this.normalizeSize(record.resolution, flash),
      n: 1,
    }

    // keyframe 模式可不传 aspect_ratio；text/reference 默认 16:9
    if (mode !== 'keyframe') {
      body.aspect_ratio = this.normalizeRatio(record.aspectRatio)
    }

    if (mode === 'keyframe') {
      if (firstFrame) body.first_frame = firstFrame
      if (lastFrame) body.last_frame = lastFrame
    }
    if (mode === 'reference') {
      if (refImages.length) body.images = refImages
      if (refAudios.length) body.audios = refAudios
      if (refVideos.length) {
        body.videos = refVideos.map(url => ({ url }))
      }
    }

    if (record.seed !== null && record.seed !== undefined) {
      const seed = Number(record.seed)
      if (!Number.isInteger(seed)) throw new Error('Agnes seed 必须为整数')
      body.seed = seed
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

  parseGenerateResponse(result: any): VideoGenResponse {
    const videoId = result?.video_id
    if (!videoId) {
      throw new Error(errorMessage(result, 'Agnes 响应中缺少 video_id'))
    }
    const model = clean(result?.model) || DEFAULT_MODEL
    const status = clean(result?.status).toLowerCase()
    const videoUrl = this.extractVideoUrl(result)
    if (videoUrl && (status === 'completed' || status === 'succeeded')) {
      const duration = Number(result?.seconds)
      return {
        isAsync: false,
        taskId: encodePollToken(String(videoId), model),
        videoUrl,
        ...(Number.isFinite(duration) ? { duration } : {}),
      }
    }
    return { isAsync: true, taskId: encodePollToken(String(videoId), model) }
  }

  buildPollRequest(config: AIConfig, taskId: string): ProviderRequest {
    const { videoId, model } = decodeAgnesPollToken(taskId, clean(config.model) || DEFAULT_MODEL)
    const url = new URL('/agnesapi', `${agnesOrigin(config.baseUrl)}/`)
    url.searchParams.set('video_id', videoId)
    url.searchParams.set('model_name', model)
    return {
      url: url.toString(),
      method: 'GET',
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: undefined,
    }
  }

  parsePollResponse(result: any): VideoPollResponse {
    const status = clean(result?.status).toLowerCase()
    switch (status) {
      case 'queued':
      case 'pending':
        return { status: 'pending' }
      case 'in_progress':
      case 'processing':
      case 'running':
        return { status: 'processing' }
      case 'completed':
      case 'succeeded': {
        const videoUrl = this.extractVideoUrl(result)
        if (!videoUrl) {
          return { status: 'failed', error: errorMessage(result, 'Agnes 任务完成但缺少 url') }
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
      case 'error':
        return { status: 'failed', error: errorMessage(result, 'Agnes 视频生成失败') }
      default:
        if (result?.detail || result?.error || result?.message) {
          return { status: 'failed', error: errorMessage(result, 'Agnes 任务查询失败') }
        }
        return { status: 'processing' }
    }
  }

  extractVideoUrl(result: any): string | null {
    const url = result?.url || result?.video_url || result?.output?.url
    return typeof url === 'string' && url.trim() ? url.trim() : null
  }

  private normalizeSeconds(duration?: number | null): string {
    const raw = duration === null || duration === undefined ? 5 : Number(duration)
    if (!Number.isFinite(raw)) return '5'
    const value = Math.round(raw)
    const clamped = Math.min(12, Math.max(4, value))
    return String(clamped)
  }

  private normalizeSize(resolution?: string | null, flash = false): string {
    const raw = clean(resolution).toUpperCase()
    if (flash) return '720P'

    // 火宝内部档位 480p/720p/1080p → Agnes size
    if (!raw || raw === '480P' || raw === '720P') return '720P'
    if (raw === '1080P' || raw === '1K') return raw === '1K' ? '1K' : '1080P'
    if (raw === '2K') return '2K'
    if (FULL_SIZES.has(raw)) return raw
    return '720P'
  }

  private normalizeRatio(ratio?: string | null): string {
    const value = clean(ratio) || '16:9'
    if (value === 'adaptive') return '16:9'
    if (!VALID_RATIOS.has(value)) {
      throw new Error('Agnes aspect_ratio 仅支持 21:9、16:9、4:3、1:1、3:4 或 9:16')
    }
    return value
  }
}
