import { expect, it } from 'vitest'
import { dragCrop, draggedCrop, fitRatio, type Crop } from './CropTool'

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
  ['the crop there is, about its middle', crop(0.6, 0, 0.4, 1), crop(0.6, 0.1, 0.4, 0.8)],
  ['the whole picture, with no crop', null, crop(0.25, 0, 0.5, 1)],
])('a ratio chosen makes the largest crop of it inside %s', (_, from, to) => {
  expect(rounded(fitRatio(from, 1, 2)!)).toEqual(to)
})

it('a ratio the crop already has keeps the crop', () => {
  const square = crop(0.2, 0.1, 0.5, 0.5)
  expect(fitRatio(square, 1, 1)).toBe(square)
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
  ['原图', 2, 2],
  ['16:9 on 1920×1080', 16 / 9, 1920 / 1080],
])('a ratio the whole picture already has leaves no crop: %s', (_, ratio, aspect) => {
  expect(fitRatio(null, ratio, aspect)).toBeNull()
})
