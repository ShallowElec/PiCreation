import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const python = process.env['PICREATION_SPATIAL_PYTHON']
const model = process.env['PICREATION_DA3_SMALL']
const ffmpeg = process.env['PICREATION_SPATIAL_FFMPEG']
const tests = fileURLToPath(new URL('../python/test', import.meta.url))
const job = (signal: AbortSignal): JobContext => ({ signal, credentials: {}, submitted: () => {}, progress: () => {} })

async function setup(run?: ProcessService['run'], real = false) {
  const dir = await mkdtemp(join(tmpdir(), 'spatial-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const file = real ? model! : join(dir, 'model.safetensors')
  const entry: ModelEntry = {
    id: 'da3',
    path: file,
    format: 'safetensors',
    size: 137248940,
    sha256: '364492e38a3a06d221ac75da7f6621ada3f2361cd24fde11ba79091e9f40efcf',
    copies: [],
    kind: 'other',
    card: { name: 'DA3' },
    modified: 1,
    downloaded: false,
    source: {},
  }
  const entries = [entry]
  const listeners = new Set<() => void>()
  const models = {
    dir,
    list: () => entries,
    onChange(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const downloads = { list: () => [], onProgress: () => () => {}, cancel: () => {}, enqueue: () => Promise.reject(new Error('offline')) }
  let backend!: Backend
  const context: Partial<PluginContext> = {
    backends: {
      register: (b) => {
        backend = b
      },
    },
    models: {
      ...models,
      classify: () => {},
      find: () => [],
      header: async () => null,
      register: async () => {},
      offers: (list) => modelOffers({ models, downloads, dataDir: dir, log: () => {} }, list),
    },
    python: {
      ready: async () => python ?? 'not-installed',
      install: async () => {},
      onChange: () => () => {},
      derive: async () => ({ added: [] }),
    },
    components: { need: async () => ffmpeg ?? 'not-installed', env: async () => ({}), provide: () => {} },
    process: run ? { ...processes, run } : processes,
  }
  activate(context as PluginContext)
  await new Promise<void>((resolve) => {
    const off = backend.onCatalog(() => {
      off()
      resolve()
    })
  })
  const request: GenerateRequest = {
    kind: 'video',
    model: 'da3-small',
    creation: { studio: { kind: 'spatial', path: 'slide', amount: 0.65, seconds: 1 } },
    width: 256,
    height: 160,
    fps: 24,
    duration: 1,
    dir,
    media: [join(dir, 'first.png'), join(dir, 'second.png')],
    prompt: '',
    negative: '',
    tier: '',
    vae: '',
    loras: [],
    sampler: '',
    scheduler: '',
    steps: 1,
    cfg: 0,
    shift: 0,
    seed: null,
  }
  return { request, backend, entry, entries, processes, update: () => listeners.forEach((f) => f()) }
}

it('offers only the licensed DA3 Small revision and refuses a renamed model, wrong hash or truncated import', async () => {
  const { backend, entry, entries, update } = await setup()
  expect(backend.catalog()).toMatchObject({
    ready: true,
    local: true,
    models: [{ processorOnly: true, capabilities: ['studio-video'], creative: { studio: { kind: 'spatial', maxInputs: 12 } } }],
  })
  const offer = () => backend.library!.state().items[0]
  expect(offer()).toMatchObject({ state: 'installed', size: entry.size, licence: { name: 'Apache-2.0', commercial: true } })
  entries[0] = { ...entry, sha256: '0'.repeat(64), architecture: 'da3-small' }
  update()
  expect(backend.catalog()).toMatchObject({ ready: false, noModels: true })
  expect(offer()).toMatchObject({ state: 'available', size: entry.size })
  entries[0] = { ...entry, size: entry.size - 1 }
  update()
  expect(backend.catalog().problem).toContain('e08cab6')
})

it('permits a staged plan but never runs placeholders, unrelated jobs, invalid paths or inconsistent timing', async () => {
  const { backend, request } = await setup()
  const plan = { ...request, planning: true as const }
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  for (const patch of [
    { model: 'da3-large' },
    { task: 'depth' },
    { kind: 'image' as const },
    { references: ['x'] },
    { media: ['one'] },
    { media: Array<string>(13).fill('view') },
    { fps: 30 },
    { duration: 2 },
    { width: 961 },
  ]) {
    expect((await backend.check!({ ...plan, ...patch }, {})).ok).toBe(false)
  }
  for (const amount of [0, NaN, 1.2]) {
    const creation = { studio: { kind: 'spatial' as const, path: 'orbit' as const, amount, seconds: 1 } }
    expect((await backend.check!({ ...plan, creation }, {})).ok).toBe(false)
  }
  expect((await backend.check!(request, {})).reason).toContain('视角图片')
  await expect(backend.generate(plan, job(new AbortController().signal))).rejects.toThrow('视角图片')
})

it('removes partially written video and depth files when a job is cancelled without touching inputs', async () => {
  const controller = new AbortController()
  const { backend, request, entry } = await setup(async ({ args, signal }) => {
    const directory = args[10]!
    await writeFile(join(directory, 'shot.webm'), 'interrupted')
    await writeFile(join(directory, '0.png'), 'interrupted')
    controller.abort(new Error('cancelled'))
    throw signal?.reason
  })
  for (const input of request.media!) await writeFile(input, 'view')
  await writeFile(entry.path, '')
  await truncate(entry.path, entry.size)
  const original = await readdir(request.dir)
  await expect(backend.generate(request, job(controller.signal))).rejects.toThrow('cancelled')
  expect(await readdir(request.dir)).toEqual(original)
})

it('checks calibration, parallax, occlusion and disocclusion on synthetic geometry without any model', () => {
  const executable = python ?? (process.platform === 'win32' ? 'python' : 'python3')
  const run = spawnSync(executable, ['-I', '-B', '-m', 'unittest', 'discover', '-s', tests], { encoding: 'utf8' })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
})

// Opt in with the locked Python, exact official model.safetensors and an FFmpeg with ffprobe beside it. No downloads.
it.skipIf(!python || !model || !ffmpeg)(
  'infers two different views on CPU and renders a moving, silent 24-frame VP9 clip plus full-size depth maps',
  { timeout: 120_000 },
  async ({ signal }) => {
    const { backend, request, processes } = await setup(undefined, true)
    async function fixture(...args: string[]) {
      const result = await processes.run({ name: 'DA3 test', command: python!, args: ['-IB', join(tests, 'scene.py'), ...args], signal })
      expect(result.code, result.tail.join('\n')).toBe(0)
    }
    await fixture(...request.media!)
    expect((await backend.check!({ ...request, width: 240 }, {})).ok).toBe(false)
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const phases: string[] = []
    const result = await backend.generate(
      { ...request, preview: join(request.dir, 'preview.png') },
      { ...job(signal), progress: (p) => phases.push(p.phase ?? '') },
    )
    expect(phases).toContain('重投影运镜 24/24')
    expect(result.outputs).toMatchObject([
      { kind: 'video', width: 256, height: 160, duration: 1, fps: 24, mime: 'video/webm' },
      { kind: 'image', width: 256, height: 160, mime: 'image/png' },
      { kind: 'image', width: 384, height: 240, mime: 'image/png' },
    ])
    const cameras = result.studioData!.cameras!
    expect(cameras).toHaveLength(2)
    expect(cameras[0]!.extrinsics).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0])
    expect(cameras[1]!.intrinsics[2]).toBe(192)
    expect(cameras[1]!.intrinsics[5]).toBe(120)
    expect(Math.abs(cameras[1]!.extrinsics[3]!)).toBeGreaterThan(0.001)
    await fixture(ffmpeg!, ...result.outputs.map((o) => o.file))
  },
)
