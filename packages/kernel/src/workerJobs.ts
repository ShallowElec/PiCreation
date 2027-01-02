/**
 * A worker's jobs: the runs its clients submit for the accounts they act for, one at a time on the GPU and one beside it
 * on the processor alone, each with a journal `<jobs>/<job>.jsonl` of what happened to it. The journal outlives the
 * client going away, the client restarting and the worker restarting: a client replays a job from the first event it
 * missed and fetches what the job made, which the worker keeps in its store until the client acknowledges it, and a day
 * longer. A client reaches only its own jobs; the admin reaches every one.
 *
 * The queue takes turns between accounts, as one person's many jobs would otherwise shut out another's one (see `next`).
 */
import { randomBytes } from 'node:crypto'
import { link, mkdir, readdir, readFile, rename, rm, truncate } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, Made, Progress } from '@picreation/plugin-api'
import { appendWhole } from './append'
import type { FileStore } from './fileStore'
import type { Principal } from './shared/auth'
import { migrateSubmitted } from './shared/creationMigration'
import { worded } from './shared/reason'
import { KernelError } from './shared/rpc'
import {
  inputsOf,
  mapInputs,
  OWNER,
  STORED,
  type Account,
  type JobEvent,
  type JobFile,
  type JobList,
  type JobOutput,
  type JobRequest,
  type JobStatus,
  type JobSummary,
  type QueuedJob,
  type WorkerLine,
} from './shared/calls/worker'
import type { UsageLine } from './workerUsage'
import { RUN_FAILURE_CODES, type RunFailureCode } from './shared/api'

/** How long a job and its files are kept once its client acknowledged it. */
const ACKED_MS = 24 * 3600_000
const ENDED: ReadonlySet<JobStatus> = new Set(['done', 'failed', 'cancelled', 'interrupted'])
const INTERRUPTED = '远程机器重启时任务正在运行，已中断'
const BLOCKED = '远程机器无法保存任务状态，任务没有启动。请检查磁盘后重新提交'
const UNSETTLED = '远程机器无法保存停止记录，任务已挂起。请勿重启或重新提交，请检查磁盘后再次取消'
/** If even the last line cannot be appended, the existing journal's name carries the end, including its replay position. */
const STOPPED = /^(.+)\.(\d+)\.(\d+)\.jsonl\.(cancelled|blocked)$/
const stopped = (why: 'cancelled' | 'blocked', seq: number, at: number): JobEvent =>
  why === 'cancelled' ? { type: 'cancelled', seq, at, gpuSeconds: 0 } : { type: 'failed', seq, at, reason: BLOCKED, gpuSeconds: 0 }
/** How long after a job of a model ended the queued jobs of that model go first, so it is not loaded again. */
const SAME_MODEL_MS = 60_000
/** A job queued longer than this ends the same model's precedence, so nobody waits long for another's convenience. */
const WAITED_MS = 2 * 60_000
/** How long after a journal could not be written it is written again. */
const AGAIN_MS = 5_000
/** After how many refusals whoever follows a job hears that it ended, though its journal does not say so yet. */
const HEARD_AFTER = 3
/** How many jobs one account may have queued at once in each line. */
const QUEUED_MAX = 20

/** Only categories the controller understands cross the worker boundary. */
const failureCode = (error: unknown): RunFailureCode | undefined => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return RUN_FAILURE_CODES.find((allowed) => allowed === code)
}

/** Who calls on the jobs: the client its token is, and whether it is the admin, who reaches every job. */
export interface Caller {
  client: string
  admin: boolean
}

/** The caller of a call that came with `principal`: an in-process caller, with none, is the admin, as the owner. */
export const callerOf = (principal: Principal | undefined): Caller => ({
  client: principal?.id ?? 'owner',
  admin: !principal || principal.scopes.includes('admin'),
})

/** What a job made, as its journal holds it: its files in the store. */
type Kept = Pick<Extract<JobEvent, { type: 'done' }>, 'outputs' | 'seed' | 'cost' | 'note'>

/** Whether a journal must have `event`, unlike how far a run is: it is synced to the disk, and written later if not now. */
const lasting = (event: JobEvent): boolean => event.type !== 'progress' && event.type !== 'preview'

/** An event as it is recorded, before it has its number and time. */
type Happened = JobEvent extends infer E ? (E extends JobEvent ? Omit<E, 'seq' | 'at'> : never) : never

export interface JobsDeps {
  /** The folder of the journals. */
  dir: string
  store: Pick<FileStore, 'path' | 'keep' | 'has' | 'sweep'>
  /** Runs a request on a backend of the worker's (`Backends.run`), made in the folder of the run. */
  run<T>(
    backend: string,
    request: (dir: string) => Promise<Omit<GenerateRequest, 'dir' | 'preview'>>,
    call: { signal: AbortSignal; progress(progress: Progress): void; preview(png: Uint8Array): void },
    take: (made: Made) => Promise<T>,
  ): Promise<T>
  /**
   * Why a job for `account` may not run model `model` of backend `backend` now, such as a workflow the owner has not
   * approved; undefined when it may. Asked as the job starts, as that may have changed while it waited.
   */
  refused?(backend: string, model: string, account: Account): string | undefined
  /** The plugin of a backend, whose turns on the GPU a job on it holds. */
  pluginOf(backend: string): string | undefined
  /** Whether `model` runs on the processor alone (`ModelChoice.processorOnly`), so its jobs wait for none on the GPU. */
  processorOnly(backend: string, model: string): boolean
  /** The plugin whose turn on the GPU it is (`GpuArbiter`); `gpuChanged` says when that changes. */
  turn(): string | undefined
  now(): number
  log(message: string): void
  /** The worker could not do `what`, for `error`. */
  failed(what: string, error: unknown): void
  /** A backend's words as a job's client hears them, as why it failed or its phase, which may name the worker's files. */
  told?(reason: string): string
  /** A job was queued, started or ended, or a queued one removed: whether the worker is `busy` may have changed. */
  activity?(): void
  /** A job that ran has ended, having held the GPU this long. */
  ended?(usage: UsageLine): void
}

interface Job {
  id: string
  file: string
  n: number
  client: string
  account: Account
  /** The client's key it was submitted under (`submit`). */
  key?: string
  backend: string
  request: JobRequest
  at: number
  status: JobStatus
  acked?: number
  /** The store's files of what it made, by their index. */
  files: string[]
  /** What those following it may hear, in order: what its journal has, and an end it could not take yet. */
  events: JobEvent[]
  /** What its journal still lacks, in order. */
  unwritten: JobEvent[]
  /** The first line reserves the key, but earns a receipt only once written. False if withdrawn meanwhile. */
  submitting?: Promise<boolean>
  withdrawn?: true
  /** A cancellation or a refusal before the engine starts must survive a restart before it is reported. */
  stopping?: Promise<void>
  startFailures?: number
  /** Neither the last line nor its fallback name could be saved. Only another explicit cancellation may finish it. */
  suspended?: true
  /** When to try the journal again, or take another turn to start. */
  retry?: NodeJS.Timeout
  next: number
  /** Its journal's writes, one after the other. */
  writing: Promise<void>
  listeners: Set<(event: JobEvent) => void>
}

/** The job running now, and its time on the GPU so far. */
interface Running {
  job: Job
  stop: AbortController
  gpuMs: number
  /** When its current turn on the GPU began. */
  since?: number
  preview?: Uint8Array
  /** Cancelled, and its engine has not answered that in time (`unanswered`). */
  unanswered?: true
  /** Its engine is done, and what it made is on its way into the store: `close` waits for its end. */
  keeping?: true
  /** Settles once its end is recorded. */
  over?: Promise<void>
}

/** The SHA-256s of the store's files `request` reads. */
const storedIn = (request: JobRequest): string[] => inputsOf(request).map((ref) => ref.match(STORED)?.[1] ?? '')

/** The files a job's `done` names, by index. */
function filesOf(outputs: JobOutput[]): string[] {
  const files: string[] = []
  for (const o of outputs) for (const f of [o, o.poster]) if (f) files[f.index] = f.sha256
  return files
}

/** The model of the job that ended last on the GPU, and when. */
interface Ended {
  model: string
  at: number
}

/** Jobs that run one at a time. */
interface Line {
  running?: Running
  /** When each account's last job started, by its id. */
  started: Map<string, number>
  ended?: Ended | undefined
}

/**
 * The job of `queued`, in the order they came, to start next: of the account whose last start (`started`) is longest
 * ago, its oldest. Just after a job of a model `ended`, the jobs of that model go first, chosen between the same way, so
 * the model need not be loaded again; unless any job has waited too long already.
 */
function next(queued: Job[], started: ReadonlyMap<string, number>, ended: Ended | undefined, now: number): Job | undefined {
  const window = ended !== undefined && now - ended.at <= SAME_MODEL_MS && !queued.some((job) => now - job.at > WAITED_MS)
  const same = window ? queued.filter((job) => job.request.model === ended.model) : []
  let pick: Job | undefined
  let since = Infinity
  for (const job of same.length ? same : queued) {
    const last = started.get(job.account.id) ?? -Infinity
    if (last < since) {
      pick = job
      since = last
    }
  }
  return pick
}

export class WorkerJobs {
  readonly #deps: JobsDeps
  readonly #jobs = new Map<string, Job>()
  /** Removed jobs no longer appear in the queue, but close still waits for their journals. */
  readonly #removing = new Set<Promise<void>>()
  #queue: Job[] = []
  readonly #gpu: Line = { started: new Map() }
  /** Of the models that run on the processor alone: an object is selected while a video holds the GPU. */
  readonly #processor: Line = { started: new Map() }
  readonly #lines = [this.#gpu, this.#processor]
  #n = 0
  #closed = false
  /** The admin paused the queue: no job starts. */
  #paused = false
  /** The machine shuts down soon (`closing`): the queue is paused and takes no job. */
  #closing = false

  constructor(deps: JobsDeps) {
    this.#deps = deps
  }

  /**
   * Reads the journals: a job that was running is ended as interrupted, as its backend went with the worker, and those
   * queued run again in the order they were submitted.
   */
  async open(): Promise<void> {
    await mkdir(this.#deps.dir, { recursive: true })
    const loaded: Job[] = []
    for (const name of await readdir(this.#deps.dir)) {
      const mark = name.match(STOPPED)
      if (!mark && !name.endsWith('.jsonl')) continue
      const file = join(this.#deps.dir, name)
      const id = mark?.[1] ?? name.slice(0, -'.jsonl'.length)
      const end = mark ? stopped(mark[4] === 'cancelled' ? 'cancelled' : 'blocked', Number(mark[2]), Number(mark[3])) : undefined
      // One journal that cannot be read costs its own job, not the worker.
      await this.#load(file, id, end).then(
        (job) => loaded.push(job),
        (error: unknown) => this.#deps.log(`could not read the job journal ${file}: ${String(error)}`),
      )
    }
    loaded.sort((a, b) => a.n - b.n)
    for (const job of loaded) {
      this.#jobs.set(job.id, job)
      this.#n = Math.max(this.#n, job.n + 1)
      if (job.status === 'running') await this.#recordSurely(job, { type: 'interrupted', reason: INTERRUPTED })
      if (job.status === 'queued') this.#queue.push(job)
    }
    this.#pump()
  }

  /** A job as its journal tells it; a line cut off by the worker stopping mid-write is cut from the file. */
  async #load(file: string, id: string, end?: JobEvent): Promise<Job> {
    const text = await readFile(file, 'utf8')
    const lines = text.split('\n')
    // Each line ends with its newline, so anything after the last one is a line the worker did not finish writing.
    const tail = lines.pop() ?? ''
    if (tail) await truncate(file, Buffer.byteLength(text) - Buffer.byteLength(tail))
    const events = lines.flatMap((line, index) => {
      try {
        return [JSON.parse(line) as JobEvent]
      } catch {
        // Part of one that did not fit on a full disk and is written again after it (`appendWhole`).
        this.#deps.log(`skipped line ${index + 1} of the job journal ${file}, which is not whole`)
        return []
      }
    })
    const first = events[0]
    if (first?.type !== 'queued') throw new Error(`job journal ${file} does not begin with its request`)
    // Queued jobs run from this request after a restart, without rebuilding it from the client's project.
    if (first.request.creation && 'studio' in first.request.creation) throw new Error('创作工具只能在本机运行')
    first.request = migrateSubmitted(first.request) as JobRequest
    const job: Job = {
      id,
      file,
      n: first.n,
      client: first.client,
      account: first.account ?? OWNER,
      ...(first.key === undefined ? {} : { key: first.key }),
      backend: first.backend,
      request: first.request,
      at: first.at,
      status: 'queued',
      files: [],
      events,
      unwritten: [],
      next: (events.at(-1)?.seq ?? -1) + 1,
      writing: Promise.resolve(),
      listeners: new Set(),
    }
    for (const event of events) this.#apply(job, event)
    if (end && !ENDED.has(job.status)) {
      // A later acknowledgement appends both lines. After that the name alone is no longer needed to replay the end.
      this.#apply(job, end)
      job.events.push(end)
      job.unwritten.push(end)
      job.next = end.seq + 1
    }
    return job
  }

  /** What `event` changes of `job`. */
  #apply(job: Job, event: JobEvent): void {
    if (event.type === 'acked') job.acked = event.at
    else if (event.type === 'done') {
      job.status = 'done'
      job.files = filesOf(event.outputs)
    } else if (event.type === 'running' || ENDED.has(event.type as JobStatus)) job.status = event.type as JobStatus
  }

  /**
   * Numbers `happened` and appends it to `job`'s journal, then tells those listening. Only a start waits for the
   * journal before changing status: until then the job can still be removed from the queue.
   */
  #record(job: Job, happened: Happened): Promise<void> {
    const event = { ...happened, seq: job.next++, at: this.#deps.now() } as JobEvent
    if (event.type !== 'running') this.#apply(job, event)
    job.unwritten.push(event)
    return this.#write(job, event.type)
  }

  /** Records how `job` went on. A journal that cannot be written holds up nobody else's job, nor the worker: it is written later. */
  async #recordSurely(job: Job, happened: Happened): Promise<void> {
    await this.#record(job, happened).catch((error: unknown) => this.#again(job, error))
  }

  /**
   * Writes `job`'s journal again after `error`, until it lacks nothing or the worker stops. Its end is heard once it was
   * refused often enough, as whoever follows it would wait for good for a disk that nobody makes room on.
   */
  #again(job: Job, error: unknown, refused = 1): void {
    this.#deps.failed('could not record how a job went on, so it is tried again', error)
    if (job.retry || this.#closed || !this.#jobs.has(job.id)) return
    if (refused >= HEARD_AFTER && ENDED.has(job.status)) this.#tell(job, job.unwritten)
    job.retry = setTimeout(() => {
      delete job.retry
      if (this.#closed) return
      if (job.status === 'queued') this.#pump()
      else if (job.unwritten.length) this.#write(job).catch((error: unknown) => this.#again(job, error, refused + 1))
    }, AGAIN_MS).unref()
  }

  /** Appends what `job`'s journal lacks, then tells those listening: but for `#again`, they hear nothing it could lose. */
  #write(job: Job, recording?: JobEvent['type']): Promise<void> {
    const written = job.writing.then(async () => {
      // Close drains an acceptance and a result already being kept, never a retry. A run stopped by closing
      // stays running in the journal, so the next start says it was interrupted rather than failed.
      if (this.#closed && !job.stopping && recording !== 'queued' && recording !== 'done') return
      const events = job.unwritten.splice(0)
      const [first] = events
      if (!first) return
      const lines = (some: JobEvent[]) => some.map((event) => `${JSON.stringify(event)}\n`).join('')
      try {
        await appendWhole(job.file, lines(events), {
          mode: 0o600,
          sync: events.some(lasting),
          // One that was taken away is written anew from its first line, which says what the job is.
          start: () => lines(job.events.filter((event) => event.seq < first.seq)),
        })
      } catch (error) {
        // A start is the queued job's only write. Retry it in its own turn, never the line alone.
        if (first.type === 'running') job.next = first.seq
        else job.unwritten.unshift(...events.filter(lasting))
        throw error
      }
      if (first.type === 'running' || job.stopping) this.#apply(job, first)
      this.#tell(job, events)
    })
    // The next write goes ahead after one that failed; that one's caller hears why.
    job.writing = written.catch(() => undefined)
    return written
  }

  /** Has those following `job` hear `events`, each once. */
  #tell(job: Job, events: JobEvent[]): void {
    const heard = job.events.at(-1)?.seq ?? -1
    for (const event of events) {
      if (event.seq <= heard) continue
      job.events.push(event)
      for (const listener of job.listeners) listener(event)
    }
  }

  /** Job `id` if `caller` may reach it; another client's is not found, so that it is not known to be there. */
  #owned(id: string, caller: Caller): Job | undefined {
    const job = this.#jobs.get(id)
    return job && (caller.admin || job.client === caller.client) ? job : undefined
  }

  #job(id: string, caller: Caller): Job {
    const job = this.#owned(id, caller)
    if (!job) throw new KernelError('not-found', `远程机器上没有任务 ${id}`)
    return job
  }

  /**
   * Queues `request` on `backend` for `account` under `caller`'s `key`; its inputs must be in the store already. A key
   * the client submitted before answers the job that made, as the client submits again when it did not hear the
   * answer: it may have been lost with the connection, after the job was made.
   */
  async submit(
    backend: string,
    request: JobRequest,
    key: string,
    caller: Caller,
    account: Account,
    roomLeft?: () => Promise<void>,
  ): Promise<string> {
    const { client } = caller
    const made = [...this.#jobs.values()].find((job) => job.client === client && job.key === key)
    const job = made ?? this.#submission(backend, request, key, client, account, roomLeft)
    if (job.submitting && !(await job.submitting)) throw new KernelError('refused', '任务已取消')
    return job.id
  }

  /** Reserve the key and queue place before checking disk space or inputs, so retries share even a refusal. */
  #submission(backend: string, request: JobRequest, key: string, client: string, account: Account, roomLeft?: () => Promise<void>): Job {
    if (this.#closed || this.#closing) throw new KernelError('refused', '服务器即将关闭，不再接受新任务')
    const line = this.#deps.processorOnly(backend, request.model) ? this.#processor : this.#gpu
    if (this.#waiting(line, 'reserved').filter((job) => job.account.id === account.id).length >= QUEUED_MAX)
      throw new KernelError('refused', '你的排队任务已达上限')
    const id = `j-${randomBytes(8).toString('hex')}`
    const job: Job = {
      id,
      file: join(this.#deps.dir, `${id}.jsonl`),
      n: this.#n++,
      client,
      account,
      key,
      backend,
      request,
      at: this.#deps.now(),
      status: 'queued',
      files: [],
      events: [],
      unwritten: [],
      next: 0,
      writing: Promise.resolve(),
      listeners: new Set(),
    }
    this.#jobs.set(id, job)
    job.submitting = Promise.resolve().then(() => this.#enqueue(job, key, roomLeft))
    this.#queue.push(job)
    this.#deps.activity?.()
    return job
  }

  async #enqueue(job: Job, key: string, roomLeft?: () => Promise<void>): Promise<boolean> {
    const { id, client, account, backend, request } = job
    let accepted = false
    try {
      if (roomLeft) await roomLeft()
      if (job.withdrawn) return false
      const inputs = storedIn(request)
      const held = new Set(await this.#deps.store.has(inputs))
      if (this.#closed || this.#closing) throw new KernelError('refused', '服务器即将关闭，不再接受新任务')
      const missing = inputs.filter((sha256) => !held.has(sha256))
      if (missing.length) throw new KernelError('refused', `远程机器上没有这些输入文件：${missing.join(', ')}`)
      if (job.withdrawn) return false
      await this.#record(job, { type: 'queued', n: job.n, client, account, key, backend, request })
      accepted = true
    } catch (error) {
      // A rejected check made no order for an account being disabled to cancel.
      if (job.withdrawn && !job.next) return false
      throw error
    } finally {
      if (!accepted) {
        try {
          // A refused first line must not turn into a job on restart.
          if (job.next) await rm(job.file, { force: true })
        } finally {
          this.#jobs.delete(id)
          this.#queue = this.#queue.filter((queued) => queued !== job)
          this.#deps.activity?.()
        }
      }
    }
    try {
      // Withdrawn during the write: it did reach disk, so a later submit must still find its key.
      if (job.withdrawn) await this.#stopQueued(job, 'cancelled')
    } finally {
      delete job.submitting
      this.#pump()
      this.#deps.activity?.()
    }
    return !job.withdrawn
  }

  /** What a backend offers changed, as once it told it after a start: a queued job may be the processor's line's only now. */
  offersChanged(): void {
    this.#pump()
  }

  /** What runs now, at most one of each line. */
  #running(): Running[] {
    return this.#lines.flatMap((line) => line.running ?? [])
  }

  /** The queued jobs of `line`. */
  #waiting(line: Line, which: 'ready' | 'reserved' | 'visible' = 'visible'): Job[] {
    const beside = line === this.#processor
    return this.#queue.filter((job) => {
      if (which !== 'reserved' && job.submitting) return false
      if (which === 'ready' && (job.retry || job.suspended)) return false
      return this.#deps.processorOnly(job.backend, job.request.model) === beside
    })
  }

  /** Whether a job runs, or waits its turn in a queue that is not closing. */
  busy(): boolean {
    return this.#running().length > 0 || (!this.#closing && this.#queue.some((job) => !job.suspended))
  }

  #pump(): void {
    for (const line of this.#lines) this.#start(line)
  }

  /** A failed start gives the line back, not the job's place among the others still waiting. */
  #putBack(job: Job): void {
    const later = this.#queue.findIndex((other) => other.n > job.n)
    if (later < 0) this.#queue.push(job)
    else this.#queue.splice(later, 0, job)
  }

  #start(line: Line): void {
    if (line.running || this.#closed || this.#paused) return
    const now = this.#deps.now()
    const job = next(this.#waiting(line, 'ready'), line.started, line.ended, now)
    if (!job) return
    this.#queue = this.#queue.filter((queued) => queued !== job)
    line.started.set(job.account.id, now)
    const running: Running = { job, stop: new AbortController(), gpuMs: 0 }
    // Before anything is waited for, so no other job starts while a refusal is recorded.
    line.running = running
    running.over = this.#run(running)
      .catch((error: unknown) => this.#deps.log(`job ${job.id} could not be recorded: ${String(error)}`))
      .finally(() => {
        delete line.running
        if (job.status === 'queued') {
          if (job.retry && !this.#closed) this.#putBack(job)
        } else line.ended = this.#ended(line, job)
        this.#pump()
        this.#deps.activity?.()
      })
  }

  /**
   * What the next job of `line` goes by as `job` ends (`next`). Nothing on the processor, whose models load quickly: a
   * click would wait for every cut-out queued.
   */
  #ended(line: Line, { request }: Job): Ended | undefined {
    return line === this.#gpu ? { model: request.model, at: this.#deps.now() } : undefined
  }

  async #run(running: Running): Promise<void> {
    const { job } = running
    const refused = this.#deps.refused?.(job.backend, job.request.model, job.account)
    if (refused !== undefined) return this.#recordSurely(job, { type: 'failed', reason: refused, gpuSeconds: 0 })
    try {
      await this.#record(job, { type: 'running' })
    } catch (error) {
      if (job.stopping || this.#closed) return
      job.startFailures = (job.startFailures ?? 0) + 1
      if (job.startFailures >= HEARD_AFTER) {
        this.#deps.failed('could not record the start of a job, so it did not run', error)
        return this.#stopQueued(job, 'blocked')
      }
      this.#again(job, error)
      return
    }
    if (this.#closed || job.stopping) return
    const { signal } = running.stop
    if (signal.aborted) return this.#recordSurely(job, { type: 'cancelled', gpuSeconds: 0 })
    this.gpuChanged()
    const gpuSeconds = () => {
      this.#endTurn(running)
      return running.gpuMs / 1000
    }
    let made: Kept
    try {
      made = await this.#deps.run(
        job.backend,
        (dir) => this.#inputsIn(job.request, dir),
        {
          signal,
          // A phase is the backend's words too, which every page following the run shows.
          progress: ({ phase, ...progress }) =>
            this.#noted(job, {
              type: 'progress',
              ...progress,
              ...(phase !== undefined && { phase: this.#deps.told?.(phase) ?? phase }),
            }),
          preview: (png) => {
            if (job.status === 'running') running.preview = png
            this.#noted(job, { type: 'preview' })
          },
        },
        (made) => this.#keep(running, made),
      )
    } catch (error) {
      const status = signal.aborted ? 'cancelled' : 'failed'
      const held = this.#used(job, gpuSeconds(), status)
      if (status === 'cancelled') return this.#recordSurely(job, { type: status, gpuSeconds: held })
      const told = (text: string) => this.#deps.told?.(text) ?? text
      const code = failureCode(error)
      const { message, detail } = worded(error)
      return this.#recordSurely(job, {
        type: status,
        reason: told(message),
        ...(code ? { code } : {}),
        ...(detail === undefined ? {} : { detail: told(detail) }),
        gpuSeconds: held,
      })
    }
    await this.#recordSurely(job, { type: 'done', ...made, gpuSeconds: this.#used(job, gpuSeconds(), 'done') })
  }

  /** Counts the `gpuSeconds` a job that ran held against its account, saying how it ended; answers them. */
  #used(job: Job, gpuSeconds: number, status: UsageLine['status']): number {
    this.#deps.ended?.({ account: job.account.id, job: job.id, gpuSeconds, model: job.request.model, ended: this.#deps.now(), status })
    return gpuSeconds
  }

  /**
   * `request` with each of the store's files it reads linked into `dir`, the run's folder, under its hash and the
   * extension the client gave it: a backend may tell a format by the extension, which the store's names lack. The store
   * and the requests' folders are both in the data folder, so a link costs no copy.
   */
  async #inputsIn(request: JobRequest, dir: string): Promise<JobRequest> {
    const linked = new Map<string, string>()
    for (const ref of inputsOf(request)) {
      if (linked.has(ref)) continue
      const [, sha256 = '', extension = ''] = ref.match(STORED) ?? []
      const name = join(dir, `${sha256}${extension}`)
      await link(this.#deps.store.path(sha256), name)
      linked.set(ref, name)
    }
    return mapInputs(request, (ref) => linked.get(ref) ?? ref)
  }

  /** Records an event the run goes on without, such as its progress: one that cannot be written is only logged. */
  #noted(job: Job, happened: Happened): void {
    // A preview read after the run ended belongs to no event.
    if (this.#closed || job.status !== 'running') return
    this.#record(job, happened).catch((error: unknown) => this.#deps.failed(`could not record a job's ${happened.type}`, error))
  }

  /** Puts what a run made into the store, numbering its files in order, a video's poster after the video. */
  async #keep(running: Running, made: Made): Promise<Kept> {
    // The next start says it was interrupted, so nothing is to come into the store after `close`.
    if (this.#closed) throw new Error(INTERRUPTED)
    running.keeping = true
    let index = 0
    const keep = async (file: string): Promise<JobFile> => ({ index: index++, ...(await this.#deps.store.keep(file)) })
    const outputs: JobOutput[] = []
    for (const { file, ...output } of made.outputs) {
      const kept = await keep(file)
      if (output.kind === 'video' && output.poster) {
        const { poster, ...video } = output
        outputs.push({ ...video, ...kept, poster: await keep(poster) })
      } else outputs.push({ ...output, ...kept } as JobOutput)
    }
    return {
      outputs,
      ...(made.seed !== undefined ? { seed: made.seed } : {}),
      ...(made.cost ? { cost: made.cost } : {}),
      ...(made.note ? { note: made.note } : {}),
    }
  }

  /**
   * The GPU's turn changed: the running job's time on it counts while its backend's plugin has the turn. The plugin is
   * looked up each time, as a job resumed at start may run before the plugins are found.
   */
  gpuChanged(): void {
    const { running } = this.#gpu
    if (!running || running.unanswered || running.job.status !== 'running') return
    const plugin = this.#deps.pluginOf(running.job.backend)
    const held = plugin !== undefined && this.#deps.turn() === plugin
    if (held && running.since === undefined) running.since = this.#deps.now()
    else if (!held) this.#endTurn(running)
  }

  #endTurn(running: Running): void {
    if (running.since === undefined) return
    running.gpuMs += this.#deps.now() - running.since
    delete running.since
  }

  /**
   * Sends `listener` the events of `job` from number `from` on, then each as it happens, until the function returned
   * is called; `ended` is called once the job has ended and its last event was sent. Null for no such job.
   */
  events(id: string, from: number, caller: Caller, listener: (event: JobEvent) => void, ended: () => void): (() => void) | null {
    const job = this.#owned(id, caller)
    if (!job || job.submitting) return null
    for (const event of job.events) if (event.seq >= from) listener(event)
    // From the events heard, not the status, which changes before its event is: an acknowledgement follows the end.
    if (job.events.some((event) => ENDED.has(event.type as JobStatus))) {
      ended()
      return () => undefined
    }
    const live = (event: JobEvent) => {
      listener(event)
      if (ENDED.has(event.type as JobStatus)) {
        job.listeners.delete(live)
        ended()
      }
    }
    job.listeners.add(live)
    return () => job.listeners.delete(live)
  }

  /** The newest preview of a running job; null when there is none. */
  preview(id: string, caller: Caller): Uint8Array | null {
    return (this.#owned(id, caller) && this.#running().find((r) => r.job.id === id)?.preview) ?? null
  }

  /** The SHA-256 of file `index` of what job `id` made; null when it made no such file. */
  output(id: string, index: number, caller: Caller): string | null {
    return this.#owned(id, caller)?.files[index] ?? null
  }

  /** Accepted jobs keep their keys even when cancelled: a lost receipt must never turn a retry into a new order. */
  async cancel(id: string, caller: Caller): Promise<void> {
    const job = this.#job(id, caller)
    if (job.submitting) {
      job.withdrawn = true
      await job.submitting
      return
    }
    if (job.stopping) return job.stopping
    const running = this.#running().find((r) => r.job === job)
    if (running && job.status !== 'queued') return running.stop.abort(new Error('已取消'))
    if (job.status === 'queued') await this.#stopQueued(job, 'cancelled')
  }

  #stopQueued(job: Job, why: 'cancelled' | 'blocked'): Promise<void> {
    clearTimeout(job.retry)
    delete job.retry
    this.#queue = this.#queue.filter((queued) => queued !== job)
    job.stopping = this.#seal(job, why).finally(() => {
      delete job.stopping
      this.#deps.activity?.()
    })
    return job.stopping
  }

  /** Unlike a running job, one still queued on disk would start on reboot. Do not announce its end until that is impossible. */
  async #seal(job: Job, why: 'cancelled' | 'blocked'): Promise<void> {
    // A pending start either took its number or gave it back. In neither case can the engine start now.
    await job.writing
    const end = stopped(why, job.next++, this.#deps.now())
    job.unwritten.push(end)
    try {
      await this.#write(job, end.type)
      return
    } catch (error) {
      this.#deps.failed('could not append the end of an unstarted job, so its journal is renamed', error)
    }
    // A full disk may still allow a rename in the same directory. Preserve the event's time and sequence for replay.
    const file = join(this.#deps.dir, `${job.id}.${end.seq}.${end.at}.jsonl.${why}`)
    try {
      await rename(job.file, file)
    } catch (error) {
      this.#deps.failed('could not mark a job as stopped; it may still be queued on disk', error)
      job.unwritten.length = 0
      job.status = 'queued'
      job.suspended = true
      this.#putBack(job)
      this.#tell(job, [{ type: 'progress', phase: UNSETTLED, seq: end.seq, at: end.at }])
      throw new KernelError('unavailable', UNSETTLED)
    }
    job.file = file
    this.#apply(job, end)
    this.#tell(job, [end])
  }

  /** An acknowledgement may still be on its way to disk. */
  #remove(job: Job): Promise<void> {
    this.#jobs.delete(job.id)
    clearTimeout(job.retry)
    const removed = job.writing.then(() => rm(job.file, { force: true }))
    this.#removing.add(removed)
    return removed.finally(() => this.#removing.delete(removed))
  }

  /**
   * The engine of what was called off for `reason` has not answered that in time (`HostEvents.silent`). From here on the GPU's
   * time is not that of whoever cancelled, though the engine works on: they cannot end it.
   */
  unanswered(reason: unknown): void {
    const silent = this.#running().filter((r) => r.stop.signal.aborted && r.stop.signal.reason === reason)
    for (const running of silent) {
      running.unanswered = true
      this.#endTurn(running)
    }
    if (silent.length) this.#deps.activity?.()
  }

  /** The line held by a cancelled job whose engine has not stopped, the GPU's when both are; undefined for neither. */
  held(): WorkerLine | undefined {
    if (this.#gpu.running?.unanswered) return 'gpu'
    return this.#processor.running?.unanswered ? 'processor' : undefined
  }

  /** Cancels every job of account `account` queued or running. */
  async cancelAccount(account: string): Promise<void> {
    const admin: Caller = { client: 'owner', admin: true }
    const cancelling: Promise<void>[] = []
    for (const job of this.#jobs.values())
      if (job.account.id === account && !ENDED.has(job.status)) cancelling.push(this.cancel(job.id, admin))
    await Promise.all(cancelling)
  }

  /** Starts no new job until `resume`. */
  pause(): void {
    this.#paused = true
  }

  /**
   * Starts no new job and takes none until `resume`, as the machine shuts down soon at its cost cap. The jobs waiting
   * stay in the journal for when the worker starts again, and no longer count as under way, so they do not keep it on.
   */
  closing(): void {
    this.#paused = true
    this.#closing = true
    this.#deps.activity?.()
  }

  resume(): void {
    this.#paused = false
    this.#closing = false
    this.#deps.activity?.()
    this.#pump()
  }

  /** The client has what job `id` made: it is kept 24 hours more. */
  async ack(id: string, caller: Caller): Promise<void> {
    const job = this.#job(id, caller)
    if (job.submitting || !ENDED.has(job.status)) throw new KernelError('conflict', '任务还没结束')
    if (job.acked === undefined) await this.#recordSurely(job, { type: 'acked' })
  }

  /** A client recovering or cancelling by key must not miss a submit whose answer is still on the way. */
  async receipts(caller: Caller): Promise<JobList> {
    const pending: Promise<boolean>[] = []
    for (const job of this.#jobs.values()) {
      if (job.submitting && (caller.admin || job.client === caller.client)) pending.push(job.submitting)
    }
    if (pending.length) await Promise.allSettled(pending)
    return this.list(caller)
  }

  /**
   * `caller`'s jobs it has not acknowledged, in the order they were submitted; for the admin also every account's job
   * running or queued, the queued in the order they would start.
   */
  list(caller: Caller): JobList {
    const jobs: JobSummary[] = [...this.#jobs.values()]
      .filter((job) => !job.submitting && job.client === caller.client && job.acked === undefined)
      .sort((a, b) => a.n - b.n)
      .map((job) => ({
        job: job.id,
        backend: job.backend,
        status: job.status,
        seq: job.events.at(-1)?.seq ?? -1,
        at: job.at,
        ...(job.key === undefined ? {} : { key: job.key }),
      }))
    if (!caller.admin) return { jobs }
    const shown = (job: Job): Omit<QueuedJob, 'state'> => ({
      id: job.id,
      account: job.account,
      kind: job.request.kind,
      model: job.request.model,
    })
    return {
      jobs,
      paused: this.#paused,
      queue: [
        ...this.#running().map(({ job, unanswered }) => ({
          ...shown(job),
          state: 'running' as const,
          ...(unanswered ? { unanswered } : {}),
        })),
        ...this.#lines.flatMap((line) => this.#order(line).map((job, i) => ({ ...shown(job), state: 'queued' as const, position: i + 1 }))),
      ],
    }
  }

  /**
   * The queued jobs of `line` in the order `next` would start them if none came meanwhile, each as soon as the one
   * before: an estimate, as how long each runs moves the window of its model.
   */
  #order(line: Line): Job[] {
    const now = this.#deps.now()
    const started = new Map(line.started)
    let ended = line.running ? this.#ended(line, line.running.job) : line.ended
    const left = this.#waiting(line)
    const order: Job[] = []
    for (let job = next(left, started, ended, now); job; job = next(left, started, ended, now)) {
      order.push(job)
      left.splice(left.indexOf(job), 1)
      // Later than every real start, each of which was at `now` at the latest.
      started.set(job.account.id, now + order.length)
      ended = this.#ended(line, job)
    }
    return order
  }

  /**
   * Removes jobs acknowledged a day ago with their journals, then the store's files no job names any more (see
   * `FileStore.sweep`).
   */
  async sweep(): Promise<void> {
    const now = this.#deps.now()
    for (const job of [...this.#jobs.values()]) {
      if (job.acked === undefined || now - job.acked <= ACKED_MS) continue
      await this.#remove(job)
    }
    const referenced = new Set<string>()
    for (const job of this.#jobs.values()) {
      // A cancelled receipt prevents a duplicate order but can no longer consume its inputs. Unsettled stops stay queued.
      if (job.status !== 'cancelled') for (const input of storedIn(job.request)) referenced.add(input)
      for (const output of job.files) referenced.add(output)
    }
    await this.#deps.store.sweep(referenced, now)
  }

  /**
   * Stops recording: the worker is stopping, and what is running is reported interrupted at the next start, but for a job
   * whose engine is done, which ends first. Settles once nothing more is written to the store or the journals.
   */
  async close(): Promise<void> {
    this.#closed = true
    await Promise.all(this.#running().flatMap(({ keeping, over }) => (keeping && over ? [over] : [])))
    const writing: Promise<unknown>[] = [...this.#removing]
    for (const job of this.#jobs.values()) {
      clearTimeout(job.retry)
      writing.push(job.submitting ?? job.stopping ?? job.writing)
    }
    await Promise.allSettled(writing)
  }
}
