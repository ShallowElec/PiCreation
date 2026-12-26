import { mkdir, mkdtemp, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses, modelOffers } from '@picreation/kernel/testing'
import type {
  Backend,
  GenerateRequest,
  GpuDevice,
  JobContext,
  ModelEntry,
  ModelOffer,
  PluginContext,
  ProcessService,
} from '@picreation/plugin-api'
import { expect, it, onTestFinished, vi } from 'vitest'
import { activate } from './index.ts'
import { video } from './video.ts'

vi.mock('node:os', async (original) => {
  const os = await original<object>()
  return { ...os, totalmem: vi.fn(() => 24 * 2 ** 30) }
})

const python = process.env['PICREATION_RETARGET_PYTHON']
const ffmpeg = process.env['PICREATION_RETARGET_FFMPEG']
const fixtures = process.env['PICREATION_RETARGET_FIXTURES']
const gpu: GpuDevice = { index: 0, vendor: 'nvidia', name: 'RTX', driver: '580.98', computeCapability: '8.9', totalBytes: 12 * 2 ** 30 }
const job = (signal: AbortSignal): JobContext => ({ signal, progress: () => {}, submitted: () => {}, credentials: {} })

async function setup(device = gpu, root?: string) {
  if (!root) {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' }, arch: { value: 'x64' } }))
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
  }
  const dir = await mkdtemp(join(tmpdir(), 'one-to-all-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const dataDir = root ?? dir
  let backend!: Backend
  let offers!: () => ModelOffer[]
  const entries: ModelEntry[] = []
  const listeners = new Set<() => void>()
  const models = {
    dir: dataDir,
    list: () => entries,
    onChange: (fn: () => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const downloads = { list: () => [], enqueue: () => Promise.reject(new Error('offline')), onProgress: () => () => {}, cancel: () => {} }
  const release = vi.fn()
  const context: Partial<PluginContext> = {
    dataDir,
    components: { need: async () => ffmpeg ?? 'ffmpeg', env: async () => ({}), provide: () => {} },
    backends: {
      register: (b) => {
        backend = b
      },
    },
    python: {
      ready: async () => python ?? 'no-runtime',
      onChange: () => () => {},
      install: async () => {},
      derive: async () => ({ added: [] }),
    },
    gpu: { devices: async () => [device], acquire: async () => ({ release }), onReclaim: () => () => {}, holding: () => {} },
    process: processes,
    models: {
      ...models,
      classify: () => {},
      register: async () => {},
      header: async () => null,
      find: () => [],
      offers: (list) => {
        offers = list
        return modelOffers({ models, downloads, dataDir, log: () => {} }, list)
      },
    },
  }
  activate(context as PluginContext)
  await backend.library!.refresh()
  const initialSize = backend.library!.state().items[0]?.size
  const offer = offers()[0]!
  for (const f of offer.files) {
    const path = join(dataDir, f.file)
    if (f.into === 'data') {
      if (!root) {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, '')
        await truncate(path, f.size)
      }
      continue
    }
    const onnx = path.endsWith('.onnx')
    if (onnx && entries.some((e) => e.path === dirname(path))) continue
    entries.push({
      id: f.file,
      kind: 'other',
      path: onnx ? dirname(path) : path,
      copies: [],
      modified: 1,
      downloaded: false,
      source: {},
      card: { name: f.name },
      format: onnx ? 'folder' : 'safetensors',
      size: f.size,
      sha256: onnx ? '592fa6f36583bf53c8bf727502278cea9fef94a912968b940b7d440c49686a29' : f.sha256,
    })
  }
  const update = () => listeners.forEach((fn) => fn())
  update()
  const request: GenerateRequest = {
    model: offer.id,
    kind: 'video',
    dir,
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
    seed: 0,
    width: 480,
    height: 832,
    duration: 1,
    fps: 16,
    media: [join(dataDir, 'character.png'), join(dataDir, 'motion.mp4')],
    creation: { studio: { kind: 'retarget', steps: 2 } },
  }
  return { backend, request, entries, offer, update, initialSize, context: context as PluginContext, release }
}

it('blocks the model download as well as generation when native BF16 is unavailable', async () => {
  const { backend, request } = await setup({ ...gpu, computeCapability: '7.5' })
  expect(backend.catalog().ready).toBe(false)
  expect(backend.library!.state().unsupported).toMatch(/NVIDIA/)
  expect(() => backend.library!.download(request.model)).toThrow(/NVIDIA/)
  expect((await backend.check!({ ...request, planning: true }, {})).ok).toBe(false)
})

it('refuses the full kit before enqueuing any files on a machine with insufficient RAM', async () => {
  vi.mocked(totalmem).mockReturnValue(8 * 2 ** 30)
  onTestFinished(() => {
    vi.mocked(totalmem).mockReset()
  })
  const { backend, request, initialSize } = await setup()
  expect(initialSize).toBe(30158393366)
  expect(() => backend.library!.download(request.model)).toThrow('内存')
})

it('cannot run on a partial kit or an unrelated checkpoint renamed to look like v2', async () => {
  const { backend, entries, update, offer } = await setup()
  expect(
    offer.files.every(
      (f) => /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[a-f0-9]{40}\//.test(f.urls[0]!) && /^[a-f0-9]{64}$/.test(f.sha256),
    ),
  ).toBe(true)
  expect(backend.library!.state().items[0]?.state).toBe('installed')
  const shard = entries[0]!
  entries[0] = { ...shard, sha256: '0'.repeat(64) }
  update()
  expect(backend.catalog().models[0]?.note).toContain('1.3B-v2')
  entries[0] = shard
  entries.pop()
  update()
  expect(backend.catalog().models[0]?.note).toContain('DWPose')
})

it('allows plans with future media but rejects unsupported clocks, settings and absent files on a real run', async () => {
  const { backend, request } = await setup()
  const plan = { ...request, planning: true as const }
  for (const invalid of [
    request,
    { ...plan, fps: 24 },
    { ...plan, duration: 60.0625 },
    { ...plan, duration: 1.01 },
    { ...plan, width: 832 },
    { ...plan, task: 'image-to-video' },
    { ...plan, media: ['only-one'] },
    { ...plan, mask: 'mask' },
    { ...plan, firstFrame: 'extra' },
    ...[0, 1.5, 61].map((steps) => ({ ...plan, creation: { studio: { kind: 'retarget' as const, steps } } })),
  ]) {
    expect((await backend.check!(invalid, {})).ok).toBe(false)
  }
  expect(await backend.check!({ ...plan, duration: 60 }, {})).toEqual({ ok: true })
  expect(await backend.check!({ ...plan, width: 832, height: 480, duration: 17 / 16 }, {})).toEqual({ ok: true })
})

async function sample(processes: ProcessService, output: string, audio: boolean) {
  const sound = audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=0.75', '-c:a', 'aac'] : []
  const args = ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=32:duration=1.0625', ...sound, '-c:v', 'mpeg4', output]
  const result = await processes.run({ name: 'FFmpeg test clip', command: ffmpeg!, args })
  expect(result.code, result.tail.join('\n')).toBe(0)
}

it.skipIf(!ffmpeg).each([true, false])('round trips a 17-frame clip and preserves its audio presence (%s)', async (audio) => {
  const { context, request } = await setup()
  const path = request.media![1]!
  await sample(context.process, path, audio)
  await expect(video(context, path, 16)).rejects.toThrow('时长')
  const source = await video(context, path, 17)
  const raw = join(request.dir, 'motion.bgr')
  const file = join(request.dir, 'result.mp4')
  await source.decode(raw, 96, 64)
  await source.encode(raw, file, 96, 64)
  const info: string[] = []
  const probe = await context.process.run({
    name: 'check result',
    command: join(dirname(ffmpeg!), 'ffprobe'),
    args: ['-v', 'error', '-show_entries', 'stream=duration,codec_type,nb_frames', '-of', 'csv=p=0', file],
    onLine(stream, line) {
      if (stream === 'stdout') info.push(line)
    },
  })
  expect(probe.code).toBe(0)
  expect(info).toContain('video,1.062500,17')
  expect(info.some((line) => line.startsWith('audio,1.062500,'))).toBe(audio)
})

it.skipIf(!ffmpeg)('releases the GPU and discards raw frame and prompt files if cancelled during inference', async () => {
  const { context, request, backend, release } = await setup()
  const abort = new AbortController()
  await writeFile(request.media![0]!, 'picture')
  await sample(context.process, request.media![1]!, false)
  const before = await readdir(request.dir)
  const run = context.process.run.bind(context.process)
  context.process.run = async (spec) => {
    if (spec.command !== (python ?? 'no-runtime')) return run(spec)
    abort.abort(new Error('stopped'))
    throw abort.signal.reason
  }
  await expect(backend.generate({ ...request, duration: 17 / 16 }, job(abort.signal))).rejects.toThrow('stopped')
  expect(release).toHaveBeenCalledOnce()
  expect(await readdir(request.dir)).toEqual(before)
})

it.skipIf(!python)('runs both guidance branches and overlapping windows through a small real CPU network', { timeout: 60000 }, async () => {
  const { context } = await setup()
  const script = fileURLToPath(new URL('../python/test/pipeline.py', import.meta.url))
  const { code, tail } = await context.process.run({
    name: 'One-to-All CPU test',
    command: python!,
    args: ['-IB', script],
    env: { HF_HUB_OFFLINE: '1' },
  })
  expect(code, tail.join('\n')).toBe(0)
})

// Offline only. Supply the kit's retarget/ tree (including tokenizer/spiece.model), character.png and
// one second of single-person motion.mp4. The worker checks the actual bytes of every imported model.
it.skipIf(!fixtures || !python || !ffmpeg)(
  'retargets a real donor with the original v2 weights on CUDA',
  { timeout: 900000 },
  async ({ signal }) => {
    const { backend, request } = await setup(gpu, resolve(fixtures!))
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const phases: string[] = []
    const { outputs, seed } = await backend.generate(request, { ...job(signal), progress: (p) => phases.push(p.phase ?? '') })
    expect(seed).toBe(0)
    expect(phases).toContain('提取全身姿态')
    expect(phases).toContain('迁移动作 2 / 2')
    expect(outputs).toMatchObject([{ kind: 'video', width: 480, height: 832, mime: 'video/mp4', fps: 16, duration: 1 }])
    expect(await readdir(dirname(outputs[0]!.file))).toEqual(['animation.mp4'])
  },
)
