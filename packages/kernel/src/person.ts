/**
 * What each person has of their own, by account (`accountOf`): the project opened last and the recent ones, the
 * defaults for new pictures, where each model runs, their preferences and their projects folder. The owner's are where
 * a single-user app always kept them, at the top of prefs.json; anyone else a server's gateway names has theirs under
 * `people`. The rest of the file is the machine's.
 */
import { OWNER } from './auth'
import type { PrefsStore } from './prefs'
import type { Person } from './workspace'

export class PersonStore {
  readonly #prefs: PrefsStore

  constructor(prefs: PrefsStore) {
    this.#prefs = prefs
  }

  /** Every account with something kept, the owner first. */
  accounts(): string[] {
    return [OWNER, ...Object.keys(this.#prefs.value.people ?? {})]
  }

  get(account: string): Person {
    const { value } = this.#prefs
    if (account === OWNER) {
      const { lastProject, recentProjects, settings, runsOn, preferences, projects } = value
      return { lastProject, recentProjects, settings, runsOn, preferences, projects }
    }
    const people = value.people ?? {}
    return (Object.hasOwn(people, account) ? people[account] : undefined) ?? {}
  }

  /**
   * Sets the fields `patch` names on the person's state as it is when called, so two patches under way at once, from two
   * pages of one person, each keep the other's fields.
   */
  patch(account: string, patch: Partial<Person>): Promise<void> {
    if (account === OWNER) return this.#prefs.update(patch)
    const people = this.#prefs.value.people ?? {}
    return this.#prefs.update({ people: { ...people, [account]: { ...this.get(account), ...patch } } })
  }
}
