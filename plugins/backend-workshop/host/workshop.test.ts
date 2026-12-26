import { createHash } from 'node:crypto'
import { copyFile, link, mkdir, mkdtemp, open, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { localGpu, localProcesses, modelOffers } from '@picreation/kernel/testing'
import type {
  Backend,
  DownloadInfo,
  DownloadRequest,
  GenerateRequest,
  GpuDevice,
  JobContext,
  ModelEntry,
  PluginContext,
  RunSpec,
  StudioSpec,
} from '@picreation/plugin-api'
import { expect, it, onTestFinished, vi } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import { activate } from './index.ts'
import { ink } from './ink.ts'
import { keyer } from './keyer.ts'
import { model3d } from './model3d.ts'
import { scene3d } from './scene3d.ts'
import { workshop, type Part, type Tool } from './workshop.ts'

vi.mock('node:os', async (original) => ({ ...(await original<object>()), totalmem: vi.fn(() => 32 * 2 ** 30) }))

const card: GpuDevice = { name: 'RTX', vendor: 'nvidia', index: 0, driver: '580.95', computeCapability: '8.6', totalBytes: 8 * 2 ** 30 }
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAACAAQAAAADMzoqnAAAAKklEQVR4nO3KMQEAAAjDMMC/Z3DADKRv01t/Ez4AAAAAAAAAAAAAAEDoAMBpAf8WsCV5AAAAAElFTkSuQmCC',
  'base64',
)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const part = (key: string, file: string, data = false): Part => ({
  key,
  file,
  data,
  urls: [`https://example.org/${file}`],
  size: key.length,
  sha256: sha(key),
})
const kit: Tool = {
  ...ink,
  hardware: 'either',
  vram: 4,
  ram: 8,
  model: 'test-ink',
  files: [part('weights', 'weights.pt'), part('config', 'assets/config.json', true)],
}
const job = (signal = new AbortController().signal): JobContext => ({ signal, credentials: {}, submitted() {}, progress: vi.fn() })
const picture = { kind: 'image', file: 'drawing.png', width: 256, height: 128 }

interface Payload {
  check: boolean
  media: string[]
  meshes?: string[]
  files: Record<string, string>
  hashes: Record<string, string>
  dir: string
  ffmpeg: string
  device: string
  fps?: number
  duration?: number
}

interface Installed {
  python: string
  weights: string
  ffmpeg?: string
}

async function setup(tool: Tool | 'catalog' = kit, cards: GpuDevice[] = [], real?: Installed) {
  if (!real) {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' }, arch: { value: 'x64' } }))
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
  }
  const root = await mkdtemp(join(tmpdir(), 'workshop-test-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'output')
  await mkdir(dir)
  const input = join(root, 'private-image.png')
  await writeFile(input, png)
  const dataDir = join(root, 'private')
  const entries: ModelEntry[] = []
  const models = {
    dir: join(root, 'library'),
    list: () => entries,
    onChange: () => () => {},
  }
  const queued: DownloadRequest[] = []
  const progress = new Set<(info: DownloadInfo) => void>()
  const downloads: PluginContext['downloads'] = {
    list: () => [],
    onProgress(listener) {
      progress.add(listener)
      return () => progress.delete(listener)
    },
    async enqueue(request) {
      queued.push(request)
      return request.file
    },
    async finished() {},
    cancel() {},
  }
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const gpu = localGpu(cards)
  let installed = true
  const changed = new Set<() => void>()
  const setEnvironment = (ready: boolean) => {
    installed = ready
    changed.forEach((fn) => fn())
  }
  const python: PluginContext['python'] = {
    ready: async () => {
      if (!installed) throw new Error('环境已删除')
      return real?.python ?? join(root, 'python')
    },
    onChange: (_, fn) => {
      changed.add(fn)
      return () => changed.delete(fn)
    },
    install: vi.fn(async () => setEnvironment(true)),
    derive: async () => ({ added: [] }),
  }
  const run = vi.fn<PluginContext['process']['run']>(async () => ({ code: 0, tail: [] }))
  const need = vi.fn(async () => real?.ffmpeg ?? join(root, 'ffmpeg'))
  const backends = new Map<string, Backend>()
  const starting: Promise<void>[] = []
  const host = { models, downloads, dataDir, python, log: vi.fn(), starting: (task: Promise<void>) => starting.push(task) }
  const download = async (backend: Backend, id: string) => {
    backend.library!.download(id)
    await Promise.all(starting.splice(0))
  }
  const context: Partial<PluginContext> = {
    ...host,
    process: real ? processes : { ...processes, run },
    components: { need, env: async () => ({}), provide() {} },
    backends: {
      register(b: Backend) {
        backends.set(b.id, b)
      },
    },
    gpu,
    models: {
      ...models,
      classify() {},
      register: async () => {},
      find: () => [],
      header: async () => null,
      offers: (list) => modelOffers(host, list),
    },
  }
  if (tool === 'catalog') activate(context as PluginContext)
  else workshop(context as PluginContext, [tool])
  const selected = tool === 'catalog' ? ink : tool
  const primary = selected.files[0]!
  const privateOnly = selected.files.every((p) => p.data)
  const weights = privateOnly ? join(dataDir, selected.model, primary.file) : (real?.weights ?? join(root, 'renamed.pt'))
  const config = join(dataDir, selected.model, 'assets', 'config.json')
  if (privateOnly) {
    await mkdir(dirname(weights), { recursive: true })
    if (real) await copyFile(real.weights, weights)
    else await writeFile(weights, primary.key)
  } else if (tool !== 'catalog') {
    if (!real) {
      await writeFile(weights, 'weights')
      await mkdir(dirname(config), { recursive: true })
      await writeFile(config, 'config')
    }
    entries.push({
      path: join(root, 'detached-drive.pt'),
      copies: [weights],
      id: 'import',
      format: 'ckpt',
      kind: 'other',
      size: (await stat(weights)).size,
      modified: 1,
      sha256: primary.sha256,
      downloaded: false,
      source: {},
      card: { name: '原版' },
    })
  }
  await Promise.all(Array.from(backends.values(), (b) => b.library!.refresh()))
  const backend = backends.get(`workshop-${selected.kind}`)!
  const library = backend.library!
  const request: GenerateRequest = {
    dir,
    kind: 'image',
    model: selected.model,
    width: 256,
    height: 128,
    seed: 0,
    prompt: '',
    negative: '',
    sampler: '',
    scheduler: '',
    loras: [],
    tier: '',
    vae: '',
    steps: 1,
    cfg: 0,
    shift: 0,
    media: [input],
    creation: { studio: { kind: 'ink', style: 0 } },
  }
  return {
    backend,
    backends,
    library,
    request,
    input,
    run,
    queued,
    need,
    config,
    weights,
    entries,
    progress,
    gpu,
    python,
    root,
    setEnvironment,
    download,
  }
}

const payload = async (spec: RunSpec) => JSON.parse(await readFile(spec.args.at(-1)!, 'utf8')) as Payload
const report = (p: Payload, result: unknown) => writeFile(join(dirname(p.dir), 'report.json'), JSON.stringify(result))

// A single indexed triangle facing the camera, usable by both the boundary and real renderer tests.
function triangle() {
  const json = JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: 42 }],
    bufferViews: [
      { buffer: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, 0, 0], max: [1, 2, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  })
  const size = Math.ceil(json.length / 4) * 4
  const glb = Buffer.alloc(28 + size + 44)
  glb.write('glTF')
  glb.writeUInt32LE(2, 4)
  glb.writeUInt32LE(glb.length, 8)
  glb.writeUInt32LE(size, 12)
  glb.write('JSON' + json.padEnd(size), 16)
  glb.writeUInt32LE(44, 20 + size)
  glb.write('BIN', 24 + size)
  const bin = glb.subarray(28 + size)
  const vertices = [-1, 0, 0, 1, 0, 0, 0, 2, 0]
  vertices.forEach((value, i) => bin.writeFloatLE(value, 4 * i))
  bin.writeUInt16LE(1, 38)
  bin.writeUInt16LE(2, 40)
  return glb
}

type Scene = Extract<StudioSpec, { kind: 'scene3d' }>
const scene = (): Scene => ({
  kind: 'scene3d',
  objects: [
    {
      name: '主体',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: 1,
      material: { color: '#CC3344', metalness: 0.1, roughness: 0.6, relief: 0 },
    },
  ],
  camera: { position: [0, 1.4, 4], target: [0, 1, 0], fov: 38, orbit: 35 },
  lights: [{ position: [3, 5, 4], color: '#FFF0DB', power: 3 }],
  ambient: 0.4,
  background: '#35383F',
  floor: true,
  width: 256,
  height: 128,
  output: 'image',
  fps: 3,
  seconds: 1,
  frame: 1,
})
const reconstruction = (r: GenerateRequest): GenerateRequest => ({
  ...r,
  width: 768,
  height: 768,
  creation: { studio: { kind: 'model3d', resolution: 96, texture: 512, fill: 0.85, background: 'remove' } },
})
const rig = (motion: number): NonNullable<Scene['objects'][number]['rig']> => ({
  joints: [],
  motion,
  strength: 1,
  travel: false,
  mirror: false,
})

async function stage(real?: Installed) {
  const app = await setup(real ? scene3d : { ...scene3d, files: [part('pose', 'pose.task', true)] }, [], real)
  const mesh = join(app.root, 'first.glb')
  await writeFile(mesh, triangle())
  const spec = scene()
  app.request.creation = { studio: spec }
  app.request.meshes = [mesh]
  return { ...app, mesh, spec }
}

it('exposes the same human-readable licence on an uninstalled model and its grouped installer without starting installation', async () => {
  const { backends, queued, run, python } = await setup('catalog')
  for (const backend of backends.values()) {
    const catalog = backend.catalog()
    const model = catalog.models[0]!
    const item = backend.library!.state().items[0]!
    expect(catalog).toMatchObject({ local: true, ready: false })
    expect(model.lacking).toBeDefined()
    expect(item).toMatchObject({ id: model.id, state: 'available', setup: { python: backend.id }, licence: model.licence })
    expect(model.licence?.terms).toMatch(/确认/)
    expect(model.licence?.url).toMatch(/^https:\/\//)
  }
  expect(queued).toEqual([])
  expect(python.install).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('each advertised release queues one group of pinned parts, including its declared primary and private sidecars', async () => {
  const { backends, queued, download } = await setup('catalog', [card])
  for (const declaration of manifest.contributes.backends) {
    const backend = backends.get(declaration.id)!
    const release = declaration.variants[0]!
    await download(backend, release.offer)
    const parts = queued.splice(0)
    expect(parts.map((part) => part.sha256)).toContain(release.sha256)
    expect(new Set(parts.map((part) => part.group?.id)).size).toBe(1)
    for (const part of parts) {
      expect(part.group?.id.startsWith(`${release.offer}:`)).toBe(true)
      expect(part.file.startsWith(`${release.offer}/`)).toBe(true)
      expect(part.file.split('/')).not.toContain('..')
      expect(part.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(part.size).toBeGreaterThan(0)
      expect(part.urls).toContainEqual(expect.stringMatching(/^https:\/\//))
    }
    expect(new Set(parts.map((p) => p.file)).size).toBe(parts.length)
  }
})

it('keeps the pose task private and only registers the reconstruction weights as a reusable model', async () => {
  const { backends, queued, download } = await setup('catalog', [card])
  await download(backends.get('workshop-scene3d')!, scene3d.model)
  await download(backends.get('workshop-model3d')!, model3d.model)
  expect(queued.map((part) => [part.into, part.model?.architecture])).toEqual([
    ['data', undefined],
    ['models', model3d.model],
    ['data', undefined],
  ])
})

it('offers environment repair for complete imported weights without fetching them again', async () => {
  const { backend, request, library, queued, python, setEnvironment, download } = await setup()
  setEnvironment(false)
  await library.refresh()
  expect(backend.catalog().problem).toMatch(/运行环境/)
  expect(library.state().items[0]!.state).toBe('available')
  await download(backend, request.model)
  await library.refresh()
  expect(python.install).toHaveBeenCalledWith(backend.id)
  expect(queued).toEqual([])
  expect(backend.catalog().ready).toBe(true)
  expect(library.state().items[0]!.state).toBe('installed')
})

it('reuses a renamed imported copy and requests only a missing data sidecar, even if it disappears after installation', async () => {
  const { backend, request, config, library, queued, progress, weights, download } = await setup()
  expect(backend.catalog()).toMatchObject({ ready: true, models: [{ file: weights }] })
  await rm(config)
  await library.refresh()
  expect(backend.catalog()).toMatchObject({ ready: false, noModels: true })
  expect(library.state().items[0]).toMatchObject({ state: 'available', size: 6 })
  await download(backend, request.model)
  expect(queued).toHaveLength(1)
  const part = queued[0]!
  expect(part).toMatchObject({ into: 'data', file: 'test-ink/assets/config.json', sha256: sha('config') })
  const observed: boolean[] = []
  const off = backend.onCatalog(() => observed.push(backend.catalog().ready))
  await writeFile(config, 'config')
  progress.forEach((notify) =>
    notify({ group: part.group!.id, file: config, state: 'done', bytes: 6, name: 'config', id: 'config', owner: 'workshop', priority: 0 }),
  )
  off()
  expect(observed.at(-1)).toBe(true)
  expect(library.state().items[0]!.state).toBe('installed')
})

it('matches an imported ONNX folder by its graph identity and keeps external data beside the graph', async () => {
  const parts = [part('graph', 'graph.onnx'), part('external', 'graph.onnx.data'), part('config', 'tokenizer.json', true)]
  const { backend, entries, root, library } = await setup({ ...kit, files: parts })
  const folder = join(root, 'external')
  await mkdir(folder)
  entries[0] = { ...entries[0]!, format: 'folder', path: folder, copies: [], sha256: sha(`${sha('graph')}  graph.onnx\n`) }
  for (const p of parts) await writeFile(join(folder, p.file), p.key)
  expect(backend.catalog()).toMatchObject({ ready: true, models: [{ file: folder }] })
  await rm(join(folder, 'graph.onnx.data'))
  expect(backend.catalog().ready).toBe(false)
  expect(library.state().items[0]!.state).toBe('available')
})

it.each([
  ['native BF16', { ...card, computeCapability: '7.5' }, /BF16/],
  ['enough VRAM', { ...card, totalBytes: 3 * 2 ** 30 }, /显存/],
  ['a driver for the card', { ...card, computeCapability: '12.0', driver: '570.9' }, /580/],
] as const)('refuses installation and generation without %s', async (_, device, why) => {
  const { backend, request, queued, library, run } = await setup({ ...kit, hardware: 'cuda', bf16: true }, [device])
  expect(backend.catalog().models[0]!.unfit).toMatch(why)
  expect(library.state().unsupported).toMatch(why)
  expect(() => library.download(request.model)).toThrow(why)
  await expect(backend.generate(request, job())).rejects.toThrow(why)
  expect(run).not.toHaveBeenCalled()
  expect(queued).toEqual([])
})

it('allows a 4 GB CorridorKey installation but refuses a 4K request before reading its weights or starting FFmpeg', async () => {
  const { backend, request, need, run } = await setup({ ...keyer, files: kit.files }, [{ ...card, totalBytes: 4 * 2 ** 30 }])
  expect(backend.catalog().ready).toBe(true)
  const plan: GenerateRequest = {
    ...request,
    planning: true,
    kind: 'video',
    fps: 24,
    duration: 1,
    creation: { studio: { kind: 'keyer', hint: 'none', lowMemory: true } },
  }
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  const result = await backend.check!({ ...plan, width: 3840, height: 2160 }, {})
  expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/6 GB/) })
  expect(run).not.toHaveBeenCalled()
  expect(need).not.toHaveBeenCalled()
})

it('checks system memory before offering the CPU path and refreshes eligibility', async () => {
  const { library, backend } = await setup()
  vi.mocked(totalmem).mockReturnValue(4 * 2 ** 30)
  try {
    await library.refresh()
    expect(library.state().unsupported).toMatch(/8 GB 内存/)
    expect(backend.catalog().ready).toBe(false)
  } finally {
    vi.mocked(totalmem).mockReturnValue(32 * 2 ** 30)
  }
  await library.refresh()
  expect(backend.catalog()).toMatchObject({ ready: true, models: [{ processorOnly: true }] })
})

it('keeps the selected local inputs locked, never dereferences a URL or runs from planning placeholders', async () => {
  const { backend, request, run } = await setup()
  for (const change of [
    { media: ['https://example.org/remote.png'] },
    { media: ['//network/share.png'] },
    { media: ['relative.png'] },
    { model: 'different-model' },
    { references: ['extra.png'] },
    { meshes: ['other.glb'] },
    { creation: { studio: { kind: 'vector' as const } } },
  ])
    expect((await backend.check!({ ...request, ...change }, {})).ok).toBe(false)
  const plan = { ...request, planning: true as const, media: ['pending'] }
  expect((await backend.check!(plan, {})).ok).toBe(true)
  await expect(backend.generate(plan, job())).rejects.toThrow(/占位/)
  expect(run).not.toHaveBeenCalled()
})

it.each(['weights', 'config'] as const)('rejects same-size damage to %s before launch and offers repair', async (key) => {
  const fixture = await setup()
  const { backend, run, request, library } = fixture
  await writeFile(fixture[key], 'x'.repeat(key.length))
  await expect(backend.generate(request, job())).rejects.toThrow(/校验/)
  expect(run).not.toHaveBeenCalled()
  expect(backend.catalog().ready).toBe(false)
  expect(library.state().items[0]!.state).toBe('available')
})

it('preflights without any unverified model files and runs privately on CPU when a small GPU cannot fit', async () => {
  const { request, backend, input, run, weights, config, gpu, need } = await setup(kit, [{ ...card, totalBytes: 2 ** 30 }])
  const calls: Payload[] = []
  const fractions: number[] = []
  run.mockImplementation(async (spec) => {
    const p = await payload(spec)
    calls.push(p)
    if (!p.check) {
      for (const text of ['progress 0.6', 'progress 0.2', 'progress 2', 'not a progress line']) spec.onLine!('stdout', text)
      await writeFile(join(p.dir, picture.file), png)
      await writeFile(join(p.dir, 'cache'), 'temporary')
      await report(p, { outputs: [picture] })
    }
    return { code: 0, tail: [] }
  })
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  const made = await backend.generate(request, {
    ...job(),
    progress: ({ fraction }) => {
      if (fraction !== undefined) fractions.push(fraction)
    },
  })
  expect(calls[0]).toMatchObject({ check: true, files: {}, hashes: {}, media: [input] })
  expect(calls[1]).toMatchObject({
    check: false,
    device: 'cpu',
    files: { weights, config },
    hashes: { weights: sha('weights'), config: sha('config') },
  })
  for (const [spec] of run.mock.calls) {
    expect(spec).toMatchObject({ log: { skip: true }, env: { HF_HUB_OFFLINE: '1', CUDA_VISIBLE_DEVICES: '' } })
    expect(spec.net).toBeUndefined()
    expect(spec.args).toContain('-IBu')
    expect(spec.args.join(' ')).not.toContain(input)
  }
  const result = made.outputs[0]!
  expect(await readFile(result.file)).toEqual(png)
  expect(await readdir(dirname(result.file))).toEqual([picture.file])
  expect(fractions).toEqual([...fractions].sort((a, b) => a - b))
  expect(fractions.at(-1)).toBe(1)
  expect(gpu.leased()).toBe(false)
  expect(need).not.toHaveBeenCalled()
})

it('preserves fractional video timing, uses managed FFmpeg, and discards all partial files on a late cancellation', async () => {
  const { request, run, need, backend, gpu, root } = await setup({ ...kit, kind: 'clean', output: 'video' }, [card])
  const controller = new AbortController()
  const reason = new Error('cancelled')
  const video = join(root, 'clip.webm')
  await writeFile(video, 'clip')
  const asked: GenerateRequest = {
    ...request,
    media: [video, request.media![0]!],
    kind: 'video',
    duration: 0.417,
    fps: 24000 / 1001,
    creation: { studio: { kind: 'clean', scale: 1, grow: 0, window: 12 } },
  }
  expect(await backend.check!(asked, {})).toEqual({ ok: true })
  expect(need).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
  let leased = false,
    actual: Payload | undefined
  run.mockImplementation(async (spec) => {
    leased = gpu.leased()
    actual = await payload(spec)
    await writeFile(join(actual.dir, 'partial.webm'), 'unfinished')
    controller.abort(reason)
    return { code: 0, tail: [] }
  })
  await expect(backend.generate(asked, job(controller.signal))).rejects.toBe(reason)
  expect(need).toHaveBeenCalledWith('ffmpeg')
  expect(actual).toMatchObject({ fps: asked.fps, duration: asked.duration, device: 'cuda', ffmpeg: join(root, 'ffmpeg') })
  expect(leased).toBe(true)
  expect(gpu.leased()).toBe(false)
  expect(await readdir(request.dir)).toEqual([])
})

it.each(['escape', 'oversized', 'wrong height', 'truncated', 'duplicate', 'unexpected data', 'unexpected mesh'])(
  'discards every output on a bad report: %s',
  async (fault) => {
    const { backend, request, run } = await setup()
    if (fault === 'duplicate') request.media!.push(request.media![0]!)
    run.mockImplementation(async (spec) => {
      const p = await payload(spec)
      await writeFile(join(p.dir, picture.file), fault === 'truncated' ? 'not a PNG' : png)
      const item = { ...picture, ...(fault === 'escape' && { file: '../drawing.png' }), ...(fault === 'wrong height' && { height: 42 }) }
      await report(p, {
        outputs: fault === 'duplicate' ? [item, item] : [item],
        ...(fault === 'unexpected data' && { studioData: { path: 'private' } }),
        ...(fault === 'unexpected mesh' && { mesh: 'scene.glb' }),
      })
      if (fault === 'oversized') await truncate(join(dirname(p.dir), 'report.json'), 4 * 1024 ** 2 + 1)
      return { code: 0, tail: [] }
    })
    await expect(backend.generate(request, job())).rejects.toThrow(/完整有效/)
    expect(await readdir(request.dir)).toEqual([])
  },
)

it('accepts only one still and a fixed square render for reconstruction, not existing meshes or a video clock', async () => {
  const { backend, run, request, root, need } = await setup({ ...model3d, files: kit.files })
  const asked = reconstruction(request)
  const video = join(root, 'clip.mp4')
  await writeFile(video, 'clip')
  for (const change of [{ media: [video] }, { meshes: [video] }, { height: 512 }, { fps: 12 }, { media: [video, video] }])
    expect((await backend.check!({ ...asked, ...change }, {})).ok).toBe(false)
  expect(run).not.toHaveBeenCalled()
  run.mockImplementation(async (spec) => {
    const p = await payload(spec)
    expect(p).toMatchObject({ check: true, files: {}, hashes: {}, media: asked.media, ffmpeg: '' })
    expect(p.meshes).toBeUndefined()
    return { code: 0, tail: [] }
  })
  expect(await backend.check!(asked, {})).toEqual({ ok: true })
  expect(run).toHaveBeenCalledTimes(1)
  expect(need).not.toHaveBeenCalled()
})

it('identifies a private pose model without a fake library entry and refuses same-size damage before launching', async () => {
  const { backend, run, request, library, entries, weights, download, queued } = await stage()
  expect(entries).toEqual([])
  const model = backend.catalog().models[0]!
  expect(model.sha256).toBe(sha('pose'))
  expect(model.file).toBeUndefined()
  expect(library.state().items[0]!.state).toBe('installed')
  await writeFile(weights, 'oops')
  await expect(backend.generate(request, job())).rejects.toThrow(/校验/)
  expect(run).not.toHaveBeenCalled()
  expect(backend.catalog().ready).toBe(false)
  await download(backend, request.model)
  expect(queued).toMatchObject([{ into: 'data', sha256: sha('pose') }])
})

it('keeps the preview, GLB and texture order and decodes motion for a still without giving it a video clock', async () => {
  const { backend, request, run, root, spec, input, mesh, weights, need } = await stage()
  const video = join(root, 'preview.webm')
  const donor = join(root, 'actor.mp4')
  const other = join(root, 'second.glb')
  await writeFile(video, 'preview')
  await writeFile(donor, 'donor')
  await writeFile(other, triangle())
  spec.objects.push(scene().objects[0]!)
  const transfer = rig(4)
  spec.objects[0]!.rig = transfer
  spec.objects[0]!.material.texture = 2
  spec.objects[1]!.material.texture = 3
  request.meshes = [mesh, other]
  request.media = [video, input, input, input, donor]
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  for (const change of [
    { meshes: [mesh] },
    { meshes: [mesh, input] },
    { meshes: [mesh, 'https://example.org/model.glb'] },
    { meshes: [mesh, '//network/other.glb'] },
    { media: [video, input, donor, input, donor] },
    { media: [video, input, input, input, input] },
    { media: request.media.slice(0, -1) },
    { width: 258 },
    { duration: 1, fps: 3 },
    { kind: 'video' as const, duration: 1, fps: 3 },
  ])
    expect((await backend.check!({ ...request, ...change }, {})).ok).toBe(false)
  spec.objects[0]!.material.texture = 3
  expect((await backend.check!(request, {})).ok).toBe(false)
  spec.objects[0]!.material.texture = 2
  transfer.motion = 3
  expect((await backend.check!(request, {})).ok).toBe(false)
  transfer.motion = 4
  expect(need).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()

  let sent: Payload | undefined
  run.mockImplementation(async (call) => {
    sent = await payload(call)
    await writeFile(join(sent.dir, picture.file), png)
    await writeFile(join(sent.dir, 'scene.glb'), triangle())
    await report(sent, { outputs: [picture], mesh: 'scene.glb' })
    return { code: 0, tail: [] }
  })
  const made = await backend.generate(request, job())
  expect(need).toHaveBeenCalledWith('ffmpeg')
  expect(sent).toMatchObject({
    media: request.media,
    meshes: [mesh, other],
    ffmpeg: join(root, 'ffmpeg'),
    files: { pose: weights },
    hashes: { pose: sha('pose') },
    device: 'cpu',
  })
  expect(sent).not.toHaveProperty('fps')
  expect(sent).not.toHaveProperty('duration')
  expect(made.outputs).toMatchObject([{ kind: 'image', mime: 'image/png' }])
  expect(made.mesh).toBe(join(dirname(made.outputs[0]!.file), 'scene.glb'))
  expect(await readFile(made.mesh!)).toEqual(triangle())
  expect((await readdir(dirname(made.mesh!))).sort()).toEqual(['drawing.png', 'scene.glb'])
})

it('treats a video preview as a model, not a motion donor, and only acquires FFmpeg when rendering a video', async () => {
  const { backend, request, run, root, spec, mesh, need } = await stage()
  const preview = join(root, 'preview.webm')
  await writeFile(preview, 'preview')
  request.media = [preview]
  const calls: Payload[] = []
  run.mockImplementation(async (call) => {
    const p = await payload(call)
    calls.push(p)
    return { code: p.check ? 0 : 7, tail: [] }
  })
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  expect(calls[0]).toMatchObject({ check: true, media: [preview], meshes: [mesh], ffmpeg: '', files: {} })
  spec.output = 'video'
  const video = { ...request, kind: 'video' as const, fps: spec.fps, duration: spec.seconds }
  expect((await backend.check!({ ...video, fps: 12 }, {})).ok).toBe(false)
  expect(await backend.check!(video, {})).toEqual({ ok: true })
  expect(need).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledTimes(1)
  await expect(backend.generate(video, job())).rejects.toThrow(/FFmpeg/)
  expect(need).toHaveBeenCalledWith('ffmpeg')
  expect(calls[1]).toMatchObject({ check: false, fps: 3, duration: 1, ffmpeg: join(root, 'ffmpeg') })
  expect(await readdir(request.dir)).toEqual([])
})

it.each(['missing', 'escaped', 'linked', 'truncated', 'oversized'])('discards the preview too when the GLB is %s', async (fault) => {
  const { backend, request, mesh, run } = await stage()
  run.mockImplementation(async (call) => {
    const p = await payload(call)
    await writeFile(join(p.dir, picture.file), png)
    const destination = join(p.dir, 'scene.glb')
    if (fault === 'linked') await link(mesh, destination)
    else if (fault !== 'missing') {
      await writeFile(destination, triangle())
      if (fault === 'truncated') await truncate(destination, 64)
      if (fault === 'oversized') await truncate(destination, 96 * 1024 ** 2 + 4)
    }
    await report(p, { outputs: [picture], mesh: fault === 'escaped' ? '../scene.glb' : 'scene.glb' })
    return { code: 0, tail: [] }
  })
  await expect(backend.generate(request, job())).rejects.toThrow(/完整有效/)
  expect(await readdir(request.dir)).toEqual([])
})

const executable = process.env['PICREATION_INK_PYTHON']
const weights = process.env['PICREATION_INK_WEIGHTS']
it.skipIf(!executable || !weights)(
  'runs the locked JKLinenet worker on a real imported checkpoint and returns both full-size pictures',
  async () => {
    const { backend, request } = await setup(ink, [], { python: resolve(executable!), weights: resolve(weights!) })
    request.media!.push(request.media![0]!)
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const made = await backend.generate(request, job())
    expect(made.outputs.map((o) => o.mime)).toEqual(['image/png', 'image/png'])
    for (const o of made.outputs) {
      expect(o).toMatchObject({ width: 256, height: 128 })
      expect((await readFile(o.file)).readUInt32BE(16)).toBe(256)
    }
  },
  30_000,
)

// Licensed assets and the managed interpreters are supplied by the caller. Never download fixtures.
const modelPython = process.env['PICREATION_MODEL3D_PYTHON']
const modelDir = process.env['PICREATION_MODEL3D_MODELS']
const modelImage = process.env['PICREATION_MODEL3D_IMAGE']
const scenePython = process.env['PICREATION_SCENE3D_PYTHON']
const sceneDir = process.env['PICREATION_SCENE3D_MODELS']
const ffmpeg = process.env['PICREATION_FFMPEG']

async function geometry(path: string) {
  const file = await open(path, 'r')
  try {
    const head = Buffer.alloc(20)
    await file.read(head)
    const json = Buffer.alloc(head.readUInt32LE(12))
    await file.read(json)
    return JSON.parse(json.toString()) as {
      meshes: { primitives: { attributes: Record<string, number> }[] }[]
      images?: { bufferView?: number }[]
      skins?: { joints: number[] }[]
      animations?: { channels: unknown[] }[]
    }
  } finally {
    await file.close()
  }
}

it.skipIf(!modelPython || !modelDir || !modelImage)(
  'reconstructs an embedded, UV-textured GLB and a PNG from one real source image',
  { timeout: 600_000 },
  async ({ signal }) => {
    const cards = process.env['PICREATION_MODEL3D_CUDA'] === '1' ? [card] : []
    const { backend, request } = await setup(model3d, cards, {
      python: resolve(modelPython!),
      weights: resolve(modelDir!, 'model.ckpt'),
    })
    const asked = reconstruction({ ...request, media: [resolve(modelImage!)] })
    expect(await backend.check!(asked, {})).toEqual({ ok: true })
    const made = await backend.generate(asked, job(signal))
    expect(made.outputs).toMatchObject([{ mime: 'image/png', width: 768, height: 768 }])
    const doc = await geometry(made.mesh!)
    expect(doc.meshes[0]?.primitives[0]?.attributes).toMatchObject({ POSITION: expect.any(Number), TEXCOORD_0: expect.any(Number) })
    expect(doc.images?.[0]?.bufferView).toEqual(expect.any(Number))
  },
)

it.skipIf(!scenePython || !sceneDir || !ffmpeg)(
  'renders a textured triangle, then imports its assembled GLB into an orbiting WebM scene',
  { timeout: 300_000 },
  async ({ signal }) => {
    const { backend, request, spec, input } = await stage({
      python: resolve(scenePython!),
      weights: resolve(sceneDir!, 'pose_landmarker_lite.task'),
      ffmpeg: resolve(ffmpeg!),
    })
    spec.objects[0]!.material.texture = 1
    request.media!.push(input)
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const still = await backend.generate(request, job(signal))
    expect(still.outputs).toMatchObject([{ mime: 'image/png', width: 256, height: 128 }])
    expect((await geometry(still.mesh!)).images?.[0]?.bufferView).toEqual(expect.any(Number))
    const next = scene()
    next.output = 'video'
    const video: GenerateRequest = {
      ...request,
      kind: 'video',
      fps: next.fps,
      duration: next.seconds,
      creation: { studio: next },
      media: [still.outputs[0]!.file],
      meshes: [still.mesh!],
    }
    expect(await backend.check!(video, {})).toEqual({ ok: true })
    const animated = await backend.generate(video, job(signal))
    expect(animated.outputs).toMatchObject([{ mime: 'video/webm', width: 256, height: 128, fps: 3, duration: 1 }])
    expect((await geometry(animated.mesh!)).meshes[0]?.primitives[0]?.attributes).toHaveProperty('POSITION')
  },
)

const actor = process.env['PICREATION_SCENE3D_MESH']
const motion = process.env['PICREATION_SCENE3D_MOTION']
it.skipIf(!scenePython || !sceneDir || !ffmpeg || !actor || !motion)(
  'bakes motion from a real donor into the retained rig when rendering only a still',
  { timeout: 300_000 },
  async ({ signal }) => {
    const { backend, request, spec } = await stage({
      python: resolve(scenePython!),
      weights: resolve(sceneDir!, 'pose_landmarker_lite.task'),
      ffmpeg: resolve(ffmpeg!),
    })
    spec.objects[0]!.rig = rig(1)
    request.meshes = [resolve(actor!)]
    request.media!.push(resolve(motion!))
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const result = await backend.generate(request, job(signal))
    expect(result.outputs).toMatchObject([{ mime: 'image/png', width: 256, height: 128 }])
    const doc = await geometry(result.mesh!)
    expect(doc.skins?.[0]?.joints.length).toBeGreaterThanOrEqual(18)
    expect(doc.animations?.[0]?.channels.length).toBeGreaterThan(0)
  },
)
