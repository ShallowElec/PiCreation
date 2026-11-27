import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { loginProviderSchema } from './agentProviders'

const valid = {
  schemaVersion: 1,
  id: 'anthropic',
  name: 'Anthropic',
  piProvider: 'anthropic',
  auth: ['api_key'],
  billing: 'metered',
  defaultModel: { pattern: '^claude-opus-(\\d+)(?:-(\\d{1,2}))?$', fallback: 'claude-opus-5-5' },
}

describe('loginProviderSchema', () => {
  it('accepts an Anthropic provider with an API key', () => {
    expect(loginProviderSchema.safeParse(valid).success).toBe(true)
  })

  it('accepts a provider that leaves its billing and default model to pi’s data', () => {
    const { billing: _billing, defaultModel: _defaultModel, ...bare } = { ...valid, id: 'deepseek', piProvider: 'deepseek' }
    expect(loginProviderSchema.safeParse(bare).success).toBe(true)
  })

  it.each([
    ['Claude.ai login for Anthropic', { ...valid, auth: ['api_key', 'oauth'] }, "Anthropic's terms forbid"],
    ['a pi provider id that is no id', { ...valid, piProvider: 'Open AI' }, 'piProvider'],
    [
      'a pattern that is no regular expression',
      { ...valid, defaultModel: { ...valid.defaultModel, pattern: 'claude-(' } },
      'capture group',
    ],
    [
      'a pattern without a version group',
      { ...valid, defaultModel: { ...valid.defaultModel, pattern: 'claude-opus-5-5' } },
      'capture group',
    ],
    [
      'a pattern that repeats a group, which can take exponential time to match',
      { ...valid, defaultModel: { pattern: '^(a+)+(\\d+)$', fallback: 'a1' } },
      'capture group',
    ],
    [
      'versions next to each other, which could split the same digits',
      { ...valid, defaultModel: { pattern: '^v(\\d+)(?:\\.(\\d+))?(\\d+)$', fallback: 'v1.11' } },
      'capture group',
    ],
    [
      'a fallback the pattern does not match',
      { ...valid, defaultModel: { ...valid.defaultModel, fallback: 'claude-sonnet-5-5' } },
      'does not match',
    ],
  ])('rejects %s and says why', (_, provider, reason) => {
    const result = loginProviderSchema.safeParse(provider)
    expect(result.success).toBe(false)
    expect(z.prettifyError(result.error ?? new z.ZodError([]))).toContain(reason)
  })
})
