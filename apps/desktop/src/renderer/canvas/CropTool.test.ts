import { expect, it } from 'vitest'
import { dragCrop, draggedCrop, fitRatio, turnCrop, unturnCrop, type Crop } from './CropTool'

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

it.each([
  ['the crop there is', crop(0.2, 0.2, 0.2, 0.4), crop(0.05, 0, 0.5, 1)],
  ['the crop there is, kept inside the picture', crop(0.6, 0, 0.4, 1), crop(0.5, 0, 0.5, 1)],
  ['the picture’s middle, with no crop', null, crop(0.25, 0, 0.5, 1)],
])('a ratio chosen makes the largest crop of it in the whole picture, about %s', (_, from, to) => {
  expect(rounded(fitRatio(from, 1, 2)!)).toEqual(to)
})

it('ratios chosen one after another each cut from the whole picture, not from the crop before', () => {
  // A square picture 1536 pixels a side, cropped to 16:9 across its middle.
  const pixels = (c: Crop | null) => c && [Math.round(c.w * 1536), Math.round(c.h * 1536)]
  const wide = crop(0, (1 - 9 / 16) / 2, 1, 9 / 16)
  const fourThree = fitRatio(wide, 4 / 3, 1)
  expect(pixels(fourThree)).toEqual([1536, 1152])
  // 1:1 and 原比例, the picture's own ratio, are the whole picture here, which is no crop.
  expect(fitRatio(fourThree, 1, 1)).toBeNull()
})

it('a ratio the crop already has at its largest keeps the crop', () => {
  const square = crop(0.5, 0, 0.5, 1)
  expect(fitRatio(square, 1, 2)).toBe(square)
})

const kept = crop(0.1, 0.1, 0.5, 0.5)

// `draggedCrop` gives back the crop it was given, the same object, when there is nothing to save.
it.each([
  ['a draw shorter than the narrowest crop one way', kept, 'draw', { x: 0.8, y: 0.8 }, 0.01, 0.3],
  ['a draw along one edge', kept, 'draw', { x: 0.2, y: 0.8 }, 0.3, 0],
  ['a draw from the picture’s edge outward', null, 'draw', { x: 1.05, y: 0.5 }, 0.2, 0.2],
  ['a slip moving the whole picture', null, 'move', { x: 0.5, y: 0.5 }, 0.01, -0.01],
  ['a corner pushed past the picture’s edge', crop(0, 0, 0.5, 0.5), 'nw', { x: 0, y: 0 }, -0.1, -0.1],
] as const)('dragging the crop saves nothing for %s', (_, from, handle, at, dx, dy) => {
  expect(draggedCrop(from, handle, at, dx, dy, 2, null)).toBe(from)
})

it.each([
  ['a draw makes the crop between the points', kept, 'draw', { x: 0.2, y: 0.2 }, 0.3, 0.4, crop(0.2, 0.2, 0.3, 0.4)],
  ['a crop dragged out to the whole picture is no crop', crop(0, 0, 0.5, 1), 'e', { x: 0.5, y: 0.5 }, 0.5, 0, null],
] as const)('dragging the crop: %s', (_, from, handle, at, dx, dy, to) => {
  const next = draggedCrop(from, handle, at, dx, dy, 2, null)
  expect(next && rounded(next)).toEqual(to)
})

it.each([
  ['原比例', 2, 2],
  ['16:9 on 1920×1080', 16 / 9, 1920 / 1080],
])('a ratio the whole picture already has leaves no crop: %s', (_, ratio, aspect) => {
  expect(fitRatio(null, ratio, aspect)).toBeNull()
})

it.each([
  ['turned clockwise, its top left corner is at the top right', { rotate: 90, flip: false }, crop(0.75, 0, 0.25, 0.5)],
  ['turned and then mirrored, it is at the top left again', { rotate: 90, flip: true }, crop(0, 0, 0.25, 0.5)],
  ['on its head, it is at the bottom right', { rotate: 180, flip: false }, crop(0.5, 0.75, 0.5, 0.25)],
])('a crop is drawn where its part of the picture shows, and saved where it was: %s', (_, turned, shown) => {
  const part = crop(0, 0, 0.5, 0.25)
  expect(turnCrop(part, turned)).toEqual(shown)
  expect(unturnCrop(shown, turned)).toEqual(part)
})
