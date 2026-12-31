/**
 * What the open project does with FFmpeg for its film, one job at a time. The job is the
 * project's, not the page's that asked for it: every page follows it, also one opened later, and the person who started
 * it may stop it from any page of theirs.
 */
import type { CancelSignal } from '@picreation/plugin-api'
import { accountOf } from '../auth'
import { workUnderWay, type DownloadWork } from '../downloadWork'
import { behindSentence } from '../installFailure'
import type { Principal } from '../shared/auth'
import { filmUnderWay, type FilmJob } from '../shared/filmExport'
import { inWords, UNKNOWN } from '../shared/reason'
import { KernelError } from '../shared/rpc'

const NAMES: Record<FilmJob['kind'], string> = {
  export: '导出',
  transcribe: '转写',
  finish: '剪辑处理',
  compose: '剪辑分析',
  cache: '预览缓存',
  handoff: '工程交付',
  production: '影片制作',
}

/** What a job's work is given: when to stop, and how to tell how far it is, from 0 to 1. */
export interface FilmWork {
  signal: AbortSignal
  progress(fraction: number): void
}

/** Waits for `work` until `signal` stops the job. `work` goes on even then, for the others who wait for it. */
export async function untilStopped<T>(work: () => Promise<T>, signal: CancelSignal | undefined): Promise<T> {
  if (signal?.aborted) throw new KernelError('refused', '已取消')
  const stopped = new Promise<never>((_, reject) => {
    signal?.addEventListener('abort', () => reject(new KernelError('refused', '已取消')), { once: true })
  })
  return Promise.race([work(), stopped])
}

/** How long work has to end once it is stopped: the programs it runs are killed after ten seconds (`processes.ts`). */
export const ENDS_MS = 15_000

/**
 * What `work` comes to. When `signal` stops it, it fails with why, once it has ended and its files are gone, or after
 * `ENDS_MS`: a program that hangs in a driver never ends, not even killed.
 */
export async function onceEnded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const late = Promise.withResolvers<never>()
  let timer: NodeJS.Timeout | undefined
  const stopped = () => {
    timer = setTimeout(() => late.reject(signal.reason), ENDS_MS)
  }
  signal.addEventListener('abort', stopped)
  try {
    return await Promise.race([work, late.promise])
  } catch (error) {
    throw signal.aborted ? signal.reason : error
  } finally {
    signal.removeEventListener('abort', stopped)
    clearTimeout(timer)
  }
}

interface ExportWork {
  about: Pick<FilmJob, 'id' | 'kind' | 'cut' | 'by' | 'output'>
  work(at: FilmWork): Promise<void>
  turn?: () => Promise<unknown>
}

export class FilmJobs {
  #job: FilmJob | null = null
  #controller = new AbortController()
  /** The terminal snapshot, even when a listener starts the next job immediately. */
  #ended?: Promise<FilmJob>
  #closed = false
  readonly #listeners: ((job: FilmJob) => void)[] = []
  /** Only the current job goes to pages. Agents can also wait for, or cancel, a later export by its own id. */
  readonly #exports = new Map<string, FilmJob>()
  readonly #queued = new Set<string>()
  readonly #waiting = new Set<(job: FilmJob) => void>()

  get(id: string): FilmJob | undefined {
    return this.#job?.id === id ? this.#job : this.#exports.get(id)
  }

  /** A later cut in a batch may still be waiting behind another episode's export. */
  exporting(episode: string, cut: string): FilmJob | undefined {
    const matches = (job: FilmJob | null | undefined) => job?.output?.episodeId === episode && job.output.cutId === cut
    if (filmUnderWay(this.#job) && matches(this.#job)) return this.#job
    for (const id of this.#queued) {
      const job = this.#exports.get(id)
      if (matches(job)) return job
    }
    return undefined
  }

  /** Unlike the page's single job, this includes cancellations that never reached the front of a batch. */
  watch(changed: (job: FilmJob) => void): () => void {
    this.#waiting.add(changed)
    return () => this.#waiting.delete(changed)
  }

  #ready(): void {
    if (this.#closed) throw new KernelError('unavailable', '没有打开的项目')
    if (filmUnderWay(this.#job)) throw new KernelError('conflict', `请等待${NAMES[this.#job.kind]}完成`)
    if (this.#queued.size) throw new KernelError('conflict', '请等待导出完成')
  }

  /** A batch holds the one slot until the last job ends. Each export waits its own turn on a server. */
  batch(entries: ExportWork[]) {
    this.#ready()
    for (const { about } of entries) {
      this.#queued.add(about.id)
      this.#exports.set(about.id, { ...about, state: 'queued', progress: 0 })
    }
    const next = async () => {
      for (const { about, work, turn } of entries) {
        if (!this.#queued.delete(about.id)) continue
        this.#begin(about, work, turn)
        await this.#ended
      }
    }
    const done = next()
    const jobs = entries.map(({ about }) => this.#exports.get(about.id)!)
    // Asking to stop is not a cancellation: the film may already be in the project and its record on the way.
    const stop = () => {
      const asked: string[] = []
      for (const { id } of jobs) {
        if (this.#unqueue(id)) asked.push(id)
        else if (this.#job?.id === id && filmUnderWay(this.#job) && !this.#controller.signal.aborted) {
          void this.#stop()
          asked.push(id)
        }
      }
      return asked
    }
    return { jobs, stop, done }
  }

  #unqueue(id: string): boolean {
    if (!this.#queued.delete(id)) return false
    const job: FilmJob = { ...this.#exports.get(id)!, state: this.#closed ? 'interrupted' : 'cancelled' }
    this.#exports.set(id, job)
    for (const changed of this.#waiting) changed(job)
    return true
  }

  /** The job under way, or how the last one ended. */
  get job(): FilmJob | null {
    return this.#job
  }

  /** Has `listener` hear the job as it starts, by the percent, and as it ends. */
  listen(listener: (job: FilmJob) => void): void {
    this.#listeners.push(listener)
  }

  /** Waits for this job only, without leaving a listener on the project. */
  finished(id: string): Promise<FilmJob> {
    if (!this.#ended || this.#job?.id !== id) throw new KernelError('not-found', '未找到任务')
    return this.#ended
  }

  /**
   * Starts `work` as the project's job, or has it wait for its `turn` first. `done` settles as the work does, which the
   * job's state tells everyone else.
   */
  start<T>(
    about: Pick<FilmJob, 'id' | 'kind' | 'cut' | 'by' | 'output'>,
    work: (at: FilmWork) => Promise<T>,
    turn?: () => Promise<unknown>,
  ): { job: FilmJob; done: Promise<T> } {
    this.#ready()
    // A catalogue call follows its own job. The film tool follows the whole batch instead.
    return this.#begin(about, work, turn, workUnderWay.getStore())
  }

  #begin<T>(about: ExportWork['about'], work: (at: FilmWork) => Promise<T>, turn?: () => Promise<unknown>, tracking?: DownloadWork) {
    tracking?.signal.throwIfAborted()
    const controller = (this.#controller = new AbortController())
    const { signal } = controller
    const ended = Promise.withResolvers<FilmJob>()
    this.#ended = ended.promise
    let job: FilmJob = { ...about, state: turn ? 'queued' : 'running', progress: 0 }
    const tell = (change: Partial<FilmJob>) => {
      this.#job = job = { ...job, ...change }
      if (this.#exports.has(job.id)) this.#exports.set(job.id, job)
      for (const listener of this.#listeners) listener(job)
      for (const changed of this.#waiting) changed(job)
    }
    tell({})
    const progress = (fraction: number) => {
      // Work may report all of it before its file is stored: only a job that is done says 100.
      const percent = Math.min(Math.floor(fraction * 100), 99)
      // Work that was given up on may go on for a while, when another job has started.
      if (filmUnderWay(job) && percent !== job.progress) tell({ progress: percent })
    }
    const begin = async () => {
      if (turn) {
        await untilStopped(turn, signal)
        tell({ state: 'running' })
      }
      return work({ signal, progress })
    }
    const done = onceEnded(begin(), signal).then(
      (made) => {
        tell({ state: 'done', progress: 100 })
        return made
      },
      (error: unknown) => {
        if (signal.aborted) tell({ state: this.#closed ? 'interrupted' : 'cancelled' })
        else {
          const { message, detail } = behindSentence(inWords(error) ?? UNKNOWN, error)
          tell({ state: 'failed', error: message, ...(detail && { detail }) })
        }
        throw signal.aborted ? new KernelError('refused', `已取消${NAMES[job.kind]}`) : error
      },
    )
    const finish = () => ended.resolve(job)
    void done.then(finish, finish)
    if (tracking) {
      const cancel = () => controller.abort()
      if (tracking.signal.aborted) cancel()
      else {
        tracking.signal.addEventListener('abort', cancel, { once: true })
        void ended.promise.then(() => tracking.signal.removeEventListener('abort', cancel))
      }
      tracking.follow?.(done, () => `${job.state} ${job.progress}%`)
    }
    return { job, done }
  }

  /** Stops job `id` for the person who started it; resolves once it has ended, so another can start. */
  async cancel(id: string, principal: Principal | undefined): Promise<void> {
    const job = this.get(id)
    if (!filmUnderWay(job) || job.by.id !== accountOf(principal)) throw new KernelError('not-found', '未找到任务')
    if (!this.#unqueue(id)) await this.#stop()
  }

  /** Cache work is disposable. A foreground export waits for its encoders to release the files and hardware. */
  async yieldCache(): Promise<void> {
    if (filmUnderWay(this.#job) && this.#job.kind === 'cache') await this.#stop()
  }

  /** Stops the job `account` started. */
  cancelAccount(account: string): void {
    for (const id of this.#queued) if (this.#exports.get(id)!.by.id === account) this.#unqueue(id)
    if (this.#job?.by.id === account) void this.#stop()
  }

  /** Goes on telling of `last`, the last job of the project open before, when the opening of this one interrupted it. */
  follow(last: FilmJob | null): void {
    if (last?.state === 'interrupted') this.#job = last
  }

  /** Stops the job and starts no other, as its project closes; resolves once it has ended. */
  close(): Promise<void> {
    this.#closed = true
    for (const id of this.#queued) this.#unqueue(id)
    return this.#stop()
  }

  async #stop(): Promise<void> {
    this.#controller.abort()
    await this.#ended
  }
}
