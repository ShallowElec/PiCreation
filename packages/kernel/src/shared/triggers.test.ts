import { describe, expect, it } from 'vitest'
import type { ModelEntry } from '@picreation/plugin-api'
import { addTriggers, droppedTriggers, dropTriggers, hasTrigger, loraTriggers, recipeTriggers } from './triggers'

describe('addTriggers', () => {
  it.each([
    ['appends a missing word after a comma', 'a cat', ['xyz style'], 'a cat, xyz style'],
    ['makes the words the whole prompt when it is empty', '', ['xyz style', 'ink'], 'xyz style, ink'],
    ['leaves a word that is there in another case', 'XYZ  Style, a cat', ['xyz style'], 'XYZ  Style, a cat'],
    ['adds a word only found inside another word', 'catalog', ['cat'], 'catalog, cat'],
    ['adds each word once and closes up a trailing comma', 'a cat, ', ['ink', 'Ink'], 'a cat, ink'],
  ])('%s', (_, prompt, words, expected) => {
    expect(addTriggers(prompt, words)).toBe(expected)
  })
})

describe('dropTriggers', () => {
  it.each([
    ['from the middle, keeping one comma', 'a cat, xyz style, on grass', ['xyz style'], 'a cat, on grass'],
    ['from the end', 'a cat, xyz style', ['XYZ Style'], 'a cat'],
    ['from the start', 'xyz style, a cat', ['xyz style'], 'a cat'],
    ['between repeated commas', 'a cat,, xyz style ,, on grass', ['xyz style'], 'a cat, on grass'],
    ['every time it appears', 'xyz style, a cat, xyz style', ['xyz style'], 'a cat'],
    ['between words without commas', 'a xyz style cat', ['xyz style'], 'a cat'],
    ['and leaves a longer word that holds it', 'catalog, cat', ['cat'], 'catalog'],
  ])('removes the word %s', (_, prompt, words, expected) => {
    expect(dropTriggers(prompt, words)).toBe(expected)
  })
})

describe('hasTrigger', () => {
  it.each([
    ['in another case', 'a cat, XYZ style', 'xyz style', true],
    ['only inside another word', 'catalog', 'cat', false],
    ['next to punctuation of its own', 'a <lora>x', '<lora>', true],
  ])('tells a word that is there %s', (_, prompt, word, expected) => {
    expect(hasTrigger(prompt, word)).toBe(expected)
  })
})

const entry = (path: string, triggerWords?: string[]): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies: [],
  kind: 'lora',
  format: 'safetensors',
  size: 1,
  modified: 0,
  downloaded: false,
  source: {},
  card: { name: path, ...(triggerWords && { triggerWords }) },
})
const loras = [
  { id: 'ink', name: 'Ink', file: '/loras/ink.safetensors' },
  { id: 'film', name: 'Film', file: '/loras/film.safetensors' },
  { id: 'cloud', name: 'Cloud' },
]
const library = [entry('/loras/ink.safetensors', ['ink', 'sketch']), entry('/loras/film.safetensors', ['Sketch', 'film'])]

describe('recipeTriggers', () => {
  it('reads each LoRA card through its file and lists a word two LoRAs share once', () => {
    expect(recipeTriggers(loras, library, [{ id: 'ink' }, { id: 'cloud' }, { id: 'film' }])).toEqual(['ink', 'sketch', 'film'])
  })
})

describe('loraTriggers', () => {
  it('reads the card of a LoRA known only by its hash, as a member’s page on a server has it, with no file', () => {
    const sha256 = 'a'.repeat(64)
    // A server's model as its kernel holds it: by hash, with no path of the worker's.
    const { path: _, ...held } = { ...entry('/w/loras/ink.safetensors', ['ink', 'sketch']), id: `sha256:${sha256}`, sha256 }
    expect(loraTriggers([{ id: `sha256:${sha256}`, name: 'Ink', sha256 }], [held], `sha256:${sha256}`)).toEqual(['ink', 'sketch'])
  })
})

describe('droppedTriggers', () => {
  it('drops the words of a LoRA taken out but keeps one a remaining LoRA needs in another case', () => {
    expect(droppedTriggers(loras, library, [{ id: 'ink' }, { id: 'film' }], [{ id: 'film' }])).toEqual(['ink'])
  })
})
