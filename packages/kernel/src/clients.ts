import type { Actor } from '@picreation/core'
import { accountOf, actorOf } from './auth'
import type { Presence, Principal, Scope } from './shared/auth'

interface Page {
  identity: string
  since: number
  /** What the page last reported it has selected (`Views`). */
  selected: string[]
}

interface Stream {
  principal: Principal
  page: Page
}

/**
 * Which pages are there: a page is present while its event stream is open, named by its tab's id, the same id its
 * calls carry. Without the stream a page hears nothing, so it could not see a question put to it.
 */
export class Clients {
  /** A reconnect can overlap its previous stream. Unrelated tokens can also present the same tab id. */
  readonly #pages = new Map<string, Stream[]>()
  readonly #left: (client: string) => void
  readonly #changed: (present: Presence[]) => void
  readonly #principalLeft: ((client: string, principal: Principal) => void) | undefined
  /** What to do once each page has left (`whenLeft`). */
  readonly #leaving = new Map<string, (() => void)[]>()

  /**
   * `left` hears when a tab id has no streams left, `principalLeft` when one principal has none there.
   * `changed` also fires on every open so the new stream learns who is there.
   */
  constructor(
    left: (client: string) => void,
    changed: (present: Presence[]) => void,
    principalLeft?: (client: string, principal: Principal) => void,
  ) {
    this.#left = left
    this.#changed = changed
    this.#principalLeft = principalLeft
  }

  /** Counts a stream of the page `client`, opened with `principal`'s token, as open; returns what to call when it closes. */
  connect(client: string, principal: Principal): () => void {
    const streams = this.#pages.get(client) ?? []
    const identity = JSON.stringify([accountOf(principal), principal.id])
    const page = streams.find((s) => s.page.identity === identity)?.page ?? { identity, since: Date.now(), selected: [] }
    const stream = { principal, page }
    streams.push(stream)
    this.#pages.set(client, streams)
    this.#changed(this.list())
    return () => {
      const index = streams.indexOf(stream)
      if (index < 0) return
      streams.splice(index, 1)
      if (streams.some((s) => s.page === page)) {
        if (principal.device && !streams.some((s) => s.page === page && s.principal.device?.id === principal.device?.id))
          this.#changed(this.list())
        return
      }
      const last = !streams.length
      if (last) this.#pages.delete(client)
      this.#principalLeft?.(client, principal)
      if (last) this.#left(client)
      this.#changed(this.list())
      if (!last) return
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
   * counts. All supplied filters must match the same open stream.
   */
  present(client?: string, scope?: Scope, account?: string, principalId?: string): boolean {
    const counts = ({ principal }: Stream) =>
      (principalId === undefined || principal.id === principalId) &&
      (scope === undefined || (principal.kind !== 'agent' && principal.scopes.includes(scope))) &&
      (account === undefined || accountOf(principal) === account)
    if (client !== undefined) return this.#pages.get(client)?.some(counts) ?? false
    for (const streams of this.#pages.values()) if (streams.some(counts)) return true
    return false
  }

  /** A view report carries only a tab id, so it cannot choose between different principals. */
  unambiguous(client: string): boolean {
    const streams = this.#pages.get(client)
    return streams !== undefined && streams.every((stream) => stream.page === streams[0]?.page)
  }

  *#streams(): Iterable<Stream> {
    for (const streams of this.#pages.values()) yield* streams
  }

  /** The principal of a page there whose steps are `actor`'s (`actorOf`); undefined when no such page is there. */
  principalOf(actor: Actor): Principal | undefined {
    for (const { principal } of this.#streams()) if (actorOf(principal) === actor) return principal
    return undefined
  }

  /** Keeps `selected` as what the page `client` has selected; who is there changes only when it differs from before. */
  select(client: string, selected: string[]): void {
    const page = this.#pages.get(client)?.[0]?.page
    if (!page || !this.unambiguous(client)) return
    if (page.selected.length === selected.length && page.selected.every((id, i) => id === selected[i])) return
    page.selected = selected
    this.#changed(this.list())
  }

  /** Who has a page open, each once with every device and selection of theirs, in the order they came. */
  list(): Presence[] {
    const people = new Map<string, Presence>()
    for (const { principal, page } of this.#streams()) {
      const { identity, since, selected } = page
      const known = people.get(identity) ?? {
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
      people.set(identity, known)
    }
    return [...people.values()].sort((a, b) => a.since - b.since)
  }
}
