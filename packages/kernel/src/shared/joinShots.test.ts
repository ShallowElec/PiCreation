import { expect, it } from 'vitest'
import { canMergeShots, mergeShots } from './joinShots'
import type { StoryShot } from './story'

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

it.each<[string, Partial<StoryShot>]>([
  ['原文位置不同', { anchor: { start: 20, end: 30 } }],
  ['景别不同', { source: '', duration: '', size: '特写' }],
  ['时长不同', { duration: '5s' }],
])('refuses to join two shots that cannot be one, as of %s', (reason, next) => {
  expect(canMergeShots(shot(), shot({ id: 'two', ...next }))).toEqual({ ok: false, reason: `${reason}，不能合并` })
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
