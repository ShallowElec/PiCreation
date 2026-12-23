// The worker here is the fake in `test/fake-kernel.mjs`, started with `--no-halt`: nothing in these tests can shut anything down.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { WorkerClient } from '../machines/client'
import { GatewayWorker, WORKER_DIR, type GatewayWorkerOptions } from './worker'

const ENTRY = fileURLToPath(new URL('../../test/fake-kernel.mjs', import.meta.url))

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-worker-'))
})
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

const gatewayWorker = (options: Pick<GatewayWorkerOptions, 'log' | 'started'> & Partial<GatewayWorkerOptions>) =>
  new GatewayWorker({
    root,
    entry: ENTRY,
    args: [],
    halt: false,
    floor: 0,
    owner: () => undefined,
    reopened: () => undefined,
    heard: () => undefined,
    ...options,
  })

const workerJson = async () =>
  JSON.parse(await readFile(join(root, WORKER_DIR, 'worker.json'), 'utf8')) as { port: number; token: string; pid: number }

it('hears each event of the worker started again once, after the last one’s stream broke off just before it crashed', async () => {
  const streams = vi.spyOn(WorkerClient.prototype, 'stream')
  // Every stream of events asked for so far was opened or refused, and what the gateway does next was done.
  const settled = async () => {
    await Promise.allSettled(streams.mock.results.map((result) => result.value as unknown))
    await new Promise((resolve) => setImmediate(resolve))
  }
  const waits: { pattern: RegExp; resolve(): void }[] = []
  const logged = (pattern: RegExp) => new Promise<void>((resolve) => waits.push({ pattern, resolve }))
  let started = Promise.withResolvers<void>()
  const heard: string[] = []
  const worker = gatewayWorker({
    log: (line) => {
      for (const wait of waits) if (wait.pattern.test(line)) wait.resolve()
    },
    started: () => started.resolve(),
    heard: (type) => heard.push(type),
  })
  await worker.start()
  await started.promise
  const { port, token, pid } = await workerJson()
  // It ran for a minute, so it is started again after the shortest wait, as long as a stream waits to open again.
  vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const broke = logged(/events ended/)
    await fetch(`http://127.0.0.1:${port}/drop`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    await broke
    await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(500)
    const exited = logged(/exited/)
    process.kill(pid, 'SIGKILL')
    await exited
    // Every stream asked for from here is one the last worker cannot answer, or one of the next worker's.
    const restarted = streams.mock.calls.length
    started = Promise.withResolvers()
    // The stream tries to open again after the worker exited, before it is started again.
    await vi.advanceTimersByTimeAsync(500)
    await settled()
    await vi.advanceTimersByTimeAsync(500)
    await started.promise
    // When a stream of the last worker would try again, the next one listens on the same port.
    await vi.advanceTimersByTimeAsync(500)
    await settled()
    vi.useRealTimers()
    // A second stream would most likely have had `after` by the time `marker` is heard on either, though nothing orders
    // events across streams: the count of streams opened below is what holds without that.
    const emit = (type: string) =>
      fetch(`http://127.0.0.1:${port}/emit`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ type, data: null }),
      })
    await emit('after')
    await emit('marker')
    await vi.waitFor(() => expect(heard).toContain('marker'))

    expect(heard.filter((type) => type === 'after')).toHaveLength(1)
    const opened = await Promise.allSettled(streams.mock.results.slice(restarted).map((result) => result.value as unknown))
    expect(opened.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
    await worker.close()
  }
})

it.each([
  ['which the system could not begin', '/nowhere/node'],
  ['which it refused at once', 'no\0de'],
])('starts the worker again after a start %s', async (_, broken) => {
  const lines: string[] = []
  let started = 0
  const worker = gatewayWorker({ log: (line) => lines.push(line), started: () => (started += 1) })
  const node = process.execPath
  onTestFinished(async () => {
    process.execPath = node
    vi.useRealTimers()
    await worker.close()
  })
  await worker.start()
  await vi.waitFor(() => expect(started).toBe(1), { timeout: 4_000 })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  process.execPath = broken
  process.kill((await workerJson()).pid, 'SIGKILL')
  const later = (check: () => void) =>
    vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
      check()
    })
  await later(() => expect(lines.at(-1)).toMatch(/did not start.* again in/))
  process.execPath = node
  await later(() => expect(started).toBe(2))
})
