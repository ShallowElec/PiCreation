import { afterEach, expect, it, vi } from 'vitest'
import { inputPicture, mp4, png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { DiffusionBackend } from './index.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

async function server() {
  const data = [
    { id: 'mixed', task_type: 'TI2I', supported_task_types: ['TI2I', 'TI2V', 'V2V'] },
    { id: 'text', task_type: 'T2V', supported_task_types: ['T2V', 'T2I'] },
    { id: 'edit', task_type: 'I2I' },
    { id: 'animate', task_type: 'I2V' },
    { id: 'other', supported_task_types: ['I2M', 'S2V', 'F2V'] },
    { id: 'chat' },
  ]
  const posts = new Map<string, unknown>()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const { pathname } = new URL(url)
    if (pathname === '/v1/models') return Response.json({ data })
    if (init.method === 'POST') posts.set(pathname, typeof init.body === 'string' ? JSON.parse(init.body) : init.body)
    if (pathname === '/v1/videos/vid_x/content') return new Response(Buffer.from(mp4()), { headers: { 'content-type': 'video/mp4' } })
    if (pathname.startsWith('/v1/videos')) return Response.json({ id: 'vid_x', status: 'completed' })
    return Response.json({ data: [{ b64_json: Buffer.from(png(16, 16)).toString('base64') }] })
  })
  const backend = new DiffusionBackend('sglang', { get: () => undefined })
  await backend.refresh()
  return { backend, posts }
}

it('hides unrelated models and requires conditioning only for image-only inputs', async () => {
  const { backend } = await server()
  const { models } = backend.catalog()
  expect(models.map((m) => m.id).sort()).toEqual(['animate', 'edit', 'mixed', 'text'])
  expect(models.find((m) => m.id === 'edit')?.imageInputs).toMatchObject({ mode: 'source', strength: false, maxImages: 1 })
  const init = { path: await inputPicture(), strength: 1 }
  for (const request of [
    { model: 'edit' },
    { model: 'animate', kind: 'video' as const, duration: 4, fps: 24 },
    { model: 'mixed', init, mask: init.path },
    { model: 'mixed', init, references: [init.path] },
  ]) {
    expect((await backend.check(await requestFor(request), {})).ok).toBe(false)
  }
})

it.each([
  ['mixed', 'TI2I', 'TI2V'],
  ['text', 'T2I', 'T2V'],
])('selects the advertised task for text alone with %s, preserving zero as a seed', async (model, image, video) => {
  const { backend, posts } = await server()
  await runOn(backend, { model, negative: 'fog', seed: 0 })
  expect(posts.get('/v1/images/generations')).toMatchObject({
    task_type: image,
    response_format: 'b64_json',
    negative_prompt: 'fog',
    num_inference_steps: 30,
    guidance_scale: 3,
    seed: 0,
  })
  await runOn(backend, { model, kind: 'video', duration: 5, fps: 16 })
  expect(posts.get('/v1/videos')).toMatchObject({ task_type: video, seconds: 5, fps: 16 })
})

it.each(['edit', 'mixed'])('uploads a single source for an edit with %s', async (model) => {
  const { backend, posts } = await server()
  const path = await inputPicture()
  const input = model === 'edit' ? { init: { path, strength: 1 } } : { task: 'instruct-edit', references: [path] }
  await runOn(backend, { model, ...input })
  const form = posts.get('/v1/images/edits') as FormData
  expect(form.get('task_type')).toBe(model === 'edit' ? 'I2I' : 'TI2I')
  expect(form.get('image')).toBeInstanceOf(File)
  expect(form.get('response_format')).toBe('b64_json')
})

it.each(['animate', 'mixed'])('sends the first frame as a video input with %s', async (model) => {
  const { backend, posts } = await server()
  await runOn(backend, { model, kind: 'video', firstFrame: await inputPicture(), fps: 25, duration: 3 })
  const form = posts.get('/v1/videos') as FormData
  expect(form.get('task_type')).toBe(model === 'animate' ? 'I2V' : 'TI2V')
  expect(form.get('input_reference')).toBeInstanceOf(File)
  expect(form.get('seconds')).toBe('3')
  expect(form.get('fps')).toBe('25')
})
