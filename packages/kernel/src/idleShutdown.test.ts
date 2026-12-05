import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HaltFailure, haltMachine, IdleShutdown, underway, type Underway } from './idleShutdown'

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

/** The idle shutdown of a worker started with `--no-halt`, given no way to halt its machine, after `kept` was saved. */
async function neverHalting(kept: string) {
  await writeFile(join(dir, 'idle.json'), kept)
  const idle = new IdleShutdown({
    file: join(dir, 'idle.json'),
    busy: () => false,
    now: Date.now,
    changed: () => undefined,
    log: () => undefined,
  })
  made.push(idle)
  await idle.load()
  return idle
}

it.each<[string, (idle: IdleShutdown) => unknown]>([
  ['turning idle shutdown on', (idle) => idle.set({ shutdown: true, minutes: 15 })],
  ['shutting down once idle', (idle) => idle.soon()],
])('refuses %s on a machine it may not halt', async (_, ask) => {
  const idle = await neverHalting(JSON.stringify({ shutdown: false, minutes: 15 }))
  await expect(Promise.resolve().then(() => ask(idle))).rejects.toMatchObject({ code: 'refused', message: '这台服务器不会自动关机' })
})

it('never counts down to halting a machine it may not halt, though its kept settings turned that on', async () => {
  const idle = await neverHalting(JSON.stringify({ shutdown: true, minutes: 15 }))
  expect(idle.state().shutdownAt).toBeNull()
})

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

it('stops trying, and counting down, once the machine cannot shut itself down', async () => {
  const { idle, halts } = await idleAfter(15, () => Promise.reject(new HaltFailure('这台机器不能自己关机：请在租用平台上关机', false)))
  await vi.advanceTimersByTimeAsync(15 * MINUTE)
  expect(idle.state()).toEqual({
    since: 0,
    shutdownAt: null,
    shutdown: { at: 15 * MINUTE, failed: '这台机器不能自己关机：请在租用平台上关机' },
  })
  await vi.advanceTimersByTimeAsync(60 * MINUTE)
  expect(halts).toEqual([15 * MINUTE])
})

/** A run of `shutdown` or `poweroff` that could not start, as `execFile` rejects then. */
const notFound = (file: string) => Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })
/** A run that started and exited with a failure, saying why on stderr. */
const exited = (stderr: string) => Object.assign(new Error('Command failed'), { code: 1, stderr })

it.each<[string, Record<string, Error>, string, boolean]>([
  [
    'neither command exists',
    { shutdown: notFound('shutdown'), poweroff: notFound('poweroff') },
    '这台机器不能自己关机：请在租用平台上关机',
    false,
  ],
  [
    'systemd is not the init',
    {
      shutdown: exited(
        "System has not been booted with systemd as init system (PID 1). Can't operate.\nFailed to connect to bus: Host is down",
      ),
      poweroff: notFound('poweroff'),
    },
    '这台机器不能自己关机：请在租用平台上关机',
    false,
  ],
  [
    'the user is not root',
    { shutdown: notFound('shutdown'), poweroff: exited('poweroff: must be superuser.') },
    '没有关机权限（需要 root）',
    true,
  ],
  [
    'the command fails otherwise',
    { shutdown: exited('Failed to talk to init daemon.\nbusy'), poweroff: exited('a\nwedged') },
    '关机命令失败：wedged',
    true,
  ],
])('says in a few words why the machine did not shut down, and whether to try again, when %s', async (_, failures, message, retry) => {
  const failed = await haltMachine(async (file) => Promise.reject(failures[file])).catch((error: unknown) => error)
  expect(failed).toBeInstanceOf(HaltFailure)
  expect(failed).toMatchObject({ message, retry })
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
