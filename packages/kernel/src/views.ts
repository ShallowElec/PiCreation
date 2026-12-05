/**
 * What each page is looking at, so an agent can work on "these" and "here": each page reports its view, and the
 * kernel keeps the latest one per page while the page is there. The kernel also sends pages what to show.
 */
import type { ClientView, ViewCommand } from './shared/view'

export interface ViewsOptions {
  /** Whether the page `client` is connected. */
  present(client: string): boolean
  /** Hands a command to the pages; only the one it names acts on it. */
  emit(command: ViewCommand): void
  /** Hears what the page `client` has selected, with each view it reports, so others see it among who is there. */
  selected?(client: string, selection: string[]): void
}

/** A page's latest view, with the page it is of. */
export interface PageView {
  client: string
  view: ClientView
}

interface Kept {
  view: ClientView
  /** The report, counted, at which the page last had the focus; 0 if it never had. */
  focusedAt: number
  reportedAt: number
}

export class Views {
  readonly #options: ViewsOptions
  readonly #kept = new Map<string, Kept>()
  #reports = 0

  constructor(options: ViewsOptions) {
    this.#options = options
  }

  /**
   * Keeps `view` as what the page `client` looks at. A report from a page whose stream is not open is dropped: nothing
   * would forget it, and the page reports again once its stream is back.
   */
  report(client: string, view: ClientView): void {
    if (!this.#options.present(client)) return
    const reportedAt = ++this.#reports
    const focusedAt = view.focused ? reportedAt : (this.#kept.get(client)?.focusedAt ?? 0)
    this.#kept.set(client, { view, focusedAt, reportedAt })
    this.#options.selected?.(client, view.selection)
  }

  of(client: string): PageView | undefined {
    const kept = this.#kept.get(client)
    return kept && { client, view: kept.view }
  }

  /**
   * The view of the page focused last, for a caller that came from no page, such as an external agent; with no page
   * ever focused, of the page that reported last.
   */
  active(): PageView | undefined {
    let best: [string, Kept] | undefined
    for (const entry of this.#kept) {
      const [kept, top] = [entry[1], best?.[1]]
      if (!top || kept.focusedAt > top.focusedAt || (kept.focusedAt === top.focusedAt && kept.reportedAt > top.reportedAt)) best = entry
    }
    return best && { client: best[0], view: best[1].view }
  }

  /** Drops the view of a page that left. */
  forget(client: string): void {
    this.#kept.delete(client)
  }

  /** Sends `command` to its page; false when that page is not there to act on it. */
  command(command: ViewCommand): boolean {
    if (!this.#options.present(command.client)) return false
    this.#options.emit(command)
    return true
  }
}
