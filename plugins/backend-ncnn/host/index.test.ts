import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { engineService, modelOffers } from '@picreation/kernel/testing'
import type {
  Backend,
  DownloadInfo,
  DownloadRequest,
  EditStepRunner,
  EnginePlan,
  ModelOffer,
  PluginContext,
  RunSpec,
  StepRunContext,
} from '@picreation/plugin-api'
import { png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { activate, deactivate } from './index.ts'

// Keep the real layout and dependency graph, but use tiny files with a distinct digest for each part.
vi.mock(import('./catalog.ts'), async (original) => {
  const { catalog } = await original()
  for (const { files } of Object.values(catalog)) {
    for (const file of files) {
      file.size = file.path.length
      file.sha256 = createHash('sha256').update(file.path).digest('hex')
    }
  }
  return { catalog }
})

async function desktop(gpu = 'bf16-p/s=1/1') {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncnn-desktop-'))
  const dir = join(dataDir, 'models')
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
  for (const [tool, release] of Object.entries({ zimage: '20260626', qwenimage: '20261010', h3image: '20261118', h3: '20261222' })) {
    const base = `${tool}-ncnn-vulkan`
    const folder = join(dataDir, 'engine', `${base}-${release}-${os}`)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, os === 'windows' ? `${base}.exe` : base), 'program', { mode: 0o755 })
    if (os === 'windows') await writeFile(join(folder, 'vcomp140.dll'), 'dll')
  }
  const rows = new Map<string, DownloadInfo>()
  const listeners = new Set<(row: DownloadInfo) => void>()
  const requests: DownloadRequest[] = []
  let device = 'vulkan'
  let change: () => void
  let backend: Backend
  const steps = new Map<string, EditStepRunner>()
  const log = vi.fn()
  const models = {
    dir,
    list: () => [],
    onChange: () => () => {},
    offers: (list: () => ModelOffer[]) => modelOffers({ dataDir, log, models, downloads }, list),
  }
  const downloads = {
    list: () => [...rows.values()],
    onProgress(fn: (row: DownloadInfo) => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    enqueue: async (file: DownloadRequest) => {
      requests.push(file)
      const part = join(dir, file.file)
      const row: DownloadInfo = {
        id: part,
        owner: 'ncnn',
        file: part,
        name: file.name,
        group: file.group?.id,
        bytes: 0,
        state: 'running',
        priority: 0,
      }
      rows.set(part, row)
      return part
    },
    cancel: vi.fn(),
  }
  const release = vi.fn()
  const acquire = vi.fn(async () => ({ release }))
  const run = vi.fn(async ({ args }: RunSpec) => {
    await writeFile(args[args.indexOf('-o') + 1]!, png(64, 64))
    return { code: 0, tail: [] }
  })
  await activate({
    dataDir,
    engines(this: PluginContext, plan: EnginePlan) {
      return engineService(this)(plan)
    },
    models,
    downloads,
    log,
    settings: {
      get: () => device,
      onChange(fn: () => void) {
        change = fn
        return () => {}
      },
    },
    gpu: { acquire, holding: vi.fn(), devices: async () => [] },
    components: { need: async () => '/bin/ffmpeg' },
    process: {
      async run(spec: RunSpec) {
        const emit = (line: string) => spec.onLine?.('stderr', line)
        if (spec.args[0] === '-h') {
          emit('Usage: h3-ncnn-vulkan [options]')
          emit('-f N frames at 24 fps, rounded up (repeat per FL2VA segment)')
          emit('-i input-image       reference image for editing (repeat 1 to 10 times)')
          emit('--reference-audio PATH WAV or WebM/MKV audio reference for fl2va or ref2va')
          emit('--reference-video PATH')
          emit('--reference-short-edge N')
          emit('--reference-video-short-edge N')
          emit('--estimate-memory')
          return { code: 0, tail: [] }
        }
        if (spec.args[0] === '--estimate-memory' && spec.args.includes(spec.command)) {
          emit(`[0 Vulkan] ${gpu}`)
          emit('gpu-id = 0')
          emit('canvas 32x32, 22 frames at 24 fps')
          return { code: 1, tail: [] }
        }
        return run(spec)
      },
    },
    editSteps: { register: (id: string, runner: EditStepRunner) => steps.set(id, runner) },
    backends: {
      register(b: Backend) {
        backend = b
      },
    },
  } as unknown as PluginContext)
  onTestFinished(async () => {
    deactivate()
    await rm(dataDir, { force: true, recursive: true })
  })
  const lib = backend!.library!
  async function queue(id: string) {
    const queued = Promise.withResolvers<void>()
    const off = lib.onChange(() => queued.resolve())
    const at = requests.length
    lib.download(id)
    await queued.promise
    off()
    return requests.slice(at)
  }
  async function complete(parts: DownloadRequest[]) {
    for (const part of parts) {
      const path = join(dir, part.file)
      const data = part.file.slice('ncnn/'.length)
      expect(createHash('sha256').update(data).digest('hex')).toBe(part.sha256)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data)
      const row = rows.get(path)!
      row.state = 'done'
      row.bytes = data.length
      for (const listener of listeners) listener(row)
    }
  }
  const cpu = () => {
    device = 'cpu'
    change()
  }
  return { lib, backend: backend!, queue, complete, dir, cpu, run, acquire, release, steps, dataDir }
}

it('plans and runs the chosen super-resolution model at the same rounded size on an odd crop', async () => {
  const { steps } = await desktop()
  const runner = steps.get('super-resolution')!
  const call = {
    input: { path: 'photo.jpg', width: 101, height: 57, kind: 'image' as const },
    settings: { model: 'realcugan', factor: 1.5 },
    assets: {},
    description: '',
  }
  const size = { width: 152, height: 86 }
  expect(await runner.plan(call)).toEqual({ output: size, calls: [{ ...size, task: 'upscale', model: 'realcugan' }] })
  const engine = vi.fn<StepRunContext['engine']>(async () => ({
    outputs: [{ file: 'result.png', mime: 'image/png', kind: 'image', ...size }],
  }))
  const ctx: StepRunContext = {
    engine,
    dir: 'step',
    signal: new AbortController().signal,
    progress: vi.fn(),
    redraw: vi.fn(),
    image: { read: vi.fn(), write: vi.fn(), resize: vi.fn() },
  }
  expect((await runner.run(call, ctx)).outputs[0]).toEqual({ path: 'result.png', kind: 'image', ...size })
  expect(engine).toHaveBeenCalledWith('upscale', {
    ...size,
    media: [join('step', 'picture.png')],
    model: 'realcugan',
    params: { factor: 1.5 },
  })
})

it('offers the CPU upscaler instead of a tool requiring Vulkan on a CPU-only installation', async () => {
  const { cpu, lib, backend, dataDir } = await desktop()
  const root = join(dataDir, 'realesrgan')
  await mkdir(join(root, 'models'), { recursive: true })
  const name = 'realesrgan-ncnn-vulkan'
  await writeFile(join(root, process.platform === 'win32' ? `${name}.exe` : name), 'program', { mode: 0o755 })
  if (process.platform === 'win32') await writeFile(join(root, 'vcomp140.dll'), 'dll')
  for (const ext of ['bin', 'param']) await writeFile(join(root, 'models', `realesrgan-x4plus.${ext}`), 'model')
  await lib.refresh()
  expect(backend.catalog().models).toMatchObject([{ id: 'realesrgan', plainInputs: false }])
  cpu()
  expect(backend.catalog().models).toEqual([])
  expect(
    lib
      .state()
      .items.filter((i) => i.capabilities?.includes('upscale'))
      .map((i) => i.id),
  ).toEqual(['realcugan'])
  await lib.remove('realesrgan')
  expect(lib.state().items.some((i) => i.id === 'realesrgan')).toBe(false)
})

it('offers a complete model only after its last file, reuses the shared VAE and leaves it usable after removal', async () => {
  const { backend, lib, queue, complete, dir } = await desktop()
  expect(backend.catalog()).toMatchObject({ ready: false, noModels: true })
  const base = await queue('z-image')
  expect(new Set(base.map((f) => f.group?.id)).size).toBe(1)
  expect(base.some((f) => f.file.includes('z-image-turbo/z_image_turbo_transformer'))).toBe(false)
  await complete(base.slice(1))
  expect(backend.catalog().ready).toBe(false)
  await complete([base[0]!])
  expect(backend.catalog().models.map((m) => m.id)).toEqual(['z-image'])
  const turbo = await queue('z-image-turbo')
  expect(turbo.every((f) => f.file.includes('turbo_transformer'))).toBe(true)
  await complete(turbo)
  await lib.remove('z-image')
  expect(backend.catalog().models.map((m) => m.id)).toEqual(['z-image-turbo'])
  const vocab = join(dir, 'ncnn/z-image-turbo/vocab.txt')
  expect(await readFile(vocab, 'utf8')).toBe('z-image-turbo/vocab.txt')
  await writeFile(vocab, 'incomplete')
  await lib.refresh()
  expect(backend.catalog().ready).toBe(false)
  expect(() => lib.download('z-image-turbo')).toThrow(/vocab\.txt/)
})

it('checks real control dimensions in both preflight and generation but never opens a placeholder during planning', async () => {
  const { backend, queue, complete, dataDir, run } = await desktop()
  await complete(await queue('z-image-turbo'))
  await complete(await queue('z-image-control'))
  const path = join(dataDir, 'drawing.png')
  const control = { adapter: 'z-image-control', kind: 'pose', path, strength: 0.8, start: 0, end: 1 }
  const request = await requestFor({ model: 'z-image-turbo', width: 128, height: 64, control })
  expect(await backend.check!({ ...request, planning: true }, {})).toEqual({ ok: true })
  expect(await backend.check!({ ...request, planning: true, control: { ...control, end: 0.5 } }, {})).toMatchObject({
    ok: false,
    reason: expect.stringContaining('全程'),
  })
  expect(await backend.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('控制图') })
  await writeFile(path, png(128, 64))
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  await writeFile(path, png(128, 96))
  const reason = /控制图.*128×96.*128×64/
  expect(await backend.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
  await expect(runOn(backend, request)).rejects.toThrow(reason)
  await expect(runOn(backend, { ...request, planning: true })).rejects.toThrow(reason)
  expect(run).not.toHaveBeenCalled()
})

it('probes a non-PNG control once per operation and accounts for its orientation', async () => {
  const { backend, queue, complete, dataDir, run } = await desktop()
  await complete(await queue('z-image-turbo'))
  await complete(await queue('z-image-control'))
  const path = join(dataDir, 'drawing.jpg')
  const control = { adapter: 'z-image-control', kind: 'pose', path, strength: 0.8, start: 0, end: 1 }
  const request = await requestFor({ model: 'z-image-turbo', width: 128, height: 64, control })
  const probe = async ({ args, onLine }: RunSpec) => {
    expect(args.at(-1)).toBe(path)
    const stream = { codec_type: 'video', width: 64, height: 128, side_data_list: [{ rotation: 90 }] }
    onLine?.('stdout', JSON.stringify({ streams: [stream] }))
    return { code: 0, tail: [] }
  }
  run.mockImplementationOnce(probe)
  expect(await backend.check!(request, {})).toEqual({ ok: true })
  expect(run).toHaveBeenCalledOnce()
  run.mockImplementationOnce(probe)
  await runOn(backend, request)
  expect(run.mock.calls.map(([spec]) => spec.name)).toEqual(['ffprobe', 'ffprobe', 'zimage-ncnn-vulkan'])
})

it('limits ControlNet to its installed family, frees the GPU on failure and never leaks the CLI echo', async () => {
  const { backend, lib, queue, complete, cpu, run, acquire, release } = await desktop()
  expect(() => lib.download('qwen-control')).toThrow('先安装')
  await complete(await queue('qwenimage21-turbo'))
  await complete(await queue('qwen-control'))
  expect(backend.catalog().controls.map((a) => a.id)).toEqual(['qwen-control'])
  expect(backend.catalog().models[0]?.creative).toMatchObject({
    transparent: true,
    drawing: { kinds: expect.arrayContaining(['lineart']) },
  })
  const request = { model: 'qwenimage21-turbo', prompt: 'private\nsecond line', width: 64, height: 64 }
  run.mockImplementationOnce(async ({ onLine }) => {
    onLine?.('stderr', 'vkAllocateMemory failed')
    return { code: 1, tail: [] }
  })
  await expect(runOn(backend, request)).rejects.toMatchObject({ code: 'out_of_memory' })
  expect(run.mock.calls[0]?.[0].log?.skip).toBe(true)
  expect(release).toHaveBeenCalledOnce()
  cpu()
  expect(backend.catalog().models[0]?.processorOnly).toBe(true)
  const { made } = await runOn(backend, request)
  expect(made.outputs[0]?.mime).toBe('image/png')
  expect(acquire).toHaveBeenCalledOnce()
  expect(run.mock.calls[1]![0].args.slice(-2)).toEqual(['-g', '-1'])
})

it('downloads only the selected H3 transformer, shares encoders and adds only complete optional modalities', async () => {
  const { backend, lib, queue, complete, cpu } = await desktop()
  const tool = (id: string) => backend.catalog().models.find((m) => m.id === id)?.creative?.studio
  expect(() => lib.download('h3-ref-video')).toThrow('先安装')
  const ref = await queue('h3-ref')
  expect(ref.some((f) => f.file.includes('/fl2va/'))).toBe(false)
  expect(ref.some((f) => f.file.includes('/ref2va/fixed-build/modulations.ncnn.bin'))).toBe(true)
  expect(ref.some((f) => /encoder_temporal|audio_vae\/encoder|steps50-(?:audio|both)/.test(f.file))).toBe(false)
  await complete(ref)
  expect(backend.catalog().models.map((m) => m.id)).toEqual(['h3-ref'])
  expect(tool('h3-ref')).toEqual({ kind: 'reference', maxInputs: 9 })
  const video = await queue('h3-ref-video')
  expect(video.map((f) => f.file).sort()).toEqual(['ncnn/h3/vae/encoder_temporal.ncnn.bin', 'ncnn/h3/vae/encoder_temporal.ncnn.param'])
  await complete(video.slice(1))
  expect(tool('h3-ref')?.video).toBeUndefined()
  await complete([video[0]!])
  expect(tool('h3-ref')?.video).toBe(true)
  const refAudio = await queue('h3-ref-audio')
  expect(refAudio.map((f) => f.file)).toEqual(
    expect.arrayContaining([
      'ncnn/h3/audio_vae/encoder.ncnn.bin',
      'ncnn/h3/transformer/ref2va/fixed-modulations-bf16-steps50-audio.bin',
      'ncnn/h3/transformer/ref2va/fixed-modulations-bf16-steps50-both.bin',
    ]),
  )
  await complete(refAudio)
  expect(tool('h3-ref')).toEqual({ kind: 'reference', maxInputs: 15, audio: true, video: true })
  const base = await queue('h3')
  expect(base.every((f) => f.file.includes('/fl2va/'))).toBe(true)
  await complete(base)
  expect(tool('h3')).toEqual({ kind: 'direct', maxInputs: 12 })
  const directAudio = await queue('h3-direct-audio')
  expect(directAudio.map((f) => f.file)).toEqual(['ncnn/h3/transformer/fl2va/fixed-modulations-bf16-steps50-both.bin'])
  await complete(directAudio)
  await lib.remove('h3-ref-audio')
  expect(tool('h3-ref')?.audio).toBeUndefined()
  expect(tool('h3')?.audio).toBe(true)
  await lib.remove('h3')
  expect(tool('h3-ref')?.video).toBe(true)
  expect(tool('h3')).toBeUndefined()
  cpu()
  expect(backend.catalog().models).toEqual([])
  expect(await backend.check!(await requestFor({ model: 'h3', kind: 'video' }), {})).toMatchObject({
    ok: false,
    reason: expect.stringContaining('Vulkan'),
  })
})

it('does not queue huge H3 weights when its selected Vulkan device lacks BF16 buffers', async () => {
  const { lib } = await desktop('bf16-p/s=0/0')
  expect(lib.state().items.some((i) => i.id === 'h3' || i.id === 'h3-ref')).toBe(false)
  expect(() => lib.download('h3-ref')).toThrow('BF16')
  expect(lib.state().items.some((i) => i.id === 'qwenimage21')).toBe(true)
})

it('does not open planned files, checks real keyframes and handles an infeasible, exit-zero H3 plan without exposing the prompt', async () => {
  const { backend, queue, complete, run, dataDir } = await desktop()
  await complete(await queue('h3'))
  const first = join(dataDir, 'one.png')
  const last = join(dataDir, 'two.png')
  const request = await requestFor({
    model: 'h3',
    kind: 'video',
    prompt: '',
    duration: 22 / 24,
    fps: 24,
    media: [first, last],
    creation: { studio: { kind: 'direct', segments: [{ frames: 22, prompt: 'private shot' }] } },
  })
  onTestFinished(() => rm(request.dir, { recursive: true, force: true }))
  expect(await backend.check!({ ...request, planning: true }, {})).toEqual({ ok: true })
  expect(await backend.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('素材') })
  expect(run).not.toHaveBeenCalled()
  await writeFile(first, png(64, 64))
  await writeFile(last, png(64, 64))
  run.mockImplementationOnce(async ({ args, onLine, log }) => {
    expect(args[0]).toBe('--estimate-memory')
    expect(args).toContain('private shot')
    expect(log?.skip).toBe(true)
    onLine?.('stderr', 'prompt = private shot')
    onLine?.('stderr', 'Memory budget RAM 16000 MiB, VRAM 2048 MiB')
    onLine?.('stderr', 'Estimated minimum with disk paging RAM 1600 MiB, VRAM 3000 MiB')
    onLine?.(
      'stderr',
      'Selected plan exceeds currently available memory. DiT needs at least 1600 MiB RAM and 3000 MiB VRAM with paged weights under this plan',
    )
    return { code: 0, tail: [] }
  })
  const checked = await backend.check!(request, {})
  expect(checked.ok).toBe(false)
  expect(checked.reason).toContain('3000 MiB')
  expect(checked.reason).not.toContain('private')
  expect(run).toHaveBeenCalledOnce()
})
