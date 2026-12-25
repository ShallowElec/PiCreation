/** Work an action starts but does not itself wait for. A plugin reply re-enters the invoking call's context. */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Downloads } from './downloads'

export interface DownloadWork {
  /** Opaque, scoped to one agent. Used only to distinguish a second ask from somebody else's. */
  agent: string
  signal: AbortSignal
  file(queue: Downloads, id: string): void
  follow?(done: Promise<unknown>, status?: () => string): void
  /** A worker confirmed that it called off a download, not shared work left running. */
  stopped?(): void
}

export const workUnderWay = new AsyncLocalStorage<DownloadWork>()

/** A page that cancels an install already knows. Its waiting agent must not be told it succeeded. */
export class WorkCancelled extends Error {}

const installs = new WeakMap<Promise<unknown>, { owner: string; release(): void }>()

/** An install can already be running for a page. Stop it only for its first and still sole requester. */
export function followInstall(done: Promise<unknown>, status: () => string, cancel?: () => void): void {
  const work = workUnderWay.getStore()
  const known = installs.get(done)
  if (known && known.owner !== work?.agent) known.release()
  if (!work?.follow) return
  let stopped = false
  const result = done.then((outcome) => {
    if (stopped || outcome === 'cancelled') throw new WorkCancelled()
  })
  if (!cancel) return work.follow(result, status)
  const { signal } = work
  const stop = () => {
    stopped = true
    cancel()
  }
  const release = () => {
    signal.removeEventListener('abort', stop)
    installs.delete(done)
  }
  installs.set(done, { owner: work.agent, release })
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  work.follow(result.finally(release), status)
}
