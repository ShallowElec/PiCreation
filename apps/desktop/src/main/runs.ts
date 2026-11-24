/**
 * The run queue: one run at a time, in the order asked. A run takes its node's recipe and inputs as they are when it
 * is queued, so editing a node while it waits makes the result arrive already out of date, which is what happened.
 */
import type { RunState } from '../shared/api'
import type { Generated, ImageBackend, Job } from './backend'

export interface RunHooks {
  /** The job for a node now, or why it cannot run. */
  job(node: string): Job | string
  /** Stores a finished run's pictures; `signal` aborts when the run is cancelled meanwhile. */
  done(job: Job, pictures: Generated[], signal: AbortSignal): Promise<void>
  changed(runs: RunState[]): void
}

export class RunQueue {
  readonly #backend: ImageBackend
  readonly #hooks: RunHooks
  readonly #waiting: Job[] = []
  readonly #failed = new Map<string, string>()
  #running: { job: Job; progress: number; abort: AbortController } | null = null

  constructor(backend: ImageBackend, hooks: RunHooks) {
    this.#backend = backend
    this.#hooks = hooks
  }

  states(): RunState[] {
    const states: RunState[] = []
    if (this.#running) states.push({ node: this.#running.job.node, state: 'running', progress: this.#running.progress })
    for (const job of this.#waiting) states.push({ node: job.node, state: 'queued' })
    for (const [node, message] of this.#failed) states.push({ node, state: 'failed', message })
    return states
  }

  /** Queues each node not already queued or running. */
  start(nodes: string[]): void {
    for (const node of nodes) {
      if (this.#running?.job.node === node || this.#waiting.some((j) => j.node === node)) continue
      this.#failed.delete(node)
      const job = this.#hooks.job(node)
      if (typeof job === 'string') this.#failed.set(node, job)
      else this.#waiting.push(job)
    }
    this.#changed()
    this.#pump()
  }

  /** Stops a node's run, or takes it out of the queue, and forgets its failure. */
  cancel(node: string): void {
    const index = this.#waiting.findIndex((j) => j.node === node)
    if (index >= 0) this.#waiting.splice(index, 1)
    this.#failed.delete(node)
    if (this.#running?.job.node === node) this.#running.abort.abort(new Error('cancelled'))
    this.#changed()
  }

  #changed(): void {
    this.#hooks.changed(this.states())
  }

  #pump(): void {
    if (this.#running) return
    const job = this.#waiting.shift()
    if (!job) return
    const running = { job, progress: 0, abort: new AbortController() }
    this.#running = running
    this.#changed()
    const progress = (fraction: number) => {
      running.progress = fraction
      this.#changed()
    }
    void this.#backend
      .generate(job, running.abort.signal, progress)
      .then((pictures) => this.#hooks.done(job, pictures, running.abort.signal))
      .catch((error: unknown) => {
        if (!running.abort.signal.aborted) this.#failed.set(job.node, error instanceof Error ? error.message : String(error))
      })
      .finally(() => {
        this.#running = null
        this.#changed()
        this.#pump()
      })
  }
}
