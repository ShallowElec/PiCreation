import { expect, it } from 'vitest'
import { skyShown } from './sky'

it.each([
  ['with `sky` on, at rest among pictures', true, false, false, 0, true],
  ['with `sky` on, in a place at rest', true, true, true, 0, true],
  ['on an empty canvas', false, false, true, 0, true],
  ['not in a place at rest, with an empty canvas behind it', false, true, true, 0, false],
  ['in a flight to the library', false, false, false, 640, true],
  ['in the slide to a place', false, true, true, 480, true],
  ['not in a short glide', false, false, false, 300, false],
  ['not at rest among pictures', false, false, false, 0, false],
])('shows the stars %s: %s', (_, sky, away, empty, flight, shown) => {
  expect(skyShown({ sky, away, empty, flight })).toBe(shown)
})
