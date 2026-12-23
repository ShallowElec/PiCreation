import { expect, it } from 'vitest'
import type { StoryShot } from './draft'
import { continuityItems } from './continuity'

const shot = (patch: Partial<StoryShot>): StoryShot => ({
  id: 'shot',
  number: '',
  action: '',
  people: '',
  scene: '',
  sound: '',
  duration: '',
  references: '',
  source: '',
  imageIds: [],
  ...patch,
})

it('offers explicit direction and gaze details only when the named cast carries across the cut', () => {
  expect(
    continuityItems(
      shot({ people: '林遥', action: '林遥向左走，看向左侧灯塔。' }),
      shot({ people: '林遥、父亲', action: '林遥向右走，望向右边渡轮。' }),
    ),
  ).toEqual(
    expect.arrayContaining([
      { label: '方向', before: '左', after: '右' },
      { label: '视线', before: '左', after: '右' },
    ]),
  )
})

it('does not take two people with one first name for the same', () => {
  const items = continuityItems(shot({ people: 'Mary Ann', action: '向左走' }), shot({ people: 'Mary Jane', action: '向右走' }))
  expect(items).toEqual([{ label: '动作', before: '向左走', after: '向右走' }])
})

it('does not infer direction or gaze from unrelated words or a different cast', () => {
  expect(continuityItems(shot({ people: '林遥', action: '林遥站在左边。' }), shot({ people: '父亲', action: '父亲看向右侧。' }))).toEqual([
    { label: '动作', before: '林遥站在左边。', after: '父亲看向右侧。' },
  ])
})
