/**
 * The run queue: one run at a time, in the order asked. A run takes its node's recipe and inputs as they are when it
 * is queued, so editing a node while it waits makes the result arrive already out of date, which is what happened.
 */
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { RunProgress as Progress } from './backend'
import type { Fix } from './gpu/fixes'
import type { FailedStep, RunKind, RunState } from './shared/api'
import type { Account } from './shared/calls/worker'
import { KernelError } from './shared/rpc'

/**
 * A run's work, from asking the backend to storing what it made; it rejects once `signal` aborts. `preview` takes a
 * PNG of the picture so far, which the queue keeps only while the run lasts.
 */
export type Run = (signal: AbortSignal, progress: (progress: Progress) => void, preview: (png: Uint8Array) => void) => Promise<void>

/**
 * A run's failure with what the kernel can do about it (gpu/fixes.ts), and for a run of edit steps, the step it stopped
 * on; the queue offers the fixes with the message, and names the step.
 */
export class RunFailure extends Error {
  override name = 'RunFailure'
  readonly fixes: Fix[]
  readonly step: FailedStep | undefined

  constructor(message: string, fixes: Fix[], step?: FailedStep) {
    super(message)
    this.fixes = fixes
    this.step = step
  }
}

/** A fix as a page sees it: its label, and the machine whose card the page opens for one the person does there. */
const shownFix = ({ label, action }: Fix): { label: string; machine?: string } =>
  action.kind === 'machineCard' ? { label, machine: action.machine } : { label }

/**
 * Who started a run, and in which agent turn or task, so what it spends is put down to them; and the account
 * (`accountOf`) whose budget it weighs on and whose spend it adds to, with its name as the server's gateway gave it.
 */
export interface RunOrigin {
  actor: Actor
  turn?: string
  account?: string
  accountName?: string
}

export const originSchema = z.object({
  actor: z.custom<Actor>((actor) => typeof actor === 'string' && /^(user|system|(user|agent|external|plugin):.+)$/.test(actor)),
  turn: z.string().optional(),
  account: z.string().min(1).optional(),
  accountName: z.string().optional(),
}) satisfies z.ZodType<RunOrigin>

/** The account `origin` names, with its name, as a server's worker is told whose a run's calls are; none if it names none. */
export const originAccount = (origin: RunOrigin | undefined): Account | undefined =>
  origin?.account === undefined ? undefined : { id: origin.account, name: origin.accountName ?? origin.account }

export interface RunHooks {
  /** The run for a node now, started by `origin`, or why it cannot run. */
  job(node: string, kind: RunKind, origin?: RunOrigin): Run | string
  changed(runs: RunState[]): void
  /**
   * Refuses to start a run whose origin names no account, as a server's queue does: what it spends would be put down to
   * nobody, and weighed against nobody's budget.
   */
  accountNeeded?: boolean
}

interface Job {
  node: string
  run: Run
  kind: RunKind
  /** Its place in the order runs were queued in, which tells it from the node's runs before and after it. */
  seq: number
  origin?: RunOrigin
  /** What it costs, as `estimated` or `spent` last said; once it has spent, an estimate arriving late is old news. */
  cost?: { cost: Cost; spent: boolean }
}

/** Where one run is: waiting, under way, ended with an error, or over, having made what it made or been cancelled. */
export type RunPlace = { state: 'queued' | 'running' | 'over' } | { state: 'failed'; message: string }

interface Running {
  job: Job
  progress: Progress
  abort: AbortController
  /** The newest preview, and how many came, so a page can tell a new one from the one it shows. */
  preview?: { png: Uint8Array; count: number }
  /** Settles once the run has ended, however it ended. */
  ended?: Promise<void>
}

export class RunQueue {
  readonly #hooks: RunHooks
  readonly #waiting: Job[] = []
  readonly #failed = new Map<string, { kind: RunKind; message: string; seq: number; fixes: Fix[]; step?: FailedStep }>()
  /** The newest run queued for each node, kept once it ends. */
  readonly #latest = new Map<string, number>()
  readonly #listeners = new Set<() => void>()
  #seq = 0
  #running: Running | null = null

  constructor(hooks: RunHooks) {
    this.#hooks = hooks
  }

  states(): RunState[] {
    const states: RunState[] = []
    if (this.#running) {
      const { job, progress, preview } = this.#running
      states.push({
        node: job.node,
        state: 'running',
        progress: progress.fraction,
        ...(progress.phase ? { phase: progress.phase } : {}),
        ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
        ...(preview ? { preview: preview.count } : {}),
        ...(job.cost ? { cost: job.cost.cost } : {}),
        ...(progress.vram ? { vram: progress.vram } : {}),
        ...(progress.machine ? { machine: progress.machine } : {}),
      })
    }
    for (const job of this.#waiting) states.push({ node: job.node, state: 'queued', ...(job.cost ? { cost: job.cost.cost } : {}) })
    for (const [node, { kind, message, fixes, step }] of this.#failed)
      states.push({
        node,
        state: 'failed',
        kind,
        message,
        ...(fixes.length ? { fixes: fixes.map(shownFix) } : {}),
        ...(step ? { step } : {}),
      })
    return states
  }

  /** Fix `index` of those `node`'s failed run offers; undefined once it runs again, or for no such fix. */
  fix(node: string, index: number): Fix | undefined {
    return this.#failed.get(node)?.fixes[index]
  }

  /** The newest preview PNG of `node`'s run; null when it is not running or has none yet. */
  preview(node: string): Uint8Array | null {
    return this.#running?.job.node === node ? (this.#running.preview?.png ?? null) : null
  }

  /** Queues each node not already queued or running; a node runs one thing at a time, whatever its kind. */
  start(nodes: string[], kind: RunKind = 'generate', origin?: RunOrigin): void {
    // Every caller that starts a run knows who for, so one that does not is the kernel's bug, not the person's mistake.
    if (this.#hooks.accountNeeded && origin?.account === undefined)
      throw new KernelError('invalid', 'a run must name the account it is for')
    for (const node of nodes) {
      if (this.#has(node)) continue
      this.#failed.delete(node)
      const seq = this.#next(node)
      const run = this.#hooks.job(node, kind, origin)
      if (typeof run === 'string') this.#failed.set(node, { kind, message: run, seq, fixes: [] })
      else this.#waiting.push({ node, run, kind, seq, ...(origin ? { origin } : {}) })
    }
    this.#changed()
    this.#pump()
  }

  /** Queues a generation made elsewhere, such as one picked up after a restart, unless the node already has a run. */
  add(node: string, run: Run, origin?: RunOrigin): void {
    if (this.#has(node)) return
    this.#waiting.push({ node, run, kind: 'generate', seq: this.#next(node), ...(origin ? { origin } : {}) })
    this.#changed()
    this.#pump()
  }

  /**
   * Shows about what `run` will cost beside it while it is queued or running. It is found by the run itself, not its
   * node, so an estimate for a run cancelled meanwhile never lands on the node's next one.
   */
  estimated(run: Run, cost: Cost): void {
    const job = this.#jobOf(run)
    if (!job || job.cost?.spent) return
    job.cost = { cost, spent: false }
    this.#changed()
  }

  /** Shows what `run` has spent so far, in place of its estimate. */
  spent(run: Run, cost: Cost): void {
    const job = this.#jobOf(run)
    if (!job) return
    job.cost = { cost, spent: true }
    this.#changed()
  }

  /** Who started the run `node` has queued or running; undefined for none, or one started with no origin. */
  origin(node: string): RunOrigin | undefined {
    return this.#running?.job.node === node ? this.#running.job.origin : this.#waiting.find((j) => j.node === node)?.origin
  }

  /** The number of the newest run queued for `node`, whether or not it has ended; undefined while it never had one. */
  latest(node: string): number | undefined {
    return this.#latest.get(node)
  }

  /** Where run `seq` of `node`, as `latest` numbered it, is now. */
  where(node: string, seq: number): RunPlace {
    if (this.#running?.job.node === node && this.#running.job.seq === seq) return { state: 'running' }
    if (this.#waiting.some((j) => j.node === node && j.seq === seq)) return { state: 'queued' }
    const failed = this.#failed.get(node)
    return failed?.seq === seq ? { state: 'failed', message: failed.message } : { state: 'over' }
  }

  /** Calls `listener` after every change to the runs, until the returned function is called. */
  listen(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #next(node: string): number {
    const seq = ++this.#seq
    this.#latest.set(node, seq)
    return seq
  }

  #jobOf(run: Run): Job | undefined {
    return this.#running?.job.run === run ? this.#running.job : this.#waiting.find((j) => j.run === run)
  }

  #has(node: string): boolean {
    return this.#running?.job.node === node || this.#waiting.some((j) => j.node === node)
  }

  /** Waits for the run under way, if any, to end, however it ends; the runs still queued are not waited for. */
  settled(): Promise<void> {
    return this.#running?.ended ?? Promise.resolve()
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
    for (const listener of this.#listeners) listener()
  }

  #pump(): void {
    if (this.#running) return
    const job = this.#waiting.shift()
    if (!job) return
    const running: Running = { job, progress: { fraction: 0 }, abort: new AbortController() }
    this.#running = running
    this.#changed()
    const progress = (p: Progress) => {
      running.progress = p
      this.#changed()
    }
    // A preview read after its run ended belongs to no run, so it is dropped with the run.
    const preview = (png: Uint8Array) => {
      if (this.#running !== running) return
      running.preview = { png, count: (running.preview?.count ?? 0) + 1 }
      this.#changed()
    }
    running.ended = job
      .run(running.abort.signal, progress, preview)
      .catch((error: unknown) => {
        if (!running.abort.signal.aborted)
          this.#failed.set(job.node, {
            kind: job.kind,
            message: error instanceof Error ? error.message : String(error),
            seq: job.seq,
            fixes: error instanceof RunFailure ? error.fixes : [],
            ...(error instanceof RunFailure && error.step ? { step: error.step } : {}),
          })
      })
      .finally(() => {
        this.#running = null
        this.#changed()
        this.#pump()
      })
  }
}
