import { describe, expect, it } from 'vitest'
import { money } from './labels'

describe('money', () => {
  it.each([
    [{ amount: 0.5, currency: 'CNY' }, '¥0.50'],
    [{ amount: 0.035, currency: 'USD' }, 'US$0.035'],
    [{ amount: 12.5, currency: 'CNY' }, '¥12.50'],
    [{ amount: 120, currency: 'credits' }, '120 credits'],
  ])('shows %j as %s', (cost, text) => {
    expect(money(cost)).toBe(text)
  })
})
