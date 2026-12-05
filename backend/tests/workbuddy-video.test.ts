import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkbuddyVideoAdapter, normalizeWorkbuddyModel } from '../src/services/adapters/workbuddy-video'

const adapter = new WorkbuddyVideoAdapter()
const config = {
  provider: 'workbuddy',
  baseUrl: 'http://192.168.31.160:8317/v1',
  apiKey: 'sk-cpa-test',
  model: 'kling-video-v3',
}

test('normalizeWorkbuddyModel strips wb/ prefixes', () => {
  assert.equal(normalizeWorkbuddyModel('wb/kling-video-v3'), 'kling-video-v3')
  assert.equal(normalizeWorkbuddyModel('workbuddy:minimax-video-h3'), 'minimax-video-h3')
  assert.equal(normalizeWorkbuddyModel('kling-video-v3'), 'kling-video-v3')
})

test('kling text-to-video posts /v1/videos with resolution and aspect_ratio', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 1,
    prompt: '三国貂蝉在跳舞',
    duration: 5,
    aspectRatio: '16:9',
    resolution: '720p',
  })

  assert.equal(request.url, 'http://192.168.31.160:8317/v1/videos')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.Authorization, 'Bearer sk-cpa-test')
  assert.deepEqual(request.body, {
    model: 'kling-video-v3',
    prompt: '三国貂蝉在跳舞',
    seconds: 5,
    resolution: '720P',
    aspect_ratio: '16:9',
  })
})

test('kling image-to-video omits aspect_ratio and rejects reference materials', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 2,
    prompt: '人物转身',
    firstFrameUrl: 'https://example.com/first.png',
    lastFrameUrl: 'https://example.com/last.png',
    duration: 8,
    resolution: '1080p',
  })

  assert.equal(request.body.image, 'https://example.com/first.png')
  assert.equal(request.body.last_image, 'https://example.com/last.png')
  assert.equal(request.body.aspect_ratio, undefined)
  assert.equal(request.body.resolution, '1080P')
  assert.equal(request.body.seconds, 8)

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 3,
    prompt: 'has refs',
    referenceImageUrls: JSON.stringify(['https://example.com/ref.png']),
  }), /不支持参考/)
})

test('minimax-video-h3 maps resolution and enforces frame/reference exclusivity', () => {
  const mmConfig = { ...config, model: 'wb/minimax-video-h3' }
  const request = adapter.buildGenerateRequest(mmConfig, {
    id: 4,
    prompt: '城市夜景延时',
    duration: 6,
    aspectRatio: '21:9',
    resolution: '1080p',
    referenceImageUrls: JSON.stringify(['https://example.com/a.png']),
  })

  assert.equal(request.body.model, 'minimax-video-h3')
  assert.equal(request.body.resolution, '2K')
  assert.equal(request.body.seconds, 6)
  assert.deepEqual(request.body.reference_images, ['https://example.com/a.png'])
  assert.equal(request.body.aspect_ratio, '21:9')

  assert.throws(() => adapter.buildGenerateRequest(mmConfig, {
    id: 5,
    prompt: 'mixed',
    firstFrameUrl: 'https://example.com/first.png',
    referenceImageUrls: JSON.stringify(['https://example.com/ref.png']),
  }), /互斥/)
})

test('WorkBuddy accepts data:image reference URLs from local static normalization', () => {
  const mmConfig = { ...config, model: 'minimax-video-h3' }
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const request = adapter.buildGenerateRequest(mmConfig, {
    id: 6,
    prompt: '以参考图角色奔跑',
    referenceImageUrls: JSON.stringify([dataUrl]),
    duration: 5,
    resolution: '720p',
  })
  assert.deepEqual(request.body.reference_images, [dataUrl])
  assert.equal(request.body.image, undefined)

  assert.throws(() => adapter.buildGenerateRequest(mmConfig, {
    id: 7,
    prompt: 'local path',
    referenceImageUrls: JSON.stringify(['static/images/a.bin']),
  }), /data URL 或可公网访问/)
})

test('WorkBuddy parses create/poll and absolutizes relative content URL', () => {
  const created = adapter.parseGenerateResponse({
    id: 'vid_abc',
    object: 'video',
    status: 'queued',
    model: 'kling-video-v3',
  }, config)
  assert.equal(created.isAsync, true)
  assert.equal(created.taskId, 'vid_abc')

  const pollReq = adapter.buildPollRequest(config, 'vid_abc')
  assert.equal(pollReq.url, 'http://192.168.31.160:8317/v1/videos/vid_abc')
  assert.equal(pollReq.method, 'GET')

  const done = adapter.parsePollResponse({
    id: 'vid_abc',
    status: 'completed',
    seconds: '5',
    url: '/v1/videos/vid_abc/content?i=0&t=signed',
  }, config)
  assert.equal(done.status, 'completed')
  assert.equal(done.videoUrl, 'http://192.168.31.160:8317/v1/videos/vid_abc/content?i=0&t=signed')
  assert.equal(done.duration, 5)

  const failed = adapter.parsePollResponse({
    id: 'vid_x',
    status: 'failed',
    error: { code: 'upstream_error', message: '上游超时' },
  }, config)
  assert.equal(failed.status, 'failed')
  assert.match(String(failed.error), /upstream_error/)
})
