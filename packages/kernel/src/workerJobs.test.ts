import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import type { GenerateRequest, Made, Progress } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FileStore } from './fileStore'
import type { JobEvent, JobRequest } from './shared/calls/worker'
import { WorkerJobs } from './workerJobs'

const HOUR = 3600_000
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
  make(bytes: string): Promise<void>
  fail(error: Error): void
}

let dir: string
let store: FileStore
let clock: number
let turn: string | undefined
/** The plugin of each backend, as the worker's plugins declare them once they are found. */
let plugins: Record<string, string>
let asked: Asked[]
let woken: () => void
const open: WorkerJobs[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-jobs-'))
  store = new FileStore(join(dir, 'store'))
  clock = Date.now()
  turn = undefined
  plugins = { b: 'p' }
  asked = []
  woken = () => undefined
})

afterEach(async () => {
  for (const jobs of open.splice(0)) jobs.close()
  await rm(dir, { recursive: true, force: true })
})

/** The jobs of a worker on the test's folders, its backends on `plugins`, read from its journals. */
async function start(): Promise<WorkerJobs> {
  const jobs = new WorkerJobs({
    dir: join(dir, 'jobs'),
    store,
    run: async (backend, build, { signal, progress }, take) => {
      const folder = await mkdtemp(join(dir, 'run-'))
      const request = await build(folder)
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
        asked.push({
          backend,
          request,
          folder,
          signal,
          progress,
          async make(bytes) {
            const file = join(await mkdtemp(join(dir, 'out-')), 'picture.png')
            await writeFile(file, bytes)
            const made: Made = { outputs: [{ kind: 'image', file, mime: 'image/png', width: 64, height: 64 }], seed: 7 }
            take(made).then(resolve, reject)
          },
          fail: reject,
        })
        woken()
      })
    },
    pluginOf: (backend) => plugins[backend],
    turn: () => turn,
    now: () => clock,
    log: () => undefined,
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
        (event) => got.push(event),
        () => resolve(got),
      )
    )
      reject(new Error(`no job ${id}`))
  })
}

/** Stops `jobs` as a worker stopping does, and starts another on the same folders. */
async function restart(jobs: WorkerJobs): Promise<WorkerJobs> {
  jobs.close()
  open.splice(open.indexOf(jobs), 1)
  return start()
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

it('replays a job from the event a client asks for, then sends what happens next', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const running = await run(0)
  running.progress({ fraction: 0.5 })
  const all = await new Promise<JobEvent[]>((resolve) => {
    const seen: JobEvent[] = []
    jobs.events(
      id,
      0,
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

it('keeps what a job made until a day after its client acknowledged it, then removes it', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const ended = events(jobs, id)
  await (await run(0)).make('picture')
  await ended
  // Not acknowledged, it is kept however long the client is away.
  clock += 48 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0)).toBe(sha('picture'))
  await jobs.ack(id)
  expect(jobs.list('c')).toEqual([])
  clock += 23 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0)).toBe(sha('picture'))
  clock += 2 * HOUR
  await jobs.sweep()
  expect(jobs.output(id, 0)).toBeNull()
  expect(await store.has([sha('picture')])).toEqual([])
  expect(await readdir(join(dir, 'jobs'))).toEqual([])
})

it.each([
  [0, ['queued', 'running', 'done', 'acked']],
  [3, ['acked']],
])('ends the events of an acknowledged job, asked from %i', async (from, types) => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const ended = events(jobs, id)
  await (await run(0)).make('picture')
  await ended
  await jobs.ack(id)
  expect((await events(jobs, id, from)).map((event) => event.type)).toEqual(types)
})

it('cuts off a line the worker stopped while writing, so the job loads and its journal goes on in whole lines', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  await run(0)
  const journal = join(dir, 'jobs', `${id}.jsonl`)
  await appendFile(journal, '{"type":"progress","fraction":0.')
  const again = await restart(jobs)
  expect(again.list('c')).toMatchObject([{ job: id, status: 'interrupted' }])
  const lines = (await readFile(journal, 'utf8')).split('\n')
  expect(lines.pop()).toBe('')
  expect(lines.map((line) => (JSON.parse(line) as JobEvent).type)).toEqual(['queued', 'running', 'interrupted'])
})

it('ends a job that was running when the worker stopped as interrupted, saying why', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  await run(0)
  const again = await restart(jobs)
  expect(again.list('c')).toMatchObject([{ job: id, status: 'interrupted' }])
  expect((await events(again, id, 2))[0]).toMatchObject({ seq: 2, type: 'interrupted', reason: expect.stringContaining('重启') })
})

it('runs the jobs that were queued when the worker stopped, in the order they came', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, 'c', randomUUID())
  await run(0)
  await jobs.submit('b', { ...REQUEST, prompt: '第二张' }, 'c', randomUUID())
  await jobs.submit('b', { ...REQUEST, prompt: '第三张' }, 'c', randomUUID())
  const again = await restart(jobs)
  await (await run(1)).make('second')
  expect((await run(2)).request.prompt).toBe('第三张')
  expect(asked[1]?.request.prompt).toBe('第二张')
  expect(again.list('c').map((job) => job.status)).toEqual(['interrupted', 'done', 'running'])
})

it.each<[string, (jobs: WorkerJobs) => Promise<{ ids: string[]; jobs: WorkerJobs }>]>([
  [
    'after the first was answered',
    async (jobs) => ({ ids: [await jobs.submit('b', REQUEST, 'c', 'k'), await jobs.submit('b', REQUEST, 'c', 'k')], jobs }),
  ],
  [
    'while the first is on its way',
    async (jobs) => ({ ids: await Promise.all([jobs.submit('b', REQUEST, 'c', 'k'), jobs.submit('b', REQUEST, 'c', 'k')]), jobs }),
  ],
  [
    'after the worker restarted',
    async (jobs) => {
      const first = await jobs.submit('b', REQUEST, 'c', 'k')
      const again = await restart(jobs)
      return { ids: [first, await again.submit('b', REQUEST, 'c', 'k')], jobs: again }
    },
  ],
])('answers a client that submits under the same key again %s with the one job the first made', async (_, submit) => {
  const { ids, jobs } = await submit(await start())
  expect(new Set(ids).size).toBe(1)
  expect(jobs.list('c').map((job) => job.job)).toEqual([ids[0]])
  // Started, so the test's folder is not removed while the run makes its own in it.
  await run(0)
})

it('removes a queued job that is cancelled, journal and all', async () => {
  const jobs = await start()
  await jobs.submit('b', REQUEST, 'c', randomUUID())
  await run(0)
  const queued = await jobs.submit('b', REQUEST, 'c', randomUUID())
  await jobs.cancel(queued)
  expect(jobs.list('c').map((job) => job.job)).not.toContain(queued)
  expect(await readdir(join(dir, 'jobs'))).toHaveLength(1)
})

it('lists every client’s jobs not acknowledged when no client is named, and only its own when one is', async () => {
  const jobs = await start()
  const first = await jobs.submit('b', REQUEST, 'c', randomUUID())
  await run(0)
  const second = await jobs.submit('b', REQUEST, 'd', randomUUID())
  expect(jobs.list().map((job) => [job.job, job.status])).toEqual([
    [first, 'running'],
    [second, 'queued'],
  ])
  expect(jobs.list('d').map((job) => job.job)).toEqual([second])
})

it('stops a running job that is cancelled, which ends as cancelled', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const running = await run(0)
  const ended = events(jobs, id)
  await jobs.cancel(id)
  expect(running.signal.aborted).toBe(true)
  expect((await ended).at(-1)).toMatchObject({ type: 'cancelled' })
})

it('refuses a job whose input the store does not hold', async () => {
  const jobs = await start()
  await expect(jobs.submit('b', { ...REQUEST, references: [`store:${sha('elsewhere')}`] }, 'c', randomUUID())).rejects.toMatchObject({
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
  await jobs.submit('b', { ...REQUEST, init: { path: `store:${key}${extension}`, strength: 0.5 } }, 'c', randomUUID())
  const { request, folder } = await run(0)
  const path = request.init?.path ?? ''
  expect([dirname(path), basename(path)]).toEqual([folder, `${key}${extension}`])
  expect(await readFile(path, 'utf8')).toBe('input')
})

it('hands out what a job made by the job and its index only', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const ended = events(jobs, id)
  await (await run(0)).make('picture')
  expect((await ended).at(-1)).toMatchObject({ type: 'done', outputs: [{ index: 0, sha256: sha('picture'), size: 7 }] })
  expect(jobs.output(id, 0)).toBe(sha('picture'))
  expect(jobs.output(id, 1)).toBeNull()
  expect(jobs.output('j-0000000000000000', 0)).toBeNull()
})

it('counts the time a job held the GPU, not the time it waited for it', async () => {
  const jobs = await start()
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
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
  const id = await jobs.submit('b', REQUEST, 'c', randomUUID())
  const running = await run(0)
  plugins = { b: 'p' }
  turn = 'p'
  jobs.gpuChanged()
  clock += 4000
  const ended = events(jobs, id)
  await running.make('picture')
  expect((await ended).at(-1)).toMatchObject({ type: 'done', gpuSeconds: 4 })
})
