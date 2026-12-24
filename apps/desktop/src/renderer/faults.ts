/**
 * Errors no code of the page's answers: in what an event or a timer runs, and in promises nobody waits for. Nothing that
 * is drawn goes for them, so nobody is told; they go in 日志, where the console's lines never are.
 */
import { messageOf } from '@picreation/kernel/shared/reason'
import { logPage } from './actions/commands'

/** How long the same error is not written again, in ms: one in what runs on each frame would fill the log. */
const QUIET_MS = 60_000

export function hearFaults(): void {
  /** When each was written last, by where it was thrown. */
  const told = new Map<unknown, number>()
  const tell = (error: unknown) => {
    const at = error instanceof Error ? error.stack : error
    const now = Date.now()
    if (now - (told.get(at) ?? -Infinity) < QUIET_MS) return
    told.set(at, now)
    logPage('page', messageOf(error))
  }
  window.addEventListener('error', ({ error }) => {
    // One without an error is the browser's own remark, such as that a resize takes another frame to be told of.
    if (error) tell(error)
  })
  window.addEventListener('unhandledrejection', ({ reason }) => tell(reason))
}
