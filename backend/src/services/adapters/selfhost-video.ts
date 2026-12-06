/**
 * 自建 / 研究用 OpenAI Videos 兼容适配器。
 *
 * 协议与 WorkBuddy 相同：
 * - POST /v1/videos
 * - GET  /v1/videos/{id}
 * - 完成后 url 可为相对路径 /v1/videos/{id}/content?...
 *
 * 模型名任意（默认 research-i2v），方便魔塔 Notebook 上换引擎。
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

const DEFAULT_MODEL = 'research-i2v'
const VALID_RATIOS = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'])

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

function isAllowedMediaUrl(url: string): boolean {
  return isHttpUrl(url) || /^data:(image|video|audio)\/[a-z0-9.+-]+;base64,/i.test(url)
}

function assertMediaUrls(urls: string[]) {
  for (const url of urls) {
    if (!isAllowedMediaUrl(url)) {
      throw new Error('自建视频接口仅支持 data URL 或可公网访问的 HTTP(S) URL')
    }
  }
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

export class SelfhostVideoAdapter implements VideoProviderAdapter {
  provider = 'selfhost'

  buildGenerateRequest(config: AIConfig, record: VideoGenerationRecord): ProviderRequest {
    const model = clean(record.model || config.model || DEFAULT_MODEL) || DEFAULT_MODEL
    const prompt = clean(record.prompt)
    if (!prompt) throw new Error('自建视频接口要求必须提供 prompt')

    const firstFrame = clean(record.firstFrameUrl || record.imageUrl)
    const lastFrame = clean(record.lastFrameUrl)
    const refImages = parseUrlArray(record.referenceImageUrls)
    const refVideos = parseUrlArray(record.referenceVideoUrls)
    const refAudios = parseUrlArray(record.referenceAudioUrls)

    if (lastFrame && !firstFrame) throw new Error('尾帧需要同时提供首帧')
    if (refImages.length > 9 || refVideos.length > 3 || refAudios.length > 3) {
      throw new Error('参考素材超限：图片≤9、视频≤3、音频≤3')
    }

    const mediaUrls = [
      ...(firstFrame ? [firstFrame] : []),
      ...(lastFrame ? [lastFrame] : []),
      ...refImages,
      ...refVideos,
      ...refAudios,
    ]
    assertMediaUrls(mediaUrls)

    const body: Record<string, unknown> = {
      model,
      prompt,
      seconds: this.normalizeSeconds(record.duration),
      resolution: this.normalizeResolution(record.resolution),
      aspect_ratio: this.normalizeRatio(record.aspectRatio),
    }
    if (firstFrame) body.image = firstFrame
    if (lastFrame) body.last_image = lastFrame
    if (refImages.length) body.reference_images = refImages
    if (refVideos.length) body.reference_videos = refVideos
    if (refAudios.length) body.reference_audios = refAudios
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
      throw new Error(errorMessage(result, '自建视频接口响应中缺少任务 id'))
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
          return { status: 'failed', error: errorMessage(result, '自建任务完成但缺少 url') }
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
        return { status: 'failed', error: errorMessage(result, '自建视频生成失败') }
      default:
        if (result?.error || result?.detail || result?.message) {
          return { status: 'failed', error: errorMessage(result, '自建任务查询失败') }
        }
        return { status: 'processing' }
    }
  }

  extractVideoUrl(result: any): string | null {
    const url = result?.url || result?.video_url || result?.output?.url
    return typeof url === 'string' && url.trim() ? url.trim() : null
  }

  resolveContentUrl(url: string | null, config?: AIConfig): string | null {
    if (!url) return null
    if (isHttpUrl(url)) return url
    if (!url.startsWith('/')) return url
    const origin = providerOrigin(config?.baseUrl || '')
    if (!origin) return url
    return `${origin}${url}`
  }

  private normalizeSeconds(duration: number | null | undefined): number {
    const raw = duration === null || duration === undefined ? 5 : Number(duration)
    if (!Number.isFinite(raw)) return 5
    return Math.min(15, Math.max(3, Math.round(raw)))
  }

  private normalizeResolution(resolution: string | null | undefined): string {
    const raw = clean(resolution).toUpperCase()
    if (raw === '1080P' || raw === '2K') return '1080P'
    if (raw === '4K') return '4K'
    return '720P'
  }

  private normalizeRatio(ratio: string | null | undefined): string {
    const value = clean(ratio) || '16:9'
    if (value === 'adaptive') return '16:9'
    if (!VALID_RATIOS.has(value)) {
      throw new Error('自建视频 aspect_ratio 不支持该值')
    }
    return value
  }
}
