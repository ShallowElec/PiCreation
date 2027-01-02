import type { Settings } from '@picreation/kernel/shared/api'
import { withPreferences, type PreferencesPatch } from '@picreation/kernel/shared/prefs'
import type { SessionState } from './session'

export interface Saving {
  preferences?: PreferencesPatch
  settings?: Partial<Settings>
}

/** The kernel's last word for this person, overlaid with just the changes still awaiting an answer, in send order. */
export function withSaving(told: SessionState['told'], saving: ReadonlySet<Saving>): SessionState['told'] {
  if (!saving.size) return told
  let { preferences, settings } = told
  for (const change of saving) {
    if (change.preferences) preferences = withPreferences(preferences, change.preferences)
    if (change.settings) settings = { ...settings, ...change.settings }
  }
  return { preferences, settings }
}

/** An answer and its broadcast can arrive in either order. Revisions belong to just one opening of a document. */
export class DocumentCommands {
  readonly #unanswered = new Set<Promise<unknown>>()
  readonly #waiting = new Set<() => void>()
  #sent = 0

  async track<T extends { rev: number } | void>(answer: Promise<T>): Promise<T> {
    this.#unanswered.add(answer)
    try {
      const outcome = await answer
      if (outcome) this.#sent = Math.max(this.#sent, outcome.rev)
      return outcome
    } finally {
      this.#unanswered.delete(answer)
    }
  }

  behind(rev: number): boolean {
    return rev < this.#sent
  }

  get pending(): boolean {
    return this.#unanswered.size > 0
  }

  /** Only the commands already on their way count. A restarted kernel may never answer an old call. */
  answered(): Promise<void> | null {
    if (!this.pending) return null
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#waiting.add(resolve)
    void Promise.allSettled(this.#unanswered).then(() => {
      this.#waiting.delete(resolve)
      resolve()
    })
    return promise
  }

  replace(): void {
    for (const release of this.#waiting) release()
    this.#waiting.clear()
  }
}
