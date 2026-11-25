import { expect, it } from 'vitest'
import { isThumbWidth, steppedWidth } from './thumbs'

it.each([
  [10, 1, 64],
  [64, 1, 64],
  [65, 1, 128],
  [64, 2, 128],
  [100, 1.5, 256],
  [300, 1, 512],
  [300, 2, 1024],
  [1024, 1, 1024],
  [1025, 1, null],
  [600, 2, null],
])('a picture %d px wide on screen at %dx takes the %s px thumbnail', (screenPx, dpr, width) => {
  expect(steppedWidth(screenPx, dpr)).toBe(width)
})

it.each([
  [256, true],
  [300, false],
  [2048, false],
  [Number.NaN, false],
])('takes %d as a thumbnail width: %s', (width, taken) => {
  expect(isThumbWidth(width)).toBe(taken)
})
