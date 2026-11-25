/**
 * Pictures made from one recipe with several models wait to be compared side by side until all of them are done. The
 * canvas asks `settle` on every change what becomes of them.
 */
import type { RunState } from '@picreation/kernel/shared/api'

export interface Awaiting {
  ids: string[]
  /** How many results each picture had before its run, so one more shows it made something. */
  before: number[]
  /** The pictures seen queued or running: the page may hear of a run only once it is over. */
  seen: ReadonlySet<string>
}

export interface Now {
  selection: ReadonlySet<string>
  runs: ReadonlyMap<string, RunState>
  /** How many results a picture has now; 0 for one that is gone. */
  results(id: string): number
  /** Something else has the user's attention: a picture open or edited, a comparison, a new picture, a panel. */
  elsewhere: boolean
}

/**
 * What becomes of the pictures after a change: null once the user has moved on (selected something else or turned to
 * something else), or once all runs are over with fewer than two pictures made; `wait` with the runs seen so far, the
 * same object when nothing new was seen; or, once every run is over, `compare` the pictures that made something.
 */
export function settle(awaiting: Awaiting, now: Now): { wait: Awaiting } | { compare: string[] } | null {
  const { ids, before, seen } = awaiting
  if (now.elsewhere || now.selection.size !== ids.length || ids.some((id) => !now.selection.has(id))) return null
  const live = (id: string) => ['queued', 'running'].includes(now.runs.get(id)?.state ?? '')
  const made = ids.filter((id, i) => now.results(id) > (before[i] ?? 0))
  const over = (id: string) => !live(id) && (seen.has(id) || made.includes(id) || now.runs.get(id)?.state === 'failed')
  if (!ids.every(over)) {
    const newly = ids.filter((id) => live(id) && !seen.has(id))
    return { wait: newly.length ? { ...awaiting, seen: new Set([...seen, ...newly]) } : awaiting }
  }
  return made.length > 1 ? { compare: made } : null
}
