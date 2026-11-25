/**
 * One diffusers server (python/server.py) and its line protocol: requests out on stdin, one JSON object per line back
 * on stdout, answers matched by id, and the events of a running request passed to whoever sent it. Its stderr is
 * Python's and the libraries' output, which goes to the app's log. It exits when its stdin closes, so it never outlives
 * the plugin host.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { LogLevel } from '@picreation/plugin-api'

export class ServerError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export type ServerEvent = { id: number; event: string } & Record<string, unknown>

/** How much a line Python writes to stderr matters: a traceback or an error names itself, as does a warning. */
export function stderrLevel(line: string): LogLevel {
  if (/\b(\w*Error|Traceback|Exception)\b/.test(line)) return 'error'
  if (/warn(ing)?\b/i.test(line)) return 'warn'
  return 'info'
}

interface Waiting {
  resolve(result: unknown): void
  reject(error: Error): void
  events?: (event: ServerEvent) => void
}

export class Server {
  readonly #child: ChildProcess
  readonly #waiting = new Map<number, Waiting>()
  #next = 1
  #exited: ServerError | null = null
  /** Resolves once the process has ended, or never started. */
  readonly #ended: Promise<void>
  readonly #log: (line: string, level: LogLevel) => void
  /** Called once when the process is gone, whatever the reason. */
  onExit: (error: Error) => void = () => {}

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv, log: (line: string, level: LogLevel) => void) {
    this.#log = log
    this.#child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true })
    this.#ended = new Promise((resolve) => {
      this.#child.once('exit', () => resolve())
      this.#child.once('error', () => resolve())
    })
    createInterface({ input: this.#child.stdout! }).on('line', (line) => this.#line(line))
    createInterface({ input: this.#child.stderr! }).on('line', (line) => line.trim() && log(`diffusers: ${line}`, stderrLevel(line)))
    const gone = (error: ServerError) => {
      if (this.#exited) return
      this.#exited = error
      for (const w of this.#waiting.values()) w.reject(error)
      this.#waiting.clear()
      this.onExit(error)
    }
    this.#child.on('error', (error) => gone(new ServerError('spawn', `引擎无法启动：${error.message}`)))
    this.#child.on('exit', (code, signal) => gone(new ServerError('exited', `引擎已退出（${signal ?? `代码 ${code}`}）`)))
    // A write to a server that is going away fails (EPIPE) before its exit is seen; it is gone all the same.
    this.#child.stdin!.on('error', (error) => {
      gone(new ServerError('exited', `引擎已退出（${error.message}）`))
      this.#child.kill()
    })
  }

  get alive(): boolean {
    return this.#exited === null
  }

  /** Sends a request and waits for its answer; `events` gets the events that carry its id until then. */
  request<T>(method: string, params: Record<string, unknown> = {}, events?: (event: ServerEvent) => void): Promise<T> & { id: number } {
    const id = this.#next++
    const answer = new Promise<T>((resolve, reject) => {
      if (this.#exited) {
        reject(this.#exited)
        return
      }
      this.#waiting.set(id, { resolve: resolve as (result: unknown) => void, reject, ...(events ? { events } : {}) })
      this.#child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`)
    })
    return Object.assign(answer, { id })
  }

  /**
   * Asks the server to leave and kills it if it has not within a few seconds; resolves once the process has ended, also
   * when it was already going (one that could no longer be written to is killed, and may take a moment to die).
   */
  async stop(): Promise<void> {
    if (this.alive) {
      const killer = setTimeout(() => this.#child.kill(), 5000)
      await this.request('shutdown').catch(() => undefined)
      await this.#ended
      clearTimeout(killer)
    }
    await this.#ended
  }

  #line(line: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      // The server keeps stdout for the protocol, so anything else there is a library writing where it should not.
      this.#log(`diffusers: ${line}`, 'warn')
      return
    }
    const waiting = typeof message['id'] === 'number' ? this.#waiting.get(message['id']) : undefined
    if (!waiting) return
    if (typeof message['event'] === 'string') {
      waiting.events?.(message as ServerEvent)
      return
    }
    this.#waiting.delete(message['id'] as number)
    const error = message['error'] as { code?: string; message?: string } | undefined
    if (error) waiting.reject(new ServerError(error.code ?? 'error', error.message ?? 'unknown error'))
    else waiting.resolve(message['result'])
  }
}
