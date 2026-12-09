import { expect, it } from 'vitest'
import { panBy, placed, WHOLE, zoomAt, type Look } from './look'

/** The wheel's travel that zooms by `factor`. */
const zoomBy = (factor: number) => -Math.log(factor) / 0.0015

it.each([
  ['shown whole, dragged right', WHOLE, (l: Look) => panBy(l, 3, 0)],
  ['shown whole, dragged up and left', WHOLE, (l: Look) => panBy(l, -2, -2)],
  ['at 4×, dragged far right and down', zoomAt(WHOLE, zoomBy(4), 0.5, 0.5), (l: Look) => panBy(l, 5, 5)],
  ['at 4×, dragged far up and left', zoomAt(WHOLE, zoomBy(4), 0.5, 0.5), (l: Look) => panBy(l, -5, -5)],
  ['at 4× by its corner, zoomed out about the other', zoomAt(WHOLE, zoomBy(4), 0, 0), (l: Look) => zoomAt(l, zoomBy(0.5), 1, 1)],
])('a picture %s still covers its whole frame', (_, start, move) => {
  const box = placed(move(start), 400, 300)
  expect(box.x).toBeLessThanOrEqual(0)
  expect(box.y).toBeLessThanOrEqual(0)
  expect(box.x + box.w).toBeGreaterThanOrEqual(400)
  expect(box.y + box.h).toBeGreaterThanOrEqual(300)
})
