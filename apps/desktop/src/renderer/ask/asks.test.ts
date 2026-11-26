import type { AskField, PendingAsk } from '@picreation/kernel/shared/ask'
import { describe, expect, it } from 'vitest'
import { buttons, initialDrafts, keyAnswer, safeChoice, safeLink, secondsLeft, valuesOf, visibleAsks, type KeyAt } from './asks'

const ask = (id: string, at: number, more: Partial<PendingAsk> = {}): PendingAsk => ({
  id,
  at,
  expiresAt: at + 300_000,
  title: id,
  accept: '好',
  origin: { kind: 'agent', label: 'Agent' },
  ...more,
})

describe('visibleAsks', () => {
  const mine = ask('mine', 3, { client: 'tab' })
  const anyone = ask('anyone', 1)
  const other = ask('other', 2, { client: 'other tab' })
  it.each([
    ['shows those put to this tab or to any, oldest first', [mine, other, anyone], new Set<string>(), ['anyone', 'mine']],
    ['leaves out one this tab answered before the list drops it', [anyone, mine], new Set(['anyone']), ['mine']],
  ])('%s', (_, asks, answered, ids) => {
    expect(visibleAsks(asks, 'tab', answered).map((a) => a.id)).toEqual(ids)
  })
})

it.each([
  ['an ordinary question says yes first and by default', false, 'accept', ['好', '取消']],
  ['a question that cannot be taken back says no first and by default', true, 'decline', ['不要', '好']],
])('%s', (_, danger, safe, labels) => {
  const question = ask('q', 0, { danger, ...(danger ? { decline: '不要' } : {}) })
  expect(safeChoice(question)).toBe(safe)
  expect(buttons(question).map((b) => b.label)).toEqual(labels)
})

describe('keyAnswer', () => {
  const plain = ask('plain', 0)
  const danger = ask('danger', 0, { danger: true })
  const nowhere: KeyAt = { elsewhere: false, choice: null, radio: false }
  const press = (key: string, more: { repeat?: boolean; isComposing?: boolean } = {}) => ({
    key,
    repeat: false,
    isComposing: false,
    ...more,
  })
  it.each([
    ['Enter with yes focused on a danger question says no', danger, press('Enter'), { ...nowhere, choice: 'accept' }, 'decline'],
    ['Enter with no focused presses that button', plain, press('Enter'), { ...nowhere, choice: 'decline' }, 'native'],
    ['Enter in a field gives the safe answer', plain, press('Enter'), nowhere, 'accept'],
    ['Enter in a field of a danger question gives the safe answer', danger, press('Enter'), nowhere, 'decline'],
    ['Enter on a choice picks it', plain, press('Enter'), { ...nowhere, radio: true }, 'native'],
    ['Enter picking a word in an input method stays there', plain, press('Enter', { isComposing: true }), nowhere, 'native'],
    ['Enter in a field elsewhere on the page stays there', plain, press('Enter'), { ...nowhere, elsewhere: true }, 'native'],
    ['a held Enter does not answer', plain, press('Enter', { repeat: true }), { ...nowhere, choice: 'accept' }, null],
    ['Escape says no', plain, press('Escape'), { ...nowhere, choice: 'accept' }, 'decline'],
    ['a held Escape does not answer', plain, press('Escape', { repeat: true }), nowhere, null],
    ['any other key stays with the focus', plain, press('a'), nowhere, 'native'],
  ] as const)('%s', (_, question, key, at, result) => {
    expect(keyAnswer(question, key, at)).toBe(result)
  })
})

describe('valuesOf', () => {
  const fields: Record<string, AskField> = {
    name: { type: 'text', title: '名字' },
    key: { type: 'secret', title: '密钥' },
    count: { type: 'number', title: '张数', default: 2, integer: true },
    sure: { type: 'boolean', title: '确定' },
    size: { type: 'choice', title: '尺寸', options: [{ value: 'big', title: '大' }], default: 'big' },
  }
  const filled = { name: 'a', key: 'k', count: '3', sure: true, size: 'big' }
  it.each([
    ['types each value as its field takes it', filled, { ok: true, values: { name: 'a', key: 'k', count: 3, sure: true, size: 'big' } }],
    ['an emptied number takes its default', { ...filled, count: ' ' }, { ok: true, values: { ...filled, count: 2 } }],
    ['an empty text with no default is not filled in', { ...filled, name: '' }, { ok: false, error: '「名字」还没有填' }],
    ['an empty secret is not filled in', { ...filled, key: '' }, { ok: false, error: '「密钥」还没有填' }],
    ['a number that is not one is refused', { ...filled, count: '3张' }, { ok: false, error: '「张数」要填数字' }],
  ])('%s', (_, drafts, result) => {
    expect(valuesOf(fields, drafts)).toEqual(result)
  })

  it('starts each field at its default, a secret always empty', () => {
    expect(initialDrafts(fields)).toEqual({ name: '', key: '', count: '2', sure: false, size: 'big' })
  })
})

it.each([
  ['https://example.com/docs', 'https://example.com/docs'],
  ['javascript:alert(1)', null],
  ['http://example.com', null],
  ['not a link', null],
])('a link to %s opens as %s', (url, href) => {
  expect(safeLink(url)).toBe(href)
})

it.each([
  [31_000, null],
  [30_000, 30],
  [1_200, 2],
  [-5_000, 0],
])('with %i ms left the card counts down %s seconds', (left, seconds) => {
  expect(secondsLeft(ask('q', 0, { expiresAt: 100_000 }), 100_000 - left)).toBe(seconds)
})
