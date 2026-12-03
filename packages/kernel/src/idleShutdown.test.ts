import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IdleShutdown, underway, type Underway } from './idleShutdown'

const MINUTE = 60_000

let dir: string
const made: IdleShutdown[] = []
beforeEach(async () => {
  vi.useFakeTimers({ now: 0 })
  dir = await mkdtemp(join(tmpdir(), 'picreation-idle-'))
})
afterEach(async () => {
  for (const idle of made.splice(0)) idle.close()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

/** A worker's idle shutdown after `minutes`, whose jobs are `jobs.busy`, and the times it halted the machine. */
async function idleAfter(minutes: number, halt: () => Promise<void> = async () => undefined) {
  const jobs = { busy: false }
  const halts: number[] = []
  const idle = new IdleShutdown({
    file: join(dir, 'idle.json'),
    busy: () => jobs.busy,
    now: Date.now,
    halt: () => {
      halts.push(Date.now())
      return halt()
    },
    changed: () => undefined,
    log: () => undefined,
  })
  made.push(idle)
  await idle.load()
  await idle.set({ shutdown: true, minutes })
  /** A job runs from now until `end` is called. */
  const job = () => {
    jobs.busy = true
    idle.activity()
    return () => {
      jobs.busy = false
      idle.activity()
    }
  }
  return { idle, halts, job }
}

it('shuts the machine down once it has had no job for its idle minutes', async () => {
  const { halts } = await idleAfter(15)
  await vi.advanceTimersByTimeAsync(15 * MINUTE - 1)
  expect(halts).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(halts).toEqual([15 * MINUTE])
})

it('never shuts down during a job, and counts the idle minutes from the job’s end', async () => {
  const { halts, job } = await idleAfter(15)
  await vi.advanceTimersByTimeAsync(10 * MINUTE)
  const end = job()
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(halts).toEqual([])
  end()
  await vi.advanceTimersByTimeAsync(15 * MINUTE)
  expect(halts).toEqual([85 * MINUTE])
})

it('keeps the machine on as long again as the person asked', async () => {
  const { idle, halts } = await idleAfter(15)
  await vi.advanceTimersByTimeAsync(10 * MINUTE)
  idle.keep(15)
  expect(idle.state().shutdownAt).toBe(30 * MINUTE)
  await vi.advanceTimersByTimeAsync(20 * MINUTE)
  expect(halts).toEqual([30 * MINUTE])
})

it('shuts down right after the job running when the machine reached its cap', async () => {
  const { idle, halts, job } = await idleAfter(15)
  const end = job()
  idle.soon()
  await vi.advanceTimersByTimeAsync(5 * MINUTE)
  expect(halts).toEqual([])
  end()
  await vi.advanceTimersByTimeAsync(0)
  expect(halts).toEqual([5 * MINUTE])
})

it('shuts down after the jobs when asked to with idle shutdown off, unless it is set again before', async () => {
  const { idle, halts, job } = await idleAfter(15)
  await idle.set({ shutdown: false, minutes: 15 })
  const end = job()
  idle.soon()
  await idle.set({ shutdown: false, minutes: 15 })
  end()
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(halts).toEqual([])
  idle.soon()
  await vi.advanceTimersByTimeAsync(0)
  expect(halts).toEqual([60 * MINUTE])
})

it('waits the idle minutes again once the settings are set after the cap was reached, as when the cap was raised', async () => {
  const { idle, halts, job } = await idleAfter(15)
  const end = job()
  idle.soon()
  await idle.set({ shutdown: true, minutes: 15 })
  end()
  await vi.advanceTimersByTimeAsync(15 * MINUTE - 1)
  expect(halts).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(halts).toEqual([15 * MINUTE])
})

it('says why a shutdown failed and tries again each time its idle minutes pass', async () => {
  const { idle, halts } = await idleAfter(15, () => Promise.reject(new Error('Access denied')))
  await vi.advanceTimersByTimeAsync(15 * MINUTE)
  expect(idle.state()).toEqual({ since: 0, shutdownAt: 30 * MINUTE, shutdown: { at: 15 * MINUTE, failed: 'Access denied' } })
  await vi.advanceTimersByTimeAsync(30 * MINUTE)
  expect(halts).toEqual([15 * MINUTE, 30 * MINUTE, 45 * MINUTE])
})

const none: Underway = { jobs: false, uploads: 0, downloads: [], components: [], envs: [] }

it.each<[string, Partial<Underway>, boolean]>([
  ['a job', { jobs: true }, true],
  ['an upload', { uploads: 1 }, true],
  ['a download running', { downloads: [{ state: 'running' }] }, true],
  ['a download queued', { downloads: [{ state: 'queued' }] }, true],
  ['a runtime downloading', { components: [{ state: 'downloading' }] }, true],
  ['an environment installing', { envs: [{ state: 'installing' }] }, true],
  ['only a paused download', { downloads: [{ state: 'paused' }] }, false],
])('keeps the machine on only while something is under way: %s', async (_, more, kept) => {
  const halts: number[] = []
  const idle = new IdleShutdown({
    file: join(dir, 'idle.json'),
    busy: () => underway({ ...none, ...more }),
    now: Date.now,
    halt: async () => void halts.push(Date.now()),
    changed: () => undefined,
    log: () => undefined,
  })
  made.push(idle)
  await idle.load()
  await idle.set({ shutdown: true, minutes: 15 })
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(halts.length === 0).toBe(kept)
})

it('keeps its settings for the next start, with no client there to send them', async () => {
  await idleAfter(20)
  const halts: number[] = []
  const restarted = new IdleShutdown({
    file: join(dir, 'idle.json'),
    busy: () => false,
    now: Date.now,
    halt: async () => void halts.push(Date.now()),
    changed: () => undefined,
    log: () => undefined,
  })
  made.push(restarted)
  await restarted.load()
  await vi.advanceTimersByTimeAsync(20 * MINUTE)
  expect(halts).toEqual([20 * MINUTE])
})
