import { AsyncLocalStorage } from 'node:async_hooks'
import { fork, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, Credentials, LibraryState, LogLevel, PluginFix } from '@picreation/plugin-api'
import type { Outcome } from '@picreation/provider-kit'
import { z } from 'zod'
import { callUnderWay } from './activity'
import { Starting } from './backend'
import { nothing } from './backendCatalog'
import { runCompute } from './computeTarget'
import { workUnderWay, type DownloadWork } from './downloadWork'
import type { Downloads } from './downloads'
import { libraryAdmin, type ModelCall } from './modelLicences'
import { oomKills } from './oomKills'
import type { HostedPlugin, HostMessage, KernelMessage, ProgressKind, SharedState, TopicEvent, Topics } from './plugin-host/protocol'
import { PluginApiError, type Payer, type PluginCaller } from './pluginApi'
import { pluginEnvironment, shortOfMemory, StartError } from './processes'
import { jobRunsOn, PluginGone, Unwatched, type Aside } from './runs'
import { saidBy, shownSaid } from './said'
import { FAILED_REASON, STRUCK_REASON } from './shared/api'
import { because, detailOf, isFull, messageOf, worded } from './shared/reason'
import { KernelError } from './shared/rpc'
import { costSchema } from './shared/steps'

/** This many crashes within CRASH_WINDOW_MS leave a plugin struck, so a broken plugin cannot restart forever. */
const STRIKE_CRASHES = 3
const CRASH_WINDOW_MS = 10 * 60_000
/** The wait before restarting after a crash, doubled for each earlier crash in the window. */
const BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
/** A stopping plugin's `deactivate` gets 5 s in its process; this leaves as long again for the process to exit. */
const STOP_GRACE_MS = 10_000
/**
 * How long a starting plugin has to activate: before the copy an update replaced comes back, and before a component it
 * declares counts as not provided. Its process gives
 * activation 10 s (plugin-host's ACTIVATE_TIMEOUT_MS), on top of starting Node and loading the plugin.
 */
export const SETTLE_MS = 30_000
/** How long a cloud call goes on after it was called off (`InvokeOptions.cloud`): what provider-kit takes at most. */
export const CLOUD_GRACE_MS = 15_000
/**
 * How long an engine's call that was called off may say nothing before it counts as unanswered (`PluginHost.silent`): a
 * slow computer takes the better part of a minute over the sampling step an engine finishes first.
 */
export const ENGINE_GRACE_MS = 60_000
/** How long after it was called off an engine's call counts as unanswered though it still reports: it may have missed that. */
export const ENGINE_LIMIT_MS = 5 * 60_000
/** How long a call may go unanswered when its caller does not say, so a plugin that hangs cannot stall what waits on it. */
export const INVOKE_TIMEOUT_MS = 60_000
/** What a plugin's process says of `Outcome`, of which only what fits counts. */
const OUTCOME = z.object({ cost: costSchema.optional().catch(undefined), empty: z.enum(['done', 'over']).optional().catch(undefined) })
/** Told of a call a platform charges for, which nobody answers any more: trying it again could be paid for twice. */
const MAYBE_SENT = '这次生成可能已经提交，请先查看结果或平台账单'
/** How long the process may take to say that it is alive, asked once a call was not answered in time. */
const ALIVE_WITHIN_MS = 10_000
/**
 * The process's entry beside this module: the built `plugin-host/index.js` in the bundle, the TypeScript source when
 * the kernel runs from source in tests, which Node runs by stripping its types.
 */
const HOST_ENTRY = fileURLToPath(new URL(`./plugin-host/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))
/**
 * Numbers every host's calls, rather than each its own: a call names the turn its edits are undone in, and a plugin
 * turned off and on again must not join a turn it began before.
 */
let nextCall = 1

export interface HostEvents {
  /**
   * What the kernel says of the plugin's backends itself: not ready when the plugin failed to activate or was struck
   * after crashing too often, `null` when they are gone because its process stopped. The plugin's own reports come
   * through `api`.
   */
  catalog(backend: string, catalog: BackendCatalog | null): void
  /**
   * A backend is gone while the plugin's process starts again, after it stopped unasked or as it is restarted or
   * updated: it is starting, not gone.
   */
  restarting(backend: string): void
  /** `null` when a backend's library is gone because its plugin's process stopped. */
  library(backend: string, state: LibraryState | null): void
  /** The plugin started, failed, crashed or was struck; see `status`. */
  status(): void
  /** A call called off for `reason` has said nothing for ENGINE_GRACE_MS, or has not ended after ENGINE_LIMIT_MS. */
  silent(reason: unknown): void
  /** A call called off for `reason` reported something: what else ends for that waits for it (`PluginHost.heard`). */
  heard(reason: unknown): void
  /** A line for the app's log: from the plugin, under its id, or about its process, under `kernel`. */
  log(source: string, level: LogLevel, message: string): void
  /** The folders an engine's words may name that a page and the log are told no name of (`shownSaid`). */
  ownFolders(): string[]
  /** What a process starts with: the model library, the download queue and the proxy, as they are now. */
  shared(): SharedState
  /**
   * The plugin calls the kernel's facade (pluginApi.ts), while answering the kernel's `invoke` `call` if one is given:
   * `during` is who pays for what it spends then, whom it asks, and the signal that ends with that call.
   */
  api(
    plugin: string,
    method: string,
    args: unknown[],
    call?: number,
    during?: Pick<PluginCaller, 'payer' | 'aside' | 'account' | 'signal' | 'model'>,
  ): Promise<unknown>
  /** The plugin emitted an event for its pages, as its process sent it: unchecked. */
  emit(plugin: string, topic: unknown, payload: unknown): void
  /** The plugin's process exited, stopped or crashed; the programs run for it end with it. */
  exited(plugin: string): void
}

/** An `invoke` of a target the plugin did not register, such as a command it declares but has no handler for. */
export class NoTarget extends Error {
  override name = 'NoTarget'
}

/**
 * A plugin's call failed with a `code` that says why (plugin-api's RunError), and the fixes it offers that have the
 * contract's form; whether they name settings of `plugin`'s own is for whoever shows them to check. `detail` is what its
 * engine or the system said, as a page may show it (`shownSaid`). `outcome` is what a platform's answer says of the money.
 */
export class PluginError extends Error {
  override name = 'PluginError'
  readonly plugin: string
  readonly code: string
  readonly fixes: PluginFix[]
  readonly detail: string | undefined
  readonly outcome: Outcome

  constructor(message: string, plugin: string, code: string, fixes: unknown, detail?: string, outcome: Outcome = {}) {
    super(message)
    this.outcome = outcome
    this.plugin = plugin
    this.code = code
    this.detail = detail
    // The plugin's process says what it likes; only the fixes of the form the contract gives are kept.
    this.fixes = (Array.isArray(fixes) ? fixes : []).filter(
      (f): f is PluginFix =>
        typeof f === 'object' &&
        f !== null &&
        ['label', 'setting', 'value'].every((key) => typeof (f as Record<string, unknown>)[key] === 'string'),
    )
  }
}

/**
 * Whether `error`, of a call that may cost money at a platform, says that the platform made what it was asked for, and
 * charges for it, though the plugin has none of it: it writes no file before. Or that it ended with nothing made, and a
 * charge, or perhaps one.
 */
export const paidFor = (error: unknown): boolean =>
  error instanceof PluginError &&
  (isFull(error) || error.code === 'unfetched' || error.code === 'expired' || error.outcome.empty !== undefined)

/** How a caller of `invoke` hears of the call while it runs, and calls it off. */
export interface InvokeOptions {
  /**
   * It may cost money at a platform. Called off, it has CLOUD_GRACE_MS to cancel its job there and to say what became of
   * it, and what it made by then still settles it. An engine's own cancel does not end so, as its GPU stays taken
   * meanwhile: after ENGINE_GRACE_MS without a report, or ENGINE_LIMIT_MS in all, it is told of (`HostEvents.silent`), and
   * the person may restart the engine.
   */
  cloud?: boolean
  signal?: AbortSignal
  /** What it answers settles what the plugin waits on, for a report it waits on (`sending`, `submitted`). */
  progress?(kind: ProgressKind, value: unknown): unknown
  /** How long the plugin has to answer before the call is cancelled and rejected: 60 s when left out, never when null. */
  timeoutMs?: number | null
  /**
   * Who pays for what the plugin spends through `context.spend` while it answers the call; left out, the plugin itself,
   * whose every priced spend is asked about.
   */
  spend?: Payer
  /** How the plugin asks the person while it answers the call, for one a run in the queue makes. */
  aside?: Aside
  /**
   * The person (`accountOf`) the call is for, whom what the plugin asks while it answers goes to; a server's kernel asks
   * nobody for a call that names none.
   */
  account?: string
}

/** Where a plugin given to its host stands. */
export type PluginStatus =
  | { state: 'starting' }
  | { state: 'active' }
  | { state: 'failed'; reason: string; detail?: string }
  /** Its process exited unexpectedly; it starts again in `restartIn` ms. */
  | { state: 'crashed'; restartIn: number }
  /** Left off after crashing too often, until the user turns it on again. */
  | { state: 'struck' }

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  progress?: InvokeOptions['progress']
  spend?: Payer
  aside?: Aside
  account?: string
  /** Aborts once the call is answered, cancelled or out of time. */
  over: AbortSignal
  model?: ModelCall
  cancelDownload?(): void
  /** A facade message comes from a different process, not from the async context which started this call. */
  within?: ReturnType<typeof AsyncLocalStorage.snapshot>
  /** An actual transfer has begun; only starting a library operation is bounded by the invocation timeout. */
  started?(): void
  /** The backend called, by the name people know it by; none for another target. */
  engine?: string
  /** It may have sent a request a platform charges for. */
  cloud?: boolean
  /** Called off, it has said nothing for ENGINE_GRACE_MS, or has not ended after ENGINE_LIMIT_MS. */
  silent?: true
  /** What it was called off for, and what begins its ENGINE_GRACE_MS anew. */
  calledOff?: { why: unknown; heard(): void }
}

/**
 * One plugin's process: starts it, activates the plugin in it, restarts it after a crash, carries the kernel's calls to
 * the targets the plugin registers, and hands the plugin's calls to the kernel's facade. A process of its own keeps a
 * plugin's crash, or an endless loop, away from the others. It runs with the app's rights.
 */
export class PluginHost {
  readonly #plugin: HostedPlugin
  /** The plugin's name, for what the user is told. */
  readonly #name: string
  readonly #events: HostEvents
  readonly #pending = new Map<number, Pending>()
  /** Library.download returns void. Keep the handler and its ownership through the last file and unpack. */
  readonly #library = new Map<string, { agent: string; done: Promise<unknown>; status(): string; share(): void }>()
  readonly #starting = new Map<string, Promise<unknown>>()
  /** When the process crashed, within the last CRASH_WINDOW_MS. */
  #crashes: number[] = []
  #status: PluginStatus = { state: 'starting' }
  /** Who waits in `settled`. */
  readonly #settled = new Set<(status: PluginStatus) => void>()
  #child: ChildProcess | undefined
  #restart: NodeJS.Timeout | undefined
  /** Ends a process that was asked whether it is alive, unless it says so in time. */
  #unheard: NodeJS.Timeout | undefined
  #quitting = false
  /** The process asked to exit last, and when it is gone. */
  #halting: { child: ChildProcess; gone: Promise<void> } | undefined

  constructor(plugin: HostedPlugin, name: string, events: HostEvents) {
    this.#plugin = plugin
    this.#name = name
    this.#events = events
    this.#start()
  }

  status(): PluginStatus {
    return this.#status
  }

  /** Whether a call it was told to end counts as unanswered (`HostEvents.silent`). */
  get silent(): boolean {
    return [...this.#pending.values()].some((p) => p.silent)
  }

  /**
   * Something called off for `reason` is at work yet, so its calls called off for that are not unanswered: an edit step's
   * waits for its engine's, which ends for the same reason, and both are to be restarted together.
   */
  heard(reason: unknown): void {
    for (const { calledOff } of this.#pending.values()) if (calledOff && calledOff.why === reason) calledOff.heard()
  }

  /**
   * Resolves with the first status other than `starting`: `active`, `failed`, or `crashed` when the process exited
   * before it said; or with `starting` once it is stopped, or after `timeoutMs`. Activation has a time limit inside
   * the process, which a process stuck in a synchronous loop never reaches, so it needs one here too.
   */
  settled(timeoutMs: number): Promise<PluginStatus> {
    if (this.#status.state !== 'starting' || this.#quitting) return Promise.resolve(this.#status)
    return new Promise((resolve) => {
      const late = setTimeout(() => done(this.#status), timeoutMs)
      const done = (status: PluginStatus) => {
        clearTimeout(late)
        this.#settled.delete(done)
        resolve(status)
      }
      this.#settled.add(done)
    })
  }

  /**
   * Stops the plugin for good: its `deactivate` runs, then its process exits, or is killed after STOP_GRACE_MS. What
   * it was doing is called off at once. Resolves once the process has exited, so nothing it was writing in the
   * plugin's data folder is still being written when the caller goes on, e.g. to delete that folder. The calls under way
   * are rejected with `reason`. Its backends are gone, or starting if it `restarts`: another host runs it next.
   */
  stop(reason = '插件已停止', restarts = false): Promise<void> {
    this.#quitting = true
    clearTimeout(this.#restart)
    for (const done of [...this.#settled]) done(this.#status)
    this.#drop(() => new PluginGone(reason), restarts ? 'restarts' : null)
    return this.#halt()
  }

  /** Has the running process run its `deactivate` and exit, or kills it after STOP_GRACE_MS; resolves once it is gone. */
  #halt(): Promise<void> {
    const child = this.#child
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    // A second stop waits for the first, rather than have its deactivate run twice.
    if (this.#halting?.child === child) return this.#halting.gone
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    if (child.connected) child.send({ type: 'deactivate' } satisfies KernelMessage)
    else child.kill()
    // A process that does not exit, such as one stuck in a synchronous loop, cannot run its deactivate either.
    const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
    this.#halting = { child, gone: gone.finally(() => clearTimeout(kill)) }
    return this.#halting.gone
  }

  /**
   * Tells the plugin the shared state changed, which a restarted process starts with as it is then, or what one of its
   * programs did, which only the process that started it hears.
   */
  event<T extends Exclude<keyof Topics, 'settings'>>(topic: T, payload: Topics[T]): void {
    this.#send({ type: 'event', topic, payload } as TopicEvent)
  }

  /** Tells the plugin its settings changed; a restarted process starts with them. */
  settings(settings: Record<string, unknown>): void {
    this.#plugin.settings = settings
    this.#send({ type: 'event', topic: 'settings', payload: settings })
  }

  /**
   * Gives the plugin its credentials after the user saved or removed one, which a restarted process starts with;
   * resolves once the running process has taken them up, as its listeners settled (`credentials.onChange`), within
   * `timeoutMs` as `invoke` counts it. A process not running, or being stopped, takes them as it starts.
   */
  async credentials(credentials: Credentials, timeoutMs?: number): Promise<void> {
    this.#plugin.credentials = credentials
    if (this.#quitting || !this.#child?.connected) return
    await this.invoke('credentials', 'set', [credentials], timeoutMs === undefined ? {} : { timeoutMs })
  }

  #download(key: string, target: string, args: unknown[], work: DownloadWork): void {
    const { agent, signal } = work
    const files = new Map<string, Downloads>()
    const controller = new AbortController()
    let shared = false
    let status = 'queued'
    const share = () => {
      shared = true
      for (const [id, queue] of files) callUnderWay.exit(() => queue.share(id))
    }
    const stop = () => {
      // A page may have asked for a file of this install, without asking for the whole library item.
      if (!shared && [...files].every(([id, queue]) => queue.solelyFor(id, agent))) controller.abort(signal.reason)
    }
    const tracking: DownloadWork = {
      ...work,
      signal: controller.signal,
      file(queue, id) {
        if (files.has(id)) return
        files.set(id, queue)
        if (shared) callUnderWay.exit(() => queue.share(id))
        work.file(queue, id)
        // A library may return to 'available' between a download and its installation. Only the queue knows cancellation.
        void queue.finished(id).catch((error: unknown) => controller.abort(error))
      },
    }
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    const done = workUnderWay
      .run(tracking, () =>
        this.invoke(target, 'downloadAndWait', args, {
          signal: controller.signal,
          progress: (_, value) => {
            if (typeof value === 'string') status = value
          },
        }),
      )
      .finally(() => {
        signal.removeEventListener('abort', stop)
        this.#library.delete(key)
      })
    this.#library.set(key, { agent, done, status: () => status, share })
  }

  /** Calls `method` of a target the plugin registered, such as `check` of `backend:moss`, and settles with its result. */
  invoke(
    target: string,
    method: string,
    args: unknown[],
    { signal, progress, timeoutMs = INVOKE_TIMEOUT_MS, spend, aside, account, cloud }: InvokeOptions = {},
  ): Promise<unknown> {
    const work = workUnderWay.getStore()
    const library = target.startsWith('library:')
    const admin = library ? libraryAdmin.getStore() : undefined
    account ??= admin
    const item = library ? args[0] : (args[0] as { model?: unknown } | undefined)?.model
    const download = library && (method === 'download' || method === 'downloadAndWait')
    const model =
      typeof item === 'string' && (download || (target.startsWith('backend:') && (method === 'generate' || method === 'resume')))
        ? { backend: target.slice(target.indexOf(':') + 1), item, download, admin: admin !== undefined }
        : undefined
    let starting: string | undefined
    if (library && method === 'cancel') {
      for (const call of this.#pending.values())
        if (!call.over.aborted && call.model?.item === item && target === `library:${call.model?.backend}`) call.cancelDownload?.()
    }
    if (download && method === 'download' && model) {
      const key = JSON.stringify([target, item, account, model.admin])
      const existing = this.#library.get(key)
      if (existing && existing.agent !== work?.agent) existing.share()
      if (work?.follow) {
        if (!existing) this.#download(key, target, args, work)
        const job = this.#library.get(key)!
        work.follow(job.done, job.status)
        return Promise.resolve()
      }
      if (existing) return Promise.resolve()
      if (!signal) {
        const underway = this.#starting.get(key)
        if (underway) return underway
        starting = key
      }
    }
    const call = nextCall++
    const engine = this.#plugin.backends.find((b) => target === `backend:${b.id}`)?.name
    const result = new Promise<unknown>((resolve, reject) => {
      // A job at a platform is still sent to the plugin when it was called off before that, for the plugin to cancel.
      if (signal?.aborted && !cloud) {
        reject(signal.reason as Error)
        return
      }
      // A call sent nowhere would never be answered, nor rejected by the next crash or stop; nor would one sent to a
      // process being stopped.
      if (this.#quitting || !this.#child?.connected) {
        reject(this.#comingUp() ?? new PluginGone(this.#status.state === 'struck' ? STRUCK_REASON : '插件没有在运行'))
        return
      }
      // Ends what the plugin asks while answering, such as a question about a spend, once nobody waits for the answer.
      const over = new AbortController()
      let cancellation: ReturnType<typeof setTimeout> | undefined
      const abort = () => {
        const why: unknown = signal?.reason
        const pending = this.#pending.get(call)
        const grace = why instanceof Unwatched && why.now ? 0 : CLOUD_GRACE_MS
        if (cloud) cancellation = setTimeout(() => pending?.reject(why as Error), grace)
        else if (pending) {
          const limit = Date.now() + ENGINE_LIMIT_MS
          const heard = () => {
            clearTimeout(cancellation)
            if (pending.silent) return
            const silent = () => {
              pending.silent = true
              this.#events.silent(why)
            }
            cancellation = setTimeout(silent, Math.min(ENGINE_GRACE_MS, limit - Date.now()))
          }
          pending.calledOff = { why, heard }
          heard()
        }
        over.abort()
        this.#send({ type: 'cancel', call, ...(cloud && jobRunsOn(why) ? { unwatched: true } : {}) })
      }
      signal?.addEventListener('abort', abort, { once: true })
      const late =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              abort()
              const seconds = timeoutMs / 1000
              this.#events.log(this.#plugin.id, 'error', `${target} ${method} did not answer within ${seconds} s, so it was cancelled`)
              this.#pending.get(call)?.reject(new KernelError('unavailable', `插件「${this.#name}」没有在 ${seconds} 秒内回应`))
              this.#ask()
            }, timeoutMs)
      const done =
        <T>(settle: (v: T) => void, stands: (v: T) => boolean) =>
        (v: T) => {
          clearTimeout(cancellation)
          clearTimeout(late)
          signal?.removeEventListener('abort', abort)
          over.abort()
          this.#pending.delete(call)
          // A cancelled call ends as cancelled, whatever else the plugin said on its way out.
          if (signal?.aborted && !stands(v)) reject(signal.reason as Error)
          else settle(v)
        }
      this.#pending.set(call, {
        // What a platform made was paid for, so it counts even when it comes after the cancel, or cannot be had.
        resolve: done(resolve, () => cloud === true),
        reject: done(reject, (error) => cloud === true && !jobRunsOn(signal?.reason) && paidFor(error)),
        ...(progress ? { progress } : {}),
        ...(model ? { model } : {}),
        ...(download && {
          started: () => clearTimeout(late),
          cancelDownload: () => {
            if (starting) this.#starting.delete(starting)
            abort()
          },
        }),
        ...(spend ? { spend } : {}),
        ...(aside ? { aside } : {}),
        ...(account === undefined ? {} : { account }),
        over: over.signal,
        ...(callUnderWay.getStore() || workUnderWay.getStore() || runCompute.getStore() ? { within: AsyncLocalStorage.snapshot() } : {}),
        ...(engine === undefined ? {} : { engine }),
        ...(cloud ? { cloud } : {}),
      })
      this.#send({ type: 'invoke', call, target, method, args })
      if (signal?.aborted) abort()
    })
    if (!starting) return result
    const key = starting
    const done = result.finally(() => {
      if (this.#starting.get(key) === done) this.#starting.delete(key)
    })
    this.#starting.set(key, done)
    return done
  }

  /**
   * Asks the process whether it is alive. One caught in a loop hears nothing, and whatever it is asked would wait in vain
   * from then on: it is ended, and starts again as after a crash.
   */
  #ask(): void {
    const child = this.#child
    if (this.#unheard || !child?.connected) return
    this.#unheard = setTimeout(() => {
      const { id } = this.#plugin
      this.#events.log(
        'kernel',
        'error',
        `plugin ${id} did not say within ${ALIVE_WITHIN_MS / 1000} s that it is alive, so its process is ended`,
      )
      this.#drop(
        (name, cloud) =>
          new PluginGone(cloud ? `「${name}」停止响应，正在重新启动。${MAYBE_SENT}` : `插件「${this.#name}」停止响应，正在重启`),
        'restarts',
      )
      child.kill('SIGKILL')
    }, ALIVE_WITHIN_MS)
    this.#send({ type: 'ask' })
  }

  /**
   * Sends nothing to a process asked to exit: it may close its channel before the kernel hears it did, and a write then
   * fails with EPIPE. One that replaces it starts with the shared state as it is by then.
   */
  #send(message: KernelMessage): void {
    if (this.#child?.connected && this.#halting?.child !== this.#child) this.#child.send(message)
  }

  #start(): void {
    this.#restart = undefined
    const logged = (error: unknown) => this.#events.log('kernel', 'error', `plugin ${this.#plugin.id} process error: ${messageOf(error)}`)
    // Structured clone rather than JSON, so a message arrives as it was sent, undefined fields and all.
    const before = oomKills()
    let child: ChildProcess
    try {
      // It outlives the tool call that may have started it, and what it does later is none of that.
      child = runCompute.exit(() =>
        workUnderWay.exit(() => callUnderWay.exit(() => fork(HOST_ENTRY, [], { serialization: 'advanced', env: pluginEnvironment() }))),
      )
    } catch (error) {
      // As for want of memory. Not at once: whoever makes this host does not listen yet.
      return queueMicrotask(() => {
        logged(error)
        this.#unbegun(error)
      })
    }
    this.#child = child
    child.on('message', (message: HostMessage) => this.#receive(child, message))
    child.on('error', (error) => {
      logged(error)
      // Without a pid it never began, and no exit follows, only what comes of messaging it; with one, it could not be
      // messaged or killed, and its exit follows.
      if (child.pid === undefined && this.#child === child) this.#unbegun(error)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(this.#unheard)
      this.#unheard = undefined
      this.#events.exited(this.#plugin.id)
      // Not one the kernel ended itself (`#ask`).
      this.#exited(code ?? signal ?? 'unknown', child.killed ? undefined : shortOfMemory(signal, before))
    })
    this.#send({ type: 'init', plugin: this.#plugin, shared: this.#events.shared() })
  }

  #receive(from: ChildProcess, message: HostMessage): void {
    // A process being stopped still runs its deactivate, and its backends are already gone; what it reports now would
    // bring them back, or queue work, for a plugin that is off. Only its log lines still count.
    if ((this.#quitting || from !== this.#child) && message.type !== 'log') return
    const { id } = this.#plugin
    switch (message.type) {
      case 'status':
        if (message.state === 'activating') this.#setStatus({ state: 'starting' })
        else if (message.state === 'activated') {
          this.#events.log('kernel', 'info', `activated plugin ${id}`)
          // A backend not registered by now may never report; saying so ends the wait for it, and registering it later
          // reports over this. Only the plugin's own count, as its process says what it likes.
          const unregistered: unknown = message.unregistered
          const silent = Array.isArray(unregistered) ? this.#plugin.backends.filter((b) => unregistered.includes(b.id)) : []
          for (const backend of silent) this.#events.catalog(backend.id, nothing('插件没有提供这个引擎'))
          this.#setStatus({ state: 'active' })
        } else {
          const { reason, detail } = message
          this.#events.log('kernel', 'error', `plugin ${id} failed to activate: ${detail ?? reason}`)
          // Its backends will not start; saying so ends the wait for them.
          for (const backend of this.#plugin.backends) this.#events.catalog(backend.id, nothing(FAILED_REASON))
          this.#setStatus({ state: 'failed', reason, ...(detail === undefined ? {} : { detail }) })
        }
        break
      case 'log':
        this.#events.log(id, message.level, message.message)
        break
      case 'alive':
        clearTimeout(this.#unheard)
        this.#unheard = undefined
        break
      case 'progress':
        this.#reported(from, message)
        break
      case 'api':
        this.#api(from, message)
        break
      case 'emit':
        this.#events.emit(id, message.topic, message.payload)
        break
      case 'result': {
        const pending = this.#pending.get(message.call)
        if (message.ok) pending?.resolve(message.value)
        else if (pending?.model && message.code === 'refused') pending.reject(new KernelError('refused', message.error))
        // One still activating has not registered all it will.
        else pending?.reject(message.missing ? (this.#comingUp() ?? new NoTarget(message.error)) : this.#failure(message, pending.engine))
        break
      }
    }
  }

  /** Hands on what a call reports, and once whoever made the call has dealt with it, lets a plugin that waits on that go on. */
  #reported(from: ChildProcess, { call, kind, value, request }: Extract<HostMessage, { type: 'progress' }>): void {
    const pending = this.#pending.get(call)
    pending?.started?.()
    if (pending?.calledOff) {
      pending.calledOff.heard()
      this.#events.heard(pending.calledOff.why)
    }
    if (request === undefined) {
      pending?.progress?.(kind, value)
      return
    }
    const answer = (reply: KernelMessage) => from.connected && from.send(reply)
    void (async () => {
      // A job is only told of: nothing leaves after it that must not, and a plugin need not wait to hear that nobody does.
      if (!pending && kind !== 'submitted') throw new Error('这次调用已经结束')
      await pending?.progress?.(kind, value)
    })().then(
      () => answer({ type: 'reply', request, ok: true }),
      (error: unknown) => answer({ type: 'reply', request, ok: false, error: worded(error).message }),
    )
  }

  /**
   * The error a failed call of the plugin's ends in. What `engine`, the backend called, said goes to the log too, as a
   * page may show it, unless its process `noted` it: there the plugin's sentence stands for it.
   */
  #failure(
    { error, code, fixes, said, noted, cost, empty }: Extract<HostMessage, { type: 'result'; ok: false }>,
    engine: string | undefined,
  ): Error {
    const { id } = this.#plugin
    const words = saidBy(said)
    const outcome = OUTCOME.parse({ cost, empty })
    if (typeof code !== 'string' && words === undefined && !outcome.empty) return new Error(error)
    const shown = words === undefined ? undefined : shownSaid(words, this.#events.ownFolders())
    if (shown !== undefined && engine !== undefined && !noted) this.#events.log(id, 'warn', `「${engine}」的原文：${shown}`)
    return new PluginError(error, id, typeof code === 'string' ? code : 'engine_error', fixes, shown, outcome)
  }

  /**
   * Hands a call of the plugin's to the facade, and answers the process it came from, unless that is gone by then: a
   * restarted process numbers its requests anew, so the answer would settle another request. A failed notification has
   * nobody else to tell, so it is logged under the plugin as an error. A request's caller hears the failure and knows
   * whether it is one: a plugin asking whether its environment is ready is told no while it is not installed, and
   * nothing has gone wrong. So that is only the kernel's own note, which the files keep and pages leave out. The call
   * it was made in counts only while the kernel still waits for that call's answer.
   */
  #api(from: ChildProcess, { request, call, method, args }: Extract<HostMessage, { type: 'api' }>): void {
    const answer = (reply: KernelMessage) => from.connected && from.send(reply)
    const pending = call === undefined ? undefined : this.#pending.get(call)
    const during = pending && {
      signal: pending.over,
      ...(pending.model ? { model: pending.model } : {}),
      ...(pending.spend ? { payer: pending.spend } : {}),
      ...(pending.aside ? { aside: pending.aside } : {}),
      ...(pending.account === undefined ? {} : { account: pending.account }),
    }
    const invoke = () => this.#events.api(this.#plugin.id, method, args, pending ? call : undefined, during)
    const installs =
      method === 'downloads.enqueue' ||
      method === 'python.install' ||
      method === 'components.need' ||
      method === 'models.confirm' ||
      method === 'models.setup'
    if (installs) pending?.started?.()
    const response = (installs || method === 'document.execute') && pending?.within ? pending.within(invoke) : invoke()
    response.then(
      (value) => request !== undefined && answer({ type: 'reply', request, ok: true, value }),
      (error: unknown) => {
        if (request === undefined) return this.#events.log(this.#plugin.id, 'error', `${method} failed: ${messageOf(error)}`)
        this.#events.log('kernel', 'info', `${this.#plugin.id}: ${method} failed: ${messageOf(error)}`)
        // These are for the plugin, which acts on them, and in words already.
        const coded = error instanceof PluginApiError || error instanceof StartError
        const { message, detail: said } = coded ? { message: error.message, detail: detailOf(error) } : worded(error)
        answer({
          type: 'reply',
          request,
          ok: false,
          error: message,
          ...(coded ? { code: error.code } : {}),
          ...(said === undefined ? {} : { said }),
        })
      },
    )
  }

  /** The system could not begin the process, for `error`: the plugin did not start, and stays so until it is turned on again. */
  #unbegun(error: unknown): void {
    if (this.#quitting) return
    this.#child = undefined
    const { message: reason, ...rest } = worded(because('无法启动插件进程', error))
    this.#drop(() => new PluginGone(reason), nothing(FAILED_REASON))
    this.#setStatus({ state: 'failed', reason, ...rest })
  }

  #setStatus(status: PluginStatus): void {
    this.#status = status
    if (status.state !== 'starting') for (const done of [...this.#settled]) done(status)
    this.#events.status()
  }

  /** What a call the plugin cannot take yet is told while its process starts, or waits to start again after a crash. */
  #comingUp(): Starting | undefined {
    const { state } = this.#status
    if (this.#quitting || (state !== 'starting' && state !== 'crashed')) return undefined
    return new Starting(`正在启动「${this.#name}」`)
  }

  /**
   * Rejects the calls under way, each with what `why` makes of the engine it was made to, or of the plugin, and takes the
   * plugin's backends away: for good, or until it has started again if it `restarts`, or leaves them not ready with the
   * reason a `catalog` of nothing gives.
   */
  #drop(why: (name: string, cloud: boolean) => PluginGone, then: 'restarts' | BackendCatalog | null = null): void {
    for (const pending of this.#pending.values()) pending.reject(why(pending.engine ?? this.#name, !!pending.cloud))
    this.#pending.clear()
    this.#starting.clear()
    this.#library.clear()
    for (const { id } of this.#plugin.backends) {
      if (then === 'restarts') this.#events.restarting(id)
      else this.#events.catalog(id, then)
      this.#events.library(id, null)
    }
  }

  /** The process exited with `code`, or by the signal of that name; `starved` as `shortOfMemory` has it. */
  #exited(code: number | string, starved: ReturnType<typeof shortOfMemory>): void {
    if (this.#quitting) return
    const now = Date.now()
    this.#crashes = [...this.#crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
    const { id } = this.#plugin
    if (this.#crashes.length >= STRIKE_CRASHES) {
      // In the words of its row on the plugins page, rather than as gone, which reads as still starting.
      this.#drop(
        (name, cloud) => new PluginGone(cloud ? `「${name}」多次意外退出，已停止运行。${MAYBE_SENT}` : STRUCK_REASON),
        nothing(STRUCK_REASON),
      )
      this.#events.log('kernel', 'error', `plugin ${id} exited with code ${code}; ${STRIKE_CRASHES} crashes in 10 min, so it stays off`)
      this.#setStatus({ state: 'struck' })
      return
    }
    // What a run says stays with its picture, so it has to hold once the plugin is back.
    this.#drop((name, cloud) => {
      if (cloud) return new PluginGone(`「${name}」意外退出，正在重新启动。${MAYBE_SENT}`)
      // The computer's memory, not the GPU's, which `out_of_memory` would offer to free.
      if (starved === 'likely')
        return new PluginGone(`「${name}」意外退出，可能是内存不足，会自动重新启动，请关闭占用内存的程序后重试`, 'exited')
      if (starved) return new PluginGone(`「${name}」被系统或其他程序结束，内存不足时也会这样，会自动重新启动，可以再试一次`)
      return new PluginGone(`「${name}」意外退出，会自动重新启动，可以再试一次`)
    }, 'restarts')
    const restartIn = Math.min(BACKOFF_MS * 2 ** (this.#crashes.length - 1), MAX_BACKOFF_MS)
    this.#events.log('kernel', 'warn', `plugin ${id} exited with code ${code}; restarting in ${restartIn / 1000} s`)
    this.#setStatus({ state: 'crashed', restartIn })
    this.#restart = setTimeout(() => this.#start(), restartIn)
  }
}
