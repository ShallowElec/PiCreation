import { describe, expect, it } from 'vitest'
import { money, needsText, priceText } from './labels'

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

describe('priceText', () => {
  it.each([
    [{ tier: 'standard', amount: 0.04, currency: 'USD', per: 'run' as const }, 'US$0.04/次'],
    [{ tier: 'standard', amount: 0.9936, currency: 'CNY', per: 'second' as const }, '¥0.994/秒'],
    [{ tier: 'standard', amount: 0.025, currency: 'USD', per: 'megapixel' as const }, 'US$0.025/百万像素'],
  ])('shows %j as %s', (price, text) => {
    expect(priceText(price)).toBe(text)
  })
})

describe('needsText', () => {
  it.each([
    ['API 密钥', '需要 API 密钥'],
    ['区域', '需要区域'],
  ])('says what a backend needs from the credential %s', (missing, text) => {
    expect(needsText(missing)).toBe(text)
  })
})
