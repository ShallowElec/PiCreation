import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WorkerUsage, type UsageLine } from './workerUsage'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-usage-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const line = (account: string, gpuSeconds: number, ended: number, model = 'm', status: UsageLine['status'] = 'done'): UsageLine => ({
  account,
  job: `j-${ended}`,
  gpuSeconds,
  model,
  ended,
  status,
})

/** The usage kept in the test's folder, as a worker starting there reads it. */
async function usage(): Promise<WorkerUsage> {
  const read = new WorkerUsage(join(dir, 'usage.jsonl'), () => undefined)
  await read.load()
  return read
}

it('sums each account’s GPU time since a moment, of the accounts asked for only', async () => {
  const kept = await usage()
  for (const l of [line('alice', 10, 1), line('alice', 5, 2), line('bob', 7, 3), line('carol', 1, 4)]) kept.record(l)
  expect(await kept.totals(2, (account) => account !== 'carol')).toEqual([
    { account: 'alice', gpuSeconds: 5, jobs: 1 },
    { account: 'bob', gpuSeconds: 7, jobs: 1 },
  ])
})

it.each<[string, number[], number]>([
  ['30 seconds before any job of it ended', [], 30],
  ['the median of its jobs', [9, 1, 5], 5],
  ['the median of its last 20 jobs only', [...Array<number>(5).fill(1000), ...Array<number>(20).fill(4)], 4],
])('estimates a model’s job at %s', async (_, seconds, estimate) => {
  const kept = await usage()
  seconds.forEach((s, i) => kept.record(line('alice', s, i)))
  kept.record(line('alice', 999, 99, 'other'))
  expect(kept.estimate('m')).toBe(estimate)
  // As read back by a worker started later.
  await kept.totals(0, () => true)
  expect((await usage()).estimate('m')).toBe(estimate)
})

it('estimates a model’s job by its jobs that made something, reading a line of an older worker as one that did', async () => {
  const { status: _status, ...older } = line('alice', 4, 1)
  await appendFile(join(dir, 'usage.jsonl'), `${JSON.stringify(older)}\n`)
  const kept = await usage()
  kept.record(line('alice', 0.1, 2, 'm', 'failed'))
  kept.record(line('alice', 0.2, 3, 'm', 'cancelled'))
  kept.record(line('alice', 6, 4))
  expect(kept.estimate('m')).toBe(5)
  await kept.saved()
})

it('reads the lines it can of a file whose last line the worker stopped while writing', async () => {
  const kept = await usage()
  kept.record(line('alice', 3, 1))
  await kept.totals(0, () => true)
  await appendFile(join(dir, 'usage.jsonl'), '{"account":"bob","gpu')
  expect(await (await usage()).totals(0, () => true)).toEqual([{ account: 'alice', gpuSeconds: 3, jobs: 1 }])
})
