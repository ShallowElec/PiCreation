import { describe, expect, it } from 'vitest'
import { isDoubleTap, press } from './touch'

const at = (x: number, t: number) => ({ at: { x, y: 0 }, t })

describe('press', () => {
  it.each([
    ['still and short', 'tap', at(8, 499)],
    ['moved 9 px at once', 'drag', at(9, 100)],
    ['held still for 500 ms', 'held', at(0, 500)],
    ['held, then moved', 'held', at(40, 620)],
  ] as const)('tells what a finger makes: %s is a %s', (_, kind, now) => {
    expect(press(at(0, 0), now)).toBe(kind)
  })
})

describe('isDoubleTap', () => {
  it.each([
    ['soon and near', true, at(24, 300)],
    ['too late', false, at(0, 301)],
    ['too far', false, at(25, 100)],
  ])('takes a second tap %s as a double tap: %s', (_, double, second) => {
    expect(isDoubleTap(at(0, 0), second)).toBe(double)
  })
})
