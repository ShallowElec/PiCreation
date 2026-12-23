import { describe, expect, it } from 'vitest'
import { shotLength, withLength } from './shotLength'
import type { StoryShot } from './story'

const shot = (fields: Partial<StoryShot> = {}): StoryShot => ({
  ...{ id: 's1', number: '', action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] },
  ...fields,
})

const nothing = { models: [], capabilities: [], loras: [], vaes: [], samplers: [], schedulers: [], controls: [] }
/** How long a shot without a card is. */
const lengthOf = (given: StoryShot, voices?: (number | undefined)[]) => shotLength({ nodes: {}, edges: {} }, given, nothing, voices)

describe('a length somebody typed', () => {
  it.each([
    ['5', 5],
    ['5s', 5],
    ['2.5 秒', 2.5],
    ['５秒', 5],
    ['约 5 秒', 5],
    ['0:05', 5],
    ['1:30', 90],
    ['1 分 30 秒', 90],
    ['1分30', 90],
    ['2 min', 120],
    [`1'30"`, 90],
    ['3-6秒', 3],
    ['0:03-0:06', 3],
    ['0：03～0：06', 3],
    ['1-2 分钟', 60],
    ['三秒', 3],
    ['十二秒', 12],
    ['一分二十五秒', 85],
    ['两分钟', 120],
    ['二十-三十秒', 10],
  ])('%s is %d seconds, however long its lines are', (text, seconds) => {
    const held = withLength(shot({ sound: '林晚：船要开了，我们得走了，快一点，再晚就来不及了。' }), text)
    expect(lengthOf(held)).toMatchObject({ seconds, held: true })
  })

  it.each<readonly [string, boolean]>([
    ['', false],
    ...['夜', '0', '6-3 秒', '3-6-9', '3秒12帧', '两三秒', '十十秒', '5 sec.', '3s+'].map((text) => [text, true] as const),
  ])('%j is none, so the shot stays as long as its words, and tells whether that was not read: %s', (text, unread) => {
    expect(lengthOf(withLength(shot(), text))).toEqual({ seconds: 3, held: false, unread, said: 0 })
  })
})

describe('a length nobody set', () => {
  it.each<[string, Partial<StoryShot>, (number | undefined)[], number]>([
    ['3 s when nothing is said', {}, [], 3],
    ['3 s with a sound that nobody says', { sound: '音效：远处的海浪一阵一阵地拍着防波堤，还有风声\n0:05 船笛响了三声，越来越远' }, [], 3],
    ['what an agent proposes when its line is shorter', { sound: '林晚：走吧。', duration: '4s' }, [], 4],
    [
      'its line and half a second, up to the next half, when that is longer',
      { sound: '林晚：船要开了，我们得走了。', duration: '2s' },
      [],
      3.5,
    ],
    ['both its lines with a pause between them', { sound: '林晚：船要开了，我们得走了。\n父亲：再等一等。' }, [], 5],
    ['a line without how it is said', { sound: '林晚（低声）：（望着海）船要开了，我们得走了。' }, [], 3.5],
    ['a line in English by its letters', { sound: 'Shen: The ferry is leaving, we have to go right now.' }, [], 4],
    ['its voice, once that is longer than the guess', { sound: '林晚：走吧。' }, [4.8], 5.5],
    ['its voice, once that is shorter than the guess', { sound: '林晚：船要开了，我们得走了，快一点。' }, [2.4], 3],
    ['the voice of one line and the guess for the other', { sound: '林晚：走吧。\n父亲：再等一等。' }, [undefined, 3.1], 5],
  ])('is %s', (_, fields, voices, seconds) => {
    expect(lengthOf(shot(fields), voices)).toMatchObject({ seconds, held: false })
  })
})

it('a held length stays when its voice is longer, and tells when that ends', () => {
  const held = withLength(shot({ sound: '林晚：走吧。\n父亲：好。' }), '4s')
  expect(lengthOf(held, [3, 2.5])).toEqual({ seconds: 4, held: true, unread: false, said: 5.8 })
})

it('a length cleared leaves the shot as if nobody had set one', () => {
  expect(withLength(withLength(shot(), '8s'), '')).toStrictEqual(shot())
})
