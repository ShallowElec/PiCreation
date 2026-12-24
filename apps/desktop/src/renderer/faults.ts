/**
 * Errors no code of the page's answers: in what an event or a timer runs, and in promises nobody waits for. Nothing that
 * is drawn goes for them, so nobody is told; they go in 日志, where the console's lines never are.
 */
import { logFault } from './actions/commands'

export function hearFaults(): void {
  window.addEventListener('error', ({ error }) => {
    // One without an error is the browser's own remark, such as that a resize takes another frame to be told of.
    if (error) logFault('page', error)
  })
  window.addEventListener('unhandledrejection', ({ reason }) => logFault('page', reason))
}
