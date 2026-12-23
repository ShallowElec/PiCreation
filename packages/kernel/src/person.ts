/**
 * What each person has of their own, by account (`accountOf`): the project opened last and the recent ones, the
 * defaults for new pictures, where each model runs, their preferences and their projects folder.
 *
 * A single-user kernel keeps them in its prefs.json (`PrefsPersons`). A server's project kernel leaves them to the
 * gateway (`GatewayPersons`), as one person has several projects open at once, each in a kernel of its own.
 */
import { OWNER } from './auth'
import type { GatewayLink } from './gatewayLink'
import type { PrefsStore } from './prefs'
import type { Person } from './workspace'

export interface PersonStore {
  /** Every account with something kept here, the owner first. */
  accounts(): string[]
  get(account: string): Person
  /**
   * Sets the fields `patch` names on the person's state as it is when applied, so two patches under way at once, from
   * two pages of one person, each keep the other's fields.
   */
  patch(account: string, patch: Partial<Person>): Promise<void>
  /** Has the person's state at hand before they are served; returns at once where it always is. */
  load(account: string): Promise<void>
  /** Hears the account whose state changed somewhere else than at this kernel, or was first loaded; returns a function that stops. */
  on(listener: (account: string) => void): () => void
}

/**
 * The owner's are where a single-user app always kept them, at the top of prefs.json; anyone else a server's gateway
 * names has theirs under `people`. The rest of the file is the machine's. Nothing changes them but this kernel.
 */
export class PrefsPersons implements PersonStore {
  readonly #prefs: PrefsStore

  constructor(prefs: PrefsStore) {
    this.#prefs = prefs
  }

  accounts(): string[] {
    return [OWNER, ...Object.keys(this.#prefs.value.people ?? {})]
  }

  get(account: string): Person {
    const { value } = this.#prefs
    if (account === OWNER) {
      const { lastProject, recentProjects, projectNames, settings, runsOn, preferences, projects } = value
      return { lastProject, recentProjects, projectNames, settings, runsOn, preferences, projects }
    }
    const people = value.people ?? {}
    return (Object.hasOwn(people, account) ? people[account] : undefined) ?? {}
  }

  patch(account: string, patch: Partial<Person>): Promise<void> {
    if (account === OWNER) return this.#prefs.update(patch)
    const people = this.#prefs.value.people ?? {}
    return this.#prefs.update({ people: { ...people, [account]: { ...this.get(account), ...patch } } })
  }

  load(): Promise<void> {
    return Promise.resolve()
  }

  on(): () => void {
    return () => undefined
  }
}

/**
 * Each person's state as the gateway keeps it: read once when they are first served here, and then as the gateway says
 * it changed, which it says in the order it applied the changes, its answers among them. A patch is the gateway's to apply to the person's latest state; until it answers, it is shown on top of
 * what the gateway last said, so the person's next read here already has it. The owner of a single-user kernel is this
 * kernel itself on a server, with no person behind it, so theirs stay in prefs.json.
 */
export class GatewayPersons implements PersonStore {
  readonly #own: PrefsPersons
  readonly #gateway: GatewayLink
  /** What the gateway last said of each person loaded here. */
  readonly #known = new Map<string, Person>()
  readonly #loading = new Map<string, Promise<void>>()
  /** Each person's patches sent and not yet answered, in the order sent. */
  readonly #pending = new Map<string, Partial<Person>[]>()
  readonly #listeners = new Set<(account: string) => void>()

  constructor(own: PrefsPersons, gateway: GatewayLink) {
    this.#own = own
    this.#gateway = gateway
    gateway.on((message) => {
      if (message.type !== 'person' || !this.#known.has(message.account)) return
      this.#known.set(message.account, message.person)
      this.#changed(message.account)
    })
  }

  accounts(): string[] {
    return [OWNER, ...this.#known.keys()]
  }

  get(account: string): Person {
    if (account === OWNER) return this.#own.get(account)
    return Object.assign({}, this.#known.get(account), ...(this.#pending.get(account) ?? [])) as Person
  }

  async patch(account: string, patch: Partial<Person>): Promise<void> {
    if (account === OWNER) return this.#own.patch(account, patch)
    const pending = this.#pending.get(account) ?? []
    this.#pending.set(account, [...pending, patch])
    try {
      this.#known.set(account, await this.#gateway.ask('patch', { account, patch }))
    } finally {
      const left = (this.#pending.get(account) ?? []).filter((p) => p !== patch)
      if (left.length) this.#pending.set(account, left)
      else this.#pending.delete(account)
    }
  }

  load(account: string): Promise<void> {
    if (account === OWNER || this.#known.has(account)) return Promise.resolve()
    const loading =
      this.#loading.get(account) ??
      this.#gateway
        .ask('person', { account })
        .then((person) => {
          this.#known.set(account, person)
          this.#changed(account)
        })
        .finally(() => this.#loading.delete(account))
    this.#loading.set(account, loading)
    return loading
  }

  on(listener: (account: string) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(account: string): void {
    for (const listener of this.#listeners) listener(account)
  }
}
