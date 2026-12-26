import type { Actor } from '@picreation/core'
import { accountOf, actorOf } from './auth'
import type { Presence, Principal, Scope } from './shared/auth'

interface Page {
  streams: number
  principal: Principal
  since: number
  /** What the page last reported it has selected (`Views`). */
  selected: string[]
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
  /** What to do once each page has left (`whenLeft`). */
  readonly #leaving = new Map<string, (() => void)[]>()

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
    this.#pages.set(client, {
      streams: (page?.streams ?? 0) + 1,
      principal,
      since: page?.since ?? Date.now(),
      selected: page?.selected ?? [],
    })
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
      const waiting = this.#leaving.get(client) ?? []
      this.#leaving.delete(client)
      for (const then of waiting) then()
    }
  }

  /** Calls `then` once the page `client` has left, its last stream closed; at once when it is not there. */
  whenLeft(client: string, then: () => void): void {
    if (!this.#pages.has(client)) return then()
    this.#leaving.set(client, [...(this.#leaving.get(client) ?? []), then])
  }

  /**
   * Whether the page `client` is there; with no client, whether any page is. With `scope`, only a page that holds it
   * counts, and with `account`, only one of that person's.
   */
  present(client?: string, scope?: Scope, account?: string): boolean {
    const counts = (page: Page | undefined) =>
      page !== undefined &&
      (scope === undefined || (page.principal.kind !== 'agent' && page.principal.scopes.includes(scope))) &&
      (account === undefined || accountOf(page.principal) === account)
    return client === undefined ? [...this.#pages.values()].some(counts) : counts(this.#pages.get(client))
  }

  /** The principal of a page there whose steps are `actor`'s (`actorOf`); undefined when no such page is there. */
  principalOf(actor: Actor): Principal | undefined {
    for (const { principal } of this.#pages.values()) if (actorOf(principal) === actor) return principal
    return undefined
  }

  /** Keeps `selected` as what the page `client` has selected; who is there changes only when it differs from before. */
  select(client: string, selected: string[]): void {
    const page = this.#pages.get(client)
    if (!page || (page.selected.length === selected.length && page.selected.every((id, i) => id === selected[i]))) return
    page.selected = selected
    this.#changed(this.list())
  }

  /** Who has a page open, each once with every device and selection of theirs, in the order they came. */
  list(): Presence[] {
    const people = new Map<string, Presence>()
    for (const { principal, since, selected } of this.#pages.values()) {
      const known = people.get(principal.id) ?? {
        principalId: principal.id,
        name: principal.name,
        kind: principal.kind,
        account: accountOf(principal),
        devices: [],
        selected: [],
        since,
      }
      const { device } = principal
      if (device && !known.devices.some((d) => d.id === device.id)) known.devices.push(device)
      known.selected = [...new Set([...known.selected, ...selected])]
      known.since = Math.min(known.since, since)
      people.set(principal.id, known)
    }
    return [...people.values()].sort((a, b) => a.since - b.since)
  }
}
