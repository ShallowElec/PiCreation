import { describe, expect, it } from 'vitest'
import type { CheckResult } from '@picreation/plugin-api'
import type { Job } from './backend'
import { dearer, estimate } from './estimate'
import { defaultRecipe } from './shared/image'
import { priceOf, type ShownPrice } from './shared/places'

const none = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
const job = (model: string, count: number): Job => ({
  node: 'n',
  recipe: { ...defaultRecipe({ model, tier: 'high', width: 64, height: 64, count }, none), model },
  inputs: [],
})

const yuan = (amount: number) => ({ amount, currency: 'CNY' })

describe('estimate', () => {
  it.each([
    [
      'a priced model costs its check times the pictures it makes',
      'cloud',
      () => Promise.resolve({ ok: true, cost: { amount: 0.25, currency: 'CNY' } }),
      { cost: { amount: 0.75, currency: 'CNY' } },
      1,
    ],
    ['a priced model whose check names no cost has none', 'cloud', () => Promise.resolve({ ok: true }), {}, 1],
    ['a priced model whose check fails has nothing to say of it', 'cloud', () => Promise.reject(new Error('引擎启动中')), undefined, 1],
    [
      'a model with no price has none, and its backend is not asked',
      'local',
      () => Promise.resolve({ ok: true, cost: { amount: 1, currency: 'CNY' } }),
      null,
      0,
    ],
  ])('%s', async (_, model, check: () => Promise<CheckResult>, expected, calls) => {
    let checked = 0
    const price = await estimate(job(model, 3), {
      priced: (j) => j.recipe.model === 'cloud',
      check: () => {
        checked++
        return check()
      },
    })
    expect(price).toEqual(expected)
    expect(checked).toBe(calls)
  })
})

describe('dearer', () => {
  it.each<[string, ShownPrice | null, number | undefined, string | null]>([
    ['goes on at the price shown', { cost: yuan(0.6) }, 0.3, null],
    ['goes on at 2 % more, as sizes are rounded', { cost: yuan(0.6) }, 0.306, null],
    ['goes on at less', { cost: yuan(0.6) }, 0.1, null],
    ['stops at more', { cost: yuan(0.6) }, 0.31, '运行前显示的是 ¥0.60'],
    ['stops where the price shown is known no more', { cost: yuan(0.6) }, undefined, '现在的价格未知，运行前显示的是 ¥0.60'],
    ['stops where a price is known that was not', {}, 0.3, '运行前未显示价格'],
    ['goes on where the page said that the price is not known', {}, undefined, null],
    ['stops where nothing was shown', null, 0.3, '运行前未显示价格'],
    ['stops where nothing was shown, though the price is not known', null, undefined, '运行前未显示价格'],
    ['goes on where nothing was shown and it costs nothing', null, 0, null],
  ])('%s', async (_, told, now, why) => {
    const check = () => Promise.resolve({ ok: true, ...(now === undefined ? {} : { cost: yuan(now) }) })
    expect((await dearer(job('cloud', 2), told, check))?.why ?? null).toBe(why)
  })

  it('fails as the check does that refuses the picture', async () => {
    const check = () => Promise.resolve({ ok: false, reason: '不支持 4K' })
    await expect(dearer(job('cloud', 1), { cost: yuan(1) }, check)).rejects.toThrow('不支持 4K')
  })
})

describe('dearer, on a server that charges by the time', () => {
  const shown = (rate: number, cost?: number): ShownPrice =>
    priceOf(job('server', 2).recipe, 2, { rate: yuan(rate), ...(cost === undefined ? {} : { cost: yuan(cost / 2) }) })
  /** What one picture of 64 × 64 takes there now, by the last runs, where that is known; a larger one takes longer by its size. */
  it.each<[string, ShownPrice, Partial<Job['recipe']>, number | undefined, string | null]>([
    ['goes on where only what a picture takes there grew', shown(2, 0.04), {}, 0.03, null],
    ['goes on where only the price of an hour was shown', shown(2), {}, 0.03, null],
    ['goes on where only the price of an hour is known, then and now', shown(2), {}, undefined, null],
    ['stops where an hour costs more', shown(1.5, 0.04), {}, 0.03, '运行前显示的是 ¥0.04'],
    ['stops where an hour costs more and nothing else is known', shown(1.5), {}, undefined, '显卡费率从 ¥1.50 涨到 ¥2.00/显卡小时'],
    ['stops where the picture is larger than the one shown', shown(2, 0.04), { width: 128 }, 0.03, '运行前显示的是 ¥0.04'],
    ['stops where more pictures are asked for', shown(2, 0.04), { count: 3 }, 0.03, '运行前显示的是 ¥0.04'],
  ])('%s', async (_, told, change, each, why) => {
    const asked = job('server', 2)
    const now = await dearer({ recipe: { ...asked.recipe, ...change } }, told, ({ width }) =>
      Promise.resolve({ ok: true, rate: yuan(2), ...(each === undefined ? {} : { cost: yuan((each * width) / 64) }) }),
    )
    expect(now?.why ?? null).toBe(why)
  })
})
