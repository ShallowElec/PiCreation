import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KeptRuns, lacks } from './keptRuns'
import { defaultRecipe } from './shared/image'
import { newScene } from './shared/scene3d'
import { studioDefault } from './shared/studio'

/** Which writes, and which renames from one path to another, fail as on a full disk, or as the app is killed before them. */
const disk = vi.hoisted((): { refuses?: ((path: string, to?: string) => boolean) | undefined } => ({}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  const refused = () => Promise.reject(Object.assign(new Error('ENOSPC: refused'), { code: 'ENOSPC' }))
  return {
    ...fs,
    writeFile: ((...args) => (disk.refuses?.(String(args[0])) ? refused() : fs.writeFile(...args))) as typeof fs.writeFile,
    rename: (from: string, to: string) => (disk.refuses?.(from, to) ? refused() : fs.rename(from, to)),
  }
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-kept-'))
})
afterEach(async () => {
  disk.refuses = undefined
  await rm(dir, { recursive: true, force: true })
})

const recipe = defaultRecipe(
  { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
)

describe('KeptRuns.open', () => {
  const to = { backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' }
  const job = { node: 'a', recipe, inputs: [] }
  const paid = { id: 'r1', at: 10, to, title: '生成', node: 'a', of: { kind: 'generate', job, index: 0 } }
  /** What an unreleased build kept of a job beside its run, and of one called off. */
  const lookup = { ...to, reference: { operation: 'video', id: 'remote-1' } }
  const run = { job, results: [], index: 0, sent: true, state: { id: 'token' } }
  const cancellation = { version: 1, id: 'r1', node: 'a', account: 'ann', index: 0, platform: '云平台', at: 10, lookup }

  it.each<[string, object, object]>([
    ['the app was killed on as it left as one nobody knows arrived', { paid: { ...paid, status: 'sending' } }, { status: 'unknown' }],
    ['was being called off as one still to be asked about', { paid: { ...paid, status: 'cancelling' } }, { status: 'stopped' }],
    ['an unreleased build kept with its run as one the platform has', { ...run, lookup }, { status: 'sent', state: run.state, to }],
    [
      'an unreleased build was calling off as one still to be asked about',
      { cancellation: { ...cancellation, status: 'cancelling' } },
      { status: 'stopped', to },
    ],
  ])('reads a request that %s', async (_, entry, read) => {
    const file = join(dir, 'runs.json')
    await writeFile(file, JSON.stringify([entry]))
    const kept = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(kept.paid()).toEqual([expect.objectContaining({ node: 'a', title: '生成', ...read })])
  })

  it('recovers old queued, paid, made and failed recipes while fetching only the design actually submitted', async () => {
    const file = join(dir, 'runs.json')
    const box = { label: 'object', caption: '灯塔', bbox: [0, 0.3, 0.9, 1] }
    const regions = [box, { ...box, hidden: true, caption: '草稿' }]
    const old = { ...recipe, plugins: { 'picreation.backend-moss': { regions } } }
    const current = { ...recipe, creation: { regions } }
    const queued = { ...job, recipe: old }
    const result = { asset: `${'a'.repeat(64)}.png`, width: 64, height: 64, made: { recipe: old, inputs: [] } }
    const request = { model: recipe.model, plugins: { 'picreation.diffusion-servers': { regions: [{ ...box, hidden: false }], extra: 1 } } }
    const entries = [
      { ...run, job: queued, results: [result] },
      { paid: { ...paid, status: 'sent', state: run.state, request, of: { ...paid.of, job: queued } } },
      { finished: { node: 'b', results: [result], shown: 1 } },
      { failed: { node: 'c', kind: 'generate', message: '中断', from: { recipe: { ...old, count: 0 }, inputs: [] } } },
    ]
    await writeFile(file, JSON.stringify(entries))
    const kept = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(kept.list()[0]?.job.recipe).toEqual(current)
    expect(kept.list()[0]?.results[0]?.made?.recipe).toEqual(current)
    expect(kept.finished()[0]?.results[0]?.made?.recipe).toEqual(current)
    expect(kept.failures()[0]?.from).toEqual({ recipe: { ...current, count: 0 }, inputs: [] })
    const order = kept.paid()[0]!
    expect(order.of).toEqual({ ...paid.of, job: { ...job, recipe: current } })
    expect(order.request).toEqual({
      model: recipe.model,
      creation: { regions: [box] },
      plugins: { 'picreation.diffusion-servers': { extra: 1 } },
    })
    await kept.save()
    const again = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(again.paid()).toEqual([order])
    expect(again.list()).toEqual(kept.list())
  })

  it('keeps editable source data with the job, never with the request used to retrieve a paid result', async () => {
    const file = join(dir, 'runs.json')
    const drawing = { kind: 'lineart', strokes: [], base: `${'b'.repeat(64)}.png` }
    const request = { model: recipe.model, creation: { transparent: true } }
    await writeFile(file, JSON.stringify([{ ...run, job: { ...job, drawing } }, { paid: { ...paid, request, status: 'sent' } }]))
    const kept = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(kept.list()[0]?.job.drawing).toEqual(drawing)
    expect(kept.paid()[0]?.request).toEqual(request)
  })

  it('keeps unsent studio snapshots, recovered layers and submitted settings distinct across two starts', async () => {
    const file = join(dir, 'runs.json')
    const media = [{ asset: `${'1'.repeat(64)}.png`, kind: 'image' as const, width: 64, height: 64 }]
    const spec = { kind: 'layerd' as const, layers: 2 }
    const studio = { spec, media }
    const source = { ...recipe, creation: { studio } }
    const queued = { ...job, recipe: source }
    const layer = { asset: `${'3'.repeat(64)}.png`, name: '山', x: 0, y: 0, opacity: 1, scale: 1, visible: false }
    const result = { asset: `${'2'.repeat(64)}.png`, width: 64, height: 64, layers: [layer], made: { recipe: source, inputs: [], at: 3 } }
    const finished = { node: job.node, results: [result], shown: 1 }
    const unsent = { job: queued, results: [], index: 0 }
    const request = { model: recipe.model, creation: { studio: spec } }
    const order = { ...paid, status: 'sent', state: run.state, request }
    await writeFile(file, JSON.stringify([unsent, { finished }, { paid: order }]))
    for (let i = 0; i < 2; i++) {
      const kept = await KeptRuns.open(file, (error) => {
        throw error
      })
      expect(kept.list()).toEqual([unsent])
      expect(kept.paid()).toEqual([order])
      expect(kept.finished()).toEqual([finished])
      await kept.save()
    }
    const params = { name: '山', recipe: source, current: 0, size: 200, results: [result] }
    const document = { nodes: { a: { id: 'a', type: 'image', position: { x: 0, y: 0 }, params } }, edges: {} }
    const other = { ...result, layers: [{ ...layer, visible: true }] }
    expect(lacks(document, { ...finished, results: [other] })).toBe(true)
    const revised = { ...source, creation: { studio: { ...studio, media: [{ ...media[0]!, asset: `${'4'.repeat(64)}.png` }] } } }
    const changed = { ...result, made: { ...result.made, recipe: revised } }
    expect(lacks(document, { ...finished, results: [changed] })).toBe(true)
    expect(lacks(document, { ...finished, results: [{ ...result, made: { ...result.made, at: 4 } }] })).toBe(false)
  })

  it('recovers analysis and all additional files through two starts, even when the preview and recipe have not changed', async () => {
    const file = join(dir, 'runs.json')
    const image = { kind: 'image' as const, asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }
    const spec = { kind: 'concept' as const, query: 'boat', threshold: 0.4, limit: 2 }
    const source = { ...recipe, creation: { studio: { spec, media: [image] } } }
    const box: [number, number, number, number] = [0, 0, 1, 1]
    const result = {
      ...image,
      made: { recipe: source, inputs: [], at: 1 },
      studioData: { instances: [{ box, score: 0.9 }] },
      extras: [{ ...image, asset: `${'b'.repeat(64)}.png` }],
    }
    const finished = { node: 'a', results: [result], shown: 1 }
    const unsent = { job: { ...job, recipe: source }, results: [], index: 0 }
    await writeFile(file, JSON.stringify([unsent, { finished }]))
    for (let i = 0; i < 2; i++) {
      const kept = await KeptRuns.open(file, (error) => {
        throw error
      })
      expect(kept.list()).toEqual([unsent])
      expect(kept.finished()).toEqual([finished])
      await kept.save()
    }
    const params = { name: '船', recipe: source, current: 0, size: 200, results: [result] }
    const doc = { nodes: { a: { id: 'a', type: 'image', position: { x: 0, y: 0 }, params } }, edges: {} }
    expect(lacks(doc, finished)).toBe(false)
    expect(lacks(doc, { ...finished, results: [{ ...result, extras: [image] }] })).toBe(true)
    expect(lacks(doc, { ...finished, results: [{ ...result, studioData: { instances: [{ box, score: 0.8 }] } }] })).toBe(true)
  })

  it('keeps an unsent voice design and a finished video group distinct across starts, including playback timing and attachment order', async () => {
    const file = join(dir, 'runs.json')
    const open = () =>
      KeptRuns.open(file, (error) => {
        throw error
      })
    const voice = { spec: { kind: 'voice' as const, description: '柔和', language: 'zh' as const }, media: [] }
    const design = { ...recipe, output: 'audio' as const, prompt: '回家吧。', creation: { studio: voice } }
    const unsent = { job: { ...job, recipe: design }, results: [], index: 0 }
    const video = (digit: string) => ({
      asset: `${digit.repeat(64)}.webm`,
      kind: 'video' as const,
      width: 64,
      height: 64,
      duration: 1.5,
      fps: 23.976,
    })
    const studio = { spec: { kind: 'keyer' as const, hint: 'none' as const, lowMemory: true }, media: [video('1')] }
    const source = { ...recipe, output: 'video' as const, creation: { studio } }
    const result = { ...video('2'), made: { recipe: source, inputs: [], at: 1 }, extras: [video('3'), video('4')] }
    const finished = { node: 'b', results: [result], shown: 1 }
    const kept = await open()
    await kept.set(unsent)
    await kept.finish(finished, {})
    for (let i = 0; i < 2; i++) {
      const again = await open()
      expect(again.list()).toEqual([unsent])
      expect(again.finished()).toEqual([finished])
      await again.save()
    }
    const params = { name: '抠像', current: 0, size: 200, recipe: null, results: [result] }
    const doc = { nodes: { b: { id: 'b', type: 'image', position: { x: 0, y: 0 }, params } }, edges: {} }
    expect(lacks(doc, finished)).toBe(false)
    expect(lacks(doc, { ...finished, results: [{ ...result, fps: 24 }] })).toBe(true)
    expect(lacks(doc, { ...finished, results: [{ ...result, extras: [video('4'), video('3')] }] })).toBe(true)
  })

  it('recovers frozen models and unwritten results twice, even when only the mesh differs from a saved preview', async () => {
    const file = join(dir, 'runs.json')
    const model = { kind: 'image' as const, asset: `${'a'.repeat(64)}.png`, width: 768, height: 768, mesh: `${'b'.repeat(64)}.glb` }
    const source = { ...recipe, creation: { studio: studioDefault('scene3d', model) } }
    const unsent = { job: { ...job, recipe: source }, results: [], index: 0 }
    const result = { ...model, mesh: `${'c'.repeat(64)}.glb`, made: { recipe: source, inputs: [], at: 3 } }
    const finished = { node: 'b', results: [result], shown: 1 }
    await writeFile(file, JSON.stringify([unsent, { finished }]))
    for (let i = 0; i < 2; i++) {
      const kept = await KeptRuns.open(file, (error) => {
        throw error
      })
      expect(kept.list()).toEqual([unsent])
      expect(kept.finished()).toEqual([finished])
      await kept.save()
    }
    const params = { name: '船', recipe: source, current: 0, size: 200, results: [result] }
    const doc = { nodes: { b: { id: 'b', type: 'image', position: { x: 0, y: 0 }, params } }, edges: {} }
    expect(lacks(doc, finished)).toBe(false)
    expect(lacks(doc, { ...finished, results: [{ ...result, mesh: model.mesh }] })).toBe(true)
  })

  it('distinguishes a legacy full-surface swap from a new texture with the same overrides across restarts', async () => {
    const file = join(dir, 'runs.json')
    const image = { kind: 'image' as const, asset: `${'a'.repeat(64)}.png`, width: 768, height: 768 }
    const media = [{ ...image, mesh: `${'b'.repeat(64)}.glb` }, image]
    const scene = newScene()
    const { autoLevel: _auto, ...object } = scene.objects[0]!
    const material = { ...object.material, roughness: 0.5, metalness: 0, texture: 1 }
    const swap = (legacy: boolean) => {
      const objects = [{ ...object, material: legacy ? { ...material, replaceSurface: true as const } : material }]
      return { ...recipe, creation: { studio: { spec: { ...scene, objects }, media } } }
    }
    const queued = (node: string, source: typeof recipe) => ({
      job: { ...job, node, recipe: source },
      results: [{ ...image, made: { recipe: source, inputs: [], at: 3 } }],
      index: 1,
    })
    const modern = swap(false)
    const old = queued('a', modern)
    const finished = { node: 'b', results: old.results, shown: 1 }
    const failed = { node: 'c', kind: 'generate', message: '中断', from: { recipe: { ...modern, count: 0 }, inputs: [] } }
    await writeFile(file, JSON.stringify([old, { finished }, { failed }]))
    const open = () => KeptRuns.open(file, (error) => expect.fail(String(error)))
    const recovered = await open()
    const legacy = queued('a', swap(true))
    const fresh = queued('new', modern)
    await recovered.set(fresh)
    for (let i = 0; i < 2; i++) {
      const kept = await open()
      expect(kept.list()).toEqual([legacy, fresh])
      expect(kept.finished()).toEqual([{ ...finished, results: legacy.results }])
      expect(kept.failures()[0]?.from).toEqual({ recipe: { ...swap(true), count: 0 }, inputs: [] })
      await kept.save()
    }
  })

  it('quarantines 3D platform orders without losing unrelated paid requests or the original journal', async () => {
    const file = join(dir, 'runs.json')
    const valid = { ...paid, status: 'sent', state: run.state }
    const model = { kind: 'image' as const, asset: `${'a'.repeat(64)}.png`, width: 768, height: 768, mesh: `${'b'.repeat(64)}.glb` }
    const studio = studioDefault('scene3d', model)
    const scene = { ...job, recipe: { ...recipe, creation: { studio } } }
    const invalid = [
      { request: { meshes: [model.mesh] } },
      { request: { meshPlacements: [null] } },
      { request: { creation: { studio: studio.spec } } },
      { of: { ...paid.of, job: scene } },
      { made: { outputs: [], mesh: model.mesh } },
    ]
    const orders = invalid.map((item, i) => ({ paid: { ...valid, ...item, id: `bad${i}` } }))
    const original = JSON.stringify([{ paid: valid }, ...orders, { ...run, job: scene, lookup }])
    await writeFile(file, original)
    const warnings: unknown[] = []
    const kept = await KeptRuns.open(file, (error) => warnings.push(error))
    expect(kept.paid()).toEqual([valid])
    expect(kept.lost?.mayBill).toBe(true)
    expect(warnings).toHaveLength(invalid.length + 1)
    const aside = (await readdir(dir)).find((name) => name.startsWith('runs.json.damaged-'))
    expect(await readFile(join(dir, aside!), 'utf8')).toBe(original)
  })

  it('quarantines invalid models and oversized analysis or attachments rather than restoring just the preview', async () => {
    const file = join(dir, 'runs.json')
    const image = { kind: 'image', asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }
    const line = { text: '船', box: [0, 0, 1, 1], score: 1 }
    const entries = [
      { studioData: { lines: Array(257).fill(line) } },
      { extras: Array(13).fill(image) },
      { mesh: '../other.glb' },
      { kind: 'audio', asset: `${'a'.repeat(64)}.wav`, mesh: `${'b'.repeat(64)}.glb` },
    ].map((data) => ({
      finished: { node: 'a', results: [{ ...image, ...data }], shown: 1 },
    }))
    const original = JSON.stringify(entries)
    await writeFile(file, original)
    const warnings: unknown[] = []
    const kept = await KeptRuns.open(file, (error) => warnings.push(error))
    expect(kept.finished()).toEqual([])
    expect(warnings).toHaveLength(entries.length)
    const aside = (await readdir(dir)).find((name) => name.startsWith('runs.json.damaged-'))
    expect(await readFile(join(dir, aside!), 'utf8')).toBe(original)
  })

  it('reads failures with and without a category from the same project', async () => {
    const file = join(dir, 'runs.json')
    const old = { node: 'a', kind: 'generate', message: '网络断开' }
    const recent = { ...old, node: 'b', code: 'incompatible_tier', message: '请更改质量' }
    await writeFile(file, JSON.stringify([{ failed: old }, { failed: recent }]))
    const kept = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(kept.failures()).toEqual([old, recent])
  })

  it("keeps the readable runs of a file with a damaged one, a person's by account among them", async () => {
    const run = {
      job: { node: 'a', recipe, inputs: [] },
      results: [],
      index: 0,
      origin: { actor: 'user:tok', account: 'ann', accountName: 'Ann' },
      named: {
        tasks: {},
        shown: {
          s: {
            places: {
              upscale: null,
              'remove-background': {
                backend: 'cloud',
                name: '云端',
                model: 'c',
                tier: 'high',
                card: { output: 'image', model: 'm', tier: 'high', width: 64, height: 64, duration: 5 },
                paid: { cost: { amount: 0.04, currency: 'USD' } },
              },
            },
            cost: [{ amount: 0.04, currency: 'USD' }],
          },
        },
      },
    }
    const file = join(dir, 'runs.json')
    await writeFile(file, JSON.stringify([run, { job: { node: 'b' }, index: -1 }]))
    const damaged: unknown[] = []
    const kept = await KeptRuns.open(file, (error) => damaged.push(error))
    expect([kept.list(), damaged.length]).toEqual([[run], 1])
  })

  it.each<[string, (text: string) => string]>([
    ['cut short', (text) => text.slice(0, -20)],
    ['with an entry nobody can read', (text) => text.replace('"status":"unknown"', '"status":"?"')],
  ])('keeps a file %s beside the new one, with what can be read in that, and finds nothing damaged after', async (_, damage) => {
    const file = join(dir, 'runs.json')
    const other = { ...paid, id: 'r2', title: '生成 {"一"' }
    const text = damage(JSON.stringify([{ paid: { ...other, status: 'stopped' } }, { paid: { ...paid, status: 'unknown' } }]))
    await writeFile(file, text)
    const damaged: unknown[] = []
    await KeptRuns.open(file, (error) => damaged.push(error))
    const again = await KeptRuns.open(file, (error) => damaged.push(error))
    const beside = (await readdir(dir)).filter((name) => name !== 'runs.json')
    expect([damaged.length, again.paid().map((r) => r.id), beside.length]).toEqual([1, ['r2'], 1])
    expect(await readFile(join(dir, beside[0]!), 'utf8')).toBe(text)
  })

  const entries = [run, { failed: { node: 'b', kind: 'generate', message: '网络断开' } }, { paid: { ...paid, status: 'stopped' } }]
  it.each<[string, (text: string) => string, { runs: number; failures: number; paid: number; lost: object | undefined }]>([
    [
      'a quote gone from a run, whose platform is asked by the entry after it',
      (text) => text.replace('"node"', '"node'),
      { runs: 0, failures: 1, paid: 1, lost: { mayBill: false } },
    ],
    ['a failure unread', (text) => text.replace('网络断开"', '网络断开'), { runs: 1, failures: 0, paid: 1, lost: { mayBill: false } }],
    ['a paid request unread', (text) => text.replace('"id":"r1"', '"id":r1'), { runs: 1, failures: 1, paid: 0, lost: { mayBill: true } }],
    [
      'an end cut off behind a list in the run, with what came after it',
      (text) => text.slice(0, text.indexOf('"results":[]') + 12),
      { runs: 0, failures: 0, paid: 0, lost: { mayBill: true } },
    ],
    [
      'the end of a failure and the start of the paid request after it written over',
      (text) => text.replace(/断开".*"id":"r1"/, 'XXXX'),
      { runs: 1, failures: 0, paid: 0, lost: { mayBill: true } },
    ],
    [
      'a failure without its end before a request that is whole',
      (text) => text.replace('断开"}},', '断开"'),
      { runs: 1, failures: 0, paid: 1, lost: { mayBill: true } },
    ],
    ['only a comma gone', (text) => text.replace('},{"paid"', '}{"paid"'), { runs: 1, failures: 1, paid: 1, lost: undefined }],
  ])('reads what is whole of a file with %s, and tells whether a platform may charge for what is lost', async (_, damage, read) => {
    const file = join(dir, 'runs.json')
    await writeFile(file, damage(JSON.stringify(entries)))
    const kept = await KeptRuns.open(file, () => undefined)
    expect({ runs: kept.list().length, failures: kept.failures().length, paid: kept.paid().length, lost: kept.lost }).toEqual(read)
  })

  /** A file with a request that can be read and a broken end. */
  const broken = () => JSON.stringify([{ paid: { ...paid, status: 'unknown' } }]).replace(/]$/, ',{"paid":')

  it('opens a damaged file on a full disk with what can be read, and puts it aside with the first write there is room for', async () => {
    const file = join(dir, 'runs.json')
    await writeFile(file, broken())
    disk.refuses = (path) => path.includes('.tmp')
    const kept = await KeptRuns.open(file, () => undefined)
    expect([kept.paid().length, kept.unsaved, await readdir(dir)]).toEqual([1, true, ['runs.json']])
    disk.refuses = undefined
    await kept.save()
    const names = (await readdir(dir)).sort()
    expect(names).toEqual(['runs.json', expect.stringMatching(/^runs\.json\.damaged-[^.]+$/)])
    expect(await readFile(join(dir, names[1]!), 'utf8')).toBe(broken())
    expect((await KeptRuns.open(file, (error) => expect.fail(String(error)))).paid()).toHaveLength(1)
  })

  it.each<[string, (from: string, to: string) => boolean]>([
    ['before the damaged one is aside', (from) => from.endsWith('runs.json')],
    ['before the new one is in its place', (from, to) => from.endsWith('.next') && to.endsWith('runs.json')],
  ])('finds the entries of a damaged file, and that some were lost, after a kill %s', async (_, isKilled) => {
    const file = join(dir, 'runs.json')
    await writeFile(file, broken())
    disk.refuses = (from, to) => to !== undefined && isKilled(from, to)
    await KeptRuns.open(file, () => undefined)
    // The next start finds the disk full as well.
    disk.refuses = (path) => path.includes('.tmp')
    await KeptRuns.open(file, () => undefined)
    disk.refuses = undefined
    const kept = await KeptRuns.open(file, () => undefined)
    expect([kept.paid().length, kept.lost, kept.unsaved]).toEqual([1, { mayBill: true }, false])
    expect((await KeptRuns.open(file, (error) => expect.fail(String(error)))).paid()).toHaveLength(1)
  })
})

describe('KeptRuns.move', () => {
  it('gives a project that moved the runs and failures kept for it where it was', async () => {
    const damaged = (error: unknown) => {
      throw error
    }
    const run = { job: { node: 'a', recipe, inputs: [] }, results: [], index: 0 }
    const failure = {
      node: 'b',
      kind: 'generate' as const,
      message: '显存不足',
      lane: { id: 'machine:m-aaaaaaaaaa', slots: 1 },
      retry: { to: 'fal', cost: { amount: 0.04, currency: 'USD' }, places: {} },
    }
    await mkdir(join(dir, 'runs'))
    const kept = await KeptRuns.open(KeptRuns.fileOf(dir, '/old/海报'), damaged)
    await kept.set(run)
    await kept.fail([failure])
    await KeptRuns.move(dir, '/old/海报', '/big/海报')
    const moved = await KeptRuns.open(KeptRuns.fileOf(dir, '/big/海报'), damaged)
    const left = await KeptRuns.open(KeptRuns.fileOf(dir, '/old/海报'), damaged)
    expect([moved.list(), moved.failures(), left.list(), left.failures()]).toEqual([[run], [failure], [], []])
  })

  it('takes along what a kill left of a damaged file beside the place of the new one', async () => {
    const [from, to] = [KeptRuns.fileOf(dir, '/old/海报'), KeptRuns.fileOf(dir, '/big/海报')]
    await mkdir(join(dir, 'runs'))
    await writeFile(from, JSON.stringify([{ failed: { node: 'b', kind: 'generate', message: '网络断开' } }, { job: 1 }]))
    disk.refuses = (path, target) => path.endsWith('.next') && target === from
    await KeptRuns.open(from, () => undefined)
    disk.refuses = undefined
    await KeptRuns.move(dir, '/old/海报', '/big/海报')
    const moved = await KeptRuns.open(to, () => undefined)
    expect([moved.failures().length, moved.lost]).toEqual([1, { mayBill: false }])
  })
})
