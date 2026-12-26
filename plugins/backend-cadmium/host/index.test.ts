import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const python = process.env['PICREATION_CADMIUM_PYTHON']
const fixtures = process.env['PICREATION_CADMIUM_FIXTURES']
const ant = 'b3c43c64dad27b8e86c2dc681523d3193d365d2920667d205d7495f042b546d8'
const both = '7300d7d3a0e38ec9fd4d8bf8916a972eac3e5b01d13238d79e0ed8720816af3c'
const spec = { kind: 'colorize' as const, propagate: true, closeGaps: false, corrections: [{ index: 0, x: 0.5, y: 0.5, color: '#12BF34' }] }
const job = (signal: AbortSignal): JobContext => ({ signal, credentials: {}, submitted: () => {}, progress: () => {} })

async function setup(sha256: string, run?: ProcessService['run'], weights?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'cadmium-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const entry: ModelEntry = {
    id: 'cadmium',
    kind: 'other',
    format: 'folder',
    card: { name: 'Cadmium' },
    copies: [],
    modified: 1,
    size: 1388610539,
    sha256,
    path: weights ?? dir,
    downloaded: false,
    source: {},
  }
  const models = { dir, list: () => [entry], onChange: () => () => {} }
  const downloads = { list: () => [], onProgress: () => () => {}, cancel: () => {}, enqueue: () => Promise.reject(new Error('offline')) }
  let backend!: Backend
  const context: Partial<PluginContext> = {
    backends: {
      register: (value) => {
        backend = value
      },
    },
    process: run ? { ...processes, run } : processes,
    python: {
      ready: async () => python ?? 'not-installed',
      onChange: () => () => {},
      install: async () => {},
      derive: async () => ({ added: [] }),
    },
    models: {
      ...models,
      classify: () => {},
      register: async () => {},
      header: async () => null,
      find: () => [],
      offers: (list) => modelOffers({ dataDir: dir, models, downloads, log: () => {} }, list),
    },
  }
  activate(context as PluginContext)
  await new Promise<void>((resolve) => {
    const off = backend.onCatalog(() => {
      off()
      resolve()
    })
  })
  const media = ['color.png', 'ref.png', 'first.png', 'second.png'].map((file) => join(dir, file))
  const request: GenerateRequest = {
    model: 'cadmium',
    kind: 'image',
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
    width: 172,
    height: 128,
    media,
    dir,
    creation: { studio: spec },
  }
  const pictures = async (signal: AbortSignal, ...files: string[]) => {
    const script = fileURLToPath(new URL('../python/test/frames.py', import.meta.url))
    const result = await processes.run({ name: 'Cadmium test', command: python!, args: ['-IB', script, dir, ...files], signal })
    expect(result.code, result.tail.join('\n')).toBe(0)
  }
  return { backend, entry, request, media, pictures }
}

it('requires the official AnT release, and only needs GapCloser when the user enables it', async () => {
  const { backend, request, entry } = await setup('0'.repeat(64))
  const plan = { ...request, planning: true as const }
  const gap = { ...plan, creation: { studio: { ...spec, closeGaps: true } } }
  expect(backend.catalog().ready).toBe(false)
  expect((await backend.check!(plan, {})).reason).toContain('AnT v2')
  entry.sha256 = ant
  expect(backend.catalog()).toMatchObject({
    ready: true,
    local: true,
    models: [{ processorOnly: true, creative: { studio: { kind: 'colorize' } } }],
  })
  expect(backend.library!.state().items).toMatchObject([{ state: 'installed' }, { state: 'available', size: 497500380 }])
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  expect((await backend.check!(gap, {})).reason).toContain('GapCloser')
  entry.sha256 = both
  expect(await backend.check!(gap, {})).toEqual({ ok: true })
  expect(backend.library!.state().items).toMatchObject([{ state: 'installed' }, { state: 'installed' }])
})

it('checks point coordinates, frame indexes and input count even for plans without local files', async ({ signal }) => {
  const { backend, request, media } = await setup(ant)
  const plan = { ...request, planning: true as const }
  const point = spec.corrections[0]!
  for (const bad of [
    request,
    { ...plan, task: 'segment' },
    { ...plan, media: media.slice(0, 2) },
    { ...plan, media: Array<string>(15).fill(media[2]!) },
    { ...plan, mask: 'another.png' },
    { ...plan, references: ['extra.png'] },
    { ...plan, kind: 'video' as const },
    ...[{ x: -0.1 }, { y: NaN }, { color: '#123' }, { index: 2 }, { index: 0.5 }].map((change) => ({
      ...plan,
      creation: { studio: { ...spec, corrections: [{ ...point, ...change }] } },
    })),
  ])
    expect((await backend.check!(bad, {})).ok).toBe(false)
  await expect(backend.generate(plan, job(signal))).rejects.toThrow('目标线稿')
})

it('discards partial frames on cancellation and keeps every input', async () => {
  const controller = new AbortController()
  const { backend, request, media } = await setup(ant, async ({ args, signal }) => {
    await writeFile(join(args.at(-1)!, '1.png'), 'interrupted')
    controller.abort(new Error('cancelled'))
    throw signal?.reason
  })
  for (const path of media) await writeFile(path, 'input')
  await expect(backend.generate(request, job(controller.signal))).rejects.toThrow('cancelled')
  expect((await readdir(request.dir)).sort()).toEqual(['color.png', 'first.png', 'ref.png', 'second.png'])
})

// Optional locked Python environment, independent of model downloads.
it.skipIf(!python)(
  'segments opaque and transparent drawings, preserves ink, and checks dimensions before model loading',
  async ({ signal }) => {
    const { backend, request, media, pictures } = await setup(ant)
    await pictures(signal)
    expect(await backend.check!(request, {})).toEqual({ ok: true })
    const mismatch = { ...request, media: [media[0]!, media[2]!, media[3]!] }
    expect((await backend.check!(mismatch, {})).reason).toContain('尺寸必须一致')
    await expect(backend.generate(mismatch, job(signal))).rejects.toThrow('尺寸必须一致')
    await writeFile(join(request.dir, 'ant_v2_fp32.onnx'), 'changed')
    await expect(backend.generate(request, job(signal))).rejects.toThrow('模型校验失败')
    expect(await readdir(request.dir)).toHaveLength(5)
  },
)

// Opt in with the locked Python and a directory containing both official models-v2 CPU exports. Never downloads.
it.skipIf(!python || !fixtures)(
  'runs GapCloser and AnT on CPU and carries corrected colors to the next drawing',
  { timeout: 180_000 },
  async ({ signal }) => {
    const { backend, request, pictures } = await setup(both, undefined, resolve(fixtures!))
    await pictures(signal)
    // Correct both swatches on the first drawing only. Green is absent from the original palette.
    const corrections = [...spec.corrections, { index: 0, x: 1, y: 1, color: '#12BF34' }]
    request.creation = { studio: { ...spec, closeGaps: true, corrections } }
    const phases: string[] = []
    const result = await backend.generate(request, { ...job(signal), progress: (p) => phases.push(p.phase ?? '') })
    expect(phases.some((s) => s.includes('自动补线 1/'))).toBe(true)
    expect(result.outputs).toMatchObject([
      { width: 172, height: 128 },
      { width: 184, height: 144 },
    ])
    await pictures(signal, ...result.outputs.map((o) => o.file))
  },
)
