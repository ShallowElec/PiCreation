import { expect, it } from 'vitest'
import { dock } from './usePromptEditing'

const box = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect
const ROOM = { x: 64, y: 56, w: 1200, h: 730 }
const OPEN = { w: 320, h: 260 }
/** Where an open part at `present` goes beside a picture 320 by 240 with its corner at `x`, `y`. */
const beside = (x: number, y: number, present?: Parameters<typeof dock>[3], size = OPEN) => {
  const { side, whole } = dock(
    ROOM,
    { media: box(x, y, 320, 240), title: box(x, y - 28, 320, 24), toolbar: undefined, strip: undefined },
    size,
    present,
  )
  return { side, whole }
}

it.each([
  ['its own, where that holds it, though others have room too', 600, 500, 'left', OPEN, { side: 'left', whole: true }],
  ['another that holds it, where its own does not', 100, 500, 'left', OPEN, { side: 'above', whole: true }],
  ['its own, where none holds it and another has little more room', 500, 290, 'left', { w: 420, h: 740 }, { side: 'left', whole: false }],
  ['another, where none holds it and its own has far less room', 300, 290, 'left', { w: 420, h: 740 }, { side: 'right', whole: false }],
] as const)('an open part of a card with no room under its picture takes the side that is %s', (_, x, y, present, size, expected) => {
  expect(beside(x, y, present, size)).toEqual(expected)
})
