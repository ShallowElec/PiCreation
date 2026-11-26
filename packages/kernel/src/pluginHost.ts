import { fork, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, Credentials, LibraryState, LogLevel } from '@picreation/plugin-api'
import { nothing } from './backend'
import type { HostedPlugin, HostMessage, KernelMessage, ProgressKind, SharedState, TopicEvent } from './plugin-host/protocol'
import { PluginApiError } from './pluginApi'

/** This many crashes within CRASH_WINDOW_MS leave a plugin struck, so a broken plugin cannot restart forever. */
const STRIKE_CRASHES = 3
const CRASH_WINDOW_MS = 10 * 60_000
/** The wait before restarting after a crash, doubled for each earlier crash in the window. */
const BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
/** A stopping plugin's `deactivate` gets 5 s in its process; this leaves as long again for the process to exit. */
const STOP_GRACE_MS = 10_000
/**
 * What a plugin's process gets of the kernel's environment, by name, and passes on to the engines it runs: what Node,
 * Python and their tools need to find programs, folders, the locale, the proxy, the GPUs to use, shared libraries and
 * extra TLS roots; a plugin gets others only by declaring them under `capabilities.env`. Windows names are case-insensitive,
 * hence the upper case.
 */
const PASSED = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'LD_LIBRARY_PATH',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
])
/** Besides the locale and XDG folders: GPU selection for CUDA and ROCm, e.g. the GFX version consumer AMD GPUs need. */
const PASSED_PREFIXES = ['LC_', 'XDG_', 'CUDA_', 'HIP_', 'ROCR_', 'HSA_']
/** Never passed, whatever a manifest declares: the token is the kernel's, and lets whoever holds it act as the user. */
const WITHHELD = new Set(['PICREATION_TOKEN'])
/**
 * The process's entry beside this module: the built `plugin-host/index.js` in the bundle, the TypeScript source when
 * the kernel runs from source in tests, which Node runs by stripping its types.
 */
const HOST_ENTRY = fileURLToPath(new URL(`./plugin-host/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

/** The kernel's environment as a plugin's process gets it: the usual variables and those its manifest declares. */
function environment(declared: readonly string[]): NodeJS.ProcessEnv {
  const own = new Set(declared.map((name) => name.toUpperCase()))
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      const upper = name.toUpperCase()
      if (WITHHELD.has(upper)) return false
      return PASSED.has(upper) || own.has(upper) || PASSED_PREFIXES.some((prefix) => upper.startsWith(prefix))
    }),
  )
}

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
  /** The plugin calls the kernel's facade (pluginApi.ts). */
  api(plugin: string, method: string, args: unknown[]): Promise<unknown>
  /** The plugin emitted an event for its pages, as its process sent it: unchecked. */
  emit(plugin: string, topic: unknown, payload: unknown): void
}

/** An `invoke` of a target the plugin did not register, such as a command it declares but has no handler for. */
export class NoTarget extends Error {
  override name = 'NoTarget'
}

/** How a caller of `invoke` hears of the call while it runs, and calls it off. */
export interface InvokeOptions {
  signal?: AbortSignal
  progress?(kind: ProgressKind, value: unknown): void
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
  readonly #events: HostEvents
  readonly #pending = new Map<number, Pending>()
  /** When the process crashed, within the last CRASH_WINDOW_MS. */
  #crashes: number[] = []
  #status: PluginStatus = { state: 'starting' }
  #child: ChildProcess | undefined
  #restart: NodeJS.Timeout | undefined
  #quitting = false
  #nextCall = 1

  constructor(plugin: HostedPlugin, events: HostEvents) {
    this.#plugin = plugin
    this.#events = events
    this.#start()
  }

  status(): PluginStatus {
    return this.#status
  }

  /**
   * Stops the plugin for good: its `deactivate` runs, then its process exits, or is killed after STOP_GRACE_MS. What
   * it was doing is called off at once. Resolves once the process has exited, so nothing it was writing in the
   * plugin's data folder is still being written when the caller goes on, e.g. to delete that folder.
   */
  stop(): Promise<void> {
    this.#quitting = true
    clearTimeout(this.#restart)
    this.#drop(new Error('插件已停止'))
    const child = this.#child
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    if (child.connected) child.send({ type: 'deactivate' } satisfies KernelMessage)
    else child.kill()
    // A process that does not exit, such as one stuck in a synchronous loop, cannot run its deactivate either.
    const kill = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
    return gone.finally(() => clearTimeout(kill))
  }

  /** Tells the plugin the shared state changed; a restarted process starts with it as it is then. */
  event<T extends keyof SharedState>(topic: T, payload: SharedState[T]): void {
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
  invoke(target: string, method: string, args: unknown[], { signal, progress }: InvokeOptions = {}): Promise<unknown> {
    const call = this.#nextCall++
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
      const done =
        <T>(settle: (v: T) => void) =>
        (v: T) => {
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
    // Structured clone rather than JSON, so a message arrives as it was sent, undefined fields and all.
    const child = fork(HOST_ENTRY, [], { serialization: 'advanced', env: environment(this.#plugin.env) })
    this.#child = child
    child.on('message', (message: HostMessage) => this.#receive(child, message))
    // The process could not be started or messaged; 'exit' follows when it is gone, so only log it here.
    child.on('error', (error) => this.#events.log('kernel', 'error', `plugin ${this.#plugin.id} process error: ${error.message}`))
    child.on('exit', (code, signal) => this.#exited(code ?? signal ?? 'unknown'))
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
   * the plugin as well, since a notification has nobody else to tell.
   */
  #api(from: ChildProcess, { request, method, args }: Extract<HostMessage, { type: 'api' }>): void {
    const answer = (reply: KernelMessage) => from.connected && from.send(reply)
    this.#events.api(this.#plugin.id, method, args).then(
      (value) => request !== undefined && answer({ type: 'reply', request, ok: true, value }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.#events.log(this.#plugin.id, 'error', `${method} failed: ${message}`)
        if (request === undefined) return
        answer({ type: 'reply', request, ok: false, error: message, ...(error instanceof PluginApiError ? { code: error.code } : {}) })
      },
    )
  }

  #setStatus(status: PluginStatus): void {
    this.#status = status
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
