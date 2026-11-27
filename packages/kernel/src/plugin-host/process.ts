// `context.process` in a plugin's process: the programs live in the kernel (processes.ts), which this reaches with
// `process.*` api requests and hears from through `process.line` and `process.state` events, each about one handle.
import type { JsonEvent, JsonLineClient, ProcessService, ProcessState, Supervised } from '@picreation/plugin-api'
import { randomUUID } from 'node:crypto'
import type { Topics } from './protocol.ts'

type Stream = 'stdout' | 'stderr'

/**
 * The JSON-lines protocol over `program`: a request is written with the next id, an answer settles the request with that
 * id, an event goes to the `events` listener of the unanswered request with its id, and every other event to `onEvent`.
 */
export function jsonLines(program: Pick<Supervised, 'name' | 'state' | 'write' | 'onLine' | 'onExit'>): JsonLineClient {
  const waiting = new Map<number, { resolve(result: unknown): void; reject(error: Error): void; events?: (event: JsonEvent) => void }>()
  const listeners = new Set<(event: JsonEvent) => void>()
  let next = 1
  program.onExit((error) => {
    for (const w of waiting.values()) w.reject(error)
    waiting.clear()
  })
  program.onLine((stream, line) => {
    if (stream !== 'stdout') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      // Not a protocol line, such as a library printing where it should not; it reaches the program's onLine all the same.
      return
    }
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return
    const fields = message as Record<string, unknown>
    const id = typeof fields['id'] === 'number' ? fields['id'] : undefined
    const asked = id === undefined ? undefined : waiting.get(id)
    if (typeof fields['event'] === 'string') {
      const event = fields as JsonEvent
      if (asked?.events) asked.events(event)
      else for (const listener of listeners) listener(event)
      return
    }
    if (!asked) return
    waiting.delete(id!)
    const error = fields['error'] as { code?: unknown; message?: unknown; data?: unknown } | undefined
    if (error && typeof error === 'object') {
      const code = typeof error.code === 'string' ? error.code : 'error'
      const data = typeof error.data === 'object' && error.data !== null && !Array.isArray(error.data) ? { data: error.data } : {}
      asked.reject(Object.assign(new Error(typeof error.message === 'string' ? error.message : code), { code, ...data }))
    } else asked.resolve(fields['result'])
  })
  return {
    request<T>(method: string, params: object = {}, events?: (event: JsonEvent) => void) {
      const id = next++
      const answer = new Promise<T>((resolve, reject) => {
        const state = program.state()
        if (state !== 'ready' && state !== 'starting') {
          reject(new Error(`${program.name} 没有在运行`))
          return
        }
        waiting.set(id, { resolve: resolve as (result: unknown) => void, reject, ...(events ? { events } : {}) })
        program.write(JSON.stringify({ id, method, params }))
      })
      return Object.assign(answer, { id })
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** What the kernel's facade is called with: `request` waits for the answer, `notify` does not. */
interface Kernel {
  request(method: string, ...args: unknown[]): Promise<unknown>
  notify(method: string, ...args: unknown[]): void
}

/** `context.process` for this process, and what to do with the kernel's `process.*` events. */
export function processClient(kernel: Kernel): {
  service: ProcessService
  topics: { [T in 'process.line' | 'process.state']: (payload: Topics[T]) => void }
} {
  const lineListeners = new Map<string, (stream: Stream, line: string) => void>()
  const stateListeners = new Map<string, (state: ProcessState, ended?: string) => void>()

  const supervise: ProcessService['supervise'] = (spec) => {
    const handle = randomUUID()
    let state: ProcessState = 'idle'
    let refused: Error | undefined
    let disposed: Error | undefined
    const lines = new Set<(stream: Stream, line: string) => void>()
    const exits = new Set<(error: Error) => void>()
    // Whether the kernel took the program; what follows waits for that, in the order it was asked.
    const made = kernel.request('process.supervise', handle, spec).then(
      () => true,
      (error: unknown) => {
        refused = error instanceof Error ? error : new Error(String(error))
        return false
      },
    )
    lineListeners.set(handle, (stream, line) => {
      for (const listener of lines) listener(stream, line)
    })
    stateListeners.set(handle, (next, ended) => {
      state = next
      if (ended !== undefined) for (const listener of exits) listener(new Error(ended))
    })
    let client: JsonLineClient | undefined
    const supervised: Supervised = {
      name: spec.name,
      state: () => state,
      ready: async () => {
        if (!(await made)) throw refused!
        if (disposed) throw disposed
        return (await kernel.request('process.ready', handle)) as { port?: number }
      },
      write: (line) => {
        if (refused ?? disposed) throw refused ?? disposed
        void made.then((ok) => ok && kernel.notify('process.write', handle, line))
      },
      onLine: (listener) => {
        lines.add(listener)
        return () => lines.delete(listener)
      },
      onExit: (listener) => {
        exits.add(listener)
        return () => exits.delete(listener)
      },
      stop: async () => {
        if (await made) await kernel.request('process.stop', handle)
      },
      dispose: async () => {
        disposed = new Error(`${spec.name} 已停用`)
        try {
          if (await made) await kernel.request('process.dispose', handle)
        } finally {
          // Its last state, and why it ended, came before the answer.
          lineListeners.delete(handle)
          stateListeners.delete(handle)
        }
      },
      jsonLines: () => (client ??= jsonLines(supervised)),
    }
    return supervised
  }

  const run: ProcessService['run'] = async ({ signal, onLine, ...spec }) => {
    if (signal?.aborted) throw signal.reason as Error
    const handle = randomUUID()
    if (onLine) lineListeners.set(handle, onLine)
    const abort = () => kernel.notify('process.stop', handle)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const ended = (await kernel.request('process.run', handle, spec)) as { code: number | null; tail: string[] }
      // A run called off ends as called off, however the program went.
      if (signal?.aborted) throw signal.reason as Error
      return ended
    } finally {
      signal?.removeEventListener('abort', abort)
      lineListeners.delete(handle)
    }
  }

  return {
    service: { supervise, run },
    topics: {
      'process.line': ({ handle, stream, line }) => lineListeners.get(handle)?.(stream, line),
      'process.state': ({ handle, state, ended }) => stateListeners.get(handle)?.(state, ended),
    },
  }
}
