/**
 * What this window holds that the project does not have yet. Whoever keeps such edits registers what they are called and
 * how to save them, so that all of them can be saved before something would leave them behind.
 */
interface Unsaved {
  /** What the edits are of, as a message names it. */
  name: string
  /** Saves what waits; resolves with whether the project has all of it. */
  save(): Promise<boolean>
}

const kept = new Set<Unsaved>()

/** Has `saveAll` save `entry` too, until the function it returns is called. */
export function register(entry: Unsaved): () => void {
  kept.add(entry)
  return () => void kept.delete(entry)
}

/**
 * Saves everything; resolves with the names of what could not be saved. One after another: two that change one record
 * would each take the other for someone else.
 */
export async function saveAll(): Promise<string[]> {
  const left = new Set<string>()
  for (const { name, save } of [...kept]) if (!(await save())) left.add(name)
  return [...left]
}
