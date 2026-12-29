/**
 * What each page is looking at, so an agent can work on "these" and "here": each page reports its view, and the
 * kernel keeps the latest one per page while the page is there. The kernel also sends pages what to show.
 */
import type { Scope } from './shared/auth'
import type { ClientView, ViewCommand } from './shared/view'

export interface ViewsOptions {
  /** Whether the page `client` is connected; with `account`, as one of that person's. */
  present(client: string, account?: string, scope?: Scope): boolean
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

/** Only a page where the destination exists can take a hint. */
export interface PageNeeds {
  client?: string
  scope?: Scope
  desktop?: 'local' | 'either'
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
    return kept && this.#options.present(client) ? { client, view: kept.view } : undefined
  }

  /**
   * The view of the page the person `account` focused last, for a caller that came from no page, such as their external
   * agent; with none of theirs ever focused, of the one that reported last. On a server others have pages open too,
   * which say nothing of what this person is at.
   */
  active(account: string, needs?: PageNeeds): PageView | undefined {
    let best: [string, Kept] | undefined
    for (const entry of this.#kept) {
      if (needs ? !this.#canShow(entry[0], account, needs) : !this.#options.present(entry[0], account)) continue
      const [kept, top] = [entry[1], best?.[1]]
      if (!top || kept.focusedAt > top.focusedAt || (kept.focusedAt === top.focusedAt && kept.reportedAt > top.reportedAt)) best = entry
    }
    return best && { client: best[0], view: best[1].view }
  }

  /** Drops the view of a page that left. */
  forget(client: string): void {
    this.#kept.delete(client)
  }

  #canShow(client: string, account: string, needs: PageNeeds): boolean {
    if (needs.client !== undefined && needs.client !== client) return false
    if (!this.#options.present(client, account, 'edit')) return false
    if (needs.scope && !this.#options.present(client, account, needs.scope)) return false
    if (!needs.desktop) return true
    const shell = this.#kept.get(client)?.view.shell
    return needs.desktop === 'either' ? !!shell : shell === needs.desktop
  }

  /** Recheck the person as well as the page: the same tab could have signed in again since it reported. */
  command(command: ViewCommand, needs: PageNeeds = {}): boolean {
    if (!this.#canShow(command.client, command.account, needs)) return false
    this.#options.emit(command)
    return true
  }
}
