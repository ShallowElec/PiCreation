import type { EngineBenchmark, EngineVariant } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import type { BackendInfo, BackendSummary } from './api'
import { defaultRecipe, NOTHING_OFFERED, placesOf } from './image'
import { benchmarkPeers, compareEngines, moreOptions, revisionOptions, workload, type RunSample } from './performance'

const sha256 = '1'.repeat(64)
const model = `sha256:${sha256}`
const recipe = defaultRecipe({ model, tier: 'high', width: 1024, height: 768, count: 1 }, NOTHING_OFFERED)
const work = workload(recipe, [])
const gpu = { name: 'NVIDIA GeForce RTX 4060 Ti', totalBytes: 16 * 2 ** 30 }
const sample = (seconds: number, changes?: Partial<RunSample>): RunSample => ({
  at: 1,
  name: 'M',
  model,
  gpu: gpu.name,
  totalBytes: gpu.totalBytes,
  build: '1',
  work,
  seconds,
  ...changes,
})
const published: EngineBenchmark = {
  source: 'upstream',
  url: 'https://example.org/report',
  gpu: 'RTX 4060 Ti',
  vramGiB: 16,
  seconds: 10,
  phase: 'total',
  output: 'image',
  width: 1024,
  height: 768,
  steps: 30,
  tier: 'high',
  inputs: 0,
}
const variant: EngineVariant = { revision: 'm-v1', name: 'M', format: 'GGUF', precision: 'Q4', sha256 }
const setup = (...engines: Partial<BackendSummary>[]): BackendInfo => ({
  backends: engines.map((b, i) => ({
    id: String(i),
    name: String(i),
    plugin: String(i),
    ready: true,
    local: true,
    build: '1',
    offers: { controls: [], vaes: [], loras: [], samplers: [], schedulers: [] },
    ...b,
  })),
  runsOn: {},
  models: engines.map((_, i) => ({
    id: model,
    name: 'M',
    backend: String(i),
    tiers: ['high'],
    capabilities: ['text-to-image'],
    seconds: 42,
  })),
})

describe('running the same picture here', () => {
  it('uses the local median even over a standard test and compares observed peaks separately from time', () => {
    const variants = [{ ...variant, benchmarks: [published, { ...published, source: 'standard' as const, seconds: 8 }] }]
    const a = { variants, history: [sample(4, { peakBytes: 16 }), sample(60), sample(6, { peakBytes: 10 })] }
    const b = { variants, history: [sample(8, { peakBytes: 12 }), sample(10)] }
    const rows = compareEngines(setup(a, b), model, [gpu], work)
    expect(rows.get('0')).toMatchObject({ seconds: 6, peakBytes: 16, source: 'local', samples: 3, fastest: true, recommended: true })
    expect(rows.get('1')).toMatchObject({ seconds: 9, economical: true })
    const other = compareEngines(setup({ variants }, b), model, [gpu], work)
    expect(other.get('0')).toMatchObject({ seconds: 8, source: 'standard' })
    expect(other.get('0')?.fastest).toBeUndefined()
  })

  it('does not count a different build, weights, inputs, recipe or device as local evidence', () => {
    const history = [
      sample(1, { gpu: `${gpu.name} Laptop GPU` }),
      sample(2, { build: 'old' }),
      sample(3, { totalBytes: gpu.totalBytes / 2 }),
      sample(4, { model: 'other' }),
      sample(5, { work: { ...work, width: 768 } }),
      sample(6, { work: { ...work, steps: 10 } }),
      sample(7, { work: workload(recipe, [{ role: 'reference' }]) }),
      sample(8, { work: workload({ ...recipe, cfg: 1 }, []) }),
    ]
    const info = setup({ history, variants: [{ ...variant, benchmarks: [published] }] })
    expect(compareEngines(info, model, [gpu], work).get('0')).toMatchObject({ source: 'upstream', seconds: 10 })
    expect(compareEngines(info, model, [gpu], workload(recipe, [{ role: 'init' }])).get('0')?.seconds).toBeUndefined()
    expect(compareEngines(info, model, [gpu, gpu], work).get('0')?.seconds).toBeUndefined()
  })

  it.each<Partial<EngineBenchmark>>([
    { phase: 'step' },
    { phase: 'load' },
    { phase: 'dit' },
    { phase: 'warm' },
    { phase: 'cold' },
    { steps: undefined },
    { inputs: 1 },
    { vramGiB: 8 },
    { gpu: 'RTX 4060 Ti Laptop GPU' },
    { output: 'video' },
    { tier: 'turbo' },
    { version: '0.9' },
  ])('keeps %j out of the end-to-end estimate and ranking', (change) => {
    const engine = (t: EngineBenchmark) => ({ engine: { name: 'E', version: '1' }, variants: [{ ...variant, benchmarks: [t] }] })
    const info = setup(engine({ ...published, ...change }), engine(published))
    const rows = compareEngines(info, model, [gpu], work)
    expect(rows.get('0')?.seconds).toBeUndefined()
    expect(rows.get('1')?.fastest).toBeUndefined()
  })

  it('does not predict verified text repair times from a single unchecked pass or group by the words edited', () => {
    const measured = (text: string, verify: boolean, repairs = 0) =>
      workload(
        {
          ...recipe,
          creation: {
            studio: {
              spec: { kind: 'retype', edits: [{ text, box: [0, 0.3, 1, 0.8] }], verify, repairs },
              media: [{ kind: 'image', asset: 'a'.repeat(64) + '.png', width: 1024, height: 768 }],
            },
          },
        },
        [],
      )
    const info = setup({ history: [sample(7, { work: measured('初稿', true, 1) })] })
    const time = (verify: boolean, repairs = 0) =>
      compareEngines(info, model, [gpu], measured('另一行字', verify, repairs)).get('0')?.seconds
    expect(time(true, 1)).toBe(7)
    expect(time(false)).toBeUndefined()
    expect(time(true, 2)).toBeUndefined()
  })

  it('keeps request count and prompt out of each video time but separates clip lengths and frame rates', () => {
    const clip = { ...recipe, output: 'video' as const }
    const info = setup({ history: [sample(7, { work: workload(clip, []) })] })
    const estimate = (changes: Partial<typeof clip>) =>
      compareEngines(info, model, [gpu], workload({ ...clip, ...changes }, [])).get('0')?.seconds
    expect(estimate({ count: 3, prompt: 'different' })).toBe(7)
    expect(estimate({ duration: 10 })).toBeUndefined()
    expect(estimate({ duration: 10, fps: 12 })).toBeUndefined()
  })

  it('does not name a winner for a tie or compare unavailable, cloud or remote engines against this computer', () => {
    const a = { history: [sample(3)] }
    const other = { history: [sample(1)] }
    const rows = compareEngines(
      setup(a, a, { ...other, ready: false }, { ...other, cloud: true }, { ...other, machine: 'pc' }),
      model,
      [gpu],
      work,
    )
    expect([...rows.values()].some((v) => v.fastest || v.recommended)).toBe(false)
    expect(rows.has('3') || rows.has('4')).toBe(false)
    const one = compareEngines(setup(a, other), model, [gpu], work, (id) => id === '1')
    expect(one.get('0')?.recommended).toBe(true)
    expect(one.get('0')?.fastest).toBeUndefined()
  })

  it('recommends an installed build for this computer without calling it the fastest on declared times', () => {
    const info = setup(
      {},
      { library: { items: [{ kind: 'engine', id: 'cuda', name: 'CUDA', state: 'installed', recommended: true, active: true }] } },
    )
    const row = compareEngines(info, model, [gpu]).get('1')
    expect(row?.recommended).toBe(true)
    expect(row?.fastest).toBeUndefined()
    expect(row?.seconds).toBeUndefined()
  })

  it('uses the exact engine id until weights are identified, then rejects a conflicting file hash', () => {
    const info = setup({ variants: [{ ...variant, model: 'm', benchmarks: [published] }] })
    const m = info.models[0]!
    m.id = 'm'
    expect(compareEngines(info, 'm', [gpu], work).get('0')?.seconds).toBe(10)
    m.sha256 = '2'.repeat(64)
    expect(compareEngines(info, 'm', [gpu], work).get('0')?.seconds).toBeUndefined()
  })

  it('does not call a workflow faster when it ignores the requested step count', () => {
    const info = setup({ history: [sample(1)] }, { history: [sample(3)] })
    info.models[0]!.takes = ['prompt', 'size']
    expect(compareEngines(info, model, [gpu], work).get('0')?.fastest).toBeUndefined()
  })

  it('keeps different precisions and quality mappings out of a speed ranking', () => {
    const one = { history: [sample(2)], variants: [variant] }
    const two = { history: [sample(1)], variants: [{ ...variant, precision: 'FP16' }] }
    const info = setup(one, two)
    expect(compareEngines(info, model, [gpu], work).get('1')?.fastest).toBeUndefined()
    const mapped = setup(one, { ...two, variants: [variant] })
    mapped.models[1]!.levels = { high: 'turbo' }
    expect(compareEngines(mapped, model, [gpu], work).get('1')?.fastest).toBeUndefined()
  })
})

describe('local choices for one model revision', () => {
  const revision = 'qwen-image-2.1'
  const edition = (id: string, precision = 'BF16') => ({
    revision,
    name: 'Qwen Image 2.1',
    format: 'GGUF',
    model: id,
    offer: id,
    precision,
  })
  const item = (id: string, size?: number) => ({
    id,
    kind: 'model' as const,
    state: 'available' as const,
    name: 'Qwen Image 2.1',
    ...(size === undefined ? {} : { size }),
  })
  const empty = (bytes?: number) => {
    const info = setup(
      { ready: false, noModels: true, variants: [{ ...edition('ncnn'), format: 'NCNN' }], library: { items: [item('ncnn', 500)] } },
      { ready: false, noModels: true, variants: [edition('q4', 'Q4_K')], library: { items: [item('q4', bytes)] } },
    )
    info.models = []
    return info
  }

  it('prefers a smaller known download only until another engine can already run, without changing a saved location', () => {
    const info = empty(80)
    info.runsOn = { ncnn: '0' }
    expect(revisionOptions(info, revision, [])).toMatchObject([
      { state: 'available', remainingBytes: 80, recommended: true },
      { state: 'available', remainingBytes: 500 },
    ])
    info.backends[0]!.ready = true
    info.models.push({ backend: '0', id: 'ncnn', name: 'Qwen', tiers: [], capabilities: ['text-to-image'] })
    const rows = revisionOptions(info, revision, [])
    expect(rows[0]).toMatchObject({ state: 'ready', remainingBytes: 0, recommended: true, model: { id: 'ncnn' } })
    expect(rows[1]?.recommended).toBeUndefined()
    expect(rows[0]?.fastest).toBeUndefined()
    expect(info.runsOn).toEqual({ ncnn: '0' })
    expect(placesOf(info, 'q4')).toEqual([])
  })

  it.each([undefined, 500])('does not invent a download winner with missing or equal size (%s)', (size) => {
    const rows = revisionOptions(empty(size), revision, [])
    expect(rows).toHaveLength(2)
    expect(rows.some((row) => row.recommended)).toBe(false)
  })

  it('reports remaining bytes for paused transfers and retains the reason for a failed download', () => {
    const info = empty(80)
    info.backends[0]!.library!.items[0] = { ...item('ncnn', 500), state: 'downloading', paused: true, progress: { fraction: 0.8 } }
    info.backends[1]!.library!.items[0] = { ...item('q4', 80), state: 'failed', problem: '磁盘空间不足' }
    const rows = revisionOptions(info, revision, [gpu], work)
    expect(rows).toMatchObject([
      { state: 'paused', remainingBytes: 100 },
      { state: 'failed', problem: '磁盘空间不足' },
    ])
    expect(rows.some((row) => row.recommended || row.seconds)).toBe(false)
  })

  it('excludes unrelated revisions, hidden models, unverified servers and machines that cannot run here', () => {
    const offer = { variants: [edition('ncnn')], library: { items: [item('ncnn')] } }
    const elsewhere = setup(
      { ...offer, machine: 'other' },
      { ...offer, cloud: true },
      { ...offer, billed: true },
      { ...offer, local: undefined },
      { ...offer, library: { ...offer.library, unsupported: '系统不兼容' } },
      { ...offer, unoffered: ['ncnn'] },
      { ...offer, variants: [{ ...edition('ncnn'), revision: `${revision}-turbo` }] },
      offer,
      offer,
    )
    elsewhere.models = [
      { ...elsewhere.models[7]!, id: 'ncnn', unfit: '显存不足' },
      { ...elsewhere.models[8]!, id: 'ncnn', approval: 'waiting' },
    ]
    expect(revisionOptions(elsewhere, revision, [gpu])).toEqual([])
  })

  it('does not call installed weights runnable until the engine lists them and accepts this task', () => {
    const info = empty(80)
    info.backends[0]!.library!.items[0]!.state = 'installed'
    info.backends[1]!.ready = true
    info.models = [{ id: 'q4', name: 'Qwen', backend: '1', capabilities: ['text-to-image'], tiers: [] }]
    const rows = revisionOptions(info, revision, [gpu], work, () => '不支持参考图')
    expect(rows.map((r) => r.state)).toEqual(['blocked', 'blocked'])
    expect(rows.find((r) => r.model)?.problem).toBe('不支持参考图')
    expect(rows.some((r) => r.recommended)).toBe(false)
  })

  it('separates a published peak from a local time and compares only the same precision at the same settings', () => {
    const report = { ...published, peakBytes: 777 }
    const info = setup(
      { variants: [{ ...edition('a'), benchmarks: [report] }], history: [sample(6, { model: 'a' })] },
      { variants: [edition('b')], history: [sample(9, { model: 'b' })] },
    )
    info.models[0]!.id = 'a'
    info.models[1]!.id = 'b'
    const [row] = revisionOptions(info, revision, [gpu], work)
    expect(row).toMatchObject({ seconds: 6, source: 'local', fastest: true, published: { seconds: 10, peakBytes: 777 } })
    expect(row?.peakBytes).toBeUndefined()
    info.backends[1]!.variants = [edition('b', 'Q4_K')]
    expect(revisionOptions(info, revision, [gpu], work).some((r) => r.fastest)).toBe(false)
    expect(revisionOptions(info, revision, [gpu], { ...work, steps: 9 }).some((r) => r.seconds || r.published)).toBe(false)
  })

  it('never estimates GPU time for a processor-only edition or for an unconfirmed engine version', () => {
    const info = setup({ variants: [{ ...variant, benchmarks: [{ ...published, version: '1.5' }] }] })
    expect(compareEngines(info, model, [gpu], work).get('0')?.seconds).toBeUndefined()
    info.backends[0]!.history = [sample(8)]
    info.models[0]!.processorOnly = true
    expect(revisionOptions(info, variant.revision, [gpu], work)[0]?.seconds).toBeUndefined()
  })
})

it('compares the two arms of a published warm test only in details, separate from other charts or quantizations', () => {
  const warm = { ...published, phase: 'warm' as const }
  const row = { ...variant, benchmarks: [warm] }
  const info = setup(
    { variants: [row] },
    { variants: [{ ...row, benchmarks: [{ ...warm, seconds: 8 }] }] },
    { variants: [{ ...row, precision: 'Q8' }] },
    { variants: [{ ...row, benchmarks: [{ ...warm, url: 'https://example.org/other' }] }] },
  )
  expect(benchmarkPeers(info, '0', variant, warm)).toMatchObject([{ backend: { id: '1' }, benchmark: { seconds: 8 } }])
  expect(compareEngines(info, model, [gpu], work).get('1')?.seconds).toBeUndefined()
})

it('relates downloads by explicit revision, never by family or name, and never adds them to runnable places', () => {
  const alternate = { ...variant, precision: 'BF16', format: 'safetensors', sha256: '2'.repeat(64), offer: 'new' }
  const item = { kind: 'model' as const, state: 'available' as const, name: 'M', size: 555, id: 'new' }
  const info = setup(
    { variants: [variant] },
    {
      variants: [alternate, { ...alternate, offer: 'base', revision: 'm-base' }],
      library: { items: [item, { ...item, id: 'base' }] },
    },
  )
  info.models.pop()
  expect(moreOptions(info, model, [gpu])).toMatchObject([{ variant: { precision: 'BF16' }, item: { size: 555 } }])
  expect(placesOf(info, model)).toEqual(['0'])
  info.models.push({ ...info.models[0]!, id: `sha256:${alternate.sha256}`, backend: '1' })
  expect(moreOptions(info, model, [gpu])).toMatchObject([{ model: { backend: '1' } }])
  expect(placesOf(info, model)).toEqual(['0'])
})
