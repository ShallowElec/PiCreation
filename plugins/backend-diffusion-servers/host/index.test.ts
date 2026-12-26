import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import type { Credentials, JobState, Progress } from '@picreation/plugin-api'
import { mp4, png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { DiffusionBackend } from './index.ts'

const model = 'clip.safetensors'
const card = { id: model, family: 'h3', capabilities: { image: true, video: true }, default_fps: 24 }
const clip = { model, kind: 'video' as const, duration: 4, fps: 24 }
const models = () => Response.json({ data: [card] })
const connect = async (credentials: Credentials = {}) => {
  const backend = new DiffusionBackend('tela', { get: (key) => credentials[key] })
  await backend.refresh()
  return backend
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('keeps both engines on their own gateway prefix and bearer key, including video downloads and resumed jobs', async () => {
  const calls: string[] = []
  const server = createServer((req, res) => {
    const path = req.url ?? ''
    const engine = path.split('/')[1]
    req.resume()
    calls.push(`${req.method} ${path}`)
    if (req.headers.authorization !== `Bearer ${engine}-test`) return void res.writeHead(401).end()
    if (path === '/sg/v1/models') return void res.end(JSON.stringify({ data: [{ id: 'paint', task_type: 'T2I' }] }))
    if (path === '/sg/v1/images/generations')
      return void res.end(JSON.stringify({ data: [{ b64_json: Buffer.from(png(96, 64)).toString('base64') }] }))
    if (path === '/t/v1/models') return void res.end(JSON.stringify({ data: [card] }))
    if (path === '/t/v1/videos') return void res.writeHead(202).end(JSON.stringify({ id: 'vid_A', status: 'queued' }))
    if (path === '/t/v1/videos/vid_A') return void res.end(JSON.stringify({ status: 'completed', size: '1280x704', frames: 107 }))
    if (path === '/t/v1/videos/vid_A/content') return void res.end(mp4())
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a loopback port')
    const url = `http://127.0.0.1:${address.port}`
    const credentials: Credentials = { telaUrl: `${url}/t/v1/`, telaKey: 't-test', sglangUrl: `${url}/sg/`, sglangKey: 'sg-test' }
    const sg = new DiffusionBackend('sglang', { get: (key) => credentials[key] })
    await sg.refresh()
    expect(sg.catalog().local).toBe(true)
    const image = await runOn(sg, { model: 'paint' }, { credentials })
    expect(image.made.outputs[0]).toMatchObject({ width: 96, height: 64, mime: 'image/png' })
    const backend = await connect(credentials)
    const { made, submitted, phases } = await runOn(
      backend,
      { ...clip, seed: 0 },
      {
        credentials,
        kept: async () => {
          calls.push('kept')
        },
      },
    )
    expect(made.seed).toBeGreaterThan(0)
    expect(phases).toEqual(['排队中', '取回结果'])
    expect(made.outputs[0]).toMatchObject({ width: 1280, height: 704, fps: 24, duration: 107 / 24 })
    const state = submitted[0]!
    expect(JSON.stringify(state)).not.toMatch(/-test|127\.0\.0\.1|lighthouse/)
    const restarted = new DiffusionBackend('tela', { get: (key) => credentials[key] })
    expect(await restarted.query(state, credentials)).toBe('completed')
    const resumed = await runOn(restarted, clip, { state, credentials })
    expect(resumed.made.seed).toBe(made.seed)
    expect(await readFile(resumed.made.outputs[0]!.file)).toEqual(Buffer.from(mp4()))
    await expect(runOn(restarted, clip, { state, credentials: { ...credentials, telaUrl: `${url}/other` } })).rejects.toThrow('原视频任务')
    expect(calls.slice(3)).toEqual([
      'POST /t/v1/videos',
      'kept',
      'GET /t/v1/videos/vid_A',
      'GET /t/v1/videos/vid_A/content',
      'GET /t/v1/videos/vid_A',
      'GET /t/v1/videos/vid_A',
      'GET /t/v1/videos/vid_A/content',
    ])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

it('keeps local timings on the discovered loopback server, not a new address serving the same model', async () => {
  vi.stubGlobal('fetch', () => Promise.resolve(models()))
  const credentials = { telaUrl: '' }
  const backend = await connect(credentials)
  const first = backend.catalog()
  expect(first.local).toBe(true)
  credentials.telaUrl = 'http://[::1]:8766/private-gateway'
  await backend.refresh()
  expect(backend.catalog().local).toBe(true)
  expect(backend.catalog().profile).not.toBe(first.profile)
  expect(backend.catalog().profile).not.toContain('private-gateway')
  for (const host of ['127.0.0.1.example.com', 'localhost.example.com', '192.168.1.4']) {
    credentials.telaUrl = `https://${host}`
    await backend.refresh()
    expect(backend.catalog().local).toBeUndefined()
    expect(backend.catalog().profile).toBeUndefined()
  }
})

it('does not let an old discovery overwrite a newer connection or retain models after authentication fails', async () => {
  const old = Promise.withResolvers<Response>()
  let url = 'https://old.example'
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(models())
      .mockResolvedValueOnce(new Response(null, { status: 401 })),
  )
  const backend = new DiffusionBackend('tela', { get: (key) => (key === 'telaUrl' ? url : undefined) })
  const first = backend.refresh()
  url = 'https://new.example'
  await backend.refresh()
  old.resolve(Response.json({ data: [] }))
  await first
  expect(backend.catalog().models.map((m) => m.id)).toEqual([model])
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ ready: false, models: [], problem: expect.stringContaining('密钥') })
})

it.each(['Error', 'Unwatched'])('only leaves a running video alone on an Unwatched signal: %s', async (name) => {
  const controller = new AbortController()
  const reason = Object.assign(new Error('stopped'), { name })
  const deleted: string[] = []
  let reported: Progress | undefined
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return models()
    if (init.method === 'DELETE') {
      deleted.push(new URL(url).pathname)
      return new Response(null, { status: 204 })
    }
    return Response.json({ id: 'vid_A', status: init.method === 'POST' ? 'queued' : 'in_progress', progress: 38 })
  })
  const backend = await connect()
  await expect(
    backend.generate(await requestFor(clip), {
      signal: controller.signal,
      credentials: {},
      submitted: () => {},
      progress(p) {
        if (p.phase === '生成中') {
          reported = p
          controller.abort(reason)
        }
      },
    }),
  ).rejects.toBe(reason)
  expect(reported?.fraction).toBe(0.38)
  expect(deleted).toEqual(name === 'Unwatched' ? [] : ['/v1/videos/vid_A'])
})

it.each(['Error', 'Unwatched'])('uses the returned job id when the signal arrives before the server replies: %s', async (name) => {
  const controller = new AbortController()
  const reason = Object.assign(new Error('cancelled'), { name })
  const submitted: JobState[] = []
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(models())
    .mockImplementationOnce(async () => {
      controller.abort(reason)
      return Response.json({ id: 'vid_B', status: 'queued' })
    })
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const backend = await connect()
  await expect(runOn(backend, clip, { signal: controller.signal, submitted })).rejects.toBe(reason)
  expect(submitted).toEqual([expect.objectContaining({ id: 'vid_B' })])
  const afterSubmit = fetch.mock.calls.slice(2).map(([url, init]) => `${init.method} ${new URL(url).pathname}`)
  expect(afterSubmit).toEqual(name === 'Unwatched' ? [] : ['DELETE /v1/videos/vid_B'])
})

it('keeps a failed video separate from a missing one and never posts a replacement', async () => {
  const submitted: JobState[] = []
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(models())
    .mockResolvedValueOnce(Response.json({ id: 'vid_A', status: 'queued' }))
    .mockResolvedValueOnce(Response.json({ status: 'failed', error: { message: 'CUDA out of memory' }, prompt: 'private' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
  vi.stubGlobal('fetch', fetch)
  const backend = await connect()
  await expect(runOn(backend, clip, { submitted })).rejects.toMatchObject({ code: 'out_of_memory', said: 'CUDA out of memory' })
  const state = submitted[0]!
  expect(await backend.query(state, {})).toBe('unknown')
  await expect(runOn(backend, clip, { state })).rejects.toMatchObject({ status: 404, message: expect.stringContaining('任务') })
  expect(fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
})

it('does not return echoed user content in service errors or save non-image data as a picture', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(models())
    .mockResolvedValueOnce(Response.json({ error: { message: 'failed on private prompt' } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ data: [{ b64_json: 'bm90IGFuIGltYWdl' }] }))
  vi.stubGlobal('fetch', fetch)
  const backend = await connect()
  await expect(runOn(backend, { model, prompt: 'private prompt' })).rejects.not.toHaveProperty('said')
  await expect(runOn(backend, { model })).rejects.toThrow('PNG')
})
