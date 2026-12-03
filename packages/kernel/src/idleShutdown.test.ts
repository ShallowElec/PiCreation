import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IdleShutdown } from './idleShutdown'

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

it('says why a shutdown failed and tries again only after the next idle minutes', async () => {
  const { idle, halts, job } = await idleAfter(15, () => Promise.reject(new Error('Access denied')))
  await vi.advanceTimersByTimeAsync(15 * MINUTE)
  expect(idle.state()).toEqual({ since: null, shutdownAt: null, shutdown: { at: 15 * MINUTE, failed: 'Access denied' } })
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(halts).toHaveLength(1)
  job()()
  await vi.advanceTimersByTimeAsync(15 * MINUTE)
  expect(halts).toHaveLength(2)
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
