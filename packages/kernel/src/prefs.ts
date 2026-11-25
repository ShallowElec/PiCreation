/** What the app remembers between launches, held in memory and written through `Workspace` on every change. */
import type { Prefs, Workspace } from './workspace'

export class PrefsStore {
  readonly #workspace: Workspace
  #value: Prefs = {}

  constructor(workspace: Workspace) {
    this.#workspace = workspace
  }

  async load(): Promise<void> {
    this.#value = await this.#workspace.prefs()
  }

  get value(): Prefs {
    return this.#value
  }

  /**
   * Merges `patch` in at once, before the write, so a second update that starts while the first is saving builds on
   * it rather than on what is on disk.
   */
  update(patch: Partial<Prefs>): Promise<void> {
    this.#value = { ...this.#value, ...patch }
    return this.#workspace.savePrefs(this.#value)
  }
}
