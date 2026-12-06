import { expect, it } from 'vitest'
import { skyShown } from './sky'

it.each([
  ['with `sky` on, at rest among pictures', true, false, 0, true],
  ['on an empty canvas', false, true, 0, true],
  ['in a flight to the library', false, false, 640, true],
  ['not in a short glide', false, false, 300, false],
  ['not at rest among pictures', false, false, 0, false],
])('shows the stars %s: %s', (_, sky, empty, flight, shown) => {
  expect(skyShown({ sky, empty, flight })).toBe(shown)
})
