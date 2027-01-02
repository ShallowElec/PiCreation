import { describe, expect, it } from 'vitest'
import type { Contribution } from './api'
import type { LibraryEntry } from './models'
import { factExpired, modelRepo, modelSheet } from './modelSheets'

const fact = { topic: 'writing', text: '用短句。', source: 'measured', url: 'https://example.org/test', checked: '2026-01-01' } as const
const family: Contribution<'modelSheets'> = {
  kind: 'modelSheets',
  id: 'ink',
  plugin: 'acme.family',
  version: '1.0.0',
  builtIn: true,
  enabled: true,
  data: { of: [{ family: 'ink' }], facts: [fact], promptLanguages: ['en'] },
}
const exact: Contribution<'modelSheets'> = {
  ...family,
  id: 'ink-2',
  plugin: 'third.guide',
  builtIn: false,
  data: {
    of: [{ repo: 'acme/Ink.2' }, { repo: 'studio/Ink.2-GGUF' }, { identity: 'ink-2' }],
    facts: [{ ...fact, text: '用完整句子描述。' }],
  },
}

describe('modelSheet', () => {
  it('takes the file’s own repository before its page or the catalog, then its family when the plugin is disabled', () => {
    const file: LibraryEntry = {
      id: 'path:/models/renamed.gguf',
      copies: [],
      kind: 'model',
      format: 'gguf',
      architecture: 'ink',
      size: 1,
      modified: 0,
      downloaded: true,
      source: { ref: { repo: 'studio/Ink.2-GGUF' }, page: 'https://huggingface.co/acme/Other' },
      card: { name: 'Renamed' },
    }
    const model = { family: 'other', repo: 'acme/Other' }
    expect(modelSheet([family, exact], model, file)).toEqual(exact)
    expect(modelSheet([{ ...exact, enabled: false }, family], model, file)).toEqual(family)
  })

  it('chooses one complete account by specificity, built-in status and plugin id, not discovery order', () => {
    const model = { identity: 'ink-2', family: 'ink' }
    const last = { ...exact, plugin: 'z.books', builtIn: true }
    const first = { ...last, plugin: 'y.books' }
    expect(modelSheet([family, exact], model)).toEqual(exact)
    expect(modelSheet([exact, last, first], model)).toEqual(first)
    expect(modelSheet([first, last, exact], model)).toEqual(first)
    expect(modelSheet([{ ...first, enabled: false }, last, exact], model)).toEqual(last)
  })

  it('uses a canonical page for a download without a repository reference, preserving the repository spelling', () => {
    const repo = modelRepo({ source: { page: 'https://huggingface.co/acme/Ink.2/' } })
    expect(modelSheet([exact], { repo })).toEqual(exact)
  })

  it.each([
    'http://huggingface.co/acme/Ink.2',
    'https://huggingface.co.example.org/acme/Ink.2',
    'https://huggingface.co@other.example/acme/Ink.2',
    'https://huggingface.co/acme/Ink.2/tree/main',
    'https://huggingface.co/acme/Ink.2/../Other',
  ])('does not infer a repository from %s', (page) => {
    expect(modelRepo({ source: { page, url: 'https://huggingface.co/acme/Ink.2' } })).toBeUndefined()
  })

  it('does not use similar repository names, related identities or an unrelated family', () => {
    expect(modelSheet([family, exact], { repo: 'other/Ink.2', identity: 'ink-2-pro', family: 'ink-2' })).toBeUndefined()
  })
})

describe('factExpired', () => {
  it.each(['price', 'retirement', 'licence', 'terms'] as const)('flags %s only after the entire 90th UTC day', (topic) => {
    expect(factExpired({ ...fact, topic }, Date.parse('2026-04-01T23:59:59.999Z'))).toBe(false)
    expect(factExpired({ ...fact, topic }, Date.parse('2026-04-02'))).toBe(true)
  })

  it.each(['writing', 'parameters', 'strength', 'weakness', 'input'] as const)('does not warn about older %s guidance', (topic) => {
    expect(factExpired({ ...fact, topic }, Date.parse('2027-01-01'))).toBe(false)
  })
})
