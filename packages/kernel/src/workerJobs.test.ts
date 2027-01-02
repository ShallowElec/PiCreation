import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import type { GenerateRequest, Made, Progress } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as Append from './append'
import { appendWhole } from './append'
import { FileStore } from './fileStore'
import type { Account, JobEvent, JobRequest } from './shared/calls/worker'
import { WorkerJobs, type Caller } from './workerJobs'
import type { UsageLine } from './workerUsage'

// As it is, but for a test that has the journal refuse a line.
vi.mock('./append', { spy: true })
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  return { ...fs, rename: vi.fn(fs.rename) }
})

const HOUR = 3600_000
/** Hears what the worker could not do. */
const failed = vi.fn()
const { appendWhole: append } = await vi.importActual<typeof Append>('./append')
const FULL = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
/** Two kernel clients, and the admin. */
const C: Caller = { client: 'c', admin: false }
const D: Caller = { client: 'd', admin: false }
const ADMIN: Caller = { client: 'owner', admin: true }
const ALICE: Account = { id: 'alice', name: '甲' }
const BOB: Account = { id: 'bob', name: '乙' }
const REQUEST: JobRequest = {
  kind: 'image',
  prompt: '灯塔',
  negative: '',
  model: 'm',
  tier: '',
  vae: '',
  loras: [],
  sampler: '',
  scheduler: '',
  steps: 4,
  cfg: 1,
  shift: 0,
  seed: 1,
  width: 64,
  height: 64,
}

/** A run the test ends: what it was asked, and how to make it end. */
interface Asked {
  backend: string
  /** As the backend gets it, made in the run's folder. */
  request: Omit<GenerateRequest, 'dir' | 'preview'>
  /** The run's folder. */
  folder: string
  signal: AbortSignal
  progress(progress: Progress): void
  /** Writes a file into a folder of its own and hands it over as an image the run made. */
  make(bytes: string, more?: Partial<Made>): Promise<void>
  fail(error: Error): void
}

let dir: string
let store: FileStore
let clock: number
let turn: string | undefined
/** The plugin of each backend, as the worker's plugins declare them once they are found. */
let plugins: Record<string, string>
/** Whether the backends told what they offer, which they do some time after a start. */
let told: boolean
let asked: Asked[]
let woken: () => void
/** The GPU time of each job that ended, as the worker counts it. */
let used: UsageLine[]
const open: WorkerJobs[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-jobs-'))
  store = new FileStore(join(dir, 'store'))
  clock = Date.now()
  turn = undefined
  plugins = { b: 'p' }
  told = true
  asked = []
  woken = () => undefined
  used = []
})

afterEach(async () => {
  await Promise.all(open.splice(0).map((jobs) => jobs.close()))
  vi.useRealTimers()
  vi.mocked(appendWhole).mockReset()
  vi.mocked(rename).mockReset()
  failed.mockClear()
  await rm(dir, { recursive: true, force: true })
})

/** The jobs of a worker on the test's folders, its backends on `plugins`, read from its journals. */
async function start(): Promise<WorkerJobs> {
  const jobs = new WorkerJobs({
    dir: join(dir, 'jobs'),
    store,
    run: async (backend, build, { signal, progress }, take) => {
      // At once, as a run nobody waits for may start as its test ends, whose folder is then removed.
      const folder = mkdtempSync(join(dir, 'run-'))
      const request = await build(folder)
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
        asked.push({
          backend,
          request,
          folder,
          signal,
          progress,
          async make(bytes, more) {
            const file = join(await mkdtemp(join(dir, 'out-')), 'picture.png')
            await writeFile(file, bytes)
            const made: Made = { outputs: [{ kind: 'image', file, mime: 'image/png', width: 64, height: 64 }], seed: 7, ...more }
            take(made).then(resolve, reject)
          },
          fail: reject,
        })
        woken()
      })
    },
    refused: (_, model) => (model === 'mine' ? '所有者还没有批准这个工作流' : undefined),
    pluginOf: (backend) => plugins[backend],
    processorOnly: (_, model) => told && (model === 'sam' || model === 'cut'),
    turn: () => turn,
    now: () => clock,
    log: () => undefined,
    failed,
    ended: (line) => used.push(line),
  })
  open.push(jobs)
  await jobs.open()
  return jobs
}

/** The `n`th run asked for, once it is. */
async function run(n: number): Promise<Asked> {
  while (!asked[n]) await new Promise<void>((resolve) => (woken = resolve))
  return asked[n]
}

/** The events of job `id` from number `from` until it ends. */
function events(jobs: WorkerJobs, id: string, from = 0): Promise<JobEvent[]> {
  const got: JobEvent[] = []
  return new Promise((resolve, reject) => {
    if (
      !jobs.events(
        id,
        from,
        C,
        (event) => got.push(event),
        () => resolve(got),
      )
    )
      reject(new Error(`no job ${id}`))
  })
}

/** Stops `jobs` as a worker stopping does, and starts another on the same folders. */
async function restart(jobs: WorkerJobs): Promise<WorkerJobs> {
  await jobs.close()
  open.splice(open.indexOf(jobs), 1)
  return start()
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

it('replays a job from the event a client asks for, then sends what happens next', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  running.progress({ fraction: 0.5 })
  const all = await new Promise<JobEvent[]>((resolve) => {
    const seen: JobEvent[] = []
    jobs.events(
      id,
      0,
      C,
      (event) => {
        seen.push(event)
        if (event.type === 'progress') resolve(seen)
      },
      () => undefined,
    )
  })
  expect(all.map((event) => event.type)).toEqual(['queued', 'running', 'progress'])
  const replayed = events(jobs, id, 1)
  await running.make('picture')
  expect((await replayed).map((event) => [event.seq, event.type])).toEqual([
    [1, 'running'],
    [2, 'progress'],
    [3, 'done'],
  ])
})

it('tells a client how its job ended once the journal can be written again, as after a full disk', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ended = events(jobs, id)
  const running = await run(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL).mockRejectedValueOnce(FULL)
  await running.make('picture')
  await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce())
  await vi.advanceTimersByTimeAsync(5_000)
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(2))
  await vi.advanceTimersByTimeAsync(5_000)
  expect((await ended).at(-1)).toMatchObject({ type: 'done' })
  // It is in the journal too, which the next start reads.
  expect((await events(await restart(jobs), id)).at(-1)).toMatchObject({ type: 'done' })
})

it('never retries a completion in the old worker after it closed', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const refused = Promise.withResolvers<void>()
  failed.mockImplementationOnce(() => refused.resolve())
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  await running.make('picture')
  await refused.promise
  await jobs.close()
  vi.mocked(appendWhole).mockClear()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(appendWhole).not.toHaveBeenCalled()
})

it('goes on with the queue while one journal cannot be written, and tells how that job ended after the third try', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await jobs.submit('b', REQUEST, randomUUID(), D, BOB)
  const heard = events(jobs, id)
  const first = await run(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(appendWhole).mockImplementation((file, ...rest) => (file.includes(id) ? Promise.reject(FULL) : append(file, ...rest)))
  await first.make('picture')
  await (await run(1)).make('another')
  // The machine may shut itself down by then.
  await vi.waitFor(() => expect(jobs.busy()).toBe(false))
  for (const tries of [2, 3]) {
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(tries))
  }
  expect((await heard).at(-1)).toMatchObject({ type: 'done' })
  await jobs.ack(id, C)
  vi.mocked(appendWhole).mockReset()
  await vi.advanceTimersByTimeAsync(5_000)
  await vi.waitFor(async () => expect(await readFile(join(dir, 'jobs', `${id}.jsonl`), 'utf8')).toContain('acked'))
  const types = async (of: WorkerJobs) => (await events(of, id)).map((event) => event.type)
  // Told only once its line is written, a moment after the file has it.
  await vi.waitFor(async () => expect(await types(jobs)).toEqual(['queued', 'running', 'done', 'acked']))
  expect(await types(await restart(jobs))).toEqual(['queued', 'running', 'done', 'acked'])
})

it('writes a journal anew from its first line when its folder was taken away', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  await rm(join(dir, 'jobs'), { recursive: true })
  const heard = events(jobs, id)
  await running.make('picture')
  await heard
  expect((await events(await restart(jobs), id)).map((event) => event.type)).toEqual(['queued', 'running', 'done'])
})

it('reads a journal with part of a line in it that did not fit and could not be cut off', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ended = events(jobs, id)
  const running = await run(0)
  await appendFile(join(dir, 'jobs', `${id}.jsonl`), '{"type":"do')
  await running.make('picture')
  await ended
  expect((await events(await restart(jobs), id)).map((event) => event.type)).toEqual(['queued', 'running', 'done'])
})

/** Stop an append before it reports whether the line reached the disk. */
function holdLine() {
  const writing = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  vi.mocked(appendWhole).mockImplementationOnce(async (...line) => {
    await append(...line)
    writing.resolve(basename(line[0], '.jsonl'))
    await release.promise
  })
  return { writing: writing.promise, release }
}

it('leaves no receipt or journal for either submit when the first line fails', async () => {
  const jobs = await start()
  const { writing, release } = holdLine()
  const first = jobs.submit('b', REQUEST, 'k', C, ALICE)
  const id = await writing
  const replies = Promise.allSettled([first, jobs.submit('b', REQUEST, 'k', C, ALICE)])
  const listed = jobs.list(C)
  const stream = jobs.events(id, 0, C, vi.fn(), vi.fn())
  release.reject(FULL)
  expect(await replies).toEqual([
    { status: 'rejected', reason: FULL },
    { status: 'rejected', reason: FULL },
  ])
  expect(listed.jobs).toEqual([])
  expect(stream).toBeNull()
  expect(jobs.list(C).jobs).toEqual([])
  expect(await readdir(join(dir, 'jobs'))).toEqual([])
})

it.each(['job', 'account'])('withdraws both submissions when the %s is cancelled during the first write', async (by) => {
  const jobs = await start()
  const { writing, release } = holdLine()
  const first = jobs.submit('b', REQUEST, 'k', C, ALICE)
  const id = await writing
  const replies = Promise.allSettled([first, jobs.submit('b', REQUEST, 'k', C, ALICE)])
  const cancelled = by === 'job' ? jobs.cancel(id, C) : jobs.cancelAccount(ALICE.id)
  release.resolve()
  await cancelled
  expect(await replies).toMatchObject([
    { status: 'rejected', reason: { code: 'refused' } },
    { status: 'rejected', reason: { code: 'refused' } },
  ])
  expect(jobs.list(ADMIN).queue).toEqual([])
  const again = await restart(jobs)
  expect(again.list(C).jobs).toMatchObject([{ job: id, key: 'k', status: 'cancelled' }])
  expect(await again.submit('b', REQUEST, 'k', C, ALICE)).toBe(id)
  expect((await events(again, id)).map((event) => event.type)).toEqual(['queued', 'cancelled'])
  expect(asked).toEqual([])
})

it.each(['account cancellation', 'cost cap'])('withdraws a submit still checking disk space on %s', async (stop) => {
  const jobs = await start()
  const checking = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const submitted = jobs.submit('b', REQUEST, 'k', C, ALICE, () => {
    checking.resolve()
    return release.promise
  })
  await checking.promise
  const busy = jobs.busy()
  const stopping = stop === 'account cancellation' ? jobs.cancelAccount(ALICE.id) : jobs.closing()
  release.resolve()
  await expect(submitted).rejects.toMatchObject({ code: 'refused' })
  await stopping
  expect(busy).toBe(true)
  expect(jobs.busy()).toBe(false)
  expect((await restart(jobs)).list(C).jobs).toEqual([])
  expect(asked).toEqual([])
})

it.each(['retry', 'restart'])('only runs a job whose start could not be recorded once, after a %s', async (after) => {
  let jobs = await start()
  jobs.pause()
  const id = await jobs.submit('b', REQUEST, 'k', C, ALICE)
  const other = await jobs.submit('b', { ...REQUEST, prompt: '另一张' }, 'k', D, BOB)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  jobs.resume()
  const next = await run(0)
  expect(next.request.prompt).toBe('另一张')
  expect(jobs.list(C).jobs).toMatchObject([{ job: id, status: 'queued', seq: 0 }])
  const done = Promise.withResolvers<void>()
  jobs.events(other, 0, D, vi.fn(), done.resolve)
  await next.make('other')
  await done.promise
  if (after === 'restart') jobs = await restart(jobs)
  else await vi.advanceTimersByTimeAsync(5_000)
  await (await run(1)).make('picture')
  expect((await events(jobs, id)).map(({ seq, type }) => [seq, type])).toEqual([
    [0, 'queued'],
    [1, 'running'],
    [2, 'done'],
  ])
  expect(asked.map((job) => job.request.prompt)).toEqual(['另一张', REQUEST.prompt])
})

it.each(['writable', 'full'])(
  'ends repeated failed starts without holding the worker on, even with the disk %s at the end',
  async (disk) => {
    const jobs = await start()
    jobs.pause()
    const id = await jobs.submit('b', REQUEST, 'k', C, ALICE)
    const ended = events(jobs, id)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (let i = 0; i < (disk === 'full' ? 4 : 3); i++) vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
    const refused = Promise.withResolvers<void>()
    failed.mockImplementationOnce(() => refused.resolve())
    jobs.resume()
    await refused.promise
    await vi.advanceTimersByTimeAsync(10_000)
    const heard = await ended
    expect(heard.at(-1)).toMatchObject({ type: 'failed', reason: expect.stringContaining('磁盘'), gpuSeconds: 0 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(jobs.busy()).toBe(false)
    const again = await restart(jobs)
    expect(await again.submit('b', REQUEST, 'k', C, ALICE)).toBe(id)
    expect(await events(again, id)).toEqual(heard)
    expect(asked).toEqual([])
  },
)

it.each(['close', 'cancel'])('does not start the engine after a %s while recording the start', async (action) => {
  const jobs = await start()
  jobs.pause()
  const id = await jobs.submit('b', REQUEST, 'k', C, ALICE)
  const { writing, release } = holdLine()
  jobs.resume()
  await writing
  const cancelled = action === 'cancel' ? jobs.cancel(id, C) : undefined
  const order: string[] = []
  const closed = jobs.close().then(() => order.push('closed'))
  await new Promise((resolve) => setImmediate(resolve))
  order.push('written')
  release.resolve()
  await Promise.all([closed, cancelled])
  expect(order).toEqual(['written', 'closed'])
  expect(asked).toEqual([])
  const again = await restart(jobs)
  const status = action === 'cancel' ? 'cancelled' : 'interrupted'
  expect(again.list(C).jobs).toMatchObject([{ job: id, key: 'k', status }])
  expect(await again.submit('b', REQUEST, 'k', C, ALICE)).toBe(id)
  expect((await events(again, id)).at(-1)?.type).toBe(status)
  expect(asked).toEqual([])
})

it('runs one job at a time while the refusal of another is being recorded', async () => {
  const jobs = await start()
  const recorded = Promise.withResolvers<void>()
  jobs.pause()
  await jobs.submit('b', { ...REQUEST, model: 'mine' }, randomUUID(), C, ALICE)
  vi.mocked(appendWhole).mockImplementationOnce(async (...line) => {
    await recorded.promise
    return append(...line)
  })
  jobs.resume()
  await jobs.submit('b', { ...REQUEST, prompt: '第二张' }, randomUUID(), C, ALICE)
  recorded.resolve()
  await run(0)
  await jobs.submit('b', { ...REQUEST, prompt: '第三张' }, randomUUID(), C, ALICE)
  expect(jobs.list(ADMIN).queue?.map((job) => job.state)).toEqual(['running', 'queued'])
})

it('starts though the journal of the job that was running cannot be written', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  await jobs.submit('b', { ...REQUEST, prompt: '第二张' }, randomUUID(), C, ALICE)
  // Nobody waits here: a worker that did would end, as nothing else keeps it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  await restart(jobs)
  expect((await run(1)).request.prompt).toBe('第二张')
})

it('keeps what a job made until a day after its client acknowledged it, then removes it', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ended = events(jobs, id)
  await (await run(0)).make('picture')
  await ended
  // Not acknowledged, it is kept however long the client is away.
  clock += 48 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0, C)).toBe(sha('picture'))
  await jobs.ack(id, C)
  expect(jobs.list(C).jobs).toEqual([])
  clock += 23 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0, C)).toBe(sha('picture'))
  clock += 2 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0, C)).toBeNull()
  expect(await store.has([sha('picture')])).toEqual([])
  expect(await readdir(join(dir, 'jobs'))).toEqual([])
})

it.each([
  [0, ['queued', 'running', 'done', 'acked']],
  [3, ['acked']],
])('ends the events of an acknowledged job, asked from %i', async (from, types) => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ended = events(jobs, id)
  await (await run(0)).make('picture')
  await ended
  await jobs.ack(id, C)
  expect((await events(jobs, id, from)).map((event) => event.type)).toEqual(types)
})

it('cuts off a line the worker stopped while writing, so the job loads and its journal goes on in whole lines', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  const journal = join(dir, 'jobs', `${id}.jsonl`)
  await appendFile(journal, '{"type":"progress","fraction":0.')
  const again = await restart(jobs)
  expect(again.list(C).jobs).toMatchObject([{ job: id, status: 'interrupted' }])
  const lines = (await readFile(journal, 'utf8')).split('\n')
  expect(lines.pop()).toBe('')
  expect(lines.map((line) => (JSON.parse(line) as JobEvent).type)).toEqual(['queued', 'running', 'interrupted'])
})

it('ends a job that was running when the worker stopped as interrupted, saying why', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  const again = await restart(jobs)
  expect(again.list(C).jobs).toMatchObject([{ job: id, status: 'interrupted' }])
  expect((await events(again, id, 2))[0]).toMatchObject({ seq: 2, type: 'interrupted', reason: expect.stringContaining('重启') })
})

it('restarts an older queued order with its visible boxes and plugin parameters, not damaged or hidden input', async () => {
  const box = { label: 'object', caption: '灯塔', bbox: [0.1, 0, 0.9, 1] }
  const plugins = {
    'picreation.backend-moss': { regions: [box, { ...box, hidden: true }], scale: 2 },
    'picreation.backend-ncnn': { transparent: 'bad' },
  }
  const request = { ...REQUEST, plugins }
  const first = { seq: 0, at: clock, type: 'queued', n: 0, client: C.client, account: ALICE, backend: 'b', request }
  await mkdir(join(dir, 'jobs'))
  const id = 'j-0123456789abcdef'
  await writeFile(join(dir, 'jobs', `${id}.jsonl`), `${JSON.stringify(first)}\n`)
  const jobs = await start()
  const running = await run(0)
  const expected = { ...REQUEST, plugins: { 'picreation.backend-moss': { scale: 2 } }, creation: { regions: [box] } }
  expect(running.request).toEqual(expected)
  await running.make('picture')
  expect((await events(jobs, id))[0]).toEqual({ ...first, request: expected })
})

it('does not turn a local-only studio entry in a worker journal into a remote order on restart', async () => {
  const request = { ...REQUEST, creation: { studio: { kind: 'layerd', layers: 2 } } }
  const first = { seq: 0, at: clock, type: 'queued', n: 0, client: C.client, account: ALICE, backend: 'b', request }
  await mkdir(join(dir, 'jobs'))
  await writeFile(join(dir, 'jobs', 'j-0123456789abcdef.jsonl'), `${JSON.stringify(first)}\n`)
  const jobs = await start()
  expect(jobs.list(C).jobs).toEqual([])
  expect(asked).toEqual([])
})

it('runs the jobs that were queued when the worker stopped, in the order they came', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  await jobs.submit('b', { ...REQUEST, prompt: '第二张' }, randomUUID(), C, ALICE)
  await jobs.submit('b', { ...REQUEST, prompt: '第三张' }, randomUUID(), C, ALICE)
  const again = await restart(jobs)
  await (await run(1)).make('second')
  expect((await run(2)).request.prompt).toBe('第三张')
  expect(asked[1]?.request.prompt).toBe('第二张')
  expect(again.list(C).jobs.map((job) => job.status)).toEqual(['interrupted', 'done', 'running'])
})

it.each<[string, (jobs: WorkerJobs) => Promise<{ ids: string[]; jobs: WorkerJobs }>]>([
  [
    'after the first was answered',
    async (jobs) => ({ ids: [await jobs.submit('b', REQUEST, 'k', C, ALICE), await jobs.submit('b', REQUEST, 'k', C, ALICE)], jobs }),
  ],
  [
    'while the first is on its way',
    async (jobs) => ({
      ids: await Promise.all([jobs.submit('b', REQUEST, 'k', C, ALICE), jobs.submit('b', REQUEST, 'k', C, ALICE)]),
      jobs,
    }),
  ],
  [
    'after the worker restarted',
    async (jobs) => {
      const first = await jobs.submit('b', REQUEST, 'k', C, ALICE)
      const again = await restart(jobs)
      return { ids: [first, await again.submit('b', REQUEST, 'k', C, ALICE)], jobs: again }
    },
  ],
])('answers a client that submits under the same key again %s with the one job the first made', async (_, submit) => {
  const { ids, jobs } = await submit(await start())
  expect(new Set(ids).size).toBe(1)
  expect(jobs.list(C).jobs.map((job) => job.job)).toEqual([ids[0]])
})

it('is closed only once the line it was writing is in the journal', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  const [writing, written] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  vi.mocked(appendWhole).mockImplementationOnce(() => {
    writing.resolve()
    return written.promise
  })
  running.progress({ fraction: 0.5 })
  await writing.promise
  const order: string[] = []
  const closed = jobs.close().then(() => order.push('closed'))
  // A close that waits for nothing is over within this turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve))
  order.push('written')
  written.resolve()
  await closed
  expect(order).toEqual(['written', 'closed'])
})

it('is closed only once the picture it was keeping is in the store and its job done', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  const [keeping, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const keep = store.keep.bind(store)
  vi.spyOn(store, 'keep').mockImplementationOnce(async (file) => {
    keeping.resolve()
    await release.promise
    return keep(file)
  })
  await running.make('picture')
  await keeping.promise
  const order: string[] = []
  const closed = jobs.close().then(() => order.push('closed'))
  // A close that waits for nothing is over within this turn of the event loop.
  await new Promise((resolve) => setImmediate(resolve))
  order.push('kept')
  release.resolve()
  await closed
  expect(order).toEqual(['kept', 'closed'])
  expect(await store.has([sha('picture')])).toEqual([sha('picture')])
  expect((await events(await restart(jobs), id)).at(-1)).toMatchObject({ type: 'done', outputs: [{ sha256: sha('picture') }] })
})

it('keeps nothing an engine hands over after the worker closed, whose job the next start says was interrupted', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  await jobs.close()
  await running.make('picture')
  expect((await events(await restart(jobs), id)).at(-1)).toMatchObject({ type: 'interrupted' })
  expect(await store.has([sha('picture')])).toEqual([])
})

it.each(['writable', 'full'])('keeps a cancelled queue entry’s key until acknowledged and swept, with the disk %s', async (disk) => {
  const jobs = await start()
  const first = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  const queued = await jobs.submit('b', REQUEST, 'k', C, ALICE)
  const ended = events(jobs, queued)
  if (disk === 'full') vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  await jobs.cancel(queued, ADMIN)
  expect(jobs.list(ADMIN).queue).toMatchObject([{ id: first }])
  expect(await jobs.submit('b', REQUEST, 'k', C, ALICE)).toBe(queued)
  expect((await ended).at(-1)).toMatchObject({ type: 'cancelled', gpuSeconds: 0 })
  const again = await restart(jobs)
  expect(again.list(C).jobs).toContainEqual(expect.objectContaining({ key: 'k', job: queued, status: 'cancelled' }))
  expect(await again.submit('b', REQUEST, 'k', C, ALICE)).toBe(queued)
  expect(await events(again, queued)).toEqual(await ended)
  await again.ack(queued, C)
  const acked = await restart(again)
  expect((await events(acked, queued)).map((event) => event.type)).toEqual(['queued', 'cancelled', 'acked'])
  clock += 25 * HOUR
  await acked.sweep()
  expect(await readdir(join(dir, 'jobs'))).toEqual([`${first}.jsonl`])
  expect(asked).toHaveLength(1)
})

it('releases cancelled inputs without losing the receipt, shared inputs or jobs still waiting for cancellation', async () => {
  const jobs = await start()
  for (const text of ['shared', 'unused', 'pending']) await store.put(sha(text), text.length, Readable.from([Buffer.from(text)]))
  const submit = (to: WorkerJobs, key: string, ...inputs: string[]) =>
    to.submit('b', { ...REQUEST, references: inputs.map((text) => `store:${sha(text)}`) }, key, C, ALICE)
  const active = await submit(jobs, 'first', 'shared')
  await run(0)
  const withdrawn = await submit(jobs, 'second', 'shared', 'unused')
  const pending = await submit(jobs, 'third', 'pending')
  await jobs.cancel(withdrawn, C)
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  vi.mocked(rename).mockRejectedValueOnce(FULL)
  await expect(jobs.cancel(pending, C)).rejects.toMatchObject({ code: 'unavailable' })
  clock += 25 * HOUR
  const keys = ['shared', 'unused', 'pending'].map(sha)
  await jobs.sweep()
  expect(await store.has(keys)).toEqual([sha('shared'), sha('pending')])
  await jobs.cancel(pending, C)
  const stopped = events(jobs, active)
  await jobs.cancel(active, C)
  await stopped
  const again = await restart(jobs)
  await again.sweep()
  expect(await store.has(keys)).toEqual([])
  expect(await submit(again, 'second', 'shared', 'unused')).toBe(withdrawn)
  expect((await events(again, withdrawn)).at(-1)?.type).toBe('cancelled')
})

it('keeps a cancellation pending and warns the client if neither the end nor the fallback can be saved', async () => {
  const jobs = await start()
  jobs.pause()
  const id = await jobs.submit('b', REQUEST, 'k', C, ALICE)
  const told = vi.fn()
  const ended = vi.fn()
  jobs.events(id, 0, C, told, ended)
  vi.mocked(appendWhole).mockRejectedValueOnce(FULL)
  vi.mocked(rename).mockRejectedValueOnce(FULL)
  await expect(jobs.cancel(id, C)).rejects.toMatchObject({ code: 'unavailable', message: expect.stringContaining('请勿') })
  expect(told).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'progress', phase: expect.stringContaining('再次取消') }))
  expect(ended).not.toHaveBeenCalled()
  jobs.resume()
  expect(jobs.busy()).toBe(false)
  expect(jobs.list(C).jobs).toMatchObject([{ job: id, key: 'k', status: 'queued' }])
  expect(await jobs.submit('b', REQUEST, 'k', C, ALICE)).toBe(id)
  await jobs.cancel(id, C)
  expect(ended).toHaveBeenCalledOnce()
  expect((await events(await restart(jobs), id)).at(-1)?.type).toBe('cancelled')
  expect(asked).toEqual([])
})

it('lists to a client its own jobs, and to the admin every account’s queue as whose and what only', async () => {
  const jobs = await start()
  const first = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  const second = await jobs.submit('b', { ...REQUEST, kind: 'video' }, randomUUID(), D, BOB)
  expect(jobs.list(D)).toEqual({ jobs: [expect.objectContaining({ job: second, status: 'queued' })] })
  expect(jobs.list(ADMIN)).toEqual({
    jobs: [],
    paused: false,
    queue: [
      { id: first, account: ALICE, kind: 'image', model: 'm', state: 'running' },
      { id: second, account: BOB, kind: 'video', model: 'm', state: 'queued', position: 1 },
    ],
  })
})

it.each<[string, (jobs: WorkerJobs, id: string, caller: Caller) => unknown]>([
  ['cancel', (jobs, id, caller) => jobs.cancel(id, caller)],
  ['acknowledge', (jobs, id, caller) => jobs.ack(id, caller)],
])('lets a client %s only its own job, and the admin any', async (_, act) => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await (await run(0)).make('picture')
  await events(jobs, id)
  await expect(Promise.resolve(act(jobs, id, D))).rejects.toMatchObject({ code: 'not-found' })
  await act(jobs, id, ADMIN)
})

it('hands another client none of a job’s events or files', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await (await run(0)).make('picture')
  await events(jobs, id)
  expect(
    jobs.events(
      id,
      0,
      D,
      () => undefined,
      () => undefined,
    ),
  ).toBeNull()
  expect(jobs.output(id, 0, D)).toBeNull()
  expect(jobs.output(id, 0, ADMIN)).toBe(sha('picture'))
})

/** Submits one job of `model` per account named, in that order, while a first job holds the GPU; returns the accounts' jobs started after it, in order. */
async function order(jobs: WorkerJobs, queued: [Account, string][]): Promise<string[]> {
  await jobs.submit('b', { ...REQUEST, model: 'first' }, randomUUID(), ADMIN, { id: 'owner', name: '所有者' })
  const first = await run(0)
  for (const [account, model] of queued) await jobs.submit('b', { ...REQUEST, model, prompt: account.id }, randomUUID(), C, account)
  await first.make('first')
  const started: string[] = []
  for (let n = 1; n <= queued.length; n++) {
    const running = await run(n)
    started.push(`${running.request.prompt} ${running.request.model}`)
    await running.make('picture')
  }
  return started
}

it('takes turns between accounts, so one that queued many does not hold back one that queued one', async () => {
  const jobs = await start()
  const queued: [Account, string][] = [
    [ALICE, 'm'],
    [ALICE, 'm'],
    [ALICE, 'm'],
    [BOB, 'm'],
  ]
  expect(await order(jobs, queued)).toEqual(['alice m', 'bob m', 'alice m', 'alice m'])
})

it.each<[string, number, string[]]>([
  ['before another model’s just after a job of that model ended', 0, ['alice first', 'bob n']],
  ['in turn once a job waited over two minutes', 3 * 60_000, ['bob n', 'alice first']],
])('runs a queued job of the model that ended last %s', async (_, waited, expected) => {
  const jobs = await start()
  await jobs.submit('b', { ...REQUEST, model: 'first' }, randomUUID(), C, ALICE)
  const first = await run(0)
  await jobs.submit('b', { ...REQUEST, model: 'n', prompt: 'bob' }, randomUUID(), C, BOB)
  await jobs.submit('b', { ...REQUEST, model: 'first', prompt: 'alice' }, randomUUID(), C, ALICE)
  clock += waited
  await first.make('first')
  const next = await run(1)
  await next.make('picture')
  const last = await run(2)
  expect([next, last].map((r) => `${r.request.prompt} ${r.request.model}`)).toEqual(expected)
})

it('runs a job of a model on the processor alone beside one on the GPU, which alone is billed its time, each line with its own order', async () => {
  const jobs = await start()
  turn = 'p'
  const submit = (model: string, account: Account) => jobs.submit('b', { ...REQUEST, model }, randomUUID(), C, account)
  const video = await submit('video', ALICE)
  const click = await submit('sam', BOB)
  // The two begin side by side, so either may be the first to reach the engine.
  const begun = [await run(0), await run(1)]
  const of = (model: string) => begun.find((r) => r.request.model === model)!
  await submit('sam', ALICE)
  await submit('video', BOB)
  const listed = () => jobs.list(ADMIN).queue!.map((j) => [j.account.id, j.model, j.position ?? j.state])
  expect(listed()).toEqual([
    ['alice', 'video', 'running'],
    ['bob', 'sam', 'running'],
    ['bob', 'video', 1],
    ['alice', 'sam', 1],
  ])
  clock += 5000
  const ended = events(jobs, click)
  await jobs.cancel(click, C)
  await ended
  expect([of('video').signal.aborted, of('sam').signal.aborted, (await run(2)).request.model]).toEqual([false, true, 'sam'])
  expect(jobs.list(ADMIN).queue?.[0]).toMatchObject({ id: video, state: 'running' })
  of('video').fail(new Error('显存不足'))
  await events(jobs, video)
  expect(used.map(({ model, gpuSeconds }) => [model, gpuSeconds])).toEqual([
    ['sam', 0],
    ['video', 5],
  ])
})

it('has a click wait for no more than the cut-out that runs, however many another account queued', async () => {
  const jobs = await start()
  const submit = (model: string, account: Account) => jobs.submit('b', { ...REQUEST, model }, randomUUID(), C, account)
  for (let n = 0; n < 3; n++) await submit('cut', ALICE)
  await submit('sam', BOB)
  const listed = jobs.list(ADMIN).queue!.map((j) => `${j.position ?? j.state} ${j.model}`)
  const started: string[] = []
  for (let n = 0; n < 4; n++) {
    started.push((await run(n)).request.model)
    await (await run(n)).make('picture')
  }
  expect([listed, started]).toEqual([
    ['running cut', '1 sam', '2 cut', '3 cut'],
    ['cut', 'sam', 'cut', 'cut'],
  ])
})

it('starts a click queued before a restart beside the GPU’s job once its backend tells that it runs on the processor', async () => {
  const jobs = await start()
  jobs.pause()
  for (const model of ['video', 'sam']) await jobs.submit('b', { ...REQUEST, model }, randomUUID(), C, ALICE)
  told = false
  const again = await restart(jobs)
  await run(0)
  const queue = () => again.list(ADMIN).queue!.map((j) => `${j.state} ${j.model}`)
  const before = queue()
  told = true
  again.offersChanged()
  expect([before, queue()]).toEqual([
    ['running video', 'queued sam'],
    ['running video', 'running sam'],
  ])
})

it('refuses an account a job past twenty queued in its line, saying why, and takes its click and another account’s', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await run(0)
  for (let n = 0; n < 19; n++) await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const { writing, release } = holdLine()
  const twentieth = jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  await writing
  const pastLimit = jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  release.resolve()
  await expect(pastLimit).rejects.toMatchObject({ code: 'refused', message: '你的排队任务已达上限' })
  await twentieth
  await expect(jobs.submit('b', REQUEST, randomUUID(), C, ALICE)).rejects.toMatchObject({
    code: 'refused',
    message: '你的排队任务已达上限',
  })
  await jobs.submit('b', { ...REQUEST, model: 'sam' }, randomUUID(), C, ALICE)
  await jobs.submit('b', REQUEST, randomUUID(), C, BOB)
})

it('cancels every job of an account, running and queued, and leaves the others’', async () => {
  const jobs = await start()
  const running = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ran = await run(0)
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const bobs = await jobs.submit('b', REQUEST, randomUUID(), D, BOB)
  const ended = events(jobs, running)
  await jobs.cancelAccount('alice')
  expect(ran.signal.aborted).toBe(true)
  expect((await ended).at(-1)).toMatchObject({ type: 'cancelled' })
  await run(1)
  expect(jobs.list(ADMIN).queue).toMatchObject([{ id: bobs, state: 'running' }])
})

it('starts no job while the admin has the queue paused', async () => {
  const jobs = await start()
  jobs.pause()
  await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  expect(jobs.list(ADMIN).queue).toMatchObject([{ state: 'queued' }])
  jobs.resume()
  await run(0)
})

it.each<[string, (running: Asked, jobs: WorkerJobs, id: string) => Promise<void> | void]>([
  ['done', (running) => running.make('picture')],
  ['failed', (running) => running.fail(new Error('显存不够'))],
  ['cancelled', (_, jobs, id) => jobs.cancel(id, C)],
])('counts a job’s time on the GPU against its account as it ends %s, saying so', async (status, end) => {
  const jobs = await start()
  turn = 'p'
  const id = await jobs.submit('b', { ...REQUEST, model: 'm' }, randomUUID(), C, ALICE)
  const running = await run(0)
  clock += 2000
  const ended = events(jobs, id)
  await end(running, jobs, id)
  await ended
  expect(used).toEqual([{ account: 'alice', job: id, gpuSeconds: 2, model: 'm', ended: clock, status }])
})

it('keeps a known backend failure category with its worker job', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  const ended = events(jobs, id)
  running.fail(Object.assign(new Error('显存不够'), { code: 'out_of_memory' }))
  await expect(ended).resolves.toContainEqual(expect.objectContaining({ type: 'failed', reason: '显存不够', code: 'out_of_memory' }))
})

it('does not send a plugin-specific backend failure category to a client', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  const ended = events(jobs, id)
  running.fail(Object.assign(new Error('引擎失败'), { code: 'internal_engine_detail' }))
  await expect(ended).resolves.toContainEqual(expect.objectContaining({ type: 'failed', reason: '引擎失败' }))
  expect((await ended).find((event) => event.type === 'failed')).not.toHaveProperty('code')
})

it('stops a running job that is cancelled, which ends as cancelled', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  const ended = events(jobs, id)
  await jobs.cancel(id, C)
  expect(running.signal.aborted).toBe(true)
  expect((await ended).at(-1)).toMatchObject({ type: 'cancelled' })
})

it('refuses a job whose input the store does not hold', async () => {
  const jobs = await start()
  await expect(jobs.submit('b', { ...REQUEST, references: [`store:${sha('elsewhere')}`] }, randomUUID(), C, ALICE)).rejects.toMatchObject({
    code: 'refused',
  })
})

it.each([
  ['with the extension the client gave it', '.png'],
  ['by its hash alone when the client gave none', ''],
])('hands the backend an input as a file in the run’s folder, named %s', async (_, extension) => {
  const jobs = await start()
  const key = sha('input')
  await store.put(key, 5, Readable.from([Buffer.from('input')]))
  await jobs.submit('b', { ...REQUEST, init: { path: `store:${key}${extension}`, strength: 0.5 } }, randomUUID(), C, ALICE)
  const { request, folder } = await run(0)
  const path = request.init?.path ?? ''
  expect([dirname(path), basename(path)]).toEqual([folder, `${key}${extension}`])
  expect(await readFile(path, 'utf8')).toBe('input')
})

it('hands out what a job made by the job and its index only', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const ended = events(jobs, id)
  await (await run(0)).make('picture', { note: 'ControlNet 没有生效' })
  const done = { type: 'done', outputs: [{ index: 0, sha256: sha('picture'), size: 7 }], seed: 7, note: 'ControlNet 没有生效' }
  expect((await ended).at(-1)).toMatchObject(done)
  expect(jobs.output(id, 0, C)).toBe(sha('picture'))
  expect(jobs.output(id, 1, C)).toBeNull()
  expect(jobs.output('j-0000000000000000', 0, C)).toBeNull()
})

it('counts the time a job held the GPU, not the time it waited for it', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  // Another plugin's turn, then the job's own.
  turn = 'other'
  clock += 5000
  jobs.gpuChanged()
  turn = 'p'
  jobs.gpuChanged()
  clock += 3000
  turn = undefined
  jobs.gpuChanged()
  clock += 2000
  const ended = events(jobs, id)
  await running.make('picture')
  expect((await ended).at(-1)).toMatchObject({ type: 'done', gpuSeconds: 3 })
})

it('counts the time a job held the GPU when its plugin was found only after it started', async () => {
  plugins = {}
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  plugins = { b: 'p' }
  turn = 'p'
  jobs.gpuChanged()
  clock += 4000
  const ended = events(jobs, id)
  await running.make('picture')
  expect((await ended).at(-1)).toMatchObject({ type: 'done', gpuSeconds: 4 })
})

it('counts no GPU time against whoever cancelled a job once its engine counts as stuck, though that works on', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, randomUUID(), C, ALICE)
  const running = await run(0)
  turn = 'p'
  jobs.gpuChanged()
  const ended = events(jobs, id)
  clock += 2000
  const cancelled = jobs.cancel(id, C)
  jobs.unanswered(running.signal.reason)
  clock += 3_600_000
  jobs.gpuChanged()
  clock += 3_600_000
  await cancelled
  expect((await ended).at(-1)).toMatchObject({ type: 'cancelled', gpuSeconds: 2 })
})

it('marks a cancelled job whose engine has not stopped, until it ends', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, 'k', C, ALICE)
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  const marks = () => [jobs.held(), jobs.list(ADMIN).queue?.map((job) => job.unanswered)]
  const cancelled = jobs.cancel(jobs.list(ADMIN).queue![0]!.id, ADMIN)
  jobs.unanswered(new Error('another call'))
  expect(marks()).toEqual([undefined, [undefined]])
  jobs.unanswered(asked[0]!.signal.reason)
  expect(marks()).toEqual(['gpu', [true]])
  await cancelled
  await vi.waitFor(() => expect(marks()).toEqual([undefined, []]))
})
