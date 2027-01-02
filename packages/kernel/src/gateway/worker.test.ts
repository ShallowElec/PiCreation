// The worker here is the fake in `test/fake-kernel.mjs`, started with `--no-halt`: nothing in these tests can shut anything down.
import { ChildProcess, fork } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { unused } from '../fixtures/dispatching'
import { WorkerClient } from '../machines/client'
import { Kernels } from './kernels'
import { ProjectIndex } from './projects'
import { GatewayWorker, WORKER_DIR, type GatewayWorkerOptions } from './worker'

vi.mock('node:child_process', async (original) => {
  const child = await original<{ fork: typeof fork }>()
  return { ...child, fork: vi.fn(child.fork) }
})

const ENTRY = fileURLToPath(new URL('../../test/fake-kernel.mjs', import.meta.url))

let root: string

beforeEach(async ({ onTestFinished: finish }) => {
  root = await mkdtemp(join(tmpdir(), 'picreation-gateway-worker-'))
  // Keep group signals intercepted through the workers' own onTestFinished callbacks, which run in reverse order.
  vi.spyOn(process, 'kill').mockReturnValue(true)
  finish(async () => {
    vi.restoreAllMocks()
    vi.mocked(fork).mockClear()
    await rm(root, { recursive: true, force: true })
  })
})
afterEach(() => {
  vi.useRealTimers()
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

const workerJson = async () => JSON.parse(await readFile(join(root, WORKER_DIR, 'worker.json'), 'utf8')) as { port: number; token: string }

/** The fake exits on losing IPC, without the gateway asking it to shut down or signalling a pid from disk. */
function loseWorker(): void {
  const first = vi.mocked(fork).mock.results[0]!
  if (first.type !== 'return') throw new Error('the worker did not start')
  first.value.disconnect()
}

it('ends only the programs in a killed worker’s own process group', async () => {
  const child = Object.assign(new ChildProcess(), { pid: 10_000_000 })
  vi.mocked(fork).mockReturnValueOnce(child)
  const worker = gatewayWorker({ log: () => undefined, started: () => undefined })
  await worker.start()
  Object.assign(child, { signalCode: 'SIGKILL' })
  child.emit('exit', null, 'SIGKILL')
  await worker.close()

  const grouped = process.platform !== 'win32'
  expect(vi.mocked(fork).mock.calls[0]![2]?.detached).toBe(grouped)
  expect(vi.mocked(process.kill).mock.calls).toEqual(grouped ? [[-child.pid, 'SIGKILL']] : [])
})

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
  const { port, token } = await workerJson()
  // It ran for a minute, so it is started again after the shortest wait, as long as a stream waits to open again.
  vi.useFakeTimers({ now: Date.now() + 60_000, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const broke = logged(/events ended/)
    await fetch(`http://127.0.0.1:${port}/drop`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    await broke
    await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(500)
    const exited = logged(/exited/)
    loseWorker()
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

it.each(['restart', 'close'])('settles an address requested before the first worker failed on %s', async (next) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const child = new ChildProcess()
  vi.mocked(fork).mockReturnValueOnce(child)
  const started = Promise.withResolvers<void>()
  const worker = gatewayWorker({ log: () => undefined, started: () => started.resolve() })
  onTestFinished(() => worker.close())
  await worker.start()
  const address = worker.url().catch((error: Error) => error.message)
  child.emit('error', new Error('could not spawn'))
  if (next === 'close') await worker.close()
  await vi.advanceTimersByTimeAsync(2_000)
  if (next === 'restart') await started.promise
  const expected = next === 'restart' ? `http://127.0.0.1:${(await workerJson()).port}` : '服务器正在关闭'
  expect(await Promise.race([address, Promise.resolve('still waiting')])).toBe(expected)
  expect(vi.mocked(fork)).toHaveBeenCalledTimes(next === 'restart' ? 2 : 1)
})

async function openingProject() {
  const worker = gatewayWorker({ log: () => undefined, started: () => undefined })
  const projects = new ProjectIndex(join(root, 'projects.json'))
  const project = await projects.add('Film', 'owner', 'film')
  const preparing = Promise.withResolvers<void>()
  const kernels = new Kernels({
    root,
    entry: ENTRY,
    args: [],
    max: 1,
    workerArgs: (entry, signal) => {
      preparing.resolve()
      return worker.clientFor(entry, projects, signal)
    },
    idleMs: unused,
    log: () => undefined,
    asked: unused,
    shared: unused,
    cancelled: unused,
  })
  onTestFinished(async () => {
    await kernels.close()
    await worker.close()
  })
  return { kernels, worker, project, projects, preparing: preparing.promise }
}

it('waits for the first worker client to reach the project index before the kernels close', async () => {
  const { kernels, worker, project, projects } = await openingProject()
  const saving = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const order: string[] = []
  const save = projects.setWorkerClient.bind(projects)
  vi.spyOn(projects, 'setWorkerClient').mockImplementation(async (entry, id) => {
    saving.resolve()
    await release.promise
    await save(entry, id)
    order.push('saved')
  })
  await worker.start()
  const opening = kernels.ready(project)
  await saving.promise
  const closing = kernels.close().then(() => order.push('closed'))
  release.resolve()
  await Promise.all([opening, closing])
  expect(order).toEqual(['saved', 'closed'])
  const reopened = new ProjectIndex(join(root, 'projects.json'))
  await reopened.load()
  const token = await readFile(join(root, 'kernels', project.id, 'worker-token'), 'utf8')
  expect(token).toContain(`pcw_${reopened.get(project.id)?.workerClient}_`)
})

it('does not register or reopen a kernel whose worker answered after close began', async () => {
  const { kernels, worker, project } = await openingProject()
  await worker.start()
  await worker.url()
  const requested = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<Response>()
  const fetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (!String(url).endsWith('/rpc/clientAccounts')) return fetch(url, options)
    requested.resolve()
    return reply.promise
  })
  const opening = kernels.ready(project)
  await requested.promise
  const closing = kernels.close()
  reply.resolve(Response.json(null))
  await Promise.all([opening, closing])
  expect(project.workerClient).toBeUndefined()
  await expect(readFile(join(root, 'kernels', project.id, 'worker-token'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(kernels.open(project)).toMatchObject({ phase: 'failed' })
  expect(kernels.has(project.id)).toBe(false)
})

it('cancels a project waiting for the worker without replacing the next client when the worker starts', async () => {
  const { kernels, worker, project, projects, preparing } = await openingProject()
  const opening = kernels.ready(project)
  await preparing
  await kernels.alone(project.id, () => projects.setWorkerClient(project, 'replacement'))
  await worker.start()
  await Promise.all([worker.url(), opening])
  expect(project.workerClient).toBe('replacement')
  await expect(readFile(join(root, 'kernels', project.id, 'worker-token'))).rejects.toMatchObject({ code: 'ENOENT' })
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
  loseWorker()
  const later = (check: () => void) =>
    vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1_000)
      check()
    })
  await later(() => expect(lines.at(-1)).toMatch(/did not start.* again in/))
  process.execPath = node
  await later(() => expect(started).toBe(2))
})
