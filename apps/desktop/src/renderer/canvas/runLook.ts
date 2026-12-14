/** How a picture's run state looks wherever it is drawn: its card, the card's dot, the minimap and the 3D node. */
import type { RunState } from '@picreation/kernel/shared/api'

/**
 * The look of `run`: waiting, under way or failed, each in its own colour; `interrupted`, a run the app was closed on,
 * and `paused`, one held after a restart until the person lets it go, are neither a failure nor work under way, so
 * they take the neutral look.
 */
export type RunLook = 'queued' | 'running' | 'failed' | 'interrupted' | 'paused'

export function runLook(run: RunState): RunLook {
  if (run.state === 'failed') return run.interrupted ? 'interrupted' : 'failed'
  if (run.state === 'queued' && run.paused) return 'paused'
  return run.state
}
