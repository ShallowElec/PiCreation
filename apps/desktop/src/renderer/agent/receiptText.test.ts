import { expect, it } from 'vitest'
import { spendText, walk } from './receiptText'

const usd = (amount: number) => ({ amount, currency: 'USD' })
const cny = (amount: number) => ({ amount, currency: 'CNY' })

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
