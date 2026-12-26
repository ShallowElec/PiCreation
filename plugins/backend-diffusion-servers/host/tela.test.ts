import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { CreativeInput } from '@picreation/plugin-api'
import { encodePng, inputPicture, mp4, png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { DiffusionBackend } from './index.ts'

const still = 'still.safetensors'
const ideogram = 'edit.safetensors'
const box = { label: 'object', caption: '小船', bbox: [0.2, 0.45, 0.8, 0.92] } satisfies NonNullable<CreativeInput['regions']>[number]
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
  expect(models.find((m) => m.id === still)?.creative).toBeUndefined()
  expect(mixed?.creative).toEqual({ motion: { mode: 'prompt' } })
  expect(models.find((m) => m.id === ideogram)?.creative).toEqual({
    layout: { modes: ['generate'], style: true, palette: { global: 16, region: 5 } },
    background: { matchFirst: true },
  })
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
  const creation: CreativeInput = { regions: [box], style: { background: 'sea' }, snapback: 'on' }
  await runOn(backend, { model: still, width: 1280, height: 704, prompt: 'dawn', seed: 42, creation })
  expect(posts.get('/v1/images/generations')).toEqual({
    model: still,
    size: '1280x704',
    prompt: 'dawn',
    seed: 42,
    response_format: 'b64_json',
    output_format: 'png',
  })
})

it('sends an ordered Ideogram 4.6 JSON string with literal lettering, yxyx boxes and separate palettes', async () => {
  const { backend, posts } = await server()
  const text = '  海上 "晨光"\nDAY 1  '
  const creation: CreativeInput = {
    style: { background: '晨雾', lighting: '逆光', aesthetics: '朦胧', medium: 'illustration', photo: '水彩', palette: ['#01AB99'] },
    regions: [
      { ...box, text: 'not lettering' },
      { label: 'character', caption: '水手', bbox: [0.9996, 0, 1, 0.0001] },
      { label: 'text', caption: '金色标题', text, bbox: [0, 0.1, 1, 0.2526], palette: ['#FEA701', '#FFFFFF'] },
    ],
  }
  await runOn(backend, { model: ideogram, prompt: '日出', width: 1536, height: 768, seed: 42, creation })
  expect(posts.get('/v1/images/generations')).toEqual({
    model: ideogram,
    size: '1536x768',
    seed: 42,
    response_format: 'b64_json',
    output_format: 'png',
    prompt: JSON.stringify({
      high_level_description: '日出',
      style_description: { aesthetics: '朦胧', lighting: '逆光', medium: 'illustration', art_style: '水彩', color_palette: ['#01AB99'] },
      compositional_deconstruction: {
        background: '晨雾',
        elements: [
          { type: 'obj', bbox: [450, 200, 920, 800], desc: '小船' },
          { type: 'obj', bbox: [0, 999, 1, 1000], desc: '水手' },
          { type: 'text', bbox: [100, 0, 253, 1000], text, desc: '金色标题', color_palette: ['#FEA701', '#FFFFFF'] },
        ],
      },
    }),
  })
})

it('puts the lens before the photographic medium and includes the required composition even without boxes', async () => {
  const { backend, posts } = await server()
  const creation = { style: { photo: '85mm', lighting: 'rim light' } }
  await runOn(backend, { model: ideogram, prompt: 'portrait', creation })
  expect(posts.get('/v1/images/generations')).toMatchObject({
    prompt: JSON.stringify({
      high_level_description: 'portrait',
      style_description: { aesthetics: '', lighting: 'rim light', photo: '85mm', medium: 'photograph' },
      compositional_deconstruction: { background: '', elements: [] },
    }),
  })
})

it('can specify just a background without inventing a style', async () => {
  const { backend, posts } = await server()
  await runOn(backend, { model: ideogram, prompt: '小船', creation: { style: { background: '海面' } } })
  expect(posts.get('/v1/images/generations')).toMatchObject({
    prompt: '{"high_level_description":"小船","compositional_deconstruction":{"background":"海面","elements":[]}}',
  })
})

it('keeps a hand-authored prompt byte-for-byte when there is no active design', async () => {
  const { backend, posts } = await server()
  const prompt = '  {"compositional_deconstruction":{"background":"海面","elements":[]}}\n'
  const creation: CreativeInput = { regions: [], style: { background: ' ', palette: [] }, snapback: 'on' }
  const plugins = { 'picreation.diffusion-servers': { regions: [box], style: { background: '旧背景' } } }
  await runOn(backend, { model: ideogram, prompt, creation, plugins })
  const posted = posts.get('/v1/images/generations')
  expect(posted).toMatchObject({ prompt })
  expect(posted).not.toHaveProperty('snapback')
})

const invalid: [unknown, RegExp][] = [
  [{ regions: 'broken' }, /布局/],
  [{ regions: [{ ...box, label: 'color' }] }, /类型/],
  [{ regions: [{ ...box, label: 'text', text: '  ' }] }, /文字/],
  [{ regions: [{ ...box, caption: '' }] }, /描述/],
  [{ regions: [{ ...box, bbox: [-0.1, 0, 1, 1] }] }, /框/],
  [{ regions: [{ ...box, bbox: [0, 0.6, 1, 0.6] }] }, /框/],
  [{ regions: [{ ...box, bbox: [0.9, 0, 0.1, 1] }] }, /框/],
  [{ regions: [{ ...box, bbox: [0, '0', 1, 1] }] }, /框/],
  [{ regions: [{ ...box, palette: ['#F90'] }] }, /颜色/],
  [{ regions: [{ ...box, palette: Array(6).fill('#FFFFFF') }] }, /5 种/],
  [{ style: { palette: Array(17).fill('#FFFFFF') } }, /16 种/],
  [{ style: { palette: ['#GG1234'] } }, /颜色/],
  [{ style: { lighting: false } }, /样式/],
]
it.each(invalid)('refuses the same malformed design at check and run: %j', async (fields, reason) => {
  const { backend, posts } = await server()
  const request = await requestFor({ model: ideogram, creation: fields as CreativeInput })
  expect(await backend.check(request, {})).toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
  await expect(runOn(backend, request)).rejects.toThrow(reason)
  expect(posts.size).toBe(0)
})

it('checks the 1 MiB HTTP limit on the complete UTF-8 caption rather than just the plain prompt', async () => {
  const { backend, posts } = await server()
  const creation = { style: { background: '海'.repeat(Math.floor(1024 ** 2 / 3)) } }
  const request = await requestFor({ model: ideogram, prompt: '日出', creation })
  expect(await backend.check(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('1 MiB') })
  await expect(runOn(backend, request)).rejects.toThrow('1 MiB')
  expect(posts.size).toBe(0)
})

it('passes an instruction edit to Ideogram as a reference, not a redraw canvas', async () => {
  const { backend, posts } = await server()
  const ref = await picture(272)
  const creation = { regions: [box], style: { background: '海面' } }
  const plugins = { 'picreation.diffusion-servers': { snapback: 'on' } }
  const prompt = '把第一张图的小船涂成红色'
  await runOn(backend, {
    model: ideogram,
    task: 'instruct-edit',
    references: [ref.path],
    width: 272,
    height: 256,
    prompt,
    creation,
    plugins,
  })
  const posted = posts.get('/v1/images/edits')
  expect(posted).toMatchObject({ refs: [ref.url], size: '272x256', prompt })
  expect(posted).not.toHaveProperty('canvas')
  expect(posted).not.toHaveProperty('snapback')
})

it.each([
  { choice: 'on' as const, count: 2, expected: 'on' },
  { choice: 'off' as const, count: 1, expected: 'off' },
  { choice: undefined, count: 2, expected: 'off' },
])('sends snapback $expected for $count references with choice $choice', async ({ choice, count, expected }) => {
  const { backend, posts } = await server()
  const first = await picture(272)
  const refs = count === 2 ? [first, await picture(320)] : [first]
  const references = refs.map((ref) => ref.path)
  const creation = choice ? { snapback: choice, regions: [box] } : undefined
  const request = await requestFor({ model: ideogram, width: 272, height: 256, references, creation, prompt: '换外套' })
  expect(await backend.check(request, {})).toEqual({ ok: true })
  await runOn(backend, request)
  expect(posts.get('/v1/images/edits')).toMatchObject({ refs: refs.map((ref) => ref.url), snapback: expected, prompt: '换外套' })
})

it.each([
  ['jpeg', 'ffd8ffe000040000ffc2000b080100011001011100'],
  ['webp', '524946461600000057454250565038200a0000001000009d012a10010001'],
  ['webp', '524946461600000057454250565038580a000000000000000f0100ff0000'],
  ['webp', '5249464616000000574542505650384c0a0000002f0fc13f000000000000'],
])('recognizes a matching 272×256 reference in a %s header for snapback (%#)', async (format, header) => {
  const { backend, posts } = await server()
  const request = await requestFor({ model: ideogram, width: 272, height: 256, creation: { snapback: 'on' } })
  const file = join(request.dir, `source.${format}`)
  const bytes = Buffer.from(header, 'hex')
  await writeFile(file, bytes)
  request.references = [file]
  expect(await backend.check(request, {})).toEqual({ ok: true })
  await runOn(backend, request)
  expect(posts.get('/v1/images/edits')).toMatchObject({ refs: [`data:image/${format};base64,${bytes.toString('base64')}`], snapback: 'on' })
})

it('rejects an invalid snapback setting before submitting the edit', async () => {
  const { backend } = await server()
  const request = await requestFor({
    model: ideogram,
    references: ['reference.png'],
    creation: { snapback: true } as unknown as CreativeInput,
  })
  expect(await backend.check(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('背景') })
  await expect(runOn(backend, request)).rejects.toThrow('背景')
})

it('requires both dimensions of the real first reference for snapback, but does not probe dry-run stand-ins', async () => {
  const { backend, posts } = await server()
  const request = await requestFor({
    model: ideogram,
    width: 256,
    height: 272,
    references: ['stand-in.png'],
    creation: { snapback: 'on' },
  })
  expect(await backend.check({ ...request, planning: true }, {})).toEqual({ ok: true })
  expect((await backend.check(request, {})).ok).toBe(false)
  request.references = [(await picture(272)).path, await inputPicture(256, 272)]
  expect(await backend.check(request, {})).toMatchObject({ ok: false, reason: expect.stringMatching(/尺寸.*第一张参考图/) })
  await expect(runOn(backend, request)).rejects.toThrow(/尺寸.*第一张参考图/)
  await expect(runOn(backend, { ...request, planning: true })).rejects.toThrow(/尺寸.*第一张参考图/)
  expect(posts.size).toBe(0)
})

it('leaves a redraw canvas in its native format and does not treat it as a snapback reference', async () => {
  const { backend, posts } = await server()
  const source = await picture(256)
  const creation: CreativeInput = { snapback: 'on', regions: [box], style: { background: '海面' } }
  await runOn(backend, { model: ideogram, init: { path: source.path, strength: 0.6 }, creation, prompt: '晨光' })
  const posted = posts.get('/v1/images/edits')
  expect(posted).toMatchObject({ canvas: source.url, denoise: 0.6, prompt: '晨光' })
  expect(posted).not.toHaveProperty('snapback')
})

it('keeps the inpaint canvas and mask separate from ordered Ideogram references', async () => {
  const { backend, posts } = await server()
  const source = await picture(256)
  const mask = await picture(256, encodePng(new Uint8Array(256 * 256 * 4).fill(255), 256, 256))
  const [a, b] = [await picture(288), await picture(320)]
  const init = { path: source.path, strength: 0.7 }
  const creation: CreativeInput = { snapback: 'on', regions: [box], style: { background: '海面' } }
  const request = await requestFor({ model: ideogram, init, mask: mask.path, references: [a.path, b.path], creation, prompt: '补上小船' })
  expect(await backend.check(request, {})).toEqual({ ok: true })
  await runOn(backend, request)
  const posted = posts.get('/v1/images/edits')
  expect(posted).not.toHaveProperty('snapback')
  expect(posted).toMatchObject({
    prompt: '补上小船',
    canvas: source.url,
    denoise: 0.7,
    mask: mask.url,
    refs: [a.url, b.url],
  })
})

it('sends the H3 keyframes outside the reference list and reports the padded frame count', async () => {
  const { backend, posts } = await server()
  const [first, last, ref] = [await picture(256), await picture(288), await picture(320)]
  const creation: CreativeInput = { snapback: 'on', regions: [box] }
  const { made } = await runOn(backend, {
    ...clip,
    firstFrame: first.path,
    lastFrame: last.path,
    references: [ref.path],
    creation,
    prompt: 'sunset',
  })
  const posted = posts.get('/v1/videos')
  expect(posted).toMatchObject({
    model: clip.model,
    seconds: 4,
    first_frame: first.url,
    last_frame: last.url,
    refs: [ref.url],
    prompt: 'sunset',
  })
  expect(posted).not.toHaveProperty('snapback')
  expect(posted).not.toHaveProperty('fps')
  expect(made.outputs[0]).toMatchObject({ kind: 'video', duration: 107 / 24, fps: 24 })
})
