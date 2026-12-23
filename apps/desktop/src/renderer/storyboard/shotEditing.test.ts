import { expect, it } from 'vitest'
import type { StoryShot } from './draft'
import { canMergeShots, mergeShots, reorderShots, splitShot } from './shotEditing'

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

it('refuses a merge that would discard a generated card or a conflicting value', () => {
  expect(canMergeShots(shot(), shot({ id: 'two' }), new Set(['one', 'two']))).toEqual({ ok: false, reason: '两镜均已上画布，不能合并' })
  expect(canMergeShots(shot(), shot({ id: 'two' }), new Set(['two']))).toEqual({ ok: false, reason: '下一镜已上画布，不能合并' })
  expect(canMergeShots(shot(), shot({ id: 'two', anchor: { start: 20, end: 30 } }), new Set())).toEqual({
    ok: false,
    reason: '原文位置不同，不能合并',
  })
  expect(canMergeShots(shot(), shot({ id: 'two', source: '', duration: '', size: '特写' }), new Set())).toEqual({
    ok: false,
    reason: '景别不同，不能合并',
  })
})

it('merges compatible shots without losing references or text', () => {
  const first = shot({ source: '', anchor: undefined, duration: '', sound: '', imageIds: ['ref-1'] })
  const next = shot({
    id: 'two',
    action: '渡轮靠岸。',
    people: '父亲',
    scene: '码头',
    sound: '按键声',
    duration: '2s',
    held: true,
    source: '渡轮靠岸。',
    anchor: { start: 20, end: 26 },
    imageIds: ['ref-1', 'ref-2'],
  })
  expect(mergeShots(first, next)).toEqual(
    expect.objectContaining({
      id: 'one',
      action: '阿遥转身，看向渡轮。\n渡轮靠岸。',
      people: '阿遥、父亲',
      scene: '防波堤\n码头',
      sound: '按键声',
      duration: '2s',
      held: true,
      source: '渡轮靠岸。',
      anchor: { start: 20, end: 26 },
      imageIds: ['ref-1', 'ref-2'],
    }),
  )
})

it.each([
  ['林晚', '林晚', '林晚'],
  ['林晚（红大衣，撑伞）\n父亲', '父亲,林 晚', '林晚（红大衣，撑伞）、父亲、林 晚'],
  ['Mary Ann, 父亲', '父亲，John', 'Mary Ann、父亲、John'],
])('joins the people %j and %j of one place as %s', (first, next, people) => {
  expect(mergeShots(shot({ people: first, scene: '码头' }), shot({ people: next, scene: '码头 ' }))).toMatchObject({
    people,
    scene: '码头',
  })
})

it('keeps once what both shots say, and every line of a sound that differs', () => {
  const first = shot({ action: '海面', sound: '海浪', references: '船，缺参考图\n灯塔，可用' })
  expect(mergeShots(first, shot({ action: '海面 ', sound: '海浪', references: '灯塔，可用\n信，缺' }))).toMatchObject({
    action: '海面',
    sound: '海浪',
    references: '船，缺参考图\n灯塔，可用\n信，缺',
  })
  expect(mergeShots(first, shot({ sound: '海浪\n林晚：走吧。' })).sound).toBe('海浪\n海浪\n林晚：走吧。')
})

it('moves a shot to a requested position without mutating the original list', () => {
  const source = [shot(), shot({ id: 'two' }), shot({ id: 'three' })]
  expect(reorderShots(source, 0, 2).map((value) => value.id)).toEqual(['two', 'three', 'one'])
  expect(source.map((value) => value.id)).toEqual(['one', 'two', 'three'])
})
