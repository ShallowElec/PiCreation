import { expect, it } from 'vitest'
import { place, type Placement, type Side } from './popover'

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
const SCREEN = { width: 1600, height: 900 }
const MENU = { width: 200, height: 300 }

it.each<[string, ReturnType<typeof box>, Side, 'start' | 'center', Placement]>([
  ['below its chip, from its left edge, where there is room', box(500, 100, 560, 124), 'below', 'start', { x: 500, top: 130, height: 762 }],
  ['above its chip at the window’s foot', box(500, 800, 560, 824), 'below', 'start', { x: 500, bottom: 794, height: 786 }],
  ['below its button at the window’s top, though asked above', box(500, 20, 560, 44), 'above', 'center', { x: 430, top: 50, height: 842 }],
  ['moved left from the window’s right edge', box(1500, 100, 1560, 124), 'below', 'start', { x: 1392, top: 130, height: 762 }],
  [
    'moved right from the window’s left edge, centred on a button there',
    box(0, 400, 40, 424),
    'above',
    'center',
    { x: 8, bottom: 394, height: 386 },
  ],
  ['beside a rail’s button, level with its middle', box(12, 400, 52, 440), 'right', 'center', { x: 58, top: 270, height: 622 }],
  [
    'left of a button at the window’s right edge, though asked beside it on the right',
    box(1550, 400, 1590, 440),
    'right',
    'center',
    { x: 1344, top: 270, height: 622 },
  ],
  ['beside a button at the window’s foot, moved up into it', box(12, 860, 52, 890), 'right', 'center', { x: 58, top: 592, height: 300 }],
])('a menu or a tip goes %s', (_, anchor, side, align, at) => {
  expect(place(anchor, MENU, SCREEN, side, align, 6)).toEqual(at)
})
