import { expect, it } from 'vitest'
import { skyShown } from './sky'

it.each([
  ['the old canvas, as `sky` says: on', false, true, false, 0, true],
  ['the old canvas, as `sky` says: off, even on an empty canvas in flight', false, false, true, 640, false],
  ['the 2D canvas with `sky` on, at rest', true, true, false, 0, true],
  ['the 2D canvas on an empty canvas', true, false, true, 0, true],
  ['the 2D canvas in a flight to the library', true, false, false, 640, true],
  ['the 2D canvas not in a short glide', true, false, false, 300, false],
  ['the 2D canvas not at rest among pictures', true, false, false, 0, false],
])('shows the stars on %s: %s', (_, canvas2d, sky, empty, flight, shown) => {
  expect(skyShown({ canvas2d, sky, empty, flight })).toBe(shown)
})
