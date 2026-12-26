import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { GenerateRequest } from '@picreation/plugin-api'
import { inputPicture, mp4, png, requestFor } from '@picreation/provider-kit/testing'
import { generate, modelOf, problem } from './multimodalMedia.ts'
import { Server, type Json } from './server.ts'

const image = { types: ['png', 'jpg', 'jpeg'], tasks: ['i2i'], required: true, max_items: 2 }
const still = {
  kind: 'image',
  tasks: ['t2i', 'i2i'],
  inputs: { image },
  outputs: { formats: ['png'], stream: false },
  params: { steps: { min: 6, max: 6 }, guidance_scale: { min: 1, max: 1 }, min_generation_area: { default: 2048 ** 2 } },
}
const side = { min: 32, max: 4096, step: 32 }
const video = {
  kind: 'video',
  tasks: ['t2v', 'i2v', 'flf2v', 'a2v'],
  device: 'cuda:1',
  inputs: {
    image: { types: image.types, tasks: ['i2v', 'flf2v'], required_on: ['i2v', 'flf2v'] },
    end_image: { types: ['png'], tasks: ['flf2v'], required_on: ['flf2v'] },
    audio: { types: ['wav'], tasks: ['a2v'], required: true },
  },
  outputs: { formats: ['mp4'], stream: false },
  params: {
    width: side,
    height: side,
    frames: { min: 1, max: 625, step: 8, server: 'num_frames' },
    fps: { min: 1, max: 120 },
    steps: { min: 1, max: 250 },
    guidance: { min: 0.01, max: 100, server: 'guidance_scale' },
    negative: { server: 'negative_prompt' },
  },
}
const clip = { kind: 'video' as const, model: 'ltx-2.5-dev:q4_k', width: 768, height: 448, duration: 2, fps: 24 }
const picture = Buffer.from(png(64, 64)).toString('base64')
const movie = Buffer.from(mp4()).toString('base64')
const stream = (...events: Json[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })

afterEach(() => {
  vi.unstubAllGlobals()
})

async function run(manifest: Json, input: Partial<GenerateRequest> & { model: string }, reply: Response) {
  const posts = new Map<string, unknown>()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'POST' && typeof init.body === 'string') posts.set(new URL(url).pathname, JSON.parse(init.body))
    return reply
  })
  const r = await requestFor(input)
  const job = { signal: new AbortController().signal, credentials: {}, progress: vi.fn(), submitted: vi.fn() }
  const made = await generate(new Server('multimodal', () => undefined), manifest, r, job, r.seed ?? 42)
  return { made, posts, job }
}

it('only offers tasks with usable input roles and the right output format', () => {
  const model = modelOf(video, clip.model, 'LTX')
  expect(model?.capabilities).toEqual(['text-to-video', 'image-to-video', 'last-frame'])
  expect(model?.limits).toMatchObject({ grid: 32, side: 4096, steps: { min: 1, max: 250 } })
  expect(model?.takes).toEqual(expect.arrayContaining(['cfg', 'negative', 'duration']))
  const firstOnly = { ...video, inputs: { image: video.inputs.image } }
  expect(modelOf(firstOnly, clip.model, 'First')?.capabilities).not.toContain('last-frame')
  expect(modelOf({ ...video, tasks: ['a2v'] }, clip.model, 'Audio')).toBeUndefined()
  expect(modelOf({ ...still, outputs: { formats: ['webp'] } }, 'other', 'Other')).toBeUndefined()
})

it('omits a fixed schedule, keeps seed zero and avoids rendering a small picture at the server’s larger default area', async () => {
  const model = 'minimax-h3-image:q8_0'
  const choice = modelOf(still, model, 'MiniMax')
  expect(choice?.takes).not.toContain('steps')
  expect(choice?.takes).not.toContain('cfg')
  expect(choice?.imageInputs).toMatchObject({ maxImages: 2, mode: 'references', strength: false })
  const { posts, made } = await run(still, { model, seed: 0, width: 128, height: 128 }, Response.json({ image_b64: picture }))
  expect(posts.get('/v1/images/generations')).toEqual({
    model,
    prompt: 'a lighthouse at dusk',
    seed: 0,
    size: '128x128',
    min_generation_area: 16384,
    response_format: 'b64_json',
    stream: true,
    embed_settings: false,
  })
  expect(made.outputs[0]).toMatchObject({ width: 64, height: 64, mime: 'image/png' })
  expect(made.seed).toBe(0)
})

it('sends the source before the ordered references as bare image bytes, without embedding settings', async () => {
  const init = { path: await inputPicture(), strength: 0.3 }
  const ref = await inputPicture(80, 64)
  const model = 'qwen-image-2.1:bf16'
  const qwen = { ...still, params: { steps: { min: 1, max: 100 }, guidance_scale: { min: 0.01, max: 100 }, negative_prompt: {} } }
  const { posts, made } = await run(
    qwen,
    { model, init, references: [ref], negative: 'fog' },
    stream({ type: 'image_edit.completed', b64_json: picture }),
  )
  expect(posts.get('/v1/images/edits')).toMatchObject({
    model,
    image: [picture, await readFile(ref, 'base64')],
    embed_settings: false,
    steps: 30,
    guidance_scale: 3,
    negative_prompt: 'fog',
  })
  expect(await readFile(made.outputs[0]!.file, 'base64')).toBe(picture)
})

it('streams first/last frame guidance and reports the effective clip length without creating a remote job', async () => {
  const firstFrame = await inputPicture()
  const lastFrame = await inputPicture(80, 64)
  const reply = stream(
    { type: 'video_generation.progress', step: 4, steps: 16 },
    { type: 'video_generation.completed', b64_json: movie, effective: { width: 640, height: 384, frames: 41, fps: 20, seed: 123 } },
  )
  const { posts, made, job } = await run(video, { ...clip, firstFrame, lastFrame, negative: 'flicker' }, reply)
  expect(posts.get('/v1/videos')).toMatchObject({
    model: clip.model,
    device: 'cuda:1',
    task: 'flf2v',
    image: picture,
    end_image: await readFile(lastFrame, 'base64'),
    num_frames: 49,
    fps: 24,
    steps: 30,
    guidance_scale: 3,
    negative_prompt: 'flicker',
    stream: true,
  })
  expect(job.progress).toHaveBeenCalledWith(expect.objectContaining({ fraction: 0.25 }))
  expect(job.submitted).not.toHaveBeenCalled()
  expect(made.seed).toBe(123)
  expect(made.outputs[0]).toMatchObject({ kind: 'video', width: 640, height: 384, duration: 41 / 20, fps: 20 })
  expect(await readFile(made.outputs[0]!.file, 'base64')).toBe(movie)
})

it('uses the advertised frame grid and does not send controls absent from the manifest', async () => {
  const manifest = { ...video, params: { frames: { min: 1, max: 625, step: 4 } } }
  const input = { ...clip, model: 'compact:q8_0', duration: 1, fps: 28, negative: 'fog' }
  const { posts, made } = await run(manifest, input, Response.json({ video_b64: movie }))
  const body = posts.get('/v1/videos')
  expect(body).toMatchObject({ task: 't2v', num_frames: 29, fps: 28 })
  expect(body).not.toHaveProperty('steps')
  expect(body).not.toHaveProperty('guidance_scale')
  expect(body).not.toHaveProperty('negative_prompt')
  expect(made.note).toContain('反向提示词')
  expect(made.outputs[0]).toMatchObject({ duration: 29 / 28 })
})

it.each([
  { cfg: 0 },
  { height: 720 },
  { duration: 30 },
  { fps: 12.5 },
  { width: 2048, height: 2048 },
  { firstFrame: 'file.webp' },
  { firstFrame: 'first.jpeg', lastFrame: 'last.jpg' },
  { prompt: '雪'.repeat(14_000) },
])('refuses unsupported video settings before posting (#%#)', async (input) => {
  expect(problem(video, await requestFor({ ...clip, ...input }))).toBeTruthy()
})

it('accepts JPEG and PNG according to each input role', async () => {
  expect(problem(video, await requestFor({ ...clip, firstFrame: 'start.JPEG', lastFrame: 'end.png' }))).toBeUndefined()
})

it.each(['png', 'jpg'])('refuses a compressed %s over the decoded pixel limit before uploading it', async (format) => {
  const firstFrame = join((await requestFor(clip)).dir, `large.${format}`)
  // A 9000 × 8000 PNG header or a progressive JPEG with an APP segment before the frame header.
  const bytes = Buffer.from(png(1, 1))
  bytes.writeUInt32BE(9000, 16)
  bytes.writeUInt32BE(8000, 20)
  const jpeg = Buffer.from('ffd8ffe000040000ffc2000b081f40232801011100', 'hex')
  await writeFile(firstFrame, format === 'png' ? bytes : jpeg)
  await expect(run(video, { ...clip, firstFrame }, Response.json({ video_b64: movie }))).rejects.toThrow('6400 万像素')
})

it('classifies a streamed memory error without retaining the server’s echoed input or private details', async () => {
  const message = `CUDA out of memory; image=${picture}; confidential request`
  const reply = stream({ type: 'error', error: { message } })
  const error: unknown = await run(video, { ...clip, firstFrame: await inputPicture() }, reply).catch((e: unknown) => e)
  expect(error).toMatchObject({ code: 'out_of_memory', message: expect.stringContaining('显存') })
  expect(error).not.toHaveProperty('said')
  expect(String(error)).not.toContain(picture)
  expect(String(error)).not.toContain('confidential')
})

it.each([
  stream({ type: 'video_generation.progress', step: 10, steps: 10, b64_json: movie }),
  stream({ type: 'image_edit.completed', b64_json: movie }),
  stream({ type: 'error', error: { message: 'a lighthouse at dusk' } }),
  Response.json({ video_b64: picture }),
])('rejects incomplete, failed or wrong-media replies without exposing the prompt (#%#)', async (reply) => {
  await expect(run(video, clip, reply)).rejects.toThrow(/^(?!.*lighthouse).*(结果|生成失败|MP4)/)
})
