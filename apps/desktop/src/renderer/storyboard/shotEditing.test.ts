import { expect, it } from 'vitest'
import type { StoryShot } from './draft'
import { splitShot } from '@picreation/kernel/shared/storyboard'
import { reorderShots } from './shotEditing'

const shot = (patch: Partial<StoryShot> = {}): StoryShot => ({
  id: 'one',
  number: '1',
  action: '阿遥转身，看向渡轮。',
  source: '阿遥转身，看向渡轮。',
  people: '阿遥',
  scene: '防波堤',
  sound: '海浪',
  duration: '3s',
  references: '背影',
  imageIds: ['ref-1'],
  size: '中景',
  camera: '固定',
  anchor: { start: 5, end: 16 },
  ...patch,
})

it('splits prose at the caret while retaining the existing card linkage on the first shot', () => {
  const current = shot()
  const result = splitShot(current, 5, 'two')

  expect(result).toEqual({
    before: expect.objectContaining({
      id: 'one',
      action: '阿遥转身，',
      source: current.source,
      imageIds: ['ref-1'],
      anchor: current.anchor,
    }),
    after: expect.objectContaining({
      id: 'two',
      number: '',
      action: '看向渡轮。',
      people: '阿遥',
      scene: '防波堤',
      imageIds: ['ref-1'],
      source: '',
      sound: '',
      duration: '',
    }),
  })
})

// Saved, an empty field is gone, and the page would take that for a change somebody else made.
it('leaves the length and the place in the script with the first half, and no empty field for them in the second', () => {
  const { before, after } = splitShot(shot({ held: true }), 5, 'two')!
  expect(before).toMatchObject({ duration: '3s', held: true, anchor: { start: 5, end: 16 } })
  expect(after).not.toHaveProperty('held')
  expect(after).not.toHaveProperty('anchor')
})

it.each([[-1], [0], [99]])('refuses an invalid caret position %i without dropping text', (at) => {
  expect(splitShot(shot(), at, 'two')).toBeNull()
})

it('retains whitespace exactly across a split', () => {
  const current = shot({ action: '阿遥停下  看向渡轮。' })
  const result = splitShot(current, 5, 'two')
  expect(`${result?.before.action}${result?.after.action}`).toBe(current.action)
})

it('moves a shot to a requested position without mutating the original list', () => {
  const source = [shot(), shot({ id: 'two' }), shot({ id: 'three' })]
  expect(reorderShots(source, 0, 2).map((value) => value.id)).toEqual(['two', 'three', 'one'])
  expect(source.map((value) => value.id)).toEqual(['one', 'two', 'three'])
})
