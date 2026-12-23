/**
 * What this window holds that the project does not have yet. Whoever keeps such edits registers what they are called and
 * how to save them, so that all of them can be saved before something would leave them behind, and says when that failed,
 * for the header to tell.
 */
import { useSyncExternalStore } from 'react'

interface Unsaved {
  /** What the edits are of, as a message names it. */
  name: string
  /** Saves what waits; resolves with whether the project has all of it. */
  save(): Promise<boolean>
  /** Why the last try failed, empty when there is no telling; none while nothing failed. */
  failed?: string | undefined
}

let kept: readonly Unsaved[] = []
const listeners = new Set<() => void>()

function keep(next: readonly Unsaved[]) {
  kept = next
  for (const listener of listeners) listener()
}

/** Has `saveAll` save `entry` too, until the function it returns is called. */
export function register(entry: Unsaved): () => void {
  keep([...kept, entry])
  return () => keep(kept.filter((other) => other !== entry))
}

/**
 * Saves everything; resolves with the names of what could not be saved. One after another: two that change one record
 * would each take the other for someone else.
 */
export async function saveAll(): Promise<string[]> {
  const left = new Set<string>()
  for (const { name, save } of kept) if (!(await save())) left.add(name)
  return [...left]
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Why edits could not be saved, empty when there is no telling; undefined while none failed. */
export const useFailedSave = (): string | undefined =>
  useSyncExternalStore(subscribe, () => kept.find(({ failed }) => failed !== undefined)?.failed)
