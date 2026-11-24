import { fork, type ChildProcess } from 'node:child_process'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, CheckResult, ComponentId, GenerateRequest, LibraryState, LogLevel, Progress } from '@picreation/plugin-api'
import type { HostedPlugin, HostMessage, KernelMessage } from './plugin-host/protocol'
import type { LibraryMethod } from './shared/api'

/** A host that keeps crashing is left stopped after this many restarts, so a broken plugin cannot loop forever. */
const MAX_RESTARTS = 3
/** A plugin that was activating during this many host crashes is left out of later starts. */
const STRIKES = 2
/**
 * The host's entry beside this module: the built `plugin-host/index.js` in the bundle, the TypeScript source when the
 * kernel runs from source in tests, which Node runs by stripping its types.
 */
const HOST_ENTRY = fileURLToPath(new URL(`./plugin-host/index${extname(fileURLToPath(import.meta.url))}`, import.meta.url))

export interface HostEvents {
  /** A backend registered or changed what it offers; `null` when it is gone because the host stopped. */
  catalog(backend: string, catalog: BackendCatalog | null): void
  /** A backend's library changed; `null` when it is gone because the host stopped. */
  library(backend: string, state: LibraryState | null): void
  /** A plugin started, failed or was turned off after crashes; see `status`. */
  status(): void
  /** A plugin needs a runtime: its path, downloaded first when it is missing. */
  need(id: ComponentId): Promise<string>
  /** A line for the app's log: from a plugin, under its id, or about the host, under `kernel`. */
  log(source: string, level: LogLevel, message: string): void
}

/** Where a plugin given to the host stands. */
export type PluginStatus =
  | { state: 'starting' }
  | { state: 'active' }
  | { state: 'failed'; reason: string }
  /** Left off because the host crashed while it activated, too often. */
  | { state: 'struck' }

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  progress?(progress: Progress): void
}

/**
 * The plugin host process: starts it, activates the plugins in it, restarts it when it crashes, and carries calls to
 * the backends plugins register. Blame for a crash goes by timing: the plugin activating when the host died gets a
 * strike, and two strikes keep it off, so one bad plugin cannot keep the others off, and a single unlucky crash does
 * not turn off a healthy plugin.
 */
export class PluginHost {
  readonly #plugins: HostedPlugin[]
  readonly #events: HostEvents
  readonly #strikes = new Map<string, number>()
  readonly #disabled = new Set<string>()
  readonly #pending = new Map<number, Pending>()
  readonly #backends = new Set<string>()
  readonly #status = new Map<string, PluginStatus>()
  #activating: string | undefined
  #restarts = 0
  #host: ChildProcess | undefined
  #quitting = false
  #nextCall = 1

  constructor(plugins: HostedPlugin[], events: HostEvents) {
    this.#plugins = plugins
    this.#events = events
    this.#start()
  }

  status(id: string): PluginStatus | undefined {
    return this.#status.get(id)
  }

  /** Stops the host for good, e.g. to start one with another set of plugins; what it was doing is called off. */
  stop(): void {
    this.#quitting = true
    this.#host?.kill()
    for (const pending of this.#pending.values()) pending.reject(new Error('插件正在重新加载'))
    this.#pending.clear()
    for (const backend of this.#backends) {
      this.#events.catalog(backend, null)
      this.#events.library(backend, null)
    }
    this.#backends.clear()
  }

  /** Tells a plugin its settings changed. */
  settings(id: string, settings: Record<string, unknown>): void {
    const plugin = this.#plugins.find((p) => p.id === id)
    if (plugin) plugin.settings = settings
    this.#send({ type: 'settings', id, settings })
  }

  check(backend: string, request: GenerateRequest): Promise<CheckResult> {
    return this.#call(backend, 'check', request) as Promise<CheckResult>
  }

  generate(backend: string, request: GenerateRequest, signal: AbortSignal, progress: (p: Progress) => void): Promise<{ seed: number }> {
    return this.#call(backend, 'generate', request, signal, progress) as Promise<{ seed: number }>
  }

  libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void> {
    const call = this.#nextCall++
    return new Promise((resolve, reject) => {
      const settle = (done: () => void) => () => {
        this.#pending.delete(call)
        done()
      }
      this.#pending.set(call, { resolve: settle(resolve), reject: (error) => settle(() => reject(error))() })
      this.#send({ type: 'library-call', call, backend, method, args })
    })
  }

  #call(backend: string, method: 'check' | 'generate', request: GenerateRequest, signal?: AbortSignal, progress?: (p: Progress) => void) {
    const call = this.#nextCall++
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason as Error)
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
      this.#pending.set(call, { resolve: done(resolve), reject: done(reject), ...(progress ? { progress } : {}) })
      this.#send({ type: 'call', call, backend, method, request })
    })
  }

  #send(message: KernelMessage): void {
    if (this.#host?.connected) this.#host.send(message)
  }

  #start(): void {
    // Structured clone rather than JSON, so a message arrives as it was sent, undefined fields and all.
    const child = fork(HOST_ENTRY, [], { serialization: 'advanced' })
    this.#host = child
    child.on('message', (message: HostMessage) => this.#receive(message))
    // The host could not be started or messaged; 'exit' follows when it is gone, so only log it here.
    child.on('error', (error) => this.#events.log('kernel', 'error', `plugin host error: ${error.message}`))
    child.on('exit', (code, signal) => this.#exited(code ?? signal ?? 'unknown'))
    this.#send({ type: 'activate', plugins: this.#plugins.filter((p) => !this.#disabled.has(p.id)) })
  }

  #receive(message: HostMessage): void {
    switch (message.type) {
      case 'activating':
        this.#activating = message.id
        this.#setStatus(message.id, { state: 'starting' })
        break
      case 'log':
        this.#events.log(message.id, message.level, message.message)
        break
      case 'activated':
        this.#activating = undefined
        this.#events.log('kernel', 'info', `activated plugin ${message.id}`)
        this.#setStatus(message.id, { state: 'active' })
        break
      case 'failed':
        this.#activating = undefined
        this.#events.log('kernel', 'error', `plugin ${message.id} failed to activate: ${message.reason}`)
        this.#setStatus(message.id, { state: 'failed', reason: message.reason })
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
      case 'need': {
        // A download can outlive the host that asked; a restarted host numbers its requests anew, so it gets no answer.
        const { request } = message
        const host = this.#host
        const answer = (reply: KernelMessage) => this.#host === host && host?.connected && host.send(reply)
        this.#events.need(message.id).then(
          (path) => answer({ type: 'needed', request, ok: true, path }),
          (error: unknown) => answer({ type: 'needed', request, ok: false, error: error instanceof Error ? error.message : String(error) }),
        )
        break
      }
      case 'result': {
        const pending = this.#pending.get(message.call)
        if (message.ok) pending?.resolve(message.value)
        else pending?.reject(new Error(message.error))
        break
      }
    }
  }

  #setStatus(id: string, status: PluginStatus): void {
    this.#status.set(id, status)
    this.#events.status()
  }

  #exited(code: number | string): void {
    if (this.#quitting) return
    // What the host was doing is lost with it.
    for (const pending of this.#pending.values()) pending.reject(new Error('插件进程意外退出，正在重启'))
    this.#pending.clear()
    for (const backend of this.#backends) {
      this.#events.catalog(backend, null)
      this.#events.library(backend, null)
    }
    this.#backends.clear()
    if (this.#activating) {
      const count = (this.#strikes.get(this.#activating) ?? 0) + 1
      this.#strikes.set(this.#activating, count)
      if (count >= STRIKES) {
        this.#disabled.add(this.#activating)
        this.#setStatus(this.#activating, { state: 'struck' })
        this.#events.log('kernel', 'error', `plugin ${this.#activating} was activating during ${count} host crashes; it stays off`)
      }
      this.#activating = undefined
    }
    if (this.#restarts >= MAX_RESTARTS) {
      this.#events.log('kernel', 'error', `plugin host exited with code ${code}; not restarting after ${MAX_RESTARTS} restarts`)
      return
    }
    this.#restarts += 1
    this.#events.log('kernel', 'warn', `plugin host exited with code ${code}; restarting (${this.#restarts}/${MAX_RESTARTS})`)
    this.#start()
  }
}
