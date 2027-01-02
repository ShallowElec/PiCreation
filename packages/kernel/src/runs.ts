/**
 * The run queue: each place a run goes to is a lane, which runs its runs in the order asked, one at a time on a GPU (the
 * kernel's machine's, or a remote machine's) and a few at once at a cloud platform; a lane waits for another only for a
 * picture a run there reads, and for no question: a run that has one for the person steps aside (`Aside`). A run takes
 * its node's recipe and inputs as they are when it is queued, so editing a node or its lines while it waits makes the
 * result arrive already out of date, which is what happened; a generation takes the picture each input shows when it
 * starts, so a picture queued after the ones it uses reads what their runs made, and says so (`madeFrom`).
 */
import { equal, type Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { RunProgress as Progress } from './backend'
import { runCompute, type ComputeScope } from './computeTarget'
import { worded } from './shared/reason'
import type { Fix } from './gpu/fixes'
import {
  RUN_FAILURE_CODES,
  type BackendSummary,
  type PartlyMade,
  type RunFailureCode,
  type RunKind,
  type RunLane,
  type RunState,
} from './shared/api'
import { givesWay, type Offer, type ShownPlaces, type ShownPrice, type ShownRun } from './shared/places'
import { failedAt, stepsToRun, type FailedStep, type Link, type StepsRun } from './shared/steps'
import type { Account } from './shared/calls/worker'
import { KernelError } from './shared/rpc'

/**
 * Asks the person by `ask` while the run stands aside, so the runs behind it go on: it gives up its place in its lane,
 * and answers once it has the next free one. When `ask` rejects it gets none back, and the run must end.
 */
export type Aside = <T>(ask: () => Promise<T>) => Promise<T>

/**
 * A run's work, from asking the backend to storing what it made; it rejects once `signal` aborts. `preview` takes a
 * PNG of the picture so far, which the queue keeps only while the run lasts. Every question goes through `aside`, while
 * nothing the run has started is still at work.
 */
export type Run = (
  signal: AbortSignal,
  progress: (progress: Progress) => void,
  preview: (png: Uint8Array) => void,
  aside: Aside,
) => Promise<void>

/**
 * Where a run waits its turn: `id` names the place, and `slots` is how many of its runs go at once. A GPU runs one, as
 * two models at once would not fit in its memory; a cloud platform runs a few, as it limits each key's requests.
 */
export type Lane = RunLane

/** The kernel's machine's GPU. A run of edit steps waits here, as a step may run on an engine of this machine. */
export const LOCAL_LANE: Lane = { id: 'local', slots: 1 }

/** A worker keeps its own lane even while its catalog is offline or the model has moved. */
export const machineLane = (machine: string): Lane => ({ id: `machine:${machine}`, slots: 1 })

/**
 * How many runs at one cloud platform go at once. No plugin says how many its platform allows, so this is few enough
 * to stay under the usual per-key limits.
 */
export const CLOUD_SLOTS = 2

/**
 * The lane of a run on `backend`: its remote machine's, its cloud platform's (by plugin, whose key the platform limits),
 * or the kernel's machine's GPU, also for a backend not known yet.
 */
export function laneAt(backend: Pick<BackendSummary, 'plugin' | 'cloud' | 'machine'> | undefined): Lane {
  if (backend?.machine !== undefined) return machineLane(backend.machine)
  if (backend?.cloud) return { id: `cloud:${backend.plugin}`, slots: CLOUD_SLOTS }
  return LOCAL_LANE
}

export const failureCode = z.enum(RUN_FAILURE_CODES).catch('engine_error')

/**
 * The pictures one press started that stopped together for their price, the one that says so first: `why` that one did,
 * and of each how many of `unit` it has still to make and at what `price`, where the person was `told` another or none.
 */
export interface Stopped {
  why: string
  of: { node: string; left: number; unit: string; price: ShownPrice; told?: Cost | undefined }[]
  /** The press left out shots with a picture (`KeptRun.missing`), as its 重试 is to. */
  missing?: true | undefined
}

/** What a run's failure carries besides its message, by name, as most of it is text a wrong place would take as well. */
interface Failing {
  /** What the kernel can do about it (gpu/fixes.ts), which the queue offers with the message. */
  fixes?: Fix[] | undefined
  /** The step a run of edit steps stopped on, which the queue names. */
  step?: FailedStep | undefined
  code?: string | undefined
  /** What the engine or the system said, as a page may show it behind 「详情」 (`shownSaid`). */
  detail?: string | undefined
  /** The paid request it ended on, which stays open (`PaidRequest`), by id. */
  request?: string | undefined
  /** What it made before that; the node's next run makes the rest. */
  partial?: PartlyMade | undefined
  /** It ended without having failed, as one that had only a part to make. */
  interrupted?: true
  /** What trying again does where that is not the same once more, as it costs more than was shown. */
  retry?: Offer | undefined
  /** The pictures its message and `retry` are of, where others stopped with it. */
  stopped?: Stopped | undefined
  /** What it may do besides trying again, for money, as it waited for an engine that did not start. */
  instead?: Offer | undefined
}

/** A run's failure. */
export class RunFailure extends Error {
  override name = 'RunFailure'
  readonly fixes: Fix[]
  readonly step: FailedStep | undefined
  readonly code: RunFailureCode | undefined
  readonly detail: string | undefined
  readonly request: string | undefined
  readonly partial: PartlyMade | undefined
  readonly interrupted: boolean
  readonly retry: Offer | undefined
  readonly stopped: Stopped | undefined
  readonly instead: Offer | undefined

  constructor(message: string, { fixes = [], step, code, detail, request, partial, interrupted, retry, stopped, instead }: Failing = {}) {
    super(message)
    this.fixes = fixes
    this.step = step
    this.code = code === undefined ? undefined : failureCode.parse(code)
    this.detail = detail
    this.request = request
    this.partial = partial
    this.retry = retry
    this.stopped = stopped
    this.instead = instead
    // Its job may be done all the same.
    this.interrupted = !!interrupted || request !== undefined
  }
}

type ShownFix = NonNullable<Extract<RunState, { state: 'failed' }>['fixes']>[number]
/**
 * A fix as a page sees it: its label, which of its pictures it `runs` again, and what the page opens for one the person
 * does there, a machine's card or an address. What a run had made counts for one of the same recipe alone (`#holding`).
 */
const shownFix = ({ label, action }: Fix): ShownFix => {
  if (action.kind === 'machineCard') return { label, machine: action.machine }
  if (action.kind === 'link') return { label, url: action.url }
  return action.kind === 'machineDownload' ? { label } : { label, runs: action.kind === 'recipe' ? 'all' : 'left' }
}

/**
 * Who started a run, and in which agent turn or task, so what it spends is put down to them; and the account
 * (`accountOf`) whose budget it weighs on and whose spend it adds to, with its name as the server's gateway gave it.
 */
export interface RunOrigin {
  actor: Actor
  turn?: string
  account?: string
  accountName?: string
  /** What asked for it, by its id in 活动: a tool call, or a person's press. */
  call?: string
}

export const originSchema = z.object({
  actor: z.custom<Actor>((actor) => typeof actor === 'string' && /^(user|system|(user|agent|external|plugin):.+)$/.test(actor)),
  turn: z.string().optional(),
  account: z.string().min(1).optional(),
  accountName: z.string().optional(),
  call: z.string().optional(),
}) satisfies z.ZodType<RunOrigin>

/** The run's activity id stays the same after a restart. Only the node id may itself contain a slash. */
export const runEntry = (call: string, node: string): string => `${call}/${node}`
export const callOfRun = (entry: string): [call: string, node: string] => {
  const at = entry.indexOf('/')
  return [entry.slice(0, at), entry.slice(at + 1)]
}

/** The account `origin` names, with its name, as a server's worker is told whose a run's calls are; none if it names none. */
export const originAccount = (origin: RunOrigin | undefined): Account | undefined =>
  origin?.account === undefined ? undefined : { id: origin.account, name: origin.accountName ?? origin.account }

/**
 * Why a run ends that the app only stops watching, as another project opens: its job at a platform runs on
 * (`JobContext.signal`). `now`, as the person chose, one still waiting for the answer to its request ends without it.
 */
export class Unwatched extends Error {
  override name = 'Unwatched'
  readonly now: boolean

  constructor(now = false) {
    super()
    this.now = now
  }
}

/**
 * A call to a plugin ended because its process did: stopped, turned off, updated, or crashed. `code` says why where the
 * kernel can tell, as for one the system ended when the computer ran out of memory.
 */
export class PluginGone extends Error {
  override name = 'PluginGone'
  readonly code: RunFailureCode | undefined

  constructor(message: string, code?: RunFailureCode) {
    super(message)
    this.code = code
  }
}

/** What `work` comes to, or why `signal` ends the run before that; `work` is waited for no longer then. */
export async function orEnded<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  const ended = Promise.withResolvers<never>()
  const heard = () => ended.reject(signal.reason)
  signal.addEventListener('abort', heard, { once: true })
  try {
    return await Promise.race([work(), ended.promise])
  } finally {
    signal.removeEventListener('abort', heard)
  }
}

/** Whether a paid call ended for `reason` leaves its job to run on at its platform: nobody called that off. */
export const jobRunsOn = (reason: unknown): boolean => reason instanceof Unwatched || reason instanceof PluginGone

/** The work and the scheduling decisions for the same job. The queue never has to look up its recipe or price. */
export interface ExecutionPlan {
  run: Run
  lane: Lane
  /** Pictures the run reads when it starts, so it waits for their runs ahead of it in any lane. */
  reads: string[]
  /** What the person agreed to, null if nobody was asked, undefined if the run is not weighed again. */
  agreed?: Cost[] | null | undefined
}

interface StartOptions {
  kind?: RunKind
  origin?: RunOrigin
  shown?: ShownPlaces
  until?: string
}

export interface RunHooks {
  /** A restored job may already be running at its provider while waiting here. */
  cancelWaiting?(node: string): void
  /** The run of `node` was cancelled, waiting or under way: it ends without having failed. */
  cancelled?(node: string): void
  changed(runs: RunState[]): void
  /**
   * What a run failed with as its card may say it: a plugin that throws an error as it got it gives the computer's paths
   * and keys with it, and so does the system (`shownWith`). Without it, the words stay as they are.
   */
  shown?(message: string): string
  /**
   * What a generation of `node` is made from now, compared deeply (`madeFrom`): a failed generation keeps what it was
   * made from, and is listed only while that is still so. None for a node not made from anything.
   */
  madeFrom?(node: string): unknown
  /**
   * The edit steps of `node` as they are now (`stepChain`): a failed run of them is listed only while the step it
   * stopped on is as it was (`failedAt`). Without it, such a failure is listed until the node runs again.
   */
  steps?(node: string): Link[]
  /** What the first of `stopped`, which had `made` some, says of them all, and what its 重试 runs. */
  stopped?(stopped: Stopped, made: number): { message: string; retry: Offer }
  /**
   * Refuses to start a run whose origin names no account, as a server's queue does: what it spends would be put down to
   * nobody, and weighed against nobody's budget.
   */
  accountNeeded?: boolean
}

interface Job extends ExecutionPlan {
  node: string
  compute?: ComputeScope
  kind: RunKind
  /** Its place in the order runs were queued in, which tells it from the node's runs before and after it. */
  seq: number
  /** For a run of edit steps, the step it was asked to go up to, if one was. */
  until?: string
  origin?: RunOrigin
  /**
   * For a generation, what its node was made from when it was queued (`RunHooks.madeFrom`), what `add` was told, or what
   * the run said as it started (`madeFrom`).
   */
  from?: unknown
  /** What it costs, as `estimated` last said, and what it has `spent`, which then stands for all but what comes `after`. */
  cost?: { cost?: Cost | undefined; spent?: Cost } & MoreCost
  /**
   * Held: it was queued when the app or kernel stopped, and starts only once the person lets it go (`unpause`), as it
   * would spend their time and money on a run they may have closed the app to stop.
   */
  paused?: true
  /** An initial submission, not a collection of an existing provider job or the rest of a partial run. */
  initial?: boolean
  /** What the run it is the rest of had made (`Held`). */
  partial?: PartlyMade
  /** What it leaves for the person to let go, which is held in its place once it has ended (`leave`). */
  rest?: Job
}

/**
 * What there is to a run's cost besides that: whether it leaves out something (`RunState.unpriced`), what a held one's
 * press carries (`RunState.asks`), and how much of it is a generation's edit steps', which come `after` its pictures.
 */
type MoreCost = { unpriced?: boolean | undefined; asks?: ShownRun | undefined; after?: Cost | undefined }

/** A run that is held (`Job.paused`): what it does once it is let go, and for the rest of a run, what that had made. */
export interface Held {
  kind: RunKind
  partial?: PartlyMade
}

/**
 * A failed run as it is kept across a restart (`KeptRuns`): what it did, why, the step it stopped on and the one it was
 * asked to go up to (`until`), the lane it was in as `shownLane` tells it, and for a generation, what its node was made
 * from (`RunHooks.madeFrom`). `interrupted`
 * marks a run the app stopped rather than one that failed, as one it was closed on. `request` is the paid request it
 * ended on, which stays open, `partial` what it made before that, and `retry` and `instead` what the person may press
 * for money (`Failing`).
 */
export interface FailedRun {
  node: string
  kind: RunKind
  message: string
  code?: RunFailureCode
  detail?: string
  step?: FailedStep
  until?: string
  retry?: Offer
  stopped?: Stopped
  instead?: Offer
  lane?: Lane
  from?: unknown
  interrupted?: true
  request?: string
  partial?: PartlyMade
}

/** A run that failed (`FailedRun`), with its place in the queue's order and what fixes it. */
interface Failure extends Omit<FailedRun, 'node'> {
  seq: number
  fixes: Fix[]
}

/**
 * Where one run is: waiting, held for the person (`paused`), under way, ended with an error, or over, having made what
 * it made or been cancelled.
 */
export type RunPlace =
  | { state: 'queued'; paused?: true }
  | { state: 'running' }
  | { state: 'over'; withdrawn?: RunOrigin }
  | { state: 'failed'; message: string }

interface Running {
  job: Job
  progress: Progress
  abort: AbortController
  /** The newest preview, and how many came, so a page can tell a new one from the one it shows. */
  preview?: { png: Uint8Array; count: number }
  /** Settles once the run has ended, however it ended. */
  ended?: Promise<void>
  /** It stands aside (`Aside`); once it has its answer, `back` gives it its lane's next free slot. */
  aside?: { back?(): void }
  /** Called off, and what it runs on has not answered that in time (`unanswered`). */
  unanswered?: true
  /** Called off for another run of its node, which starts once it has ended (`start`). */
  replaced?: true
}

/**
 * The most a run under way says it has done. An engine may count its steps alone and say all of it while the picture is
 * still decoded, fetched and stored, which is shown once the run is over.
 */
const NEARLY = 0.99

/** Whether a run stands aside for an answer, which only the person can give, so nothing waits for it in the meantime. */
const asking = ({ aside }: Running): boolean => aside !== undefined && !aside.back

export class RunQueue {
  readonly #hooks: RunHooks
  readonly #waiting: Job[] = []
  /** See `hold`. */
  #held = false
  readonly #failed = new Map<string, Failure>()
  /** The failures `states` last listed (`#listing`), to tell whether a change to the document lists other ones. */
  #listed = '[]'
  /** The newest run queued for each node, kept once it ends. */
  readonly #latest = new Map<string, number>()
  /** Only the latest initial generation, and only when cancelled before it left the queue. */
  readonly #withdrawn = new Map<string, RunOrigin>()
  readonly #listeners = new Set<(states: readonly RunState[]) => void>()
  #seq = 0
  /** The runs under way, in the order they started, at most each lane's `slots` of one lane that do not stand aside. */
  readonly #running: Running[] = []

  constructor(hooks: RunHooks) {
    this.#hooks = hooks
  }

  states(): RunState[] {
    const states: RunState[] = []
    for (const running of this.#running) {
      const { job, progress, preview, aside, replaced } = running
      if (replaced) continue
      const phase = asking(running) ? '等待确认' : aside ? '排队中' : progress.phase
      states.push({
        node: job.node,
        state: 'running',
        // A generation goes on to its picture's edit steps (`Session.generate`); pages show those as a run of steps.
        kind: progress.step ? 'steps' : job.kind,
        progress: Math.min(progress.fraction, NEARLY),
        ...(phase ? { phase } : {}),
        ...(asking(running) ? { asking: true } : {}),
        ...(running.abort.signal.aborted ? { stopping: true } : {}),
        ...(running.unanswered ? { unanswered: true } : {}),
        ...(progress.step ? { step: progress.step } : {}),
        ...(progress.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
        ...(progress.overdue ? { overdue: true } : {}),
        ...(preview ? { preview: preview.count } : {}),
        // What it was to cost is not what it comes to once it was stopped.
        ...(job.cost?.cost && !running.abort.signal.aborted ? { cost: job.cost.cost } : {}),
        ...(job.cost?.unpriced && !running.abort.signal.aborted ? { unpriced: true as const } : {}),
        ...(progress.vram ? { vram: progress.vram } : {}),
        ...(progress.machine ? { machine: progress.machine } : {}),
        ...(progress.waits ? { waits: progress.waits } : {}),
        ...shownLane(job),
      })
    }
    // A run waiting for the picture a run ahead of it makes starts when that run ends, not when its lane frees a slot,
    // unless that run is ahead of it in its own one-at-a-time lane, where the two are the same.
    const ahead = new Map(this.#running.map((r) => [r.job.node, asking(r) ? null : r.job.lane.id]))
    for (const job of this.#waiting) {
      // A held run waits for the person, not for its lane, and no run waits for it.
      if (job.paused) {
        states.push({
          node: job.node,
          state: 'queued',
          kind: job.kind,
          ...(job.cost?.cost ? { cost: job.cost.cost } : {}),
          ...(job.cost?.unpriced ? { unpriced: true } : {}),
          ...(job.cost?.asks ? { asks: job.cost.asks } : {}),
          ...(job.partial ? { partial: job.partial } : {}),
          ...shownLane(job),
          paused: true,
        })
        continue
      }
      const held = job.reads.some((node) => {
        const lane = ahead.get(node)
        return lane !== undefined && (lane !== job.lane.id || job.lane.slots > 1)
      })
      ahead.set(job.node, job.reads.some((node) => ahead.get(node) === null) ? null : job.lane.id)
      states.push({
        node: job.node,
        state: 'queued',
        kind: job.kind,
        ...(job.cost?.cost ? { cost: job.cost.cost } : {}),
        ...(job.cost?.unpriced ? { unpriced: true as const } : {}),
        ...shownLane(job),
        ...(held ? { held } : {}),
      })
    }
    for (const [node, failure] of this.#holding()) {
      const { kind, message, code, detail, fixes, step, retry, instead, lane, interrupted, request, partial } = failure
      const until = this.#upTo(node, failure)
      states.push({
        node,
        state: 'failed',
        kind,
        message,
        ...(code ? { code } : {}),
        ...(detail ? { detail } : {}),
        ...(fixes.length ? { fixes: fixes.map(shownFix) } : {}),
        ...(step ? { step } : {}),
        ...(until === undefined ? {} : { until }),
        ...(retry === undefined ? {} : { retry }),
        ...(instead === undefined ? {} : { instead }),
        ...(lane ? { lane } : {}),
        ...(interrupted ? { interrupted } : {}),
        ...(request ? { request } : {}),
        ...(partial ? { partial } : {}),
      })
    }
    return states
  }

  /**
   * The failures that still hold: a generation's while its node is made from what its run was (`RunHooks.madeFrom`), a
   * run of edit steps' while the step it stopped on is as it was (`RunHooks.steps`). One refused before it reached a step
   * holds while a step is out of date, as the page's `failedStep` shows it, so it clears once there is none to run.
   */
  #holding(): [string, Failure][] {
    return [...this.#failed].filter(([node, failure]) => this.#holds(node, failure))
  }

  #holds(node: string, { kind, from, step }: Failure, draft?: () => unknown): boolean {
    if (kind === 'steps' && this.#hooks.steps) return failedAt(this.#hooks.steps(node), step) !== undefined
    return from === undefined || equal(from, draft ? draft() : this.#hooks.madeFrom?.(node))
  }

  /**
   * The step running the failed steps of `node` again goes up to: the one asked for, which may be current where the run
   * was for more of its results, or once nothing up to that is left to run, as it was removed, the one the run stopped on.
   */
  #upTo(node: string, { until, step }: Failure): string | undefined {
    const links = until === undefined ? undefined : this.#hooks.steps?.(node)
    return links && !stepsToRun(links, { until, again: true }).length ? (step?.id ?? until) : until
  }

  /**
   * Lists the runs again when a change to the document has put a failure out of date, an undo brought one back, or the
   * step one was to go up to is gone.
   * Called after each change to the document.
   */
  recheck(): void {
    if (this.#listing() !== this.#listed) this.#changed()
  }

  /** The failures as they are listed now, each with how far running it again goes. */
  #listing(): string {
    return JSON.stringify(this.#holding().map(([node, failure]) => [node, this.#upTo(node, failure)]))
  }

  /** What a failed generation already made, if it still holds for the preview's draft or the live card. */
  partial(node: string, draft?: () => unknown): PartlyMade | undefined {
    const failure = this.#failed.get(node)
    return failure?.partial && this.#holds(node, failure, draft) ? failure.partial : undefined
  }

  /** Fix `index` of those `node`'s failed run offers, and the run to start again; undefined once it runs again, or for no such fix. */
  fix(node: string, index: number): ({ kind: RunKind; fix: Fix } & Pick<StepsRun, 'until' | 'again'>) | undefined {
    const failed = this.#failed.get(node)
    const fix = failed?.fixes[index]
    if (!fix) return undefined
    const until = this.#upTo(node, failed)
    const current = until !== undefined && this.#hooks.steps?.(node).some((l) => l.step.id === until && l.fresh)
    return { kind: failed.kind, ...(until === undefined ? {} : { until }), ...(current ? { again: true } : {}), fix }
  }

  /** The newest preview PNG of `node`'s run; null when it is not running or has none yet. */
  preview(node: string): Uint8Array | null {
    return this.#runningOf(node)?.preview?.png ?? null
  }

  /**
   * Calls `plan` only for nodes not already queued or running, before clearing their previous failures. A run that gives
   * way to one going where `shown` says (`givesWay`) is called off for it. A run of edit steps goes `until` one of them,
   * which its job takes from who starts it and its failure keeps.
   */
  start(
    nodes: string[],
    plan: (node: string) => ExecutionPlan | string,
    { kind = 'generate', origin, shown, until }: StartOptions = {},
  ): void {
    // Every caller that starts a run knows who for, so one that does not is the kernel's bug, not the person's mistake.
    if (this.#hooks.accountNeeded && origin?.account === undefined)
      throw new KernelError('invalid', 'a run must name the account it is for')
    const compute = runCompute.getStore()
    for (const node of nodes) {
      const before = this.#runningOf(node)
      if (before && shown && givesWay(before.progress.waits, shown)) {
        before.replaced = true
        before.abort.abort(new Error('cancelled'))
      }
      if (this.has(node)) continue
      const seq = this.#next(node)
      const from = kind === 'generate' ? this.#hooks.madeFrom?.(node) : undefined
      const planned = plan(node)
      // Only now, as what the failed run had made (`partial`) is left out of the one that follows it.
      this.#failed.delete(node)
      this.#leave(node)
      const made = { ...(from === undefined ? {} : { from }), ...(until === undefined ? {} : { until }) }
      if (typeof planned === 'string') this.#failed.set(node, { kind, message: planned, seq, fixes: [], ...made })
      else
        this.#waiting.push({
          ...planned,
          node,
          kind,
          seq,
          initial: kind === 'generate',
          ...(origin ? { origin } : {}),
          ...(compute && { compute }),
          ...made,
        })
    }
    this.#changed()
    this.#pump()
  }

  /**
   * Queues a generation made elsewhere, such as one picked up after a restart, in `lane`, unless the node already has a
   * run; `from` is what it is made from (`RunHooks.madeFrom`). The caller names the lane, as the run may be of a recipe
   * its node no longer has. One given as `held` waits until `unpause` lets it go.
   */
  add(node: string, run: Run, lane: Lane, origin?: RunOrigin, from?: unknown, held?: Held): void {
    if (this.has(node)) return
    this.#failed.delete(node)
    const made = from === undefined ? {} : { from }
    // It runs with the inputs it was made with, which it reads from no picture as it starts.
    this.#waiting.push({
      node,
      run,
      kind: 'generate',
      seq: this.#next(node),
      lane,
      reads: [],
      ...(origin ? { origin } : {}),
      ...made,
      ...(held ? { ...held, paused: true as const, initial: held.kind === 'generate' && !held.partial } : {}),
    })
    this.#changed()
    this.#pump()
  }

  /** Has `run`, which is under way, leave `rest` to be `held` in its place once it has ended, unless it is cancelled. */
  leave(run: Run, rest: Run, held: Held): void {
    const job = this.#jobOf(run)
    if (!job) return
    const { cost: _, ...same } = job
    job.rest = { ...same, ...held, run: rest, paused: true, initial: held.kind === 'generate' && !held.partial }
  }

  /** While `held`, no run that waits starts: the session is closing, or goes on after all once it is not. */
  hold(held: boolean): void {
    this.#held = held
    this.#pump()
  }

  /** Shows each held run at the place `laneOf` names now; one it names none for stays where it was. */
  place(laneOf: (node: string) => Lane | undefined): void {
    let moved = false
    for (const job of this.#waiting) {
      const lane = job.paused ? laneOf(job.node) : undefined
      if (!lane || lane.id === job.lane.id) continue
      job.lane = lane
      moved = true
    }
    if (moved) this.#changed()
  }

  /** Lets the held runs of `nodes` go (`add`), each in its place in the lane `laneOf` names. */
  unpause(nodes: readonly string[], laneOf: (node: string) => Lane | undefined = () => undefined): void {
    const held = this.#waiting.filter((j) => j.paused && nodes.includes(j.node))
    if (!held.length) return
    const compute = runCompute.getStore()
    for (const job of held) {
      if (compute) job.compute = compute
      delete job.paused
      job.lane = laneOf(job.node) ?? job.lane
    }
    this.#changed()
    this.#pump()
  }

  /**
   * The failures, for `KeptRuns` to keep, also those a change has put out of date, which an undo brings back. Without
   * their fixes, which are made for the GPU and the settings of the time, so after a restart they may free a program
   * long gone.
   */
  failures(): FailedRun[] {
    return [...this.#failed].map(
      ([node, { kind, message, code, detail, step, until, retry, stopped, instead, lane, from, interrupted, request, partial }]) => ({
        node,
        kind,
        message,
        ...(code ? { code } : {}),
        ...(detail ? { detail } : {}),
        ...(step ? { step } : {}),
        ...(until === undefined ? {} : { until }),
        ...(retry === undefined ? {} : { retry }),
        ...(stopped === undefined ? {} : { stopped }),
        ...(instead === undefined ? {} : { instead }),
        ...(lane ? { lane } : {}),
        ...(from === undefined ? {} : { from }),
        ...(interrupted ? { interrupted } : {}),
        ...(request ? { request } : {}),
        ...(partial ? { partial } : {}),
      }),
    )
  }

  /**
   * Lists a failure from before a restart, as `failures` gave it or for a run the app was closed on, unless its node has
   * a run or a failure by now. It holds as any failure does (`#holding`).
   */
  restore({ node, ...failed }: FailedRun): void {
    if (this.has(node) || this.#failed.has(node)) return
    this.#failed.set(node, { ...failed, seq: this.#next(node), fixes: [] })
    this.#changed()
  }

  /**
   * Shows about what `run` will cost beside it while it is queued or running. It is found by the run itself, not its
   * node, so an estimate for a run cancelled meanwhile never lands on the node's next one. `more` is what else there is to it.
   */
  estimated(run: Run, cost: Cost | undefined, more?: MoreCost): void {
    const job = this.#jobOf(run)
    if (!job) return
    const spent = job.cost?.spent
    job.cost = { cost, ...more }
    if (spent) this.spent(run, spent)
    else this.#changed()
  }

  /** Shows what `run` has spent so far, with what its edit steps after that are to cost, in place of its estimate. */
  spent(run: Run, cost: Cost): void {
    const job = this.#jobOf(run)
    if (!job) return
    const { after, unpriced } = job.cost ?? {}
    const both = after?.currency === cost.currency
    const amount = both ? cost.amount + after.amount : cost.amount
    job.cost = { ...job.cost, cost: { ...cost, amount }, spent: cost, unpriced: unpriced || (!!after && !both) }
    this.#changed()
  }

  /**
   * Says what generation `run` is made from as it starts, in place of what its node was made from when it was queued: a
   * run that reads its inputs then sends them with the recipe it was queued with, and its failure holds while its node is
   * made from what it sent (`RunHooks.madeFrom`).
   */
  madeFrom(run: Run, from: unknown): void {
    const job = this.#jobOf(run)
    if (job) job.from = from
  }

  /** Who started the run `node` has queued or running; undefined for none, or one started with no origin. */
  origin(node: string): RunOrigin | undefined {
    return (this.#runningOf(node)?.job ?? this.#waiting.find((j) => j.node === node))?.origin
  }

  /** What the person said yes to for the run waiting for `node` (`ExecutionPlan.agreed`); undefined also when none waits. */
  agreed(node: string): Cost[] | null | undefined {
    return this.#waiting.find((j) => j.node === node)?.agreed
  }

  /** The number of the newest run queued for `node`, whether or not it has ended; undefined while it never had one. */
  latest(node: string): number | undefined {
    return this.#latest.get(node)
  }

  /** Where run `seq` of `node`, as `latest` numbered it, is now. */
  where(node: string, seq: number): RunPlace {
    if (this.#runningOf(node)?.job.seq === seq) return { state: 'running' }
    const waiting = this.#waiting.find((j) => j.node === node && j.seq === seq)
    if (waiting) return waiting.paused ? { state: 'queued', paused: true } : { state: 'queued' }
    const failed = this.#failed.get(node)
    if (failed?.seq === seq) return { state: 'failed', message: failed.message }
    const withdrawn = this.#latest.get(node) === seq && this.#withdrawn.get(node)
    return withdrawn ? { state: 'over', withdrawn } : { state: 'over' }
  }

  /** Calls `listener` after every change to the runs, until the returned function is called. */
  listen(listener: (states: readonly RunState[]) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #next(node: string): number {
    const seq = ++this.#seq
    this.#latest.set(node, seq)
    this.#withdrawn.delete(node)
    return seq
  }

  #runningOf(node: string): Running | undefined {
    return this.#running.find((r) => r.job.node === node && !r.replaced)
  }

  #jobOf(run: Run): Job | undefined {
    return [...this.#running.flatMap(({ job }) => [job, ...(job.rest ? [job.rest] : [])]), ...this.#waiting].find((j) => j.run === run)
  }

  /** Whether `node` has a run queued or under way. */
  has(node: string): boolean {
    return this.#runningOf(node) !== undefined || this.#waiting.some((j) => j.node === node)
  }

  /** Whether the run under way for `node` was called off, which takes a moment to end. */
  stopping(node: string): boolean {
    return !!this.#runningOf(node)?.abort.signal.aborted
  }

  /**
   * What the runs called off for `reason` run on has not answered that in time. They keep their place, as the GPU may
   * still be taken, until it answers or the person restarts it.
   */
  unanswered(reason: unknown): void {
    for (const running of this.#running) if (running.abort.signal.reason === reason) running.unanswered = true
    this.#changed()
  }

  /** Waits for the runs under way to end, however each ends; the runs still queued are not waited for. */
  async settled(): Promise<void> {
    await Promise.all(this.#running.flatMap((r) => r.ended ?? []))
  }

  /**
   * Stops a node's run, or takes it out of the queue, and forgets its failure. A job at a platform takes a moment to end,
   * and its run says so from the first.
   */
  cancel(node: string, reason: Error = new Error('cancelled')): void {
    const index = this.#waiting.findIndex((j) => j.node === node)
    if (index >= 0) {
      const [job] = this.#waiting.splice(index, 1)
      if (job?.initial && job.origin) this.#withdrawn.set(node, job.origin)
      this.#hooks.cancelWaiting?.(node)
      this.#hooks.cancelled?.(node)
    }
    this.#failed.delete(node)
    this.#leave(node)
    const running = this.#runningOf(node)
    if (running && !running.abort.signal.aborted) {
      running.abort.abort(reason)
      running.progress = { ...running.progress, phase: '正在停止' }
    }
    this.#changed()
    // A run that waited for the picture of one taken out of the queue goes now, and those behind it in its lane; once the
    // caller's other cancels are done, so one it cancels with this, as a session that closes does, is never sent first.
    queueMicrotask(() => this.#pump())
  }

  /** Takes `node`, which runs anew or is gone, out of those another picture's failure is of, and its 重试 runs (`Stopped`). */
  #leave(node: string): void {
    for (const failure of this.#failed.values()) {
      const { stopped, partial } = failure
      if (!stopped?.of.some((o) => o.node === node)) continue
      const left = { ...stopped, of: stopped.of.filter((o) => o.node !== node) }
      Object.assign(failure, { stopped: left, ...this.#hooks.stopped?.(left, partial?.made ?? 0) })
    }
  }

  #changed(): void {
    const states = this.states()
    this.#listed = this.#listing()
    this.#hooks.changed(states)
    for (const listener of this.#listeners) listener(states)
  }

  /**
   * Starts each waiting run whose lane has a slot free, in the order asked, unless a run ahead of it is making a picture
   * it reads or the one it takes the place of has not ended; one that waits keeps its place in its lane, and the runs
   * after it there wait too. A held run neither starts nor keeps the runs after it waiting, and nor does one whose
   * picture waits for the person's answer. A run that has its answer goes on before any starts.
   */
  #pump(): void {
    if (this.#held) return
    const busy = new Map<string, number>()
    for (const { job, aside } of this.#running) if (!aside) busy.set(job.lane.id, (busy.get(job.lane.id) ?? 0) + 1)
    for (const running of this.#running) {
      const { id, slots } = running.job.lane
      const taken = busy.get(id) ?? 0
      if (!running.aside?.back || taken >= slots) continue
      busy.set(id, taken + 1)
      running.aside.back()
      delete running.aside
      this.#changed()
    }
    /** The nodes whose pictures are being made or waited for, each with whether that waits for the person's answer. */
    const ahead = new Map(this.#running.map((r) => [r.job.node, asking(r)]))
    for (const job of [...this.#waiting]) {
      if (job.paused) continue
      const taken = busy.get(job.lane.id) ?? 0
      const before = [job.node, ...job.reads]
      const reading = before.some((node) => ahead.has(node))
      const asked = before.some((node) => ahead.get(node))
      ahead.set(job.node, asked)
      if (reading && !asked) busy.set(job.lane.id, job.lane.slots)
      if (reading || taken >= job.lane.slots) continue
      busy.set(job.lane.id, taken + 1)
      this.#waiting.splice(this.#waiting.indexOf(job), 1)
      this.#begin(job)
    }
  }

  /** `Aside` for `running`. */
  async #aside<T>(running: Running, ask: () => Promise<T>): Promise<T> {
    const { signal } = running.abort
    const slot = Promise.withResolvers<void>()
    running.aside = {}
    this.#changed()
    this.#pump()
    const answer = await ask()
    signal.throwIfAborted()
    signal.addEventListener('abort', () => slot.reject(signal.reason), { once: true })
    running.aside = { back: slot.resolve }
    this.#changed()
    this.#pump()
    await slot.promise
    return answer
  }

  /** Puts `job` under way and calls its run; once it ends, however it ends, starts what can start. */
  #begin(job: Job): void {
    const running: Running = { job, progress: { fraction: 0 }, abort: new AbortController() }
    this.#running.push(running)
    this.#changed()
    const progress = (p: Progress) => {
      if (running.abort.signal.aborted) return
      running.progress = p
      // Edit steps show the outputs they store, which a preview of the picture made before them would cover.
      if (p.step) delete running.preview
      this.#changed()
    }
    // A preview read after its run ended belongs to no run, so it is dropped with the run.
    const preview = (png: Uint8Array) => {
      if (!this.#running.includes(running)) return
      running.preview = { png, count: (running.preview?.count ?? 0) + 1 }
      this.#changed()
    }
    running.ended = runCompute
      .run(job.compute, () => job.run(running.abort.signal, progress, preview, (ask) => this.#aside(running, ask)))
      .catch((error: unknown) => {
        const { message, detail } = worded(error, this.#hooks.accountNeeded)
        const shown = (text: string) => this.#hooks.shown?.(text) ?? text
        if (running.abort.signal.aborted) this.#hooks.cancelled?.(job.node)
        else
          this.#failed.set(job.node, {
            // A generation that made its picture and stopped on an edit step failed as a run of steps, retried on its own.
            kind: error instanceof RunFailure && error.step ? 'steps' : job.kind,
            message: shown(message),
            seq: job.seq,
            fixes: error instanceof RunFailure ? error.fixes : [],
            ...(error instanceof RunFailure && error.code ? { code: error.code } : {}),
            ...(detail === undefined ? {} : { detail: shown(detail) }),
            ...shownLane(job),
            ...(job.from === undefined ? {} : { from: job.from }),
            ...(job.until === undefined ? {} : { until: job.until }),
            ...(error instanceof RunFailure && error.step ? { step: error.step } : {}),
            ...(error instanceof RunFailure && error.interrupted ? { interrupted: true } : {}),
            ...(error instanceof RunFailure && error.request ? { request: error.request } : {}),
            ...(error instanceof RunFailure && error.partial ? { partial: error.partial } : {}),
            ...(error instanceof RunFailure && error.retry !== undefined ? { retry: error.retry } : {}),
            ...(error instanceof RunFailure && error.stopped !== undefined ? { stopped: error.stopped } : {}),
            ...(error instanceof RunFailure && error.instead !== undefined ? { instead: error.instead } : {}),
          })
      })
      .finally(() => {
        this.#running.splice(this.#running.indexOf(running), 1)
        if (job.rest && !running.abort.signal.aborted) this.#waiting.push(job.rest)
        this.#changed()
        this.#pump()
      })
  }
}

/** The lane a page groups a run by, to say its place in the queue and its wait; none for the kernel's machine's GPU. */
const shownLane = ({ lane }: Job): { lane?: Lane } => (lane.id === LOCAL_LANE.id ? {} : { lane })
