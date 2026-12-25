import { expect, it } from 'vitest'
import { suggestionSchema } from './storySuggestions'

const shot = {
  id: 's1',
  number: '',
  action: 'A lantern goes out.',
  source: 'The lantern goes out.',
  people: '',
  scene: '',
  sound: '',
  duration: '',
  references: '',
  imageIds: [],
}

it('keeps a proposal free of style while requiring an attributable source and ordinary shots', () => {
  expect(
    suggestionSchema.parse({
      id: 'suggestion-1',
      created: 1,
      by: 'external:agent',
      title: '灯灭',
      source: 'The lantern goes out.',
      anchor: { start: 0, end: 24 },
      shots: [shot],
      notes: 'Check whether the prop is already unlit in the next scene.',
    }),
  ).toMatchObject({ shots: [shot] })
})

it('refuses a proposal with fields other than the review contract', () => {
  expect(() =>
    suggestionSchema.parse({ id: 's', created: 1, by: 'a', title: '', source: '', shots: [], notes: '', style: 'noir' }),
  ).toThrow()
})
