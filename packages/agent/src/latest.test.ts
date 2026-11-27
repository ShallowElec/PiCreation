import { describe, expect, it } from 'vitest'
import { latestModel } from './latest'

const opus = { pattern: '^claude-opus-(\\d+)(?:-(\\d{1,2}))?$', fallback: 'claude-opus-5-5' }
const routedOpus = { pattern: '^anthropic/claude-opus-(\\d+)(?:\\.(\\d+))?$', fallback: 'anthropic/claude-opus-5.5' }
const list = (...ids: string[]) => ids.map((id) => ({ id }))
const model = (id: string, output: number) => ({ id, cost: { output } })

describe('latestModel', () => {
  it.each([
    ['a minor version over its major alone', opus, list('claude-opus-5', 'claude-opus-5-5', 'claude-opus-4-8'), 'claude-opus-5-5'],
    ['a higher major over a higher minor', opus, list('claude-opus-4-8', 'claude-opus-5'), 'claude-opus-5'],
    ['minor versions as numbers, not text', opus, list('claude-opus-4-10', 'claude-opus-4-9'), 'claude-opus-4-10'],
    [
      'the family over dated snapshots',
      opus,
      list('claude-opus-4-5-20251101', 'claude-opus-5-20261201', 'claude-opus-4-8', 'claude-opus-5'),
      'claude-opus-5',
    ],
    ['the family over other families', opus, list('claude-fable-5-2', 'claude-sonnet-5-5', 'claude-opus-4-8'), 'claude-opus-4-8'],
    [
      'an OpenRouter id over batch and alias ids',
      routedOpus,
      list('anthropic/claude-opus-5.5:batch', '~anthropic/claude-opus-latest', 'anthropic/claude-opus-5', 'anthropic/claude-opus-4.8'),
      'anthropic/claude-opus-5',
    ],
    ['the newest OpenRouter Opus', routedOpus, list('anthropic/claude-opus-5', 'anthropic/claude-opus-5.5'), 'anthropic/claude-opus-5.5'],
  ])('picks %s', (_, rule, models, expected) => {
    expect(latestModel(models, rule)).toBe(expected)
  })

  it('falls back only while the list is empty', () => {
    expect(latestModel([], opus)).toBe('claude-opus-5-5')
    expect(() => latestModel(list('claude-sonnet-5-5'), opus)).toThrow('no model in the list matches')
  })

  it.each([
    ['a minor version over its major alone', [model('qwen3-235b', 2), model('qwen3.5-27b', 1)], 'qwen3.5-27b'],
    ['a version over a size', [model('gpt-oss-120b', 1), model('glm-5.3', 1)], 'glm-5.3'],
    ['a version over a date', [model('magistral-small-2509', 2), model('mistral-medium-3.5', 2)], 'mistral-medium-3.5'],
    ['a model over its dearer variant', [model('k3.1-pro-highspeed', 20), model('k3.1-pro', 10)], 'k3.1-pro'],
    ['a model over its cheaper variant', [model('glm-5.3-flash', 0.5), model('glm-5.3', 4.4)], 'glm-5.3'],
    ['a versioned id over one without a version', [model('deepseek-flash', 1), model('deepseek-v4-pro', 4)], 'deepseek-v4-pro'],
  ])('with no rule, picks %s', (_, models, expected) => {
    expect(latestModel(models)).toBe(expected)
  })

  it('with no rule, finds nothing in an empty list', () => {
    expect(() => latestModel([])).toThrow('the provider lists no model')
  })
})
