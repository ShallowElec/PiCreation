/**
 * The kernel's questions to the person at a page, for its own services: whoever needs a yes asks here and waits. It
 * fails closed: a question no page can see, and no other way reaches, is `unavailable` at once, and one nobody answers
 * ends as `timeout`, so a caller that goes ahead only on `accept` never acts without the user.
 */
import { randomUUID } from 'node:crypto'
import { callUnderWay, type CallRecord } from './activity'
import { accountOf, refusal } from './auth'
import type { Principal, Scope } from './shared/auth'
import { validateAnswer, type AskAnswer, type AskReply, type AskRequest, type PendingAsk } from './shared/ask'
import { KernelError } from './shared/rpc'

/** How long a question waits when its asker gives no time: long enough to read a cost table, short enough to free a run. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000
/**
 * The bounds of an asker's own time: a shorter question ends before anyone could read it, and a longer one holds what
 * its run would spend, and the call that waits on it, past any use.
 */
const MIN_TIMEOUT_MS = 1000
const MAX_TIMEOUT_MS = 60 * 60 * 1000

/**
 * Another way to the person than a page, such as the MCP client of the agent that asks: it puts `ask` to them and gives
 * their answer, which counts as a page's does, or gives null when it cannot carry this question. `over` aborts once the
 * question ends another way, a page's answer or the timeout among them. Its answer never rejects.
 */
export type AskVia = (ask: PendingAsk, over: AbortSignal) => Promise<AskAnswer> | null

export interface AskOptions {
  /**
   * Whether the page `client` is connected; with no client, whether any page is. With `scope`, one whose token holds it;
   * with `account`, one of that person's.
   */
  present(client?: string, scope?: Scope, account?: string): boolean
  /** Hands every question still waiting, oldest first, to the pages after each change. */
  emit(list: PendingAsk[]): void
  /** Refuses a question for no one in particular (`AskRequest.account`), as a server's kernel does. */
  accountNeeded?: boolean
}

/** Whether `principal` may answer `ask`; an in-process caller, with none, may answer any. */
const mayAnswer = (ask: Pick<AskRequest, 'scope' | 'account'>, principal: Principal | undefined) =>
  (ask.scope === undefined || refusal(principal, ask.scope) === null) &&
  (principal === undefined || ask.account === undefined || ask.account === accountOf(principal))

/**
 * The questions of `list` that the page `client` of `principal` may answer, the only ones it is shown; all of them for
 * an in-process caller.
 */
export const shownTo = (list: PendingAsk[], principal: Principal | undefined, client: string | undefined): PendingAsk[] =>
  principal === undefined ? list : list.filter((ask) => mayAnswer(ask, principal) && (ask.client === undefined || ask.client === client))

export class Ask {
  readonly #options: AskOptions
  readonly #open = new Map<string, { ask: PendingAsk; end(answer: AskAnswer): void }>()

  constructor(options: AskOptions) {
    this.#options = options
  }

  /**
   * Asks and waits for the answer; never rejects. Aborting `signal` ends the question as `cancel`. With no page to ask,
   * it goes `via` instead, when given; a page that comes meanwhile is shown it too, and the first answer wins. A
   * question for a scope never goes `via`: whoever answers there is not a page that holds it.
   */
  async ask(request: AskRequest, signal?: AbortSignal, via?: AskVia): Promise<AskAnswer> {
    const at = Date.now()
    // Whatever tool call it is asked for: about a delete, a plan, or what a run costs.
    const call = callUnderWay.getStore()
    const answer = await this.#ask(request, signal, via, call)
    call?.answered(answer.action, Date.now() - at)
    return answer
  }

  #ask(request: AskRequest, signal?: AbortSignal, via?: AskVia, call?: CallRecord): Promise<AskAnswer> {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' })
    if (this.#options.accountNeeded && request.account === undefined) return Promise.resolve({ action: 'unavailable' })
    const shown = this.#options.present(request.client, request.scope, request.account)
    const { timeoutMs: asked = DEFAULT_TIMEOUT_MS, ...rest } = request
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, asked))
    const at = Date.now()
    const ask: PendingAsk = { ...rest, id: randomUUID(), at, expiresAt: at + timeoutMs }
    const over = new AbortController()
    const elsewhere = shown || request.scope !== undefined ? null : (via?.(ask, over.signal) ?? null)
    if (!shown && !elsewhere) return Promise.resolve({ action: 'unavailable' })
    const settled = call?.asked(ask.id)
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.#end(ask.id, { action: 'timeout' }), timeoutMs)
      const abort = () => this.#end(ask.id, { action: 'cancel' })
      signal?.addEventListener('abort', abort, { once: true })
      this.#open.set(ask.id, {
        ask,
        end(answer) {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          over.abort()
          settled?.()
          resolve(answer)
        },
      })
      this.#changed()
      void elsewhere?.then((answer) => this.#end(ask.id, answer))
    })
  }

  /**
   * The answer of the page `client`, which calls as `principal`, to the question `id`. Refused when no page is named,
   * the question is for another page, another person or a scope the principal lacks, when it is over (the first answer wins), and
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

  /** Every question still waiting, oldest first; `shownTo` picks those a page is shown. */
  pending(): PendingAsk[] {
    return [...this.#open.values()].map(({ ask }) => ask)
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
