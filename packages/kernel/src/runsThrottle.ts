import type { RunState } from './shared/api'

/** How long, in ms, progress waits to be passed on: 4 a second is as often as a status line or a veil can show it. */
const EVERY_MS = 250

/**
 * Which runs there are, in what state, on which edit step and at what cost, without their progress: what must reach the
 * pages at once when it changes. A cost changes a few times a run at most, and a page that shows spend must not lag
 * behind it; a stop is seen to be heard at once; nor does a run say which step it is on until just after it has started, and the page would name none.
 */
const shape = (runs: readonly RunState[]): string =>
  runs
    .map((r) => {
      const step =
        r.state === 'running' ? `${r.step ? `:${r.step.id}` : ''}${r.stopping ? ':stopping' : ''}${r.unanswered ? ':unanswered' : ''}` : ''
      return `${r.node}:${r.state}${step}${r.state !== 'failed' && r.cost ? `:${r.cost.amount}${r.cost.currency}` : ''}`
    })
    .join('\n')

/**
 * Passes lists of runs on to `send`, holding back those that only move progress, previews or phases: of those, the
 * newest goes 250 ms after the first one held. A run queued, started, on its next step, failed, ended or costing more
 * goes at once, with the newest progress of the others. A local engine reports every sampling step, and every list a page hears makes it
 * draw, which takes GPU time from that engine.
 */
export function throttleRuns(send: (runs: RunState[]) => void): (runs: RunState[]) => void {
  let sent = ''
  let latest: RunState[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    sent = shape(latest)
    send(latest)
  }
  return (runs) => {
    latest = runs
    if (shape(runs) !== sent) flush()
    else timer ??= setTimeout(flush, EVERY_MS)
  }
}
