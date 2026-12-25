import { describe, expect, it } from 'vitest'
import type { Receipt, ReceiptEntry } from '@picreation/kernel/shared/agent'
import { receiptCounts, receiptLine, shownReceipt, spendText, walk } from './receiptText'

const usd = (amount: number) => ({ amount, currency: 'USD' })
const cny = (amount: number) => ({ amount, currency: 'CNY' })
const llm = (amount: number, billing: ReceiptEntry['billing'] = 'metered'): ReceiptEntry => ({
  kind: 'llm',
  title: '模型对话',
  cost: [usd(amount)],
  estimated: true,
  billing,
})
const tool = (title: string, ...targets: string[]): ReceiptEntry => ({ kind: 'tool', title, targets, cost: [], estimated: false })
const run = (target: string, amount: number): ReceiptEntry => ({
  kind: 'run',
  title: '生成',
  targets: [target],
  cost: [cny(amount)],
  estimated: false,
})
const total = (entries: ReceiptEntry[]) => entries.flatMap((e) => e.cost)

describe('receiptLine', () => {
  it.each<[string, Receipt['outcome'], ReceiptEntry[], [string, string]]>([
    [
      'gives the model’s share of the spend when runs spent too',
      'done',
      [llm(0.12), tool('改配方', 'a'), run('c', 1), run('c', 1)],
      ['已完成', '花费 约 US$0.12 + ¥2.00（模型 约 US$0.12）'],
    ],
    [
      'says the spend is the model’s alone when nothing else spent',
      'done',
      [llm(0.01), llm(0.01), tool('改配方')],
      ['已完成', '模型花费 约 US$0.02'],
    ],
    // The ledger names the pictures a tool was pointed at; a count taken from it would call these changes.
    [
      'counts no change for pictures a turn only ran',
      'done',
      [llm(0.01), tool('生成', 'a', 'b', 'c', 'd')],
      ['已完成', '模型花费 约 US$0.01'],
    ],
    [
      'counts no change for the picture a turn added beside',
      'done',
      [llm(0.01), tool('新建图片', 'anchor')],
      ['已完成', '模型花费 约 US$0.01'],
    ],
    ['leaves out what a plan paid for', 'done', [llm(0, 'plan')], ['已完成', '']],
    ['says a stopped turn stopped', 'aborted', [], ['已停止', '']],
    ['says a capped turn reached its cap', 'capped', [llm(1)], ['已达上限', '模型花费 约 US$1.00']],
    ['gives no estimate mark to costs that are known', 'error', [run('a', 0.5)], ['失败', '花费 ¥0.50']],
  ])('%s', (_, outcome, entries, [said, cost]) => {
    expect(receiptLine({ outcome, entries, total: total(entries) })).toEqual({ outcome: said, cost })
  })
})

it.each([
  [
    'what a turn made, changed and generated',
    { created: 2, changed: 1, generated: 1 },
    [
      ['新建', 2],
      ['改', 1],
      ['生成', 1],
    ],
  ],
  ['nothing it did not do', { created: 0, changed: 3, generated: 0 }, [['改', 3]]],
])('receiptCounts gives a chip for %s', (_, counts, chips) => {
  expect(receiptCounts(counts)).toEqual(chips)
})

it.each([
  ['the model calls against the turn cap', {}, ['模型', 'US$0.42 / US$1.00', '这一轮模型的花费 / 每轮上限']],
  [
    'and with a cap agreed to, what was spent in its currency against it, in the tip rather than as a second figure',
    { agreed: cny(5), spent: [usd(0.42), cny(2.1)] },
    ['模型', 'US$0.42 / US$1.00', '这一轮模型的花费 / 每轮上限\n全部花费 / 已同意的上限：¥2.10 / ¥5.00'],
  ],
])('spendText gives %s', (_, turn, figure) => {
  const { label, text, tip } = spendText({ model: { spent: usd(0.42), cap: usd(1) }, spent: [usd(0.42)], ...turn })
  expect([label, text, tip]).toEqual(figure)
})

describe('shownReceipt', () => {
  const receipt = (turn: string, outcome: Receipt['outcome']): Receipt => ({
    turn,
    label: `Agent：${turn}`,
    at: 0,
    outcome,
    reply: '',
    entries: [],
    total: [],
    counts: { created: 0, changed: 0, generated: 0 },
    wrote: false,
  })
  const receipts = [receipt('newest', 'done'), receipt('older', 'error'), receipt('elsewhere', 'error')]
  const prompts = [
    { turn: 'newest', text: '换成夜景' },
    { turn: 'older', text: '加一张' },
  ]
  const base = { receipts, prompts, at: -1, open: true, running: false, dismissed: new Set<string>() }
  it.each([
    ['the newest turn’s while the line is open', {}, 'newest'],
    ['the turn of the prompt walked back to, even while a turn runs', { at: 1, running: true }, 'older'],
    ['none while a turn of the page runs', { running: true }, undefined],
    ['none once dismissed', { dismissed: new Set(['newest']) }, undefined],
    ['none for a turn that ended well once the line is closed', { open: false }, undefined],
    ['a turn that failed with the line closed', { open: false, prompts: prompts.slice(1) }, 'older'],
    ['none for another page’s turn', { prompts: [] }, undefined],
  ])('shows %s', (_, given, turn) => {
    expect(shownReceipt({ ...base, ...given })?.turn).toBe(turn)
  })
})

it.each([
  ['↑ from the line being written goes to the newest prompt', -1, 1, 3, 0],
  ['↑ goes to older prompts', 0, 1, 3, 1],
  ['↑ stops at the oldest', 2, 1, 3, 2],
  ['↓ comes back to the line being written', 0, -1, 3, -1],
  ['↓ stops at the line being written', -1, -1, 3, -1],
  ['↑ stays on the line with no prompts', -1, 1, 0, -1],
] as const)('walk: %s', (_, at, by, length, to) => {
  expect(walk(at, by, length)).toBe(to)
})
