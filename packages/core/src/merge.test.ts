import { describe, expect, it, vi } from 'vitest'
import { merge, origin, type Clash } from './merge'

/** A script whose text and whose shots' words are prose; the numbers of the shots are none. */
const script = (text: string, ...shots: object[]) => ({ text, shots })
const shot = (id: string, words = '', number = 0) => ({ id, words, number })
const [a, b, c, x, y] = [shot('a'), shot('b'), shot('c'), shot('x'), shot('y')]

/** What two changes of `base` make together where the value of `side` stands at a clash, and the places where they clash. */
function both(base: unknown, mine: unknown, theirs: unknown, side: 'mine' | 'theirs') {
  const clashes: string[] = []
  const clash = (met: Clash) => {
    clashes.push(met.path.join('/'))
    return met[side]
  }
  return { value: merge(base, mine, theirs, { prose: ['text', 'shots.words'], clash }), clashes }
}

describe('merge', () => {
  it.each<[string, base: object, mine: object, theirs: object, value: object, clashes?: string[]]>([
    [
      'changes to two shots',
      script('', a, b),
      script('', shot('a', '雾'), b),
      script('', a, shot('b', '灯')),
      script('', shot('a', '雾'), shot('b', '灯')),
    ],
    [
      'changes to two fields of one shot',
      script('', a),
      script('', shot('a', '雾')),
      script('', shot('a', '', 2)),
      script('', shot('a', '雾', 2)),
    ],
    [
      'words at the beginning and at the end of a text',
      script('海边。'),
      script('大海边。'),
      script('海边。起雾了。'),
      script('大海边。起雾了。'),
    ],
    ['words that touch', script('海边有灯'), script('码头有灯'), script('海边没灯'), script('码头没灯')],
    ['words both put in one place', script('海边'), script('海蓝边'), script('海黑边'), script('海蓝黑边')],
    ['the same words both put in one place', script('海边'), script('海蓝边'), script('海蓝边'), script('海蓝边')],
    ['words both put in an empty text', script(''), script('甲'), script('乙'), script('乙甲')],
    ['words that overlap', script('海边有灯'), script('海上灯'), script('海边没有灯塔'), script('海上灯'), ['text']],
    ['words put into others that are deleted', script('海边有灯'), script('灯'), script('海边还有灯'), script('灯'), ['text']],
    [
      'words in several lines, each between those of the other',
      script('一\n二\n三\n四'),
      script('一夜\n二\n三\n四更'),
      script('一\n二月\n三\n四'),
      script('一夜\n二月\n三\n四更'),
    ],
    [
      'words put in a line that another is moved past',
      script('灯塔的灯亮了。\n远处的船来了。'),
      script('灯塔的灯亮了。\n远处的船来了，又走了。'),
      script('远处的船来了。\n灯塔的灯亮了。'),
      script('远处的船来了，又走了。\n灯塔的灯亮了。'),
    ],
    [
      'words put at the end of a line that is moved up',
      script('灯灭了。\n船来了。\n钟响了。'),
      script('灯灭了。\n船来了。\n钟响了。雾起了。'),
      script('钟响了。\n灯灭了。\n船来了。'),
      script('灯灭了。\n船来了。\n钟响了。雾起了。'),
      ['text'],
    ],
    [
      'words put at the start of a line that is moved down',
      script('灯灭了。\n船来了。\n钟响了。'),
      script('夜里，灯灭了。\n船来了。\n钟响了。'),
      script('船来了。\n钟响了。\n灯灭了。'),
      script('夜里，灯灭了。\n船来了。\n钟响了。'),
      ['text'],
    ],
    [
      'a line both move to one place, where one adds another',
      script('灯灭了。\n船来了。\n海很静。\n钟响了。'),
      script('船来了。\n灯灭了。\n海很静。\n雾起了。\n钟响了。'),
      script('船来了。\n灯灭了。\n海很静。\n钟响了。'),
      script('船来了。\n灯灭了。\n海很静。\n雾起了。\n钟响了。'),
    ],
    [
      'lines that are rewritten and one that is moved between them',
      script('上楼。\n灯灭了。\n船来了。\n雾'),
      script('上楼。\n灯亮着。\n渡轮靠岸。\n雾'),
      script('灯灭了。\n上楼。\n船来了。\n大雾'),
      script('上楼。\n灯亮着。\n渡轮靠岸。\n大雾'),
      ['text'],
    ],
    [
      'a line that is rewritten and moved',
      script('灯灭了。\n船来了。\n起雾了。'),
      script('灯灭了，一片黑。\n船来了。\n起雾了。'),
      script('船来了。\n起雾了。\n灯灭了。'),
      script('灯灭了，一片黑。\n船来了。\n起雾了。'),
      ['text'],
    ],
    [
      'one line that is moved to two places',
      script('上楼。\n灯灭了。\n船来了。'),
      script('灯灭了。\n船来了。\n上楼。'),
      script('灯灭了。\n上楼。\n船来了。'),
      script('灯灭了。\n船来了。\n上楼。'),
      ['text'],
    ],
    [
      'a line that is moved, and deleted by the other',
      script('上楼。\n灯灭了。\n船来了。'),
      script('灯灭了。\n船来了。\n上楼。'),
      script('灯灭了。\n船来了。'),
      script('灯灭了。\n船来了。\n上楼。'),
      ['text'],
    ],
    [
      'a line put in below one that has other words before the same full stop',
      script('灯灭了。\n船来了。'),
      script('灯灭了。\n起雾了。\n船来了。'),
      script('灯亮。\n船来了。'),
      script('灯亮。\n起雾了。\n船来了。'),
    ],
    [
      'a line put in after one that has words put at its end',
      script('海边'),
      script('海边\n渡轮'),
      script('海边有雾'),
      script('海边有雾\n渡轮'),
    ],
    [
      'an emoji that shares half of itself with the one it replaces',
      script('看😀吧'),
      script('看😃吧'),
      script('看😀吧！'),
      script('看😃吧！'),
    ],
    ['a shot added after one that is deleted', script('', a, b, c), script('', a, b, x, c), script('', a, c), script('', a, x, c)],
    [
      'a change to a shot that is deleted',
      script('', a, b),
      script('', a, shot('b', '灯')),
      script('', a),
      script('', a, shot('b', '灯')),
      ['shots/b'],
    ],
    ['shots both add in one place', script('', a, b), script('', a, y, b), script('', a, x, b), script('', a, x, y, b)],
    [
      'shots moved among one changed and one added',
      script('', a, b, c),
      script('', c, a, b),
      script('', a, shot('b', '灯'), x, c),
      script('', c, a, shot('b', '灯'), x),
    ],
    ['shots both move', script('', a, b, c), script('', c, a, b), script('', b, a, c), script('', c, a, b), ['shots']],
    [
      'a number both change',
      script('', a),
      script('', shot('a', '', 1)),
      script('', shot('a', '', 2)),
      script('', shot('a', '', 1)),
      ['shots/a/number'],
    ],
    [
      'a look one takes away and the other changes in part',
      { look: { light: 1, grain: 2 } },
      {},
      { look: { light: 3, grain: 2 } },
      {},
      ['look'],
    ],
    ['a look one takes away and the other adds to', { look: { light: 1 } }, {}, { look: { light: 1, grain: 2 } }, { look: { grain: 2 } }],
  ])('brings together %s, whichever side is which', (_, base, mine, theirs, value, clashes = []) => {
    expect(both(base, mine, theirs, 'mine')).toEqual({ value, clashes })
    expect(both(base, theirs, mine, 'theirs')).toEqual({ value, clashes })
  })

  it('asks only about the lines of a text both changed the same words of, and brings together the rest', () => {
    const clashes: Clash[] = []
    const clash = (met: Clash) => (clashes.push(met), met.mine)
    const [base, mine, theirs] = ['海边有灯\n起雾\n下雨', '海边没灯\n起雾\n下雨', '海边亮灯\n起雾\n下大雨'].map((text) => script(text))
    expect(merge(base, mine, theirs, { prose: ['text'], clash })).toEqual(script('海边没灯\n起雾\n下大雨'))
    expect(clashes).toEqual([{ path: ['text'], field: 'text', base: '海边有灯', mine: '海边没灯', theirs: '海边亮灯' }])
  })

  it('leaves out all that one of the two changed, with what is said to stand where the other changed the same', () => {
    const base = script('海边有灯\n起雾', a, b)
    const mine = script('海边没灯\n大雾', x, shot('b', '', 1))
    const theirs = script('海边亮灯\n起雾\n下雨', a, shot('b', '', 2), y)
    const left = merge(base, mine, theirs, { prose: ['text'], leave: true, clash: (met) => met.base })
    expect(left).toEqual(script('海边有灯\n起雾\n下雨', a, b, y))
  })
})

it.each<[string, before: unknown, after: unknown, stands: unknown, had: unknown, inDoubt?: boolean]>([
  ['field by field', shot('a', '雾', 1), shot('a', '灯', 2), shot('a', '雾', 2), shot('a', '雾', 2)],
  ['item by item of a list', [a], [shot('a', '灯'), b], [shot('a', '灯')], [shot('a', '灯')]],
  ['by an item that was added, whatever became of it', [a], [a, b], [a, shot('b', '灯')], [a, b]],
  ['by its words, where more came around them', '海。', '海边有灯。', '夜里，海边有灯，很亮。', '海边有灯。'],
  ['by their place, where it is as it was', '海边有灯。', '海边有灯亮着。', '夜里，海边有灯。', '海边有灯。'],
  [
    'by the words it took out, which stand there still',
    '灯灭了。\n很冷，船来了。',
    '\n船来了。',
    '夜里。\n灯灭了。\n很冷，船来了。',
    '灯灭了。\n很冷，船来了。',
  ],
  ['by nothing, where others wrote at their place', '海', '海边有灯', '海边有雾', '海', true],
  ['by nothing, where others took some of them away', '', '灯亮着', '灯', '', true],
])('tells which of the two a value was made of %s', (_, before, after, stands, had, inDoubt = false) => {
  const doubt = vi.fn()
  expect([origin(before, after, stands, doubt), doubt.mock.calls.length > 0]).toEqual([had, inDoubt])
})

it('takes changes that only touch for a clash where one may be about the other, and no others in the line', () => {
  const clashes: Clash[] = []
  const clash = (met: Clash) => (clashes.push(met), met.mine)
  const [base, mine, theirs] = ['雾\n下雨\n海', '雾\n下雨\n海，灯亮着', '大雾\n下雨\n海，风停了']
  expect(merge(base, mine, theirs, { prose: [''], touching: true, clash })).toBe('大雾\n下雨\n海，灯亮着')
  expect(merge('海边有灯', '海边没有灯', '大海边有灯', { prose: [''], touching: true, clash })).toBe('大海边没有灯')
  expect(clashes).toMatchObject([{ base: '海', mine: '海，灯亮着', theirs: '海，风停了' }])
})
