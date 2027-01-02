import { describe, expect, it } from 'vitest'
import { contributesSchema } from '.'

const fact = {
  topic: 'writing',
  text: '主体写在句首。',
  source: 'official',
  url: 'https://example.org/docs?lang=zh',
  checked: '2024-02-29',
}
const sheet = { id: 'ink', of: [{ repo: 'acme/Ink.2' }], facts: [fact] }
const three = (topic: string) => ['一', '二', '三'].map((text) => ({ ...fact, topic, text }))

describe('modelSheets', () => {
  it('allows three strengths and three weaknesses alongside cited terms for specific editions', () => {
    const model = {
      ...sheet,
      of: [...sheet.of, { identity: 'ink-2.0' }],
      facts: [...three('strength'), ...three('weakness'), { ...fact, topic: 'terms', text: '𠮷'.repeat(120) }],
      promptLanguages: ['en'],
      samplingDefaults: { steps: 16, cfg: 0, sampler: 'euler', scheduler: 'normal', negative: 'blurry', pixels: 512 * 512 },
    }
    expect(contributesSchema.parse({ modelSheets: [model] }).modelSheets).toEqual([model])
  })

  it.each<[string, unknown]>([
    ['two sheets with the same id', [sheet, sheet]],
    ['no targets', [{ ...sheet, of: [] }]],
    ['an ambiguous target', [{ ...sheet, of: [{ family: 'ink', repo: 'acme/Ink' }] }]],
    ['a path instead of a repository', [{ ...sheet, of: [{ repo: '../Ink' }] }]],
    ['a platform-specific model id', [{ ...sheet, of: [{ identity: 'acme/Ink' }] }]],
    ['no sourced facts', [{ ...sheet, facts: [] }]],
    ['an undeclared limit', [{ ...sheet, limits: { steps: 16 } }]],
    ['invalid starting settings', [{ ...sheet, samplingDefaults: { steps: 0 } }]],
    ['a language name instead of a code', [{ ...sheet, promptLanguages: ['English'] }]],
  ])('refuses %s in the manifest', (_, modelSheets) => {
    expect(contributesSchema.safeParse({ modelSheets }).success).toBe(false)
  })

  it.each<[string, Record<string, unknown>]>([
    ['a blank claim', { text: '  ' }],
    ['more than 120 characters', { text: '字'.repeat(121) }],
    ['an unsupported topic', { topic: 'limits' }],
    ['an unsupported source', { source: 'guess' }],
    ['a missing source link', { url: undefined }],
    ['an insecure link', { url: 'http://example.org/docs' }],
    ['a local address', { url: 'https://127.0.0.1/docs' }],
    ['credentials', { url: 'https://user:pass@example.org/' }],
    ['a control character stripped by the URL parser', { url: 'https://example.org/a\nb' }],
    ['more than 2048 characters in the URL', { url: 'https://example.org/'.padEnd(2049, 'a') }],
    ['a nonexistent leap day', { checked: '2025-02-29' }],
    ['a timestamp rather than a calendar date', { checked: '2024-02-29T00:00:00Z' }],
  ])('refuses a fact with %s', (_, fields) => {
    const facts = [{ ...fact, ...fields }]
    expect(contributesSchema.safeParse({ modelSheets: [{ ...sheet, facts }] }).success).toBe(false)
  })

  it.each(['strength', 'weakness'])('identifies the fourth %s', (topic) => {
    const facts = [...three(topic), { ...fact, topic }]
    const read = contributesSchema.safeParse({ modelSheets: [{ ...sheet, facts }] })
    expect(read.error?.issues.map((i) => i.path)).toEqual([['modelSheets', 0, 'facts', 3, 'topic']])
  })

  it.each(['licence', 'terms'])('refuses %s even when a family is only one of several targets', (topic) => {
    const mixed = { ...sheet, of: [...sheet.of, { family: 'ink' }], facts: [fact, { ...fact, topic }] }
    const read = contributesSchema.safeParse({ modelSheets: [mixed] })
    expect(read.error?.issues.map((i) => i.path)).toEqual([['modelSheets', 0, 'facts', 1, 'topic']])
  })
})
