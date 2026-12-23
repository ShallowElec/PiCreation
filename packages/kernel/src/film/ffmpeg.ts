/**
 * The FFmpeg a project's film is made with: this computer's, or on a server its worker's, which has the runtimes there.
 * The project's kernel runs that one itself all the same, as both are on one machine and the clips are the kernel's.
 */
import { equal } from '@picreation/core'
import type { Components } from '../components'
import type { Logs } from '../logs'
import { Unreachable, type WorkerClient } from '../machines/client'
import type { FilmTools } from '../shared/calls/worker'
import { KernelError } from '../shared/rpc'

const WHY = { uninstalled: '没有可用的 FFmpeg', disconnected: '连不上服务器' }

/** There is no FFmpeg to use: none could be had, or the worker that has it is away. */
export class NoFfmpeg extends KernelError {
  readonly state: keyof typeof WHY

  constructor(state: keyof typeof WHY) {
    super('unavailable', WHY[state])
    this.state = state
  }
}

/**
 * Finds the FFmpeg in use, downloaded first when there is none, unless `fetch` is false; rejects with `NoFfmpeg`, and has the
 * log hear why.
 */
export type FindFfmpeg = (fetch?: boolean) => Promise<FilmTools>

/** How long the worker may take to be reached: one that starts again is back in seconds, and a person waits for the answer. */
const REACH_MS = 10_000

const missing = (state: keyof typeof WHY, error: unknown, logs: Pick<Logs, 'add'>) => {
  logs.add('kernel', 'warn', `no FFmpeg for a film: ${error instanceof Error ? error.message : String(error)}`)
  return new NoFfmpeg(state)
}

export function ownFfmpeg(components: Pick<Components, 'found' | 'present'>, logs: Pick<Logs, 'add'>): FindFfmpeg {
  return async (fetch = true) => {
    const found = await (fetch ? components.found('ffmpeg') : components.present('ffmpeg')).catch((error: unknown) => {
      throw missing('uninstalled', error, logs)
    })
    if (!found) throw new NoFfmpeg('uninstalled')
    return found
  }
}

export function workerFfmpeg(reach: (signal: AbortSignal) => Promise<WorkerClient>, logs: Pick<Logs, 'add'>): FindFfmpeg {
  let last: FilmTools | undefined
  return async (fetch = true) => {
    const worker = await reach(AbortSignal.timeout(REACH_MS)).catch((error: unknown) => {
      throw missing('disconnected', error, logs)
    })
    let found: FilmTools | null
    // Null while it still downloads.
    do
      found = await worker.call<FilmTools | null>('filmTools', [fetch]).catch((error: unknown) => {
        throw missing(error instanceof Unreachable ? 'disconnected' : 'uninstalled', error, logs)
      })
    while (!found && fetch)
    if (!found) throw new NoFfmpeg('uninstalled')
    // The same object while it stays the same: which encoder works for a film is remembered by the list it is in.
    if (!last || !equal(last, found)) last = found
    return last
  }
}
