import { describe, expect, it } from 'vitest'
import { merge, type Clash } from './merge'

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
})
