/**
 * The kernel's questions to the person at a page, for its own services: whoever needs a yes asks here and waits. It
 * fails closed: a question no page can see, and no other way reaches, is `unavailable` at once, and one nobody answers
 * ends as `timeout`, so a caller that goes ahead only on `accept` never acts without the user.
 */
import { randomUUID } from 'node:crypto'
import { refusal } from './auth'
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

  /**
   * Asks and waits for the answer; never rejects. Aborting `signal` ends the question as `cancel`. With no page to ask,
   * it goes `via` instead, when given; a page that comes meanwhile is shown it too, and the first answer wins. A
   * question for a scope never goes `via`: whoever answers there is not a page that holds it.
   */
  ask(request: AskRequest, signal?: AbortSignal, via?: AskVia): Promise<AskAnswer> {
    if (signal?.aborted) return Promise.resolve({ action: 'cancel' })
    const shown = this.#options.present(request.client, request.scope)
    const { timeoutMs: asked = DEFAULT_TIMEOUT_MS, ...rest } = request
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, asked))
    const at = Date.now()
    const ask: PendingAsk = { ...rest, id: randomUUID(), at, expiresAt: at + timeoutMs }
    const over = new AbortController()
    const elsewhere = shown || request.scope !== undefined ? null : (via?.(ask, over.signal) ?? null)
    if (!shown && !elsewhere) return Promise.resolve({ action: 'unavailable' })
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
          resolve(answer)
        },
      })
      this.#changed()
      void elsewhere?.then((answer) => this.#end(ask.id, answer))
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
