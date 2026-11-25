import { describe, expect, it } from 'vitest'
import { latestModel } from './latest'

const opus = { pattern: '^claude-opus-(\\d+)(?:-(\\d{1,2}))?$', fallback: 'claude-opus-5-5' }
const routedOpus = { pattern: '^anthropic/claude-opus-(\\d+)(?:\\.(\\d+))?$', fallback: 'anthropic/claude-opus-5.5' }
const list = (...ids: string[]) => ids.map((id) => ({ id }))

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
})
