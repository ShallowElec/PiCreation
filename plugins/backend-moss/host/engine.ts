/**
 * One moss-server process and its line protocol (MossInfer's docs/server-protocol.md): requests out on stdin, one JSON
 * object per line back on stdout, answers matched by id, and the events of a running generation passed to whoever
 * started it. The server watches our process and exits with it.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { LogLevel } from '@picreation/plugin-api'

/** How much a line the server writes to stderr matters; it says `warning:` or names an error in words. */
export function stderrLevel(line: string): LogLevel {
  if (/\bwarn(ing)?\b/i.test(line)) return 'warn'
  if (/\b(error|fatal|failed|cannot|could not)\b/i.test(line)) return 'error'
  return 'info'
}

export class EngineError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export type EngineEvent = { event: string; id: number } & Record<string, unknown>

interface Waiting {
  resolve(result: unknown): void
  reject(error: Error): void
}

export class Engine {
  readonly path: string
  readonly #child: ChildProcess
  readonly #waiting = new Map<number, Waiting>()
  readonly #listeners = new Map<number, (event: EngineEvent) => void>()
  /** What each request with events is for, in words, to name it in the log beside the warnings its `done` reports. */
  readonly #about = new Map<number, string>()
  #next = 1
  #exited: Error | null = null
  /** Called once when the process is gone, whatever the reason. */
  onExit: (error: Error) => void = () => {}

  readonly #log: (line: string, level: LogLevel) => void

  constructor(path: string, log: (line: string, level: LogLevel) => void, env?: NodeJS.ProcessEnv) {
    this.path = path
    this.#log = log
    this.#child = spawn(path, ['--parent-pid', String(process.pid)], { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) })
    createInterface({ input: this.#child.stdout! }).on('line', (line) => this.#line(line))
    // The server logs to stderr; its last lines say why it died, so they go to the app's log.
    createInterface({ input: this.#child.stderr! }).on('line', (line) => log(`moss-server: ${line}`, stderrLevel(line)))
    const gone = (error: Error) => {
      if (this.#exited) return
      this.#exited = error
      for (const w of this.#waiting.values()) w.reject(error)
      this.#waiting.clear()
      for (const [id, listener] of this.#listeners)
        listener({ event: 'done', id, status: 'error', error: { code: 'exited', message: error.message } })
      this.#listeners.clear()
      this.#about.clear()
      this.onExit(error)
    }
    this.#child.on('error', (error) => gone(new EngineError('spawn', `引擎无法启动：${error.message}`)))
    this.#child.on('exit', (code, signal) => gone(new EngineError('exited', `引擎已退出（${signal ?? `代码 ${code}`}）`)))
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
    const id = this.#next++
    if (events) this.#listeners.set(id, events)
    if (events && about) this.#about.set(id, about)
    const answer = new Promise<T>((resolve, reject) => {
      if (this.#exited) {
        reject(this.#exited)
        return
      }
      this.#waiting.set(id, { resolve: resolve as (r: unknown) => void, reject })
      this.#child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`)
    })
    return Object.assign(answer, { id })
  }

  stopListening(id: number): void {
    this.#listeners.delete(id)
    this.#about.delete(id)
  }

  /** Asks the server to finish and leave; kills it if it does not within a few seconds. */
  async stop(): Promise<void> {
    if (!this.alive) return
    const killer = setTimeout(() => this.#child.kill(), 5000)
    await this.request('shutdown').catch(() => undefined)
    clearTimeout(killer)
  }

  #line(line: string): void {
    let message: Record<string, unknown>
    try {
      message = JSON.parse(line) as Record<string, unknown>
    } catch {
      return // stdout carries only protocol lines; a broken one is the server's bug and cannot be matched to anything
    }
    const id = message['id']
    // A `log` event may belong to a request or to none; either way it is for the app's log.
    if (message['event'] === 'log' && typeof message['message'] === 'string') {
      this.#log(`moss-server: ${message['message']}`, message['level'] === 'warning' ? 'warn' : 'info')
    }
    if (typeof message['event'] === 'string') {
      if (typeof id !== 'number') return
      const listener = this.#listeners.get(id)
      listener?.(message as EngineEvent)
      if (message['event'] === 'done') {
        const warnings = Array.isArray(message['warnings']) ? message['warnings'] : []
        const about = this.#about.get(id)
        for (const warning of warnings) this.#log(about ? `${about}: ${String(warning)}` : String(warning), 'warn')
        this.stopListening(id)
      }
      return
    }
    if (typeof id !== 'number') return
    const waiting = this.#waiting.get(id)
    if (!waiting) return
    this.#waiting.delete(id)
    const error = message['error'] as { code?: string; message?: string } | undefined
    if (error) waiting.reject(new EngineError(error.code ?? 'error', error.message ?? 'unknown error'))
    else waiting.resolve(message['result'])
  }
}
