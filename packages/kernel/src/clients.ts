/**
 * Which pages are there: a page is present while its event stream is open, named by its tab's id, the same id its
 * calls carry. Without the stream a page hears nothing, so it could not see a question put to it.
 */
export class Clients {
  /** Open streams per page: a tab may open its next stream before the server notices the last one closed. */
  readonly #streams = new Map<string, number>()
  readonly #left: (client: string) => void

  /** `left` hears a page whose last stream closed. */
  constructor(left: (client: string) => void) {
    this.#left = left
  }

  /** Counts a stream of the page `client` as open; returns what to call when it closes. */
  connect(client: string): () => void {
    this.#streams.set(client, (this.#streams.get(client) ?? 0) + 1)
    let open = true
    return () => {
      if (!open) return
      open = false
      const left = (this.#streams.get(client) ?? 1) - 1
      if (left > 0) return void this.#streams.set(client, left)
      this.#streams.delete(client)
      this.#left(client)
    }
  }

  /** Whether the page `client` is there; with no client, whether any page is. */
  present(client?: string): boolean {
    return client === undefined ? this.#streams.size > 0 : this.#streams.has(client)
  }
}
