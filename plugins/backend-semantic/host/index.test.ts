import { mkdtemp, readdir, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext, ProcessService } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const python = process.env['PICREATION_SEMANTIC_PYTHON']
const weights = process.env['PICREATION_SEMANTIC_MODEL']
const sample = process.env['PICREATION_SEMANTIC_INPUT']
const sha256 = '086b04b2e7da7cc98aa4621b70c7291608aa9d187357b98d03bd4d6533ed5a17'
const spec = { kind: 'concept' as const, query: 'red cup', threshold: 0.5, limit: 2 }
const job = (signal: AbortSignal): JobContext => ({ signal, progress: () => {}, submitted: () => {}, credentials: {} })

// Distinct 64x64 PNGs make it possible to check that both files move with the right score.
function png(color: 0 | 6, start = 0, end = 64) {
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const size = Buffer.alloc(4),
      crc = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, crc])
  }
  const depth = color ? 4 : 1
  const row = Buffer.alloc(64 * depth + 1).fill(255, 1 + start * depth, 1 + end * depth)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from([0, 0, 0, 64, 0, 0, 0, 64, 8, color, 0, 0, 0])),
    chunk('IDAT', deflateSync(Buffer.concat(Array<Buffer>(64).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function setup(run?: ProcessService['run'], real = false) {
  const root = await mkdtemp(join(tmpdir(), 'semantic-test-'))
  onTestFinished(() => rm(root, { force: true, recursive: true }))
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const path = real ? resolve(weights!) : join(root, 'efficientsam3_efficientvit.pt')
  const model: ModelEntry = {
    id: 'ev-m',
    kind: 'other',
    format: 'ckpt',
    path,
    sha256,
    size: 468394477,
    copies: [],
    modified: 0,
    downloaded: false,
    source: {},
    card: { name: 'EV-M' },
  }
  const input = real ? resolve(sample!) : join(root, 'source.png')
  const dir = join(root, 'out-')
  if (!real) {
    await writeFile(input, png(6))
    await writeFile(path, '')
    await truncate(path, model.size) // Sparse, the right size but not an authorized checkpoint.
  }
  let backend!: Backend
  const context: Partial<PluginContext> = {
    backends: {
      register: (b) => {
        backend = b
      },
    },
    models: {
      dir: root,
      list: () => [model],
      find: () => [],
      onChange: () => () => {},
      register: async () => {},
      classify: () => {},
      header: async () => null,
      offers: () => {
        throw new Error('restricted weights must never be offered for download')
      },
    },
    python: {
      ready: async () => python ?? 'uninstalled',
      install: async () => {},
      derive: async () => ({ added: [] }),
      onChange: () => () => {},
    },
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
    model: 'efficientsam3-ev-m',
    kind: 'image',
    media: [input],
    creation: { studio: spec },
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
    width: 64,
    height: 64,
    dir: await mkdtemp(dir),
  }
  return { backend, model, request }
}

it('requires the authorized full EV-M release, not a matching filename, a stage-one model or a SAM checkpoint', async () => {
  const { backend, model, request } = await setup()
  model.sha256 = '1'.repeat(64)
  const missing = backend.catalog()
  expect(missing.ready).toBe(false)
  expect(missing.problem).toContain('非商业科研')
  expect(missing.problem).toContain('facebookresearch/sam3')
  expect(missing.problem).toContain('efficientsam3_efficientvit.pt')
  expect((await backend.check!(request, {})).ok).toBe(false)
  model.sha256 = sha256
  expect(backend.catalog()).toMatchObject({
    local: true,
    ready: true,
    models: [{ processorOnly: true, capabilities: ['studio-image'], creative: { studio: { kind: 'concept', maxInputs: 1 } } }],
  })
})

it('plans future images but rejects missing files at run time, unsupported tasks, extra inputs and invalid phrases', async () => {
  const { backend, request } = await setup()
  const plan = { ...request, planning: true as const, media: ['future'] }
  expect(await backend.check!(plan, {})).toEqual({ ok: true })
  const boundary = { ...spec, query: 'a'.repeat(120), threshold: 0, limit: 12 }
  expect(await backend.check!({ ...plan, creation: { studio: boundary } }, {})).toEqual({ ok: true })
  const invalidSpecs = [
    { query: '红杯子' },
    { query: ' ' },
    { query: '123' },
    { query: 'cup\nsecond' },
    { query: 'cup\0' },
    { query: 'a'.repeat(121) },
    { threshold: NaN },
    { threshold: -0.1 },
    { threshold: 1.1 },
    { limit: 0 },
    { limit: 13 },
    { limit: 1.5 },
    { extra: true },
  ]
  for (const invalid of [
    { ...plan, planning: undefined },
    { ...plan, model: 'other' },
    { ...plan, task: 'segment' },
    { ...plan, media: ['a', 'b'] },
    { ...plan, references: ['other'] },
    { ...plan, width: 4097 },
    ...invalidSpecs.map((change) => ({ ...plan, creation: { studio: { ...spec, ...change } } })),
  ])
    expect((await backend.check!(invalid, {})).ok).toBe(false)
})

it('aligns both PNG sets with back-to-front instances without passing the phrase to the command line', async ({ signal }) => {
  const instances = [
    { score: 0.68, box: [0, 0, 0.5, 1] },
    { score: 0.92, box: [0.5, 0, 1, 1] },
  ]
  const { backend, request } = await setup(async ({ args, onLine }) => {
    expect(args.join(' ')).not.toContain(spec.query)
    const dir = args.at(-1)!
    const path = join(dir, 'request.json')
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ ...spec, sha256 })
    await rm(path)
    await writeFile(join(dir, 'preview.png'), png(6))
    for (const [rank, left] of [
      [1, 32],
      [2, 0],
    ] as const) {
      await writeFile(join(dir, `layer-${rank}.png`), png(6, left, left + 32))
      await writeFile(join(dir, `mask-${rank}.png`), png(0, left, left + 32))
    }
    onLine?.('stdout', `done ${JSON.stringify({ width: 64, height: 64, instances })}`)
    return { code: 0, tail: [] }
  })
  request.creation = { studio: { ...spec, query: `  ${spec.query}  ` } }
  const made = await backend.generate(request, job(signal))
  expect(made.studioData).toEqual({ instances })
  expect(made.outputs.map((o) => basename(o.file))).toEqual(['preview.png', 'layer-2.png', 'layer-1.png', 'mask-2.png', 'mask-1.png'])
  const files = await Promise.all(made.outputs.map((o) => readFile(o.file)))
  expect(files).toEqual([png(6), png(6, 0, 32), png(6, 32, 64), png(0, 0, 32), png(0, 32, 64)])
})

it('rejects malformed instance data even when all the reported PNGs are present', async ({ signal }) => {
  const hit = { score: 0.75, box: [0, 0, 1, 1] }
  let instances: unknown[]
  const { backend, request } = await setup(async ({ args, onLine }) => {
    const dir = args.at(-1)!
    await writeFile(join(dir, 'preview.png'), png(6))
    for (let rank = 1; rank <= instances.length; rank++) {
      await writeFile(join(dir, `layer-${rank}.png`), png(6))
      await writeFile(join(dir, `mask-${rank}.png`), png(0))
    }
    onLine?.('stdout', `done ${JSON.stringify({ width: 64, height: 64, instances })}`)
    return { code: 0, tail: [] }
  })
  for (instances of [
    [],
    [null],
    [hit, hit, hit],
    [hit, { ...hit, score: 0.6 }],
    [{ ...hit, score: spec.threshold }],
    [{ ...hit, score: 1.01 }],
    [{ ...hit, score: '0.9' }],
    [{ ...hit, box: [0, 0, 1, 1, 1] }],
    [{ ...hit, box: [0, 0, 1, 1.1] }],
    [{ ...hit, box: [0, 1, 1, 1] }],
    [{ ...hit, box: [1, 0, 0, 1] }],
    [{ ...hit, file: 'unexpected.png' }],
  ]) {
    await expect(backend.generate(request, job(signal))).rejects.toThrow('不完整')
    expect(await readdir(request.dir)).toEqual([])
  }
})

it.each([
  ['no match', '降低置信度'],
  ['cancelled', 'cancelled'],
  ['missing mask', '不完整'],
  ['malformed report', '语义选区失败'],
])('removes incomplete files on %s and never exposes the raw diagnostic', async (reason, message) => {
  const controller = new AbortController()
  const { backend, request } = await setup(async ({ args, onLine }) => {
    const dir = args.at(-1)!
    await writeFile(join(dir, 'preview.png'), png(6))
    await writeFile(join(dir, 'layer-1.png'), png(6))
    if (reason === 'cancelled') controller.abort(new Error('cancelled'))
    const report = JSON.stringify({ width: 64, height: 64, instances: [{ box: [0, 0, 1, 1], score: 0.75 }] })
    onLine?.('stdout', `done ${reason === 'malformed report' ? `NaN: ${spec.query}` : report}`)
    return { code: reason === 'no match' ? 6 : 0, tail: [`private: ${spec.query}`] }
  })
  const error = await backend.generate(request, job(controller.signal)).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).toContain(message)
  expect(String(error)).not.toContain(spec.query)
  expect(JSON.stringify(error)).not.toContain(spec.query)
  expect(await readdir(request.dir)).toEqual([])
})

it.skipIf(!python)('checks the actual local bytes before reading a changed .pt file', { timeout: 60_000 }, async ({ signal }) => {
  const { backend, request } = await setup()
  await expect(backend.generate(request, job(signal))).rejects.toThrow('模型校验失败')
  expect(await readdir(request.dir)).toEqual([])
})

// Explicitly opt in with an authorized EV-M file, the locked Python and a local photo of a cup (or supply its query).
it.skipIf(!python || !weights || !sample)(
  'segments a local photo with the authorized EV-M checkpoint',
  { timeout: 120_000 },
  async ({ signal }) => {
    const { backend, request } = await setup(undefined, true)
    request.creation = { studio: { ...spec, query: process.env['PICREATION_SEMANTIC_QUERY'] ?? 'cup', threshold: 0.25 } }
    const made = await backend.generate(request, job(signal))
    const hits = made.studioData!.instances!
    expect(hits.length).toBeGreaterThan(0)
    expect(made.outputs).toHaveLength(1 + 2 * hits.length)
    for (const hit of hits) expect(hit.score).toBeGreaterThan(0.25)
  },
)
