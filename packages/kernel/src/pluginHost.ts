import { fork, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  BackendCatalog,
  CheckResult,
  ClassifierRule,
  ComponentId,
  Cost,
  Credentials,
  DownloadInfo,
  DownloadRequest,
  GenerateRequest,
  LibraryState,
  LogLevel,
  Made,
  ModelEntry,
  Progress,
} from '@picreation/plugin-api'
import { nothing, type Call } from './backend'
import type { HostedPlugin, HostMessage, KernelMessage } from './plugin-host/protocol'
import type { LibraryMethod } from './shared/api'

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
 * extra TLS roots, and nothing else, so the kernel's token never reaches a plugin. Windows names are case-insensitive,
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
/** The variables single plugins read besides those; a manifest has no field to declare them. */
const PASSED_TO: Record<string, string[]> = {
  'picreation.backend-moss': ['MOSS_SERVER'],
  'picreation.fake-backend': ['PICREATION_MOCK_STEP_MS'],
}
/**
 * The process's entry beside this module: the built `plugin-host/index.js` in the bundle, the TypeScript source when
 * the kernel runs from source in tests, which Node runs by stripping its types.
 */
const HOST_ENTRY = fileURLToPath(new URL(`./plugin-host/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

function environment(plugin: string): NodeJS.ProcessEnv {
  const own = new Set(PASSED_TO[plugin])
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => {
      const upper = name.toUpperCase()
      return PASSED.has(upper) || own.has(upper) || PASSED_PREFIXES.some((prefix) => upper.startsWith(prefix))
    }),
  )
}

export interface HostEvents {
  /** A backend registered or changed what it offers; `null` when it is gone because its plugin stopped. */
  catalog(backend: string, catalog: BackendCatalog | null): void
  /** A backend's library changed; `null` when it is gone because its plugin stopped. */
  library(backend: string, state: LibraryState | null): void
  /** The plugin started, failed, crashed or was struck; see `status`. */
  status(): void
  /** The plugin needs a runtime: its path, downloaded first when it is missing. */
  need(id: ComponentId): Promise<string>
  /** A line for the app's log: from the plugin, under its id, or about its process, under `kernel`. */
  log(source: string, level: LogLevel, message: string): void
  /** What a process starts with: the model library, the download queue and the proxy, as they are now. */
  shared(): { dir: string; models: ModelEntry[]; downloads: DownloadInfo[]; proxy: string }
  /** The plugin tells the model library of a file or folder. */
  register(plugin: string, entry: Extract<HostMessage, { type: 'register' }>['entry']): Promise<void>
  classify(plugin: string, rule: ClassifierRule): void
  /** The plugin queues a download; resolves with its id. */
  enqueue(plugin: string, id: string, wanted: DownloadRequest): Promise<string>
  cancelDownload(plugin: string, id: string): void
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
  progress?(progress: Progress): void
  submitted?: Call['submitted']
}

/**
 * One plugin's process: starts it, activates the plugin in it, restarts it after a crash, and carries calls to the
 * backends the plugin registers. A process of its own keeps a plugin's crash, or an endless loop, away from the
 * others; it is not a security boundary, since the process has the user's rights.
 */
export class PluginHost {
  readonly #plugin: HostedPlugin
  readonly #events: HostEvents
  readonly #pending = new Map<number, Pending>()
  readonly #backends = new Set<string>()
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

  /** Tells the plugin the model library changed. */
  models(dir: string, models: ModelEntry[]): void {
    this.#send({ type: 'models', dir, models })
  }

  /** Tells the plugin how the download queue stands. */
  downloads(downloads: DownloadInfo[]): void {
    this.#send({ type: 'downloads', downloads })
  }

  /** Tells the plugin which proxy to send requests through. */
  proxy(proxy: string): void {
    this.#send({ type: 'proxy', proxy })
  }

  /** Tells the plugin its settings changed; a restarted process starts with them. */
  settings(settings: Record<string, unknown>): void {
    this.#plugin.settings = settings
    this.#send({ type: 'settings', id: this.#plugin.id, settings })
  }

  /** Tells the plugin its credentials changed; a restarted process starts with them. */
  credentials(credentials: Credentials): void {
    this.#plugin.credentials = credentials
    this.#send({ type: 'credentials', id: this.#plugin.id, credentials })
  }

  check(backend: string, request: GenerateRequest, credentials: Credentials): Promise<CheckResult> {
    return this.#call({ type: 'call', call: 0, backend, method: 'check', request, credentials }) as Promise<CheckResult>
  }

  /** A `null` answer is a backend that does not tell. */
  balance(backend: string, credentials: Credentials): Promise<Cost | null> {
    return this.#call({ type: 'call', call: 0, backend, method: 'balance', credentials }) as Promise<Cost | null>
  }

  generate(backend: string, request: GenerateRequest, { credentials, signal, progress, submitted, state }: Call): Promise<Made> {
    const message = {
      type: 'call',
      call: 0,
      backend,
      method: 'generate',
      request,
      credentials,
      ...(state === undefined ? {} : { state }),
    } as const
    return this.#call(message, signal, progress, submitted) as Promise<Made>
  }

  async libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void> {
    await this.#call({ type: 'library-call', call: 0, backend, method, args })
  }

  /** Sends `message` under a new call number and settles with its result. */
  #call(
    message: Extract<KernelMessage, { type: 'call' | 'library-call' }>,
    signal?: AbortSignal,
    progress?: (p: Progress) => void,
    submitted?: Call['submitted'],
  ) {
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
          // A cancelled run ends as cancelled, whatever the backend said on its way out.
          if (signal?.aborted) reject(signal.reason as Error)
          else settle(v)
        }
      this.#pending.set(call, {
        resolve: done(resolve),
        reject: done(reject),
        ...(progress ? { progress } : {}),
        ...(submitted ? { submitted } : {}),
      })
      this.#send({ ...message, call })
    })
  }

  #send(message: KernelMessage): void {
    if (this.#child?.connected) this.#child.send(message)
  }

  #start(): void {
    this.#restart = undefined
    // Structured clone rather than JSON, so a message arrives as it was sent, undefined fields and all.
    const child = fork(HOST_ENTRY, [], { serialization: 'advanced', env: environment(this.#plugin.id) })
    this.#child = child
    child.on('message', (message: HostMessage) => this.#receive(child, message))
    // The process could not be started or messaged; 'exit' follows when it is gone, so only log it here.
    child.on('error', (error) => this.#events.log('kernel', 'error', `plugin ${this.#plugin.id} process error: ${error.message}`))
    child.on('exit', (code, signal) => this.#exited(code ?? signal ?? 'unknown'))
    const shared = this.#events.shared()
    this.#send({ type: 'proxy', proxy: shared.proxy })
    this.#send({ type: 'models', dir: shared.dir, models: shared.models })
    this.#send({ type: 'downloads', downloads: shared.downloads })
    this.#send({ type: 'activate', plugin: this.#plugin })
  }

  #receive(from: ChildProcess, message: HostMessage): void {
    // A process being stopped still runs its deactivate, and its backends are already gone; what it reports now would
    // bring them back, or queue work, for a plugin that is off. Only its log lines still count.
    if ((this.#quitting || from !== this.#child) && message.type !== 'log') return
    switch (message.type) {
      case 'activating':
        this.#setStatus({ state: 'starting' })
        break
      case 'log':
        this.#events.log(message.id, message.level, message.message)
        break
      case 'activated':
        this.#events.log('kernel', 'info', `activated plugin ${message.id}`)
        this.#setStatus({ state: 'active' })
        break
      case 'failed':
        this.#events.log('kernel', 'error', `plugin ${message.id} failed to activate: ${message.reason}`)
        // Its backends will not start; saying so ends the wait for them.
        for (const backend of this.#plugin.backends) {
          this.#backends.add(backend)
          this.#events.catalog(backend, nothing('插件启动失败'))
        }
        this.#setStatus({ state: 'failed', reason: message.reason })
        break
      case 'catalog':
        this.#backends.add(message.backend)
        this.#events.catalog(message.backend, message.catalog)
        break
      case 'library':
        this.#events.library(message.backend, message.state)
        break
      case 'progress':
        this.#pending.get(message.call)?.progress?.(message.progress)
        break
      case 'submitted':
        this.#pending.get(message.call)?.submitted?.(message.state)
        break
      case 'need': {
        // A download can outlive the process that asked; a restarted one numbers its requests anew, so it gets no answer.
        const { request } = message
        const child = this.#child
        const answer = (reply: KernelMessage) => this.#child === child && child?.connected && child.send(reply)
        this.#events.need(message.id).then(
          (path) => answer({ type: 'needed', request, ok: true, path }),
          (error: unknown) => answer({ type: 'needed', request, ok: false, error: error instanceof Error ? error.message : String(error) }),
        )
        break
      }
      case 'register':
        this.#answer(message.request, this.#events.register(message.id, message.entry))
        break
      case 'classify':
        this.#events.classify(message.id, message.rule)
        break
      case 'enqueue':
        this.#answer(message.request, this.#events.enqueue(message.id, message.download, message.wanted))
        break
      case 'cancel-download':
        this.#events.cancelDownload(message.id, message.download)
        break
      case 'result': {
        const pending = this.#pending.get(message.call)
        if (message.ok) pending?.resolve(message.value)
        else pending?.reject(new Error(message.error))
        break
      }
    }
  }

  /** Answers the process's request when `work` settles, unless the process it came from is gone by then. */
  #answer(request: number, work: Promise<string | void>): void {
    const child = this.#child
    const answer = (reply: KernelMessage) => this.#child === child && child?.connected && child.send(reply)
    work.then(
      (value) => answer({ type: 'answered', request, ok: true, ...(typeof value === 'string' ? { value } : {}) }),
      (error: unknown) => answer({ type: 'answered', request, ok: false, error: error instanceof Error ? error.message : String(error) }),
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
    for (const backend of this.#backends) {
      this.#events.catalog(backend, null)
      this.#events.library(backend, null)
    }
    this.#backends.clear()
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
