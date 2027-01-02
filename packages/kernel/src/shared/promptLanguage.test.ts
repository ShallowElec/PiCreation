import type { ProjectDocument } from '@picreation/core'
import { expect, it } from 'vitest'
import { standaloneRecipe } from './exported'
import { fitChange, freshness, IMAGE, imageParamsSchema, ownRecipe, recipeSchema, type Offering, type Recipe } from './image'
import { hasChinese, sentRecipe, unreadWords, withEnglish } from './promptLanguage'

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const offering: Offering = {
  ...offers,
  capabilities: ['text-to-image'],
  models: [
    { id: 'sdxl', name: 'SDXL', tiers: [], promptLanguages: ['en'] },
    { id: 'moss', name: 'MOSS', tiers: [], promptLanguages: ['en', 'zh'] },
    { id: 'other', name: 'Other', tiers: [] },
  ],
}
const plain = recipeSchema.parse({
  ...{ prompt: '雨夜的书店', negative: '', model: 'sdxl', tier: '', loras: [], sampler: '', scheduler: '', vae: '', steps: 30, cfg: 5 },
  ...{ shift: 5, seed: 1, width: 1024, height: 1024, count: 1, strength: 0.6 },
  control: { adapter: '', kind: '', strength: 1, start: 0, end: 1 },
})
const PAIR = { of: '雨夜的书店', text: 'a bookshop on a rainy night' }
const translated: Recipe = { ...plain, english: [PAIR] }

it.each([
  ['a bookshop at night', false],
  ['雨夜的书店', true],
  ['a shop sign that reads “书店”', false],
  ['a shop sign that reads "书店" and 「营业中」', false],
  ['招牌写着“书店”', true],
  ['a shop sign that reads “书店', true],
])('%s: Chinese to be read besides the lettering is %s', (text, expected) => {
  expect(hasChinese(text)).toBe(expected)
})

it('only the Chinese that the model is known not to read, and takes, and that has no English yet is unread', () => {
  const all = { prompt: true, negative: true }
  const unread = (recipe: Recipe, model: string, taken = all) =>
    unreadWords(
      recipe,
      offering.models.find((m) => m.id === model),
      taken,
    )
  const both = { ...plain, negative: '文字' }
  expect(unread(both, 'sdxl')).toEqual(['雨夜的书店', '文字'])
  expect(unread(both, 'sdxl', { ...all, negative: false })).toEqual(['雨夜的书店'])
  expect(unread({ ...both, english: [PAIR] }, 'sdxl')).toEqual(['文字'])
  expect([unread(both, 'moss'), unread(both, 'other')]).toEqual([[], []])
})

it('the English goes out only for the very words it is of, so that whoever changes them has the new ones sent', () => {
  expect(sentRecipe(translated)).toEqual({ ...plain, prompt: PAIR.text })
  const edited = { ...translated, prompt: '雪夜的书店' }
  expect(sentRecipe(edited).prompt).toBe('雪夜的书店')
  const again = { of: edited.prompt, text: 'a bookshop on a snowy night' }
  expect(withEnglish(edited, edited, [again, { of: '别的', text: 'other' }]).english).toEqual([again])
})

it('a model that reads Chinese is sent what the person wrote', () => {
  expect(sentRecipe(fitChange(translated, { model: 'moss' }, offering)).prompt).toBe('雨夜的书店')
  expect(sentRecipe(fitChange(translated, { steps: 20 }, offering)).prompt).toBe(PAIR.text)
})

it('a file holds the English words, which any app reads, and not that they were Chinese', () => {
  expect(standaloneRecipe(translated, { results: [] } as never)).toEqual({ ...plain, prompt: PAIR.text })
})

it('a picture made of the Chinese is out of date once that is in English, and taking its settings back brings the Chinese back', () => {
  const result = (made: Recipe) => ({ asset: `${'a'.repeat(64)}.png`, width: 1, height: 1, made: { recipe: made, inputs: [], seed: 1 } })
  const card = (recipe: Recipe, made: Recipe): ProjectDocument => {
    const params = imageParamsSchema.parse({ name: 'a', recipe, results: [result(made)], current: 0, size: 100, steps: [], outputs: {} })
    return { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  }
  expect(freshness(card(translated, plain), 'a')).toBe('stale-recipe')
  expect(freshness(card(translated, translated), 'a')).toBe('fresh')
  expect(ownRecipe(card(plain, translated), 'a', result(translated).made)).toMatchObject({ prompt: '雨夜的书店', english: [PAIR] })
})
