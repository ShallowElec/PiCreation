/** What the app remembers between launches, held in memory and written through `Workspace` on every change. */
import type { Prefs, Workspace } from './workspace'

export class PrefsStore {
  readonly #workspace: Workspace
  #value: Prefs = {}
  /** What the file holds. */
  #saved: Prefs = {}

  constructor(workspace: Workspace) {
    this.#workspace = workspace
  }

  async load(): Promise<void> {
    this.#value = this.#saved = await this.#workspace.prefs()
  }

  get value(): Prefs {
    return this.#value
  }

  /**
   * Merges `patch` in at once, before the write, so a second update that starts while the first is saving builds on
   * it rather than on what is on disk. One that cannot be written is taken out again, as the next start would not find
   * it, unless a later one was built on it, which writes it too.
   */
  async update(patch: Partial<Prefs>): Promise<void> {
    const next = { ...this.#value, ...patch }
    this.#value = next
    try {
      await this.#workspace.savePrefs(next)
      this.#saved = next
    } catch (error) {
      if (this.#value === next) this.#value = this.#saved
      throw error
    }
  }
}
