import { accountOf } from './auth'
import type { Presence, Principal, Scope } from './shared/auth'

interface Page {
  streams: number
  principal: Principal
  since: number
}

/**
 * Which pages are there: a page is present while its event stream is open, named by its tab's id, the same id its
 * calls carry. Without the stream a page hears nothing, so it could not see a question put to it.
 */
export class Clients {
  /**
   * Open streams per page, with the principal whose token it opened them with: a tab may open its next stream before the
   * server notices the last one closed.
   */
  readonly #pages = new Map<string, Page>()
  readonly #left: (client: string) => void
  readonly #changed: (present: Presence[]) => void

  /**
   * `left` hears a page whose last stream closed. `changed` hears who is there each time a stream opens, so the page
   * that opened it learns too, and each time a page leaves.
   */
  constructor(left: (client: string) => void, changed: (present: Presence[]) => void) {
    this.#left = left
    this.#changed = changed
  }

  /** Counts a stream of the page `client`, opened with `principal`'s token, as open; returns what to call when it closes. */
  connect(client: string, principal: Principal): () => void {
    const page = this.#pages.get(client)
    this.#pages.set(client, { streams: (page?.streams ?? 0) + 1, principal, since: page?.since ?? Date.now() })
    this.#changed(this.list())
    let open = true
    return () => {
      if (!open) return
      open = false
      const page = this.#pages.get(client)
      if (page && page.streams > 1) return void this.#pages.set(client, { ...page, streams: page.streams - 1 })
      this.#pages.delete(client)
      this.#left(client)
      this.#changed(this.list())
    }
  }

  /**
   * Whether the page `client` is there; with no client, whether any page is. With `scope`, only a page that holds it
   * counts, and with `account`, only one of that person's.
   */
  present(client?: string, scope?: Scope, account?: string): boolean {
    const counts = (page: Page | undefined) =>
      page !== undefined &&
      (scope === undefined || page.principal.scopes.includes(scope)) &&
      (account === undefined || accountOf(page.principal) === account)
    return client === undefined ? [...this.#pages.values()].some(counts) : counts(this.#pages.get(client))
  }

  /** Who has a page open, each once, in the order they came. */
  list(): Presence[] {
    const people = new Map<string, Presence>()
    for (const { principal, since } of this.#pages.values()) {
      const known = people.get(principal.id)
      if (!known || since < known.since)
        people.set(principal.id, { principalId: principal.id, name: principal.name, kind: principal.kind, since })
    }
    return [...people.values()].sort((a, b) => a.since - b.since)
  }
}
