import { fork, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, Credentials, LibraryState, LogLevel } from '@picreation/plugin-api'
import { nothing } from './backend'
import type { HostedPlugin, HostMessage, KernelMessage, ProgressKind, SharedState, TopicEvent, Topics } from './plugin-host/protocol'
import { PluginApiError } from './pluginApi'
import type { PluginPermissions } from './pluginPermissions'
import { pluginEnvironment } from './processes'
import { KernelError } from './shared/rpc'

/** This many crashes within CRASH_WINDOW_MS leave a plugin struck, so a broken plugin cannot restart forever. */
const STRIKE_CRASHES = 3
const CRASH_WINDOW_MS = 10 * 60_000
/** The wait before restarting after a crash, doubled for each earlier crash in the window. */
const BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
/** A stopping plugin's `deactivate` gets 5 s in its process; this leaves as long again for the process to exit. */
const STOP_GRACE_MS = 10_000
/** How long a call may go unanswered when its caller does not say, so a plugin that hangs cannot stall what waits on it. */
export const INVOKE_TIMEOUT_MS = 60_000
/**
 * The process's entry beside this module: the built `plugin-host/index.js` in the bundle, the TypeScript source when
 * the kernel runs from source in tests, which Node runs by stripping its types.
 */
const HOST_ENTRY = fileURLToPath(new URL(`./plugin-host/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))
/**
 * What a process under the permission model preloads, beside the entry, to report what it is denied, or in audit mode
 * would be; a file URL, as `--import` reads a Windows drive letter as a scheme.
 */
const AUDIT = new URL(`./plugin-host/audit${extname(fileURLToPath(import.meta.url))}`, import.meta.url).href

/**
 * The folders of the packages `names` as a module at `from` loads them, and of what they need in turn, each both where
 * Node looks it up and where it really is: Node checks the path a module is read by, and pnpm links one to the other.
 */
function packageFolders(from: string, names: readonly string[], found = new Set<string>()): Set<string> {
  const { paths } = createRequire(from).resolve
  for (const name of names) {
    const dir = paths(name)
      ?.map((parent) => join(parent, name))
      .find((path) => existsSync(join(path, 'package.json')))
    // An optional dependency for another platform is not installed, and one the package needs fails it as it loads.
    if (!dir) continue
    const real = realpathSync(dir)
    const seen = found.has(real)
    found.add(dir).add(real)
    if (seen) continue
    const { dependencies = {}, optionalDependencies = {} } = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    packageFolders(join(real, 'package.json'), Object.keys({ ...dependencies, ...optionalDependencies }), found)
  }
  return found
}

/** The packages the plugin host loads that the bundle leaves out: sharp, with its native code. */
const HOST_PACKAGES = [...packageFolders(fileURLToPath(import.meta.url), ['sharp'])]
/**
 * What the plugin host reads whatever the plugin, so that what is audited is the plugin's own: the kernel's code, which
 * the bundle keeps beside the CLI and so beside this module, the packages it loads, and the Node binary, which sharp
 * reads on Linux to tell glibc from musl. Run from source, as only the kernel's tests run it, the host loads the
 * workspace's packages from the repository too, which the bundle takes in.
 */
export const HOST_READS: readonly string[] = [
  dirname(fileURLToPath(import.meta.url)),
  ...HOST_PACKAGES,
  ...(extname(fileURLToPath(import.meta.url)) === '.ts' ? [fileURLToPath(new URL('../../..', import.meta.url))] : []),
  ...(process.platform === 'linux' ? ['/proc/self/exe'] : []),
]
/** What Node denies, by its name for it, as the user reads it. */
const ACCESS: Record<string, string> = {
  ChildProcess: '启动程序',
  FileSystemRead: '读取',
  FileSystemWrite: '写入',
  Net: '联网',
  WorkerThreads: '启动工作线程',
}
/**
 * Numbers every host's calls, rather than each its own: a call names the turn its edits are undone in, and a plugin
 * turned off and on again must not join a turn it began before.
 */
let nextCall = 1

export interface HostEvents {
  /**
   * What the kernel says of the plugin's backends itself: not ready when the plugin failed to activate, `null` when
   * they are gone because its process stopped. The plugin's own reports come through `api`.
   */
  catalog(backend: string, catalog: BackendCatalog | null): void
  /** `null` when a backend's library is gone because its plugin's process stopped. */
  library(backend: string, state: LibraryState | null): void
  /** The plugin started, failed, crashed or was struck; see `status`. */
  status(): void
  /** A line for the app's log: from the plugin, under its id, or about its process, under `kernel`. */
  log(source: string, level: LogLevel, message: string): void
  /** What a process starts with: the model library, the download queue and the proxy, as they are now. */
  shared(): SharedState
  /** The plugin calls the kernel's facade (pluginApi.ts), while answering the kernel's `invoke` `call` if one is given. */
  api(plugin: string, method: string, args: unknown[], call?: number): Promise<unknown>
  /** The plugin emitted an event for its pages, as its process sent it: unchecked. */
  emit(plugin: string, topic: unknown, payload: unknown): void
  /** The plugin's process exited, stopped or crashed; the programs run for it end with it. */
  exited(plugin: string): void
}

/** An `invoke` of a target the plugin did not register, such as a command it declares but has no handler for. */
export class NoTarget extends Error {
  override name = 'NoTarget'
}

/** How a caller of `invoke` hears of the call while it runs, and calls it off. */
export interface InvokeOptions {
  signal?: AbortSignal
  progress?(kind: ProgressKind, value: unknown): void
  /** How long the plugin has to answer before the call is cancelled and rejected: 60 s when left out, never when null. */
  timeoutMs?: number | null
}

/**
 * How a plugin's process runs under Node's permission model, with the flags `permissionFlags` derives for it, asked
 * anew at each start, so a process restarted after a crash is allowed the folders the library has found by then.
 */
export interface ProcessPermissions {
  mode: PluginPermissions
  flags: () => readonly string[]
}

/** Where a plugin given to its host stands. */
export type PluginStatus =
  | { state: 'starting' }
  | { state: 'active' }
  | { state: 'failed'; reason: string }
  /** Its process exited unexpectedly; it starts again in `restartIn` ms. */
  | { state: 'crashed'; restartIn: number }
  /** Left off after crashing too often, until the user turns it on again. */
  | { state: 'struck' }

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  progress?: InvokeOptions['progress']
}

/**
 * One plugin's process: starts it, activates the plugin in it, restarts it after a crash, carries the kernel's calls to
 * the targets the plugin registers, and hands the plugin's calls to the kernel's facade. A process of its own keeps a
 * plugin's crash, or an endless loop, away from the others; it is not a security boundary, since the process has the
 * user's rights.
 */
export class PluginHost {
  readonly #plugin: HostedPlugin
  /** The plugin's name, for what the user is told. */
  readonly #name: string
  readonly #events: HostEvents
  readonly #pending = new Map<number, Pending>()
  /** When the process crashed, within the last CRASH_WINDOW_MS. */
  #crashes: number[] = []
  #status: PluginStatus = { state: 'starting' }
  /** Who waits in `settled`. */
  readonly #settled = new Set<(status: PluginStatus) => void>()
  #child: ChildProcess | undefined
  #restart: NodeJS.Timeout | undefined
  #quitting = false
  readonly #permissions: ProcessPermissions
  /** The flags the running process was started with. */
  #flags: readonly string[] = []
  /** The running process is being replaced by one with the flags derived now; see #denied. */
  #renewing = false

  constructor(plugin: HostedPlugin, name: string, events: HostEvents, permissions: ProcessPermissions = { mode: 'off', flags: () => [] }) {
    this.#plugin = plugin
    this.#name = name
    this.#events = events
    this.#permissions = permissions
    this.#start()
  }

  status(): PluginStatus {
    return this.#status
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
   * are rejected with `reason`.
   */
  stop(reason = '插件已停止'): Promise<void> {
    this.#quitting = true
    clearTimeout(this.#restart)
    for (const done of [...this.#settled]) done(this.#status)
    this.#drop(new Error(reason))
    const child = this.#child
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    if (child.connected) child.send({ type: 'deactivate' } satisfies KernelMessage)
    else child.kill()
    // A process that does not exit, such as one stuck in a synchronous loop, cannot run its deactivate either.
    const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
    return gone.finally(() => clearTimeout(kill))
  }

  /**
   * Tells the plugin the shared state changed, which a restarted process starts with as it is then, or what one of its
   * programs did, which only the process that started it hears.
   */
  event<T extends Exclude<keyof Topics, 'settings' | 'credentials'>>(topic: T, payload: Topics[T]): void {
    this.#send({ type: 'event', topic, payload } as TopicEvent)
  }

  /** Tells the plugin its settings changed; a restarted process starts with them. */
  settings(settings: Record<string, unknown>): void {
    this.#plugin.settings = settings
    this.#send({ type: 'event', topic: 'settings', payload: settings })
  }

  /** Tells the plugin its credentials changed; a restarted process starts with them. */
  credentials(credentials: Credentials): void {
    this.#plugin.credentials = credentials
    this.#send({ type: 'event', topic: 'credentials', payload: credentials })
  }

  /** Calls `method` of a target the plugin registered, such as `check` of `backend:moss`, and settles with its result. */
  invoke(
    target: string,
    method: string,
    args: unknown[],
    { signal, progress, timeoutMs = INVOKE_TIMEOUT_MS }: InvokeOptions = {},
  ): Promise<unknown> {
    const call = nextCall++
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason as Error)
        return
      }
      // A call sent nowhere would never be answered, nor rejected by the next crash or stop.
      if (!this.#child?.connected) {
        reject(new Error('插件没有在运行'))
        return
      }
      const abort = () => this.#send({ type: 'cancel', call })
      signal?.addEventListener('abort', abort, { once: true })
      const late =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              abort()
              const seconds = timeoutMs / 1000
              this.#events.log(this.#plugin.id, 'error', `${target} ${method} did not answer within ${seconds} s, so it was cancelled`)
              this.#pending.get(call)?.reject(new KernelError('unavailable', `插件「${this.#name}」没有在 ${seconds} 秒内回应`))
            }, timeoutMs)
      const done =
        <T>(settle: (v: T) => void) =>
        (v: T) => {
          clearTimeout(late)
          signal?.removeEventListener('abort', abort)
          this.#pending.delete(call)
          // A cancelled call ends as cancelled, whatever the plugin said on its way out.
          if (signal?.aborted) reject(signal.reason as Error)
          else settle(v)
        }
      this.#pending.set(call, { resolve: done(resolve), reject: done(reject), ...(progress ? { progress } : {}) })
      this.#send({ type: 'invoke', call, target, method, args })
    })
  }

  #send(message: KernelMessage): void {
    if (this.#child?.connected) this.#child.send(message)
  }

  #start(): void {
    this.#restart = undefined
    const { mode, flags } = this.#permissions
    this.#flags = mode === 'off' ? [] : flags()
    const model = mode === 'off' ? [] : [mode === 'audit' ? '--permission-audit' : '--permission', '--import', AUDIT, ...this.#flags]
    // The kernel's own flags first, as a fork inherits them when given none, such as those a test runner adds.
    const execArgv = [...process.execArgv, ...model]
    // Structured clone rather than JSON, so a message arrives as it was sent, undefined fields and all.
    const child = fork(HOST_ENTRY, [], { serialization: 'advanced', env: pluginEnvironment(this.#plugin.env), execArgv })
    this.#child = child
    child.on('message', (message: HostMessage) => this.#receive(child, message))
    // The process could not be started or messaged; 'exit' follows when it is gone, so only log it here.
    child.on('error', (error) => this.#events.log('kernel', 'error', `plugin ${this.#plugin.id} process error: ${error.message}`))
    child.on('exit', (code, signal) => {
      this.#events.exited(this.#plugin.id)
      this.#exited(code ?? signal ?? 'unknown')
    })
    this.#send({ type: 'init', plugin: this.#plugin, shared: this.#events.shared() })
  }

  #receive(from: ChildProcess, message: HostMessage): void {
    // A process being stopped still runs its deactivate, and its backends are already gone; what it reports now would
    // bring them back, or queue work, for a plugin that is off; one being replaced speaks for a process about to go.
    // Only their log lines and what they touched still count.
    if ((this.#quitting || this.#renewing || from !== this.#child) && message.type !== 'log' && message.type !== 'audit') return
    const { id } = this.#plugin
    switch (message.type) {
      case 'status':
        if (message.state === 'activating') this.#setStatus({ state: 'starting' })
        else if (message.state === 'activated') {
          this.#events.log('kernel', 'info', `activated plugin ${id}`)
          this.#setStatus({ state: 'active' })
        } else {
          this.#events.log('kernel', 'error', `plugin ${id} failed to activate: ${message.reason}`)
          // Its backends will not start; saying so ends the wait for them.
          for (const backend of this.#plugin.backends) this.#events.catalog(backend, nothing('插件启动失败'))
          this.#setStatus({ state: 'failed', reason: message.reason })
        }
        break
      case 'log':
        this.#events.log(id, message.level, message.message)
        break
      case 'progress':
        this.#pending.get(message.call)?.progress?.(message.kind, message.value)
        break
      case 'api':
        this.#api(from, message)
        break
      case 'emit':
        this.#events.emit(id, message.topic, message.payload)
        break
      case 'audit':
        // The host loads sharp's addon to decode pictures for a plugin's edit steps; it is the host's need, not the plugin's.
        if (message.scope === 'addon' && HOST_PACKAGES.some((dir) => message.resource.startsWith(dir + sep))) break
        if (this.#permissions.mode === 'enforce') this.#denied(from, message)
        else this.#events.log('kernel', 'warn', `permission audit: ${id} ${message.permission} ${message.resource}`)
        break
      case 'result': {
        const pending = this.#pending.get(message.call)
        if (message.ok) pending?.resolve(message.value)
        else pending?.reject(message.missing ? new NoTarget(message.error) : new Error(message.error))
        break
      }
    }
  }

  /**
   * Hands a call of the plugin's to the facade, and answers the process it came from, unless that is gone by then: a
   * restarted process numbers its requests anew, so the answer would settle another request. A failure is logged under
   * the plugin as well, since a notification has nobody else to tell. The call it was made in counts only while the
   * kernel still waits for that call's answer.
   */
  #api(from: ChildProcess, { request, call, method, args }: Extract<HostMessage, { type: 'api' }>): void {
    const answer = (reply: KernelMessage) => from.connected && from.send(reply)
    const during = call !== undefined && this.#pending.has(call) ? call : undefined
    this.#events.api(this.#plugin.id, method, args, during).then(
      (value) => request !== undefined && answer({ type: 'reply', request, ok: true, value }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#events.log(this.#plugin.id, 'error', `${method} failed: ${message}`)
        if (request === undefined) return
        answer({ type: 'reply', request, ok: false, error: message, ...(error instanceof PluginApiError ? { code: error.code } : {}) })
      },
    )
  }

  /**
   * Takes what the process was denied in enforce mode. Its flags are derived as it starts, so when they would be other
   * ones now, such as after the user imported a model folder, the process starts again with them, which is no crash;
   * one denied what its plugin's flags still do not allow is stopped and failed, saying what it reached for.
   */
  #denied(from: ChildProcess, { permission, resource }: Extract<HostMessage, { type: 'audit' }>): void {
    const { id } = this.#plugin
    this.#events.log('kernel', 'error', `permission denied: ${id} ${permission} ${resource}`)
    if (this.#quitting || from !== this.#child || this.#renewing) return
    if (this.#permissions.flags().join('\0') !== this.#flags.join('\0')) {
      this.#events.log('kernel', 'info', `plugin ${id} starts again with the folders its flags allow now`)
      this.#renewing = true
      from.kill()
      return
    }
    const reason = `插件「${this.#name}」没有声明的访问：${ACCESS[permission] ?? permission} ${resource}`
    this.#setStatus({ state: 'failed', reason })
    void this.stop(reason)
  }

  #setStatus(status: PluginStatus): void {
    this.#status = status
    if (status.state !== 'starting') for (const done of [...this.#settled]) done(status)
    this.#events.status()
  }

  /** Rejects the calls under way with `error`, and takes the plugin's backends away. */
  #drop(error: Error): void {
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    for (const backend of this.#plugin.backends) {
      this.#events.catalog(backend, null)
      this.#events.library(backend, null)
    }
  }

  #exited(code: number | string): void {
    if (this.#quitting) return
    if (this.#renewing) {
      this.#renewing = false
      this.#drop(new Error('插件进程正在按新的权限重启'))
      this.#setStatus({ state: 'starting' })
      this.#start()
      return
    }
    const now = Date.now()
    this.#crashes = [...this.#crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
    const { id } = this.#plugin
    if (this.#crashes.length >= STRIKE_CRASHES) {
      this.#drop(new Error('插件进程多次崩溃，已停用'))
      this.#events.log('kernel', 'error', `plugin ${id} exited with code ${code}; ${STRIKE_CRASHES} crashes in 10 min, so it stays off`)
      this.#setStatus({ state: 'struck' })
      return
    }
    this.#drop(new Error('插件进程意外退出，正在重启'))
    const restartIn = Math.min(BACKOFF_MS * 2 ** (this.#crashes.length - 1), MAX_BACKOFF_MS)
    this.#events.log('kernel', 'warn', `plugin ${id} exited with code ${code}; restarting in ${restartIn / 1000} s`)
    this.#setStatus({ state: 'crashed', restartIn })
    this.#restart = setTimeout(() => this.#start(), restartIn)
  }
}
