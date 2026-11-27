import type { Scope } from './shared/auth'

/**
 * Which pages are there: a page is present while its event stream is open, named by its tab's id, the same id its
 * calls carry. Without the stream a page hears nothing, so it could not see a question put to it.
 */
export class Clients {
  /**
   * Open streams per page, with the scopes of the token it opened them with: a tab may open its next stream before the
   * server notices the last one closed.
   */
  readonly #pages = new Map<string, { streams: number; scopes: readonly Scope[] }>()
  readonly #left: (client: string) => void

  /** `left` hears a page whose last stream closed. */
  constructor(left: (client: string) => void) {
    this.#left = left
  }

  /** Counts a stream of the page `client`, opened with a token of `scopes`, as open; returns what to call when it closes. */
  connect(client: string, scopes: readonly Scope[]): () => void {
    this.#pages.set(client, { streams: (this.#pages.get(client)?.streams ?? 0) + 1, scopes })
    let open = true
    return () => {
      if (!open) return
      open = false
      const page = this.#pages.get(client)
      if (page && page.streams > 1) return void this.#pages.set(client, { ...page, streams: page.streams - 1 })
      this.#pages.delete(client)
      this.#left(client)
    }
  }

  /** Whether the page `client` is there; with no client, whether any page is. With `scope`, only a page that holds it counts. */
  present(client?: string, scope?: Scope): boolean {
    const counts = (page: { scopes: readonly Scope[] } | undefined) =>
      page !== undefined && (scope === undefined || page.scopes.includes(scope))
    return client === undefined ? [...this.#pages.values()].some(counts) : counts(this.#pages.get(client))
  }
}
