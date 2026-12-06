import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SelfhostVideoAdapter } from '../src/services/adapters/selfhost-video'

const adapter = new SelfhostVideoAdapter()
const config = {
  provider: 'selfhost',
  baseUrl: 'http://127.0.0.1:8787/v1',
  apiKey: 'sk-research',
  model: 'wan2.2-i2v-a14b',
}

test('selfhost posts /v1/videos with prompt image and aspect_ratio', () => {
  const request = adapter.buildGenerateRequest(config, {
    id: 1,
    prompt: '角色转身看向窗外',
    firstFrameUrl: 'https://example.com/first.png',
    duration: 5,
    aspectRatio: '9:16',
    resolution: '720p',
  })

  assert.equal(request.url, 'http://127.0.0.1:8787/v1/videos')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.Authorization, 'Bearer sk-research')
  assert.equal(request.body.model, 'wan2.2-i2v-a14b')
  assert.equal(request.body.prompt, '角色转身看向窗外')
  assert.equal(request.body.image, 'https://example.com/first.png')
  assert.equal(request.body.aspect_ratio, '9:16')
  assert.equal(request.body.resolution, '720P')
  assert.equal(request.body.seconds, 5)
})

test('selfhost accepts data URL media and rejects local relative paths', () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo='
  const request = adapter.buildGenerateRequest(config, {
    id: 2,
    prompt: 'pad ref',
    referenceImageUrls: JSON.stringify([dataUrl]),
    duration: 5,
  })
  assert.deepEqual(request.body.reference_images, [dataUrl])

  assert.throws(() => adapter.buildGenerateRequest(config, {
    id: 3,
    prompt: 'bad',
    firstFrameUrl: 'static/images/a.bin',
  }), /data URL 或可公网访问/)
})

test('selfhost parses create/poll and absolutizes relative content URL', () => {
  const created = adapter.parseGenerateResponse({
    id: 'vid_abc',
    status: 'queued',
    model: 'wan2.2-i2v-a14b',
  }, config)
  assert.equal(created.isAsync, true)
  assert.equal(created.taskId, 'vid_abc')

  const pollReq = adapter.buildPollRequest(config, 'vid_abc')
  assert.equal(pollReq.url, 'http://127.0.0.1:8787/v1/videos/vid_abc')

  const done = adapter.parsePollResponse({
    id: 'vid_abc',
    status: 'completed',
    seconds: '5',
    url: '/v1/videos/vid_abc/content?t=signed',
  }, config)
  assert.equal(done.status, 'completed')
  assert.equal(done.videoUrl, 'http://127.0.0.1:8787/v1/videos/vid_abc/content?t=signed')
  assert.equal(done.duration, 5)

  const failed = adapter.parsePollResponse({
    id: 'vid_x',
    status: 'failed',
    error: { code: 'engine_error', message: 'OOM' },
  }, config)
  assert.equal(failed.status, 'failed')
  assert.match(String(failed.error), /engine_error|OOM/)
})
