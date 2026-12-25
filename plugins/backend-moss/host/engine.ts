/**
 * One moss-server process and its line protocol (MossInfer's docs/server-protocol.md): requests out on stdin, one JSON
 * object per line back on stdout, answers matched by id, and the events of a running generation passed to whoever
 * started it. The kernel runs it through `context.process`: it logs its stderr under the plugin, stops it with the
 * plugin, and closes its stdin when the kernel itself goes, at which the server exits.
 */
import type { ComponentId, JsonEvent, LogLevel, ProcessService, Supervised } from '@picreation/plugin-api'

export class EngineError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export type EngineEvent = { event: string; id: number } & Record<string, unknown>

/**
 * What the kernel writes to stop the server, which then cancels a running generation and exits. Its id is a string,
 * which no request of ours has, so its answer is matched to none.
 */
const SHUTDOWN = JSON.stringify({ id: 'shutdown', method: 'shutdown' })

/** An error the server answered with keeps its code, which says what went wrong; one because it is gone, how it `exited`. */
function engineError(error: unknown, exited: Error | null): unknown {
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined
  if (typeof code === 'string') return new EngineError(code, (error as Error).message)
  return exited ? new EngineError('exited', exited.message) : error
}

export class Engine {
  readonly path: string
  readonly #program: Supervised
  readonly #listeners = new Map<number, (event: EngineEvent) => void>()
  /** What each request with events is for, in words, to name it in the log beside the warnings its `done` reports. */
  readonly #about = new Map<number, string>()
  readonly #log: (line: string, level: LogLevel) => void
  #exited: Error | null = null
  /** Called once when the process is gone, whatever the reason. */
  onExit: (error: Error) => void = () => {}

  /** Starts the moss-server at `path`, with the shared libraries `components` where its loader looks. */
  static async start(
    processes: ProcessService,
    path: string,
    log: (line: string, level: LogLevel) => void,
    components: ComponentId[] = [],
  ): Promise<Engine> {
    const engine = new Engine(processes, path, log, components)
    try {
      await engine.#program.ready()
    } catch (error) {
      await engine.#program.dispose()
      throw error
    }
    return engine
  }

  private constructor(processes: ProcessService, path: string, log: (line: string, level: LogLevel) => void, components: ComponentId[]) {
    this.path = path
    this.#log = log
    this.#program = processes.supervise({
      name: 'moss-server',
      command: path,
      args: [],
      ...(components.length ? { components } : {}),
      stop: { line: SHUTDOWN },
      gpu: true,
    })
    // Events go to the client's onEvent, not to a request's own listener, which hears them only until the request is
    // answered: a generation is answered as soon as it is accepted, and its progress and `done` come after.
    this.#program.jsonLines().onEvent((event) => this.#event(event))
    this.#program.onExit((error) => {
      if (this.#exited) return
      this.#exited = error
      for (const [id, listener] of this.#listeners)
        listener({ event: 'done', id, status: 'error', error: { code: 'exited', message: error.message } })
      this.#listeners.clear()
      this.#about.clear()
      this.onExit(error)
    })
  }

  get alive(): boolean {
    return this.#exited === null
  }

  /**
   * Sends a request and waits for its answer. `events` gets the events that carry the same id, until `done`, whose
   * warnings go to the log after `about`.
   */
  request<T>(
    method: string,
    params: Record<string, unknown> = {},
    events?: (event: EngineEvent) => void,
    about?: string,
  ): Promise<T> & { id: number } {
    const sent = this.#program.jsonLines().request<T>(method, params)
    if (events && this.alive) this.#listeners.set(sent.id, events)
    if (events && about && this.alive) this.#about.set(sent.id, about)
    const answer = sent.catch((error: unknown) => {
      throw engineError(error, this.#exited)
    })
    return Object.assign(answer, { id: sent.id })
  }

  stopListening(id: number): void {
    this.#listeners.delete(id)
    this.#about.delete(id)
  }

  /** Asks the server to finish and leave, as the kernel does: it is killed if it does not within a few seconds. */
  stop(): Promise<void> {
    return this.#program.dispose()
  }

  #event(event: JsonEvent): void {
    // A `log` event may belong to a request or to none; either way it is for the app's log.
    if (event.event === 'log' && typeof event['message'] === 'string') {
      this.#log(`moss-server: ${event['message']}`, event['level'] === 'warning' ? 'warn' : 'info')
    }
    const id = event.id
    if (typeof id !== 'number') return
    this.#listeners.get(id)?.(event as EngineEvent)
    if (event.event === 'done') {
      const warnings = Array.isArray(event['warnings']) ? event['warnings'] : []
      const about = this.#about.get(id)
      for (const warning of warnings) this.#log(about ? `${about}: ${String(warning)}` : String(warning), 'warn')
      this.stopListening(id)
    }
  }
}
