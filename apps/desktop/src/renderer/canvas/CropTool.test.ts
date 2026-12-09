import { expect, it } from 'vitest'
import { dragCrop, fitRatio, type Crop } from './CropTool'

const crop = (x: number, y: number, w: number, h: number): Crop => ({ x, y, w, h })
/** `c` to six places, so shares worked out by different sums compare equal. */
const rounded = (c: Crop): Crop => ({ x: +c.x.toFixed(6), y: +c.y.toFixed(6), w: +c.w.toFixed(6), h: +c.h.toFixed(6) })

// A picture twice as wide as it is high, so a square in pixels is half as wide in shares as it is high.
it.each([
  ['a side moves only that edge', crop(0, 0, 1, 1), 'e', -0.25, 0.1, null, crop(0, 0, 0.75, 1)],
  ['a corner moves its two edges', crop(0.1, 0.1, 0.5, 0.5), 'nw', 0.1, 0.2, null, crop(0.2, 0.3, 0.4, 0.3)],
  ['a move stops at the picture’s edge', crop(0.5, 0.5, 0.4, 0.4), 'move', 0.3, -0.7, null, crop(0.6, 0, 0.4, 0.4)],
  ['a corner held to 1:1 stays square in pixels', crop(0, 0, 0.25, 0.5), 'se', 0.25, 0, 1, crop(0, 0, 0.5, 1)],
  [
    'a side held to 1:1 grows the other way about its middle',
    crop(0.25, 0.25, 0.25, 0.5),
    'e',
    -0.125,
    0,
    1,
    crop(0.25, 0.375, 0.125, 0.25),
  ],
] as const)('dragging the crop: %s', (_, from, handle, dx, dy, ratio, to) => {
  expect(rounded(dragCrop(from, handle, dx, dy, 2, ratio))).toEqual(to)
})

it('a ratio chosen makes the largest crop of it the picture holds, around the crop’s middle', () => {
  expect(rounded(fitRatio(crop(0.6, 0, 0.4, 1), 1, 2))).toEqual(crop(0.5, 0, 0.5, 1))
})
