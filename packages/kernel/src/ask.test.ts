import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Ask, shownTo, type AskVia } from './ask'
import type { AskAnswer, AskRequest, PendingAsk } from './shared/ask'
import type { Principal, Scope } from './shared/auth'

const question: AskRequest = {
  title: '超出预算，仍要生成吗？',
  accept: '仍要生成',
  danger: true,
  origin: { kind: 'budget', label: '预算' },
  client: 'tab-1',
  fields: { count: { type: 'number', title: '张数', min: 1, max: 4, integer: true } },
}

let pages: Set<string>
let lists: PendingAsk[][]
let asks: Ask

beforeEach(() => {
  vi.useFakeTimers()
  pages = new Set(['tab-1', 'tab-2'])
  lists = []
  asks = new Ask({ present: (client) => (client === undefined ? pages.size > 0 : pages.has(client)), emit: (list) => lists.push(list) })
})

afterEach(() => {
  vi.useRealTimers()
})

/** Asks `request` and returns the answer to come with the question as pages got it. */
function asked(request: AskRequest = question, signal?: AbortSignal) {
  const answer = asks.ask(request, signal)
  const shown = asks.pending().at(-1)
  if (!shown) throw new Error('the question is not waiting')
  return { answer, id: shown.id }
}

describe('Ask', () => {
  it.each([
    ['no page is connected', new Set<string>(), undefined],
    ['the page it is for is not connected', new Set(['tab-2']), 'tab-1'],
  ])('answers unavailable at once when %s, and shows nothing', async (_, connected, client) => {
    pages = connected
    expect(await asks.ask({ ...question, client })).toEqual({ action: 'unavailable' })
    expect(lists).toEqual([])
  })

  it('accepts the answer of the page it is for, with the values checked and defaults filled in', async () => {
    const { answer, id } = asked({ ...question, fields: { ...question.fields, hd: { type: 'boolean', title: '高清', default: false } } })
    asks.answer(id, { action: 'accept', values: { count: 2 } }, 'tab-1')
    expect(await answer).toEqual({ action: 'accept', values: { count: 2, hd: false } })
  })

  it('refuses values that do not fit and keeps the question waiting for a better answer', async () => {
    const { answer, id } = asked()
    expect(() => asks.answer(id, { action: 'accept', values: { count: 9 } }, 'tab-1')).toThrow(
      expect.objectContaining({ code: 'invalid', message: '「张数」不能大于 4' }),
    )
    expect(asks.pending().map((a) => a.id)).toEqual([id])
    asks.answer(id, { action: 'decline' }, 'tab-1')
    expect(await answer).toEqual({ action: 'decline' })
  })

  it.each([
    ['another page', 'tab-2'],
    ['a caller that names no page', undefined],
  ])('refuses an answer from %s', (_, client) => {
    const { id } = asked()
    expect(() => asks.answer(id, { action: 'decline' }, client)).toThrow(expect.objectContaining({ code: 'refused' }))
    expect(asks.pending()).toHaveLength(1)
  })

  it('takes a question for no page in particular from any page, and only the first answer', async () => {
    const { answer, id } = asked({ ...question, client: undefined })
    asks.answer(id, { action: 'decline' }, 'tab-2')
    expect(() => asks.answer(id, { action: 'accept', values: { count: 1 } }, 'tab-1')).toThrow(
      expect.objectContaining({ code: 'not-found' }),
    )
    expect(await answer).toEqual({ action: 'decline' })
  })

  it('shows a question for a scope only to principals that hold it, and takes only their answer', async () => {
    const holder = (scopes: Scope[]): Principal => ({ id: scopes.join(), name: 'p', kind: 'person', scopes, createdAt: 0, expiresAt: null })
    const editor = holder(['view', 'edit', 'run'])
    const { answer, id } = asked({ ...question, client: undefined, fields: {}, scope: 'admin' })
    expect(shownTo(asks.pending(), editor, 'tab-2')).toEqual([])
    expect(() => asks.answer(id, { action: 'accept', values: {} }, 'tab-2', editor)).toThrow(expect.objectContaining({ code: 'refused' }))
    expect(shownTo(asks.pending(), holder(['admin']), 'tab-2').map((a) => a.id)).toEqual([id])
    asks.answer(id, { action: 'accept', values: {} }, 'tab-1', holder(['admin']))
    expect(await answer).toEqual({ action: 'accept', values: {} })
  })

  it('shows a question for a person only to their pages, and takes only their answer', async () => {
    const of = (account: string): Principal => ({
      id: account,
      name: account,
      kind: 'person',
      scopes: ['edit'],
      account,
      createdAt: 0,
      expiresAt: null,
    })
    const { answer, id } = asked({ ...question, client: undefined, fields: {}, account: 'a' })
    expect(shownTo(asks.pending(), of('b'), 'tab-2')).toEqual([])
    expect(() => asks.answer(id, { action: 'accept', values: {} }, 'tab-2', of('b'))).toThrow(expect.objectContaining({ code: 'refused' }))
    expect(shownTo(asks.pending(), of('a'), 'tab-1').map((a) => a.id)).toEqual([id])
    asks.answer(id, { action: 'accept', values: {} }, 'tab-1', of('a'))
    expect(await answer).toEqual({ action: 'accept', values: {} })
  })

  it('shows a question for a page to that page alone', () => {
    const page: Principal = { id: 'p', name: 'p', kind: 'person', scopes: ['edit'], createdAt: 0, expiresAt: null }
    asked()
    expect([shownTo(asks.pending(), page, 'tab-1').length, shownTo(asks.pending(), page, 'tab-2').length]).toEqual([1, 0])
  })

  it('refuses a question for no one in particular on a server’s kernel, and asks one for a person', async () => {
    const server = new Ask({ present: () => true, emit: () => undefined, accountNeeded: true })
    expect(await server.ask(question)).toEqual({ action: 'unavailable' })
    void server.ask({ ...question, account: 'a' })
    expect(server.pending()).toHaveLength(1)
  })

  it('times out when nobody answers, by its own time or after five minutes', async () => {
    const quick = asked({ ...question, timeoutMs: 1000 })
    const slow = asked()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await quick.answer).toEqual({ action: 'timeout' })
    expect(asks.pending().map((a) => a.id)).toEqual([slow.id])
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1000)
    expect(await slow.answer).toEqual({ action: 'timeout' })
  })

  it.each([
    ['below a second', 0, 1000],
    ['above an hour', 10 * 60 * 60 * 1000, 60 * 60 * 1000],
  ])('holds a time its asker gives %s to the bound', (_, timeoutMs, bound) => {
    vi.setSystemTime(10_000)
    asked({ ...question, timeoutMs })
    expect(lists.at(-1)?.[0]?.expiresAt).toBe(10_000 + bound)
  })

  it('tells pages when a question expires, not how long its asker said to wait', () => {
    vi.setSystemTime(10_000)
    asked({ ...question, timeoutMs: 1000 })
    expect(lists.at(-1)).toEqual([expect.objectContaining({ at: 10_000, expiresAt: 11_000 })])
    expect(lists.at(-1)?.[0]).not.toHaveProperty('timeoutMs')
  })

  it('cancels when its signal aborts, before or while it waits', async () => {
    const before = new AbortController()
    before.abort()
    expect(await asks.ask(question, before.signal)).toEqual({ action: 'cancel' })
    const during = new AbortController()
    const { answer } = asked(question, during.signal)
    during.abort()
    expect(await answer).toEqual({ action: 'cancel' })
  })

  it('cancels the questions cancel picks, such as those of a page that went away, and keeps the rest', async () => {
    const mine = asked()
    const other = asked({ ...question, client: 'tab-2' })
    asks.cancel((ask) => ask.client === 'tab-1')
    expect(await mine.answer).toEqual({ action: 'cancel' })
    expect(asks.pending().map((a) => a.id)).toEqual([other.id])
  })

  /** A way to the person besides the pages that records what it is given and answers with `answer`. */
  function other(answer: Promise<AskAnswer> | null) {
    const got: { ask: PendingAsk; over: AbortSignal }[] = []
    const via: AskVia = (ask, over) => {
      got.push({ ask, over })
      return answer
    }
    return { via, got }
  }

  it('with no page, puts the question the other way and takes its answer', async () => {
    pages = new Set()
    const { via, got } = other(Promise.resolve({ action: 'accept', values: { count: 2 } }))
    expect(await asks.ask(question, undefined, via)).toEqual({ action: 'accept', values: { count: 2 } })
    expect(got.map(({ ask }) => ask.title)).toEqual([question.title])
  })

  it.each<[string, Partial<AskRequest>, Promise<AskAnswer> | null]>([
    ['the other way cannot carry it', {}, null],
    [
      'it is for a scope, which no one the other way holds',
      { scope: 'admin' },
      Promise.resolve({ action: 'accept', values: { count: 1 } }),
    ],
  ])('with no page, answers unavailable at once, showing nothing, when %s', async (_, request, answer) => {
    pages = new Set()
    expect(await asks.ask({ ...question, ...request }, undefined, other(answer).via)).toEqual({ action: 'unavailable' })
    expect(lists).toEqual([])
  })

  it('leaves the question to the page when one is there', async () => {
    const { via, got } = other(Promise.resolve({ action: 'decline' }))
    const answer = asks.ask(question, undefined, via)
    asks.answer(asks.pending()[0]!.id, { action: 'accept', values: { count: 1 } }, 'tab-1')
    expect([await answer, got]).toEqual([{ action: 'accept', values: { count: 1 } }, []])
  })

  it('takes the answer of a page that comes while the question waits the other way, and tells that way it is over', async () => {
    pages = new Set()
    const { via, got } = other(new Promise<AskAnswer>(() => undefined))
    const answer = asks.ask(question, undefined, via)
    pages.add('tab-1')
    asks.answer(asks.pending()[0]!.id, { action: 'decline' }, 'tab-1')
    expect(await answer).toEqual({ action: 'decline' })
    expect(got[0]?.over.aborted).toBe(true)
  })

  it('tells the pages the waiting list, oldest first, after every change', () => {
    const first = asked()
    const second = asked()
    asks.answer(first.id, { action: 'decline' }, 'tab-1')
    expect(lists.map((list) => list.map((a) => a.id))).toEqual([[first.id], [first.id, second.id], [second.id]])
  })
})
