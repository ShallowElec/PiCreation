/**
 * The kernel's questions to the person at a page, for its own services: whoever needs a yes asks here and waits. It
 * fails closed: a question no page can see is `unavailable` at once, and one nobody answers ends as `timeout`, so a
 * caller that goes ahead only on `accept` never acts without the user.
 */
import { randomUUID } from 'node:crypto'
import { refusal } from './auth'
import type { Principal, Scope } from './shared/auth'
import { validateAnswer, type AskAnswer, type AskReply, type AskRequest, type PendingAsk } from './shared/ask'
import { KernelError } from './shared/rpc'

/** How long a question waits when its asker gives no time: long enough to read a cost table, short enough to free a run. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

export interface AskOptions {
  /** Whether the page `client` is connected; with no client, whether any page is. With `scope`, one whose token holds it. */
  present(client?: string, scope?: Scope): boolean
  /** Hands every question still waiting, oldest first, to the pages after each change. */
  emit(list: PendingAsk[]): void
}

/** Whether `principal` may answer `ask`; an in-process caller, with none, may answer any. */
const mayAnswer = (ask: Pick<AskRequest, 'scope'>, principal: Principal | undefined) =>
  ask.scope === undefined || refusal(principal, ask.scope) === null

/** The questions of `list` that `principal` may answer, the only ones its pages are shown. */
export const shownTo = (list: PendingAsk[], principal: Principal | undefined): PendingAsk[] =>
  list.filter((ask) => mayAnswer(ask, principal))

export class Ask {
  readonly #options: AskOptions
  readonly #open = new Map<string, { ask: PendingAsk; end(answer: AskAnswer): void }>()

  constructor(options: AskOptions) {
    this.#options = options
  }

  /** Asks and waits for the answer; never rejects. Aborting `signal` ends the question as `cancel`. */
  ask(request: AskRequest, signal?: AbortSignal): Promise<AskAnswer> {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' })
    if (!this.#options.present(request.client, request.scope)) return Promise.resolve({ action: 'unavailable' })
    const { timeoutMs = DEFAULT_TIMEOUT_MS, ...shown } = request
    const at = Date.now()
    const ask: PendingAsk = { ...shown, id: randomUUID(), at, expiresAt: at + timeoutMs }
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#end(ask.id, { action: 'timeout' }), timeoutMs)
      const abort = () => this.#end(ask.id, { action: 'cancel' })
      signal?.addEventListener('abort', abort, { once: true })
      this.#open.set(ask.id, {
        ask,
        end(answer) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          resolve(answer)
        },
      })
      this.#changed()
    })
  }

  /**
   * The answer of the page `client`, which calls as `principal`, to the question `id`. Refused when no page is named,
   * the question is for another page or for a scope the principal lacks, when it is over (the first answer wins), and
   * when the values do not fit its fields, which leaves it waiting for a better answer.
   */
  answer(id: string, reply: AskReply, client: string | undefined, principal?: Principal): void {
    const open = this.#open.get(id)
    if (!open) throw new KernelError('not-found', '这个询问已经结束')
    if (client === undefined || (open.ask.client !== undefined && open.ask.client !== client) || !mayAnswer(open.ask, principal))
      throw new KernelError('refused', '这个询问不是问这个页面的')
    if (reply.action === 'decline') return this.#end(id, { action: 'decline' })
    const checked = validateAnswer(open.ask.fields ?? {}, reply.values)
    if (!checked.ok) throw new KernelError('invalid', checked.error)
    this.#end(id, { action: 'accept', values: checked.values })
  }

  /** Ends every waiting question `which` picks as `cancel`, such as those of a page that went away. */
  cancel(which: (ask: PendingAsk) => boolean): void {
    for (const { ask } of [...this.#open.values()].filter(({ ask }) => which(ask))) this.#end(ask.id, { action: 'cancel' })
  }

  /** The questions still waiting that `principal` may answer, oldest first; all of them for an in-process caller. */
  pending(principal?: Principal): PendingAsk[] {
    return shownTo(
      [...this.#open.values()].map(({ ask }) => ask),
      principal,
    )
  }

  #end(id: string, answer: AskAnswer): void {
    const open = this.#open.get(id)
    if (!open) return
    this.#open.delete(id)
    open.end(answer)
    this.#changed()
  }

  #changed(): void {
    this.#options.emit(this.pending())
  }
}
