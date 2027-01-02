import { copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GenerateRequest } from '@picreation/plugin-api'
import { createProvider } from '@picreation/provider-kit'
import { fakeProvider, inputPicture, mp4, png, runOn, type FakeProvider, type Routes } from '@picreation/provider-kit/testing'
import manifest from '../manifest.json' with { type: 'json' }
import definition from '../provider.json' with { type: 'json' }
import { hooks } from '../host/index.ts'
import contentPolicy from './fixtures/content-policy.json' with { type: 'json' }
import rejectedKey from './fixtures/rejected-key.json' with { type: 'json' }
import resultFlagged from './fixtures/result-flagged.json' with { type: 'json' }
import resultImage from './fixtures/result-image.json' with { type: 'json' }
import resultMask from './fixtures/result-mask.json' with { type: 'json' }
import resultVideo from './fixtures/result-video.json' with { type: 'json' }
import completed from './fixtures/status-completed.json' with { type: 'json' }
import failed from './fixtures/status-failed.json' with { type: 'json' }
import queued from './fixtures/status-queued.json' with { type: 'json' }
import submit from './fixtures/submit.json' with { type: 'json' }
import uploadInitiate from './fixtures/upload-initiate.json' with { type: 'json' }

const request = 'queue.fal.run/fal-ai/flux/requests/764cabcf-b745-4b3e-ae38-1200304cf45b'
/** The queue's answers for one request that waits a turn, then finishes with `result`. */
const queue = (endpoint: string, result: unknown): Routes => ({
  [`POST queue.fal.run/${endpoint}`]: { json: submit },
  [`GET ${request}/status`]: [{ status: 202, json: queued }, { json: completed }],
  [`GET ${request}`]: { json: result },
  'GET v3.fal.media/files/penguin/Qn9xp1mZ.png': { bytes: png(1024, 768) },
  'GET v3.fal.media/files/zebra/kling.mp4': { bytes: mp4() },
})
const uploads: Routes = {
  'POST rest.fal.ai/storage/upload/initiate': { json: uploadInitiate },
  'PUT storage.fal.media/upload/abc123': { json: {} },
}

let fake: FakeProvider
const fal = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, hooks, fake)
}
afterEach(() => fake?.close())

describe('fal.ai', () => {
  it('keeps Kling prompting advice off the other video models', async () => {
    const { models } = (await fal({})).catalog()
    const sheet = manifest.contributes.modelSheets.find(({ facts }) => facts.some(({ url }) => url.includes('kling-video-v3-pro')))
    expect(models.filter((m) => sheet?.of.some((target) => target.identity === m.identity))).toMatchObject([
      { id: 'fal-ai/kling-video/v3/pro', identity: 'kling-3.0-pro' },
    ])
  })

  it('makes a FLUX picture through the queue, signed with the key, and records its seed and cost', async () => {
    const backend = await fal(queue('fal-ai/flux/dev', resultImage))
    const { made, submitted, phases } = await runOn(backend, { model: 'fal-ai/flux/dev', width: 1024, height: 768, seed: 42 })
    expect(fake.received[0]?.headers.get('authorization')).toBe('Key test-key')
    expect(fake.received[0]?.json).toEqual({
      prompt: 'a lighthouse at dusk',
      image_size: { width: 1024, height: 768 },
      seed: 42,
      num_images: 1,
      output_format: 'png',
    })
    expect(submitted).toEqual([
      {
        operation: 'image',
        job: {
          id: submit.request_id,
          status: submit.status_url,
          response: submit.response_url,
          cancel: submit.cancel_url,
        },
      },
    ])
    expect(phases).toEqual(['提交中', '排队中', '下载结果'])
    expect(made).toMatchObject({
      outputs: [{ kind: 'image', mime: 'image/png', width: 1024, height: 768 }],
      seed: 1234567,
      cost: { amount: 0.01875, currency: 'USD' },
    })
  })

  it('uploads an input picture to fal storage and passes its address to Kontext', async () => {
    const backend = await fal({ ...queue('fal-ai/flux-pro/kontext', resultImage), ...uploads })
    const reference = await inputPicture()
    await runOn(backend, { model: 'fal-ai/flux-pro/kontext', references: [reference], width: 1280, height: 720 })
    const [initiate, put, sent] = fake.received
    expect(initiate?.json).toEqual({ content_type: 'image/png', file_name: 'input.png' })
    expect(initiate?.url.searchParams.get('storage_type')).toBe('fal-cdn-v3')
    expect(put?.headers.get('content-type')).toBe('image/png')
    expect(sent?.json).toMatchObject({ image_url: uploadInitiate.file_url, aspect_ratio: '16:9' })
  })

  it('refuses a second source picture for Kontext before it uploads or submits a paid run', async () => {
    const backend = await fal({})
    expect(backend.catalog().models.find((m) => m.id === 'fal-ai/flux-pro/kontext')?.imageInputs).toEqual({
      mode: 'source',
      maxImages: 1,
      strength: false,
    })
    const references = [await inputPicture(), await inputPicture()]
    await expect(runOn(backend, { model: 'fal-ai/flux-pro/kontext', references })).rejects.toThrow(
      '「FLUX.1 Kontext [pro]」最多接收 1 张图片',
    )
    expect(fake.received).toEqual([])
  })

  it('makes a Kling video from a first and last frame, and collects it after a restart without paying again', async () => {
    const backend = await fal({ ...queue('fal-ai/kling-video/v3/pro/image-to-video', resultVideo), ...uploads })
    const frame = await inputPicture()
    const video = { kind: 'video' as const, model: 'fal-ai/kling-video/v3/pro', width: 1920, height: 1080, duration: 5, fps: 24 }
    const first = await runOn(backend, { ...video, firstFrame: frame, lastFrame: frame })
    const sent = fake.received.find((r) => r.url.pathname.endsWith('image-to-video'))
    expect(sent?.json).toEqual({
      prompt: 'a lighthouse at dusk',
      duration: '5',
      start_image_url: uploadInitiate.file_url,
      end_image_url: uploadInitiate.file_url,
      generate_audio: false,
    })
    expect(first.made).toMatchObject({ outputs: [{ kind: 'video', duration: 5, fps: 24 }], cost: { amount: 0.56, currency: 'USD' } })

    const posts = fake.received.filter((r) => r.method === 'POST').length
    const again = await runOn(backend, { ...video, firstFrame: frame, lastFrame: frame }, { state: first.submitted[0] })
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(posts)
    expect(again.made.outputs[0]).toMatchObject({ kind: 'video', mime: 'video/mp4' })
  })

  // The bodies follow https://fal.ai/models/minimax/h3-max/text-to-video/api and image-to-video/api, read on 2026-12-19.
  const uploaded = uploadInitiate.file_url
  it.each<[string, string, Partial<GenerateRequest>, ('firstFrame' | 'lastFrame')[], Record<string, unknown>, number]>([
    [
      'text',
      'minimax/h3-max/text-to-video',
      { width: 832, height: 480, duration: 5 },
      [],
      { duration: 5, resolution: '480P', aspect_ratio: '16:9' },
      0.25,
    ],
    [
      'a first frame',
      'minimax/h3-max/image-to-video',
      { width: 768, height: 768, duration: 5 },
      ['firstFrame'],
      { duration: 5, resolution: '768P', image_url: uploaded },
      0.4,
    ],
    [
      'a first and last frame',
      'minimax/h3-max/image-to-video',
      { width: 1080, height: 1890, duration: 10 },
      ['firstFrame', 'lastFrame'],
      { duration: 10, resolution: '1080P', image_url: uploaded, end_image_url: uploaded },
      1.6,
    ],
  ])(
    'makes an H3 Max video from %s, naming its resolution in capitals, at the price of its size',
    async (_, endpoint, size, inputs, body, cost) => {
      const backend = await fal({ ...queue(endpoint, resultVideo), ...uploads })
      const frame = await inputPicture()
      const frames = Object.fromEntries(inputs.map((input) => [input, frame]))
      const { made } = await runOn(backend, { kind: 'video', model: 'minimax/h3-max', fps: 24, ...size, ...frames })
      const sent = fake.received.find((r) => r.url.pathname === `/${endpoint}`)
      expect(sent?.json).toEqual({ prompt: 'a lighthouse at dusk', seed: 7, prompt_expansion_mode: 'disabled', ...body })
      expect(made.cost).toEqual({ amount: cost, currency: 'USD' })
    },
  )

  // The bodies follow each endpoint's input schema at https://fal.ai/models/<endpoint>/api, read on 2026-11-26.
  it.each<[string, string, Partial<GenerateRequest>, unknown, 'image' | 'video', Record<string, unknown>, string]>([
    ['remove-background', 'fal-ai/birefnet/v2', {}, resultMask, 'image', { output_format: 'png' }, 'image_url'],
    [
      'segment',
      'fal-ai/sam2/image',
      {
        params: {
          points: [
            { x: 10.4, y: 20, include: true },
            { x: 30, y: 40, include: false },
          ],
        },
      },
      resultMask,
      'image',
      {
        prompts: [
          { x: 10, y: 20, label: 1 },
          { x: 30, y: 40, label: 0 },
        ],
        apply_mask: false,
        output_format: 'png',
      },
      'image_url',
    ],
    [
      'video-interpolate',
      'fal-ai/rife/video',
      { kind: 'video', params: { multiplier: 2 } },
      resultVideo,
      'video',
      { num_frames: 1, use_scene_detection: true },
      'video_url',
    ],
    [
      'video-upscale',
      'fal-ai/seedvr/upscale/video',
      { kind: 'video', params: { factor: 2 } },
      resultVideo,
      'video',
      { upscale_mode: 'factor', upscale_factor: 2, seed: 7, output_format: 'X264 (.mp4)' },
      'video_url',
    ],
    [
      'video-to-audio',
      'fal-ai/mmaudio-v2',
      { kind: 'video', duration: 5 },
      resultVideo,
      'video',
      { prompt: 'a lighthouse at dusk', seed: 7, duration: 5 },
      'video_url',
    ],
    [
      'video-to-audio',
      'fal-ai/mmaudio-v2',
      { kind: 'video', duration: 45, seed: 65543 },
      resultVideo,
      'video',
      { prompt: 'a lighthouse at dusk', seed: 7, duration: 30 },
      'video_url',
    ],
  ])('a %s request becomes the documented request body', async (task, model, request, result, kind, body, input) => {
    const backend = await fal({ ...queue(model, result), ...uploads })
    const file = kind === 'video' ? await inputPicture(1, 1, mp4()) : await inputPicture()
    const { made } = await runOn(backend, { model, task, media: [file], ...request })
    const sent = fake.received.find((r) => r.url.pathname === `/${model}`)
    expect(sent?.json).toEqual({ [input]: uploadInitiate.file_url, ...body })
    expect(made.outputs[0]?.kind).toBe(kind)
  })

  // The body follows https://fal.ai/models/fal-ai/object-removal/mask/api, read on 2026-12-22.
  it('erases what the mask marks, each file in its own field, at the price of the best quality', async () => {
    const model = 'fal-ai/object-removal/mask'
    const backend = await fal({
      ...queue(model, resultImage),
      ...uploads,
      'POST rest.fal.ai/storage/upload/initiate': ({ json }) => ({
        json: { ...uploadInitiate, file_url: `https://v3.fal.media/files/${(json as { file_name: string }).file_name}` },
      }),
    })
    const picture = await inputPicture()
    const mask = join(dirname(picture), 'mask.png')
    await copyFile(picture, mask)
    const { made } = await runOn(backend, { model, task: 'erase', media: [picture, mask] })
    expect(fake.received.find((r) => r.url.pathname === `/${model}`)?.json).toEqual({
      image_url: 'https://v3.fal.media/files/input.png',
      mask_url: 'https://v3.fal.media/files/mask.png',
      model: 'best_quality',
      mask_expansion: 0,
    })
    expect(made).toMatchObject({ outputs: [{ kind: 'image', width: 1024, height: 768 }], cost: { amount: 0.024, currency: 'USD' } })
  })

  it.each([
    ['a content policy error', { [`GET ${request}`]: { status: 422, json: contentPolicy } }],
    ['a picture the safety check blacked out', { [`GET ${request}`]: { json: resultFlagged } }],
  ])('reports %s as a refusal', async (_, routes) => {
    const backend = await fal({ ...queue('fal-ai/flux/schnell', resultImage), ...routes })
    await expect(runOn(backend, { model: 'fal-ai/flux/schnell' })).rejects.toThrow('未通过平台安全审核')
  })

  it('reports a request that failed in the queue, which fal still marks as completed', async () => {
    const backend = await fal({ ...queue('fal-ai/flux/schnell', resultImage), [`GET ${request}/status`]: { json: failed } })
    await expect(runOn(backend, { model: 'fal-ai/flux/schnell' })).rejects.toThrow('平台任务失败：Runner disconnected during the request')
  })

  it('says the key is wrong when fal rejects it', async () => {
    const backend = await fal({ 'POST queue.fal.run/fal-ai/flux/schnell': { status: 401, json: rejectedKey } })
    await expect(runOn(backend, { model: 'fal-ai/flux/schnell' })).rejects.toThrow('API 密钥无效或无权限')
  })

  it('asks the model list of fal, which spends nothing, whether it takes a key, and hears a refusal', async () => {
    const backend = await fal({
      'GET api.fal.ai/v1/models': [
        { json: {} },
        { status: 401, json: { error: { type: 'authorization_error', message: 'Authentication required' } } },
      ],
    })
    await expect(backend.checkKey!({ apiKey: 'good' })).resolves.toBeUndefined()
    await expect(backend.checkKey!({ apiKey: 'bad' })).rejects.toThrow('API 密钥无效或无权限')
  })

  it('does not take the 403 of a locked account as the key refused', async () => {
    const locked = 'User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing.'
    const backend = await fal({ 'GET api.fal.ai/v1/models': { status: 403, json: { detail: locked } } })
    await expect(backend.checkKey!({ apiKey: 'good' })).rejects.toThrow(locked)
  })
})
