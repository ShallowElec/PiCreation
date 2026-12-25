/**
 * What the open project does with FFmpeg for its film: an export or a transcription, one at a time. The job is the
 * project's, not the page's that asked for it: every page follows it, also one opened later, and the person who started
 * it may stop it from any page of theirs.
 */
import type { CancelSignal } from '@picreation/plugin-api'
import { accountOf } from '../auth'
import { workUnderWay } from '../downloadWork'
import { behindSentence } from '../installFailure'
import type { Principal } from '../shared/auth'
import { filmUnderWay, type FilmJob } from '../shared/filmExport'
import { inWords, UNKNOWN } from '../shared/reason'
import { KernelError } from '../shared/rpc'

const NAMES: Record<FilmJob['kind'], string> = { export: '导出', transcribe: '转写' }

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

export class FilmJobs {
  #job: FilmJob | null = null
  #controller = new AbortController()
  /** Settles once the last job has ended. */
  #ended: Promise<unknown> = Promise.resolve()
  #closed = false
  readonly #listeners: ((job: FilmJob) => void)[] = []

  /** The job under way, or how the last one ended. */
  get job(): FilmJob | null {
    return this.#job
  }

  /** Has `listener` hear the job as it starts, by the percent, and as it ends. */
  listen(listener: (job: FilmJob) => void): void {
    this.#listeners.push(listener)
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
    if (this.#closed) throw new KernelError('unavailable', '没有打开的项目')
    if (filmUnderWay(this.#job)) throw new KernelError('conflict', `请等待${NAMES[this.#job.kind]}完成`)
    const tracking = workUnderWay.getStore()
    tracking?.signal.throwIfAborted()
    const controller = (this.#controller = new AbortController())
    const { signal } = controller
    let job: FilmJob = { ...about, state: turn ? 'queued' : 'running', progress: 0 }
    const tell = (change: Partial<FilmJob>) => {
      this.#job = job = { ...job, ...change }
      for (const listener of this.#listeners) listener(job)
    }
    tell({})
    const progress = (fraction: number) => {
      const percent = Math.floor(fraction * 100)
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
    this.#ended = done.catch(() => undefined)
    if (tracking) {
      const cancel = () => controller.abort()
      tracking.signal.addEventListener('abort', cancel, { once: true })
      void this.#ended.then(() => tracking.signal.removeEventListener('abort', cancel))
      tracking.follow?.(done, () => `${job.state} ${job.progress}%`)
    }
    return { job, done }
  }

  /** Stops job `id` for the person who started it; resolves once it has ended, so another can start. */
  async cancel(id: string, principal: Principal | undefined): Promise<void> {
    if (!filmUnderWay(this.#job) || this.#job.id !== id || this.#job.by.id !== accountOf(principal))
      throw new KernelError('not-found', '未找到任务')
    await this.#stop()
  }

  /** Stops the job `account` started. */
  cancelAccount(account: string): void {
    if (this.#job?.by.id === account) void this.#stop()
  }

  /** Goes on telling of `last`, the last job of the project open before, when the opening of this one interrupted it. */
  follow(last: FilmJob | null): void {
    if (last?.state === 'interrupted') this.#job = last
  }

  /** Stops the job and starts no other, as its project closes; resolves once it has ended. */
  close(): Promise<void> {
    this.#closed = true
    return this.#stop()
  }

  async #stop(): Promise<void> {
    this.#controller.abort()
    await this.#ended
  }
}
