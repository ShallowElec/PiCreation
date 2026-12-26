import { afterEach, expect, it, vi } from 'vitest'
import { encodePng, inputPicture, mp4, png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { DiffusionBackend } from './index.ts'

const still = 'still.safetensors'
const ideogram = 'edit.safetensors'
const clip = { model: 'mixed.safetensors', kind: 'video' as const, fps: 24, duration: 4 }
const image = { image: true, video: false, audio: false }
const data = [
  { id: still, family: 'h3', upscaler: false, capabilities: image, default_fps: 0 },
  { id: ideogram, family: 'ideogram4', upscaler: false, capabilities: image, default_fps: 0 },
  { id: clip.model, family: 'h3', upscaler: false, capabilities: { image: true, video: true, audio: true }, default_fps: 24 },
  { id: 'up.safetensors', family: 'seedvr2', upscaler: true, capabilities: image },
  { id: 'active.safetensors', family: '', source: 'active', capabilities: image },
  { id: 'unknown.safetensors', family: 'h3', capabilities: { image: 'false' } },
]

afterEach(() => {
  vi.unstubAllGlobals()
})

async function server() {
  const posts = new Map<string, unknown>()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/v1/models') return Response.json({ object: 'list', data })
    if (init.method === 'POST' && typeof init.body === 'string') posts.set(pathname, JSON.parse(init.body))
    if (pathname === '/v1/videos/vid_x/content') return new Response(Buffer.from(mp4()), { headers: { 'content-type': 'video/mp4' } })
    if (pathname.startsWith('/v1/videos')) return Response.json({ id: 'vid_x', status: 'completed', frames: 107, seconds: '4' })
    return Response.json({ data: [{ b64_json: Buffer.from(png(32, 32)).toString('base64') }] })
  })
  const backend = new DiffusionBackend('tela', { get: () => undefined })
  await backend.refresh()
  return { backend, posts }
}

async function picture(width: number, bytes = png(width, 256)) {
  return { path: await inputPicture(width, 256, bytes), url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }
}

it('offers only probed generators, including both outputs on a video-capable H3', async () => {
  const { backend } = await server()
  const { models } = backend.catalog()
  expect(models.map((m) => m.id).sort()).toEqual([ideogram, clip.model, still])
  const mixed = models.find((m) => m.id === clip.model)
  expect(mixed?.capabilities).toEqual(expect.arrayContaining(['text-to-image', 'text-to-video', 'image-to-video', 'last-frame']))
  expect(mixed?.limits).toMatchObject({ grid: 32, fps: [24] })
  expect(mixed?.takes).toContain('duration')
  expect(models.find((m) => m.id === still)?.capabilities).not.toContain('text-to-video')
})

it.each([
  { ...clip, model: still },
  { ...clip, fps: 30 },
  { ...clip, duration: 121 },
  { ...clip, height: 720 },
  { model: ideogram, width: 240 },
  { model: ideogram, width: 2048, height: 256 },
  { model: still, init: { path: 'source.png', strength: 0 } },
  { model: still, prompt: '@/local/prompt.txt' },
])('rejects settings Tela cannot render: %j', async (input) => {
  const { backend } = await server()
  expect((await backend.check(await requestFor(input), {})).ok).toBe(false)
})

it('keeps the checkpoint schedule instead of overriding it with recipe sampling defaults', async () => {
  const { backend, posts } = await server()
  await runOn(backend, { model: still, width: 1280, height: 704, prompt: 'dawn', seed: 42 })
  expect(posts.get('/v1/images/generations')).toEqual({
    model: still,
    size: '1280x704',
    prompt: 'dawn',
    seed: 42,
    response_format: 'b64_json',
    output_format: 'png',
  })
})

it('passes an instruction edit to Ideogram as a reference, not a redraw canvas', async () => {
  const { backend, posts } = await server()
  const ref = await picture(272)
  await runOn(backend, { model: ideogram, task: 'instruct-edit', references: [ref.path], width: 272, height: 256 })
  const posted = posts.get('/v1/images/edits')
  expect(posted).toMatchObject({ refs: [ref.url], size: '272x256' })
  expect(posted).not.toHaveProperty('canvas')
})

it('keeps the inpaint canvas and mask separate from ordered Ideogram references', async () => {
  const { backend, posts } = await server()
  const source = await picture(256)
  const mask = await picture(256, encodePng(new Uint8Array(256 * 256 * 4).fill(255), 256, 256))
  const [a, b] = [await picture(288), await picture(320)]
  const init = { path: source.path, strength: 0.7 }
  await runOn(backend, { model: ideogram, init, mask: mask.path, references: [a.path, b.path] })
  expect(posts.get('/v1/images/edits')).toMatchObject({
    canvas: source.url,
    denoise: 0.7,
    mask: mask.url,
    refs: [a.url, b.url],
    snapback: 'off',
  })
})

it('sends the H3 keyframes outside the reference list and reports the padded frame count', async () => {
  const { backend, posts } = await server()
  const [first, last, ref] = [await picture(256), await picture(288), await picture(320)]
  const { made } = await runOn(backend, { ...clip, firstFrame: first.path, lastFrame: last.path, references: [ref.path] })
  const posted = posts.get('/v1/videos')
  expect(posted).toMatchObject({ model: clip.model, seconds: 4, first_frame: first.url, last_frame: last.url, refs: [ref.url] })
  expect(posted).not.toHaveProperty('fps')
  expect(made.outputs[0]).toMatchObject({ kind: 'video', duration: 107 / 24, fps: 24 })
})
