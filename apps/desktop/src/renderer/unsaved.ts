/** Who holds what this window's project does not have yet, so that all of it can be saved before it would be left behind. */
interface Unsaved {
  /** Saves what waits; resolves with what could not be saved and why, as a message says it, or with nothing. */
  save(): Promise<string | undefined>
}

const kept = new Set<Unsaved>()

/** Has `saveAll` save `entry` too, until the function it returns is called. */
export function register(entry: Unsaved): () => void {
  kept.add(entry)
  return () => void kept.delete(entry)
}

/**
 * Saves everything; resolves with what could not be saved. One after another: two that change one record would each take
 * the other for someone else.
 */
export async function saveAll(): Promise<string[]> {
  const left: string[] = []
  for (const { save } of [...kept]) left.push((await save()) ?? '')
  return left.filter(Boolean)
}
