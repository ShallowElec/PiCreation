import { expect, it, vi } from 'vitest'
import { mergeObject, polygonMask } from './MaskTool'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const path = (...xy: number[]) => Array.from({ length: xy.length / 2 }, (_, i) => ({ x: xy[2 * i]!, y: xy[2 * i + 1]! }))

/** A mask of `width` pixels a row as rows of `#` (taken in) and `.`. */
const rows = (mask: Uint8Array, width: number) =>
  Array.from({ length: mask.length / width }, (_, y) => [...mask.subarray(y * width, (y + 1) * width)].map((v) => (v ? '#' : '.')).join(''))

it.each([
  ['a square', path(1, 1, 4, 1, 4, 3, 1, 3), ['.....', '.###.', '.###.', '.....']],
  ['the same square drawn the other way round', path(1, 3, 4, 3, 4, 1, 1, 1), ['.....', '.###.', '.###.', '.....']],
  ['a triangle, by the middles of its pixels', path(0, 0, 4, 0, 0, 4), ['###..', '##...', '#....', '.....']],
  ['an L, whose notch stays out', path(0, 0, 5, 0, 5, 2, 2, 2, 2, 4, 0, 4), ['#####', '#####', '##...', '##...']],
  [
    'a loop drawn over itself, which stays filled',
    path(0, 0, 5, 0, 5, 4, 1, 4, 1, 1, 4, 1, 4, 3, 0, 3),
    ['#####', '#####', '#####', '.####'],
  ],
  ['a path past the edges, cut at them', path(-3, -3, 9, -3, 9, 9, -3, 9), ['#####', '#####', '#####', '#####']],
  ['a line, which takes in nothing', path(0, 0, 5, 4), ['.....', '.....', '.....', '.....']],
])('a lasso fills the inside of its path and nothing outside: %s', (_, lasso, filled) => {
  expect(rows(polygonMask(lasso, 5, 4), 5)).toEqual(filled)
})

it.each([
  ['adds to the mask', false, [255, 255, 255, 0]],
  ['with its first click an exclude, takes away from it', true, [0, 255, 0, 0]],
])("an object's mask %s", (_, subtract, values) => {
  // Pixels: in the mask and the object; in the mask only; in the object only; in neither.
  const rgba = (...v: number[]) => Uint8ClampedArray.from(v.flatMap((x) => [x, x, x, 255]))
  const merged = mergeObject(rgba(255, 255, 0, 0), rgba(255, 0, 255, 0), subtract)
  expect([0, 1, 2, 3].map((i) => merged[i * 4])).toEqual(values)
})
