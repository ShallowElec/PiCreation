import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { engineService } from '@picreation/kernel/testing'
import type { EnginePlan, PluginContext, ProcessSpec } from '@picreation/plugin-api'
import { mp4, png, runOn } from '@picreation/provider-kit/testing'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { DiffusionBackend } from './index.ts'
import { buildsFor, telaBuildsFor, TELA_VERSION, VERSION } from './release.ts'
import { TELA_CHECKPOINT } from './telaLibrary.ts'
import { executable } from './unpack.ts'

const model = 'flux-2-klein-4b:bf16'
const image = { id: 'flux-2-klein-4b', kind: 'image', name: 'FLUX.2 Klein 4B' }
const entry = { ...image, device: 'cuda:0', pulled_precisions: ['bf16'], precisions: [{ id: 'bf16', available: true }] }
const machine = { platform: 'linux', arch: 'x64', glibc: '2.39' }
const gpu = { name: 'RTX 4090', vendor: 'nvidia' as const, driver: '580.90', index: 0, computeCapability: '8.9', totalBytes: 24e9 }

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A real installation layout, with a supervised process and a server whose calls the test can observe. */
async function open(credentials: Record<string, string> = {}, tela?: { vram: number }) {
  const id = tela ? 'tela' : 'multimodal'
  const choices = (tela ? telaBuildsFor : buildsFor)(machine, [gpu])
  const variant = choices.builds[0]!.variant
  const dataDir = await mkdtemp(join(tmpdir(), `${id}-managed-`))
  const folder = join(dataDir, id, 'engines')
  const cli = executable(join(folder, `${tela ? TELA_VERSION : VERSION}-${variant}`), id)
  await mkdir(dirname(cli), { recursive: true })
  await writeFile(cli, 'test', { mode: 0o755 })
  await writeFile(join(folder, 'active'), `engine:${variant}`)
  const dispose = vi.fn(async () => {})
  let port = 8273
  const supervise = vi.fn((_spec: ProcessSpec) => ({ state: () => 'ready', ready: async () => ({ port: port++ }), dispose }))
  const release = vi.fn()
  const acquire = vi.fn(async () => ({ release }))
  let reclaim: () => Promise<void>
  const context = {
    dataDir,
    engines(this: PluginContext, plan: EnginePlan) {
      return engineService(this)(plan)
    },
    models: { dir: join(dataDir, 'models'), onChange: () => () => {}, list: () => [] },
    components: { need: async () => join(dataDir, 'bin', 'ffmpeg') },
    process: { supervise },
    credentials: { get: (key: string) => credentials[key] },
    downloads: { list: () => [], onProgress: () => () => {} },
    log: vi.fn(),
    gpu: {
      acquire,
      holding: vi.fn(),
      onReclaim(fn: () => Promise<void>) {
        reclaim = fn
        return () => {}
      },
    },
  } as unknown as PluginContext
  const calls: { url: string; key: string | null; body?: unknown }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url,
      key: new Headers(init.headers).get('authorization'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    })
    const path = new URL(url).pathname
    if (tela) {
      const token = supervise.mock.calls.at(-1)?.[0].env?.['TELA_API_KEY']
      const expected = new URL(url).port === '8765' ? 'external' : token
      if (!expected || calls.at(-1)?.key !== `Bearer ${expected}`) return new Response(null, { status: 401 })
      if (path === '/health') return Response.json({ ready: true, vram_total_mb: tela.vram })
      if (path === '/free') return Response.json({ ok: init.method === 'POST' })
      if (path === '/v1/models') {
        const card = { family: 'h3', capabilities: { video: true } }
        return Response.json({
          data: [
            { ...card, id: TELA_CHECKPOINT },
            { ...card, id: 'movie.safetensors' },
          ],
        })
      }
      if (path === '/v1/videos/v_1/content') return new Response(Buffer.from(mp4()))
      if (path.startsWith('/v1/videos')) return Response.json({ id: 'v_1', status: 'completed', frames: 97, seconds: '4' })
      return new Response(null, { status: 404 })
    }
    if (path === '/v1/models') return Response.json({ data: [entry] })
    if (path === '/v1/system') return Response.json({ device: { id: 'cuda:0' } })
    if (path === `/v1/models/${image.id}`)
      return Response.json({ ...image, schema: 'multimodal.model.v1', tasks: ['t2i'], outputs: { formats: ['png'] } })
    if (path === '/v1/images/generations') return Response.json({ image_b64: Buffer.from(png(64, 32)).toString('base64') })
    if (path === '/v1/models/loaded') return Response.json({ data: [{ id: model, device: 'cuda:0' }] })
    if (path === '/v1/models/unload') return Response.json({ unloaded: [model], busy: [] })
    return new Response(null, { status: 404 })
  })
  const backend = new DiffusionBackend(id, context.credentials, { context, choices })
  onTestFinished(async () => {
    await backend.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })
  await backend.refresh()
  return { backend, calls, dispose, supervise, credentials, acquire, release, reclaim: () => reclaim(), models: context.models }
}

it('keeps a managed Tela video on its private server for collection, never resubmits and ignores an incomplete model bundle', async () => {
  const { backend, calls, acquire, release, reclaim } = await open({ multimodalKey: 'other' }, { vram: 16384 })
  const clip = { model: 'movie.safetensors', kind: 'video' as const, fps: 24, duration: 4 }
  expect(backend.catalog()).toMatchObject({ ready: true, local: true, engine: { name: 'Tela', version: TELA_VERSION } })
  const { models } = backend.catalog()
  expect(models.filter((m) => !m.lacking?.length).map((m) => m.id)).toEqual([clip.model])
  expect(models.filter((m) => m.lacking?.length).map((m) => m.creative?.studio?.kind)).toEqual(['videoEdit', 'remake'])
  const remake = models.find((m) => m.creative?.studio?.kind === 'remake')!
  expect(remake.note).toMatch(/欧盟、英国、韩国和美国.*Viggle.*导入文件夹/)
  expect(remake.lacking).toContain('viggle-remake-edit-int4.safetensors')
  const { submitted } = await runOn(backend, clip)
  const state = submitted[0]!
  expect(await backend.query(state, {})).toBe('completed')
  const { made } = await runOn(backend, clip, { state })
  expect(made.outputs[0]?.mime).toBe('video/mp4')
  expect(calls.filter((c) => c.url.endsWith('/videos'))).toHaveLength(1)
  expect(acquire).toHaveBeenCalledTimes(2)
  expect(release).toHaveBeenCalledTimes(2)
  await reclaim()
  expect(calls.at(-1)?.url).toBe('http://127.0.0.1:8273/free')
  expect(await backend.query(state, { telaUrl: 'https://example.org' })).toBe('unknown')
})

it('rejects a Tela server without a usable CUDA device instead of offering downloads on a broken installation', async () => {
  const { backend, dispose } = await open({}, { vram: 0 })
  expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('NVIDIA') })
  expect(backend.library?.state().items.some((i) => i.kind === 'model')).toBe(false)
  expect(dispose).toHaveBeenCalledOnce()
})

it('a Tela key alone selects the default external port and does not start or reclaim from the installed copy', async () => {
  const { backend, calls, supervise, reclaim } = await open({ telaKey: 'external' }, { vram: 16384 })
  await reclaim()
  expect(supervise).not.toHaveBeenCalled()
  expect(backend.catalog().ready).toBe(true)
  expect(backend.catalog().models.some((m) => m.creative?.studio)).toBe(false)
  await expect(
    runOn(
      backend,
      {
        model: 'movie.safetensors',
        kind: 'video',
        creation: { studio: { kind: 'remake', frames: [0] } },
        media: ['private.mp4', 'pin.png'],
      },
      { credentials: { telaKey: 'external' } },
    ),
  ).rejects.toThrow('应用安装')
  expect(calls.map((c) => c.url)).toEqual(['http://127.0.0.1:8765/v1/models'])
  expect(calls[0]?.key).toBe('Bearer external')
  expect(backend.library?.state().items).toEqual([])
})

it('switches the Tela server to a changed model folder without losing local timing history', async () => {
  const { backend, models, calls, dispose } = await open({}, { vram: 16384 })
  const profile = backend.catalog().profile
  Object.assign(models, { dir: join(models.dir, 'another') })
  await backend.refresh()
  expect(dispose).toHaveBeenCalledOnce()
  expect(calls.at(-1)?.url).toBe('http://127.0.0.1:8274/v1/models')
  expect(backend.catalog().profile).toBe(profile)
})

it('runs the installed build on its private port, takes a GPU turn, and releases the resident weights on request', async () => {
  const { backend, calls, acquire, release, reclaim } = await open()
  expect(backend.catalog()).toMatchObject({ ready: true, local: true, engine: { version: VERSION } })
  const { made } = await runOn(backend, { model })
  expect(made.outputs[0]).toMatchObject({ width: 64, height: 32 })
  expect(acquire).toHaveBeenCalledOnce()
  expect(release).toHaveBeenCalledOnce()
  await reclaim()
  expect(calls.at(-1)).toEqual({ url: 'http://127.0.0.1:8273/v1/models/unload', key: null, body: { model } })
})

it('honours an external address without starting the installed copy or passing its key to the managed process', async () => {
  const { backend, credentials, calls, dispose, supervise } = await open({
    multimodalUrl: 'https://example.org',
    multimodalKey: 'external',
  })
  expect(backend.catalog().ready).toBe(true)
  expect(backend.catalog().engine).toBeUndefined()
  expect(supervise).not.toHaveBeenCalled()
  credentials.multimodalUrl = credentials.multimodalKey = ''
  await backend.refresh()
  const profile = backend.catalog().profile
  expect(profile).toBeDefined()
  credentials.multimodalUrl = 'https://example.org'
  await backend.refresh()
  expect(dispose).toHaveBeenCalledOnce()
  credentials.multimodalUrl = ''
  await backend.refresh()
  expect(backend.catalog().profile).toBe(profile)
  expect(calls.some((c) => c.url.includes(':8274/'))).toBe(true)
  expect(calls.filter((c) => !c.url.startsWith('https://example.org/') && c.key)).toEqual([])
})
