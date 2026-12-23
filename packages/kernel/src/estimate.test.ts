import { describe, expect, it } from 'vitest'
import type { CheckResult } from '@picreation/plugin-api'
import type { Job } from './backend'
import { estimate } from './estimate'
import { defaultRecipe } from './shared/image'

const none = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
const job = (model: string, count: number): Job => ({
  node: 'n',
  recipe: { ...defaultRecipe({ model, tier: 'high', width: 64, height: 64, count }, none), model },
  inputs: [],
})

describe('estimate', () => {
  it.each([
    [
      'a priced model costs its check times the pictures it makes',
      'cloud',
      () => Promise.resolve({ ok: true, cost: { amount: 0.25, currency: 'CNY' } }),
      { amount: 0.75, currency: 'CNY' },
      1,
    ],
    ['a priced model whose check names no cost has none', 'cloud', () => Promise.resolve({ ok: true }), undefined, 1],
    ['a priced model whose check fails has none', 'cloud', () => Promise.reject(new Error('引擎启动中')), undefined, 1],
    [
      'a model with no price has none, and its backend is not asked',
      'local',
      () => Promise.resolve({ ok: true, cost: { amount: 1, currency: 'CNY' } }),
      null,
      0,
    ],
  ])('%s', async (_, model, check: () => Promise<CheckResult>, expected, calls) => {
    let checked = 0
    const cost = await estimate(job(model, 3), {
      priced: (j) => j.recipe.model === 'cloud',
      check: () => {
        checked++
        return check()
      },
    })
    expect(cost).toEqual(expected)
    expect(checked).toBe(calls)
  })
})
