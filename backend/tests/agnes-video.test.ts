import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AgnesVideoAdapter, decodeAgnesPollToken } from '../src/services/adapters/agnes-video'

const adapter = new AgnesVideoAdapter()
const config = {
  provider: 'agnes',
  baseUrl: 'https://api.agnes-ai.cn/v1',
  apiKey: 'sk-test',
  model: 'agnes-video-2.5-flash',
}

test('Agnes Flash text-to-video uses /v1/videos with 720P and string seconds', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 1,
    prompt: '雨后的未来城市街道，霓虹灯倒映在地面',
    duration: 5,
    aspectRatio: '16:9',
    resolution: '1080p', // Flash 强制收敛到 720P
  })

  assert.equal(request.url, 'https://api.agnes-ai.cn/v1/videos')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.Authorization, 'Bearer sk-test')
  assert.deepEqual(request.body, {
    model: 'agnes-video-2.5-flash',
    prompt: '雨后的未来城市街道，霓虹灯倒映在地面',
    mode: 'text',
    seconds: '5',
    size: '720P',
    n: 1,
    aspect_ratio: '16:9',
  })
})

test('Agnes keyframe mode maps first/last frame and rejects mixed reference media', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 2,
    prompt: '人物转身走向窗边',
    firstFrameUrl: 'https://example.com/first.png',
    lastFrameUrl: 'https://example.com/last.png',
    duration: 8,
  })

  assert.equal(request.body.mode, 'keyframe')
  assert.equal(request.body.first_frame, 'https://example.com/first.png')
  assert.equal(request.body.last_frame, 'https://example.com/last.png')
  assert.equal(request.body.aspect_ratio, undefined)

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 3,
    prompt: 'mixed',
    firstFrameUrl: 'https://example.com/first.png',
    referenceImageUrls: JSON.stringify(['https://example.com/ref.png']),
  }), /不能与 reference/)
})

test('Agnes Flash reference mode caps images/audios and rejects videos', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 4,
    prompt: '以图片角色风格奔跑',
    referenceImageUrls: JSON.stringify(['https://example.com/a.png', 'https://example.com/b.png']),
    referenceAudioUrls: JSON.stringify(['https://example.com/a.mp3']),
    duration: 12,
    aspectRatio: '9:16',
  })

  assert.equal(request.body.mode, 'reference')
  assert.deepEqual(request.body.images, ['https://example.com/a.png', 'https://example.com/b.png'])
  assert.deepEqual(request.body.audios, ['https://example.com/a.mp3'])
  assert.equal(request.body.seconds, '12')
  assert.equal(request.body.aspect_ratio, '9:16')

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 5,
    prompt: 'has video',
    referenceVideoUrls: JSON.stringify(['https://example.com/ref.mp4']),
  }), /不支持参考视频/)

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 6,
    prompt: 'too many images',
    referenceImageUrls: JSON.stringify([
      'https://example.com/1.png',
      'https://example.com/2.png',
      'https://example.com/3.png',
      'https://example.com/4.png',
      'https://example.com/5.png',
      'https://example.com/6.png',
    ]),
  }), /最多 5 张/)
})

test('Agnes full model allows 1080P and reference videos', () => {
  const fullConfig = { ...config, model: 'agnes-video-2.5' }
  const request = adapter.buildGenerateRequest(fullConfig, {
    id: 7,
    model: 'agnes-video-2.5',
    prompt: '参考视频风格续写',
    referenceVideoUrls: JSON.stringify(['https://example.com/clip.mp4']),
    resolution: '1080p',
    duration: 3, // 收敛到 4
  })

  assert.equal(request.body.model, 'agnes-video-2.5')
  assert.equal(request.body.size, '1080P')
  assert.equal(request.body.seconds, '4')
  assert.deepEqual(request.body.videos, [{ url: 'https://example.com/clip.mp4' }])
})

test('Agnes parses create/poll responses and builds /agnesapi poll URL', () => {
  const created = adapter.parseGenerateResponse({
    id: 'task_1',
    task_id: 'task_1',
    video_id: 'video_abc',
    model: 'agnes-video-2.5-flash',
    status: 'queued',
  })
  assert.equal(created.isAsync, true)
  assert.equal(created.taskId, 'video_abc\u001eagnes-video-2.5-flash')

  const poll = adapter.buildPollRequest(config, created.taskId!)
  assert.equal(poll.method, 'GET')
  assert.equal(
    poll.url,
    'https://api.agnes-ai.cn/agnesapi?video_id=video_abc&model_name=agnes-video-2.5-flash',
  )
  assert.equal(poll.headers.Authorization, 'Bearer sk-test')

  assert.deepEqual(adapter.parsePollResponse({
    status: 'completed',
    progress: 100,
    url: 'https://cdn.example.com/out.mp4',
    seconds: '5',
  }), {
    status: 'completed',
    videoUrl: 'https://cdn.example.com/out.mp4',
    duration: 5,
  })

  assert.deepEqual(adapter.parsePollResponse({
    status: 'failed',
    error: { message: 'safety blocked' },
  }), {
    status: 'failed',
    error: 'safety blocked',
  })

  assert.deepEqual(decodeAgnesPollToken('video_only'), {
    videoId: 'video_only',
    model: 'agnes-video-2.5-flash',
  })
})

test('Agnes accepts data:image media and rejects raw static paths', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const request = adapter.buildGenerateRequest(config, {
    id: 8,
    prompt: 'local normalized',
    firstFrameUrl: dataUrl,
    duration: 5,
  })
  assert.equal(request.body.first_frame, dataUrl)
  assert.equal(request.body.mode, 'keyframe')

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 9,
    prompt: 'raw static',
    firstFrameUrl: 'static/images/a.bin',
  }), /data URL 或可公网访问/)
})
