/** Who holds what the window's project does not have yet, so that all of it can be saved before the page is gone. */
import { onLeave } from './shell'
import { isReloading, type Store } from './store'

interface Unsaved {
  /** What is not saved and why, as a message says it; undefined when there is nothing. */
  left(): string | undefined
  /**
   * Saves it; resolves with whether nothing that belongs in the project is left. The page is about to go when `leaving`,
   * so what someone is still writing is saved as it is.
   */
  save(leaving: boolean): Promise<boolean>
}

const kept = new Set<Unsaved>()

/** Has `entry` saved before the page goes, until the function this returns is called. */
export function register(entry: Unsaved): () => void {
  kept.add(entry)
  return () => void kept.delete(entry)
}

const left = (): string[] => [...kept].flatMap((entry) => entry.left() ?? [])

/**
 * Saves everything; resolves with what could not be, each with why. One after another: two that change one record would
 * each take the other for someone else.
 */
export async function saveAll(leaving = false): Promise<string[]> {
  const failed: string[] = []
  for (const entry of [...kept]) if (entry.left() !== undefined && !(await entry.save(leaving))) failed.push(entry.left() ?? '')
  return failed.filter(Boolean)
}

/** Sends what the field someone is in holds: many do so only as they are left. It gets the keys back, as the page may stay. */
function leaveField(): void {
  const field = document.activeElement as HTMLElement | null
  field?.blur()
  field?.focus({ preventScroll: true })
}

/** How long the page saves, in ms, before it says what is left: the desktop app waits a second longer for it to answer. */
const LONGEST = 4000

/** Saves everything as the page is about to go; resolves with what could not be, each with why. */
export async function saveToLeave(store: Store): Promise<string[]> {
  leaveField()
  const late = new Promise((resolve) => setTimeout(resolve, LONGEST))
  await Promise.race([Promise.all([store.settled(), saveAll(true)]), late])
  return left()
}

/**
 * Has everything saved before the page goes: the desktop app asks for it, and a browser, which waits for nothing, has the
 * person asked while something is left. A page that loads itself anew asks nothing.
 */
export function saveBeforeLeaving(store: Store): void {
  onLeave(() => saveToLeave(store))
  window.addEventListener('beforeunload', (event) => {
    if (isReloading()) return
    leaveField()
    if (!left().length) return
    void saveAll(true)
    event.preventDefault()
  })
}
