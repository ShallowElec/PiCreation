import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
