import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KeptRuns } from './keptRuns'
import { defaultRecipe } from './shared/image'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-kept-'))
})
afterEach(async () => {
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
})
