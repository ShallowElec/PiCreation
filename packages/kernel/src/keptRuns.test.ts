import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  it('turns a cancellation interrupted by a crash into a warning without creating a runnable job', async () => {
    const file = join(dir, 'runs.json')
    const record = { version: 1, id: 'local', node: 'a', account: 'ann', index: 0, platform: '云平台', at: 10, status: 'cancelling' }
    await writeFile(file, JSON.stringify([{ cancellation: record }]))
    const kept = await KeptRuns.open(file, (error) => {
      throw error
    })
    expect(kept.list()).toEqual([])
    expect(kept.cancellations('ann')).toEqual([{ id: 'local', node: 'a', platform: '云平台', at: 10, status: 'unknown' }])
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
    }
    const file = join(dir, 'runs.json')
    await writeFile(file, JSON.stringify([run, { job: { node: 'b' }, index: -1 }]))
    const damaged: unknown[] = []
    const kept = await KeptRuns.open(file, (error) => damaged.push(error))
    expect([kept.list(), damaged.length]).toEqual([[run], 1])
  })
})

describe('KeptRuns.move', () => {
  it('gives a project that moved the runs and failures kept for it where it was', async () => {
    const damaged = (error: unknown) => {
      throw error
    }
    const run = { job: { node: 'a', recipe, inputs: [] }, results: [], index: 0 }
    const failure = { node: 'b', kind: 'generate' as const, message: '显存不足', lane: { id: 'machine:m-aaaaaaaaaa', slots: 1 } }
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
