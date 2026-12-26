import { expect, it } from 'vitest'
import { controlMap } from './controlMap'

it.each([
  ['lineart', false, [255, 0, 255]],
  ['scribble', false, [0, 255, 0]],
  ['lineart', true, [0, 255, 255]],
  ['scribble', true, [255, 0, 0]],
] as const)('imports a drawing as %s (white ink: %s) without filling its transparent margin', (kind, whiteInk, expected) => {
  const data = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0])
  controlMap({ data, width: 3, height: 1 }, { kind, threshold: 128, whiteInk })
  expect([...data]).toEqual(expected.flatMap((v) => [v, v, v, 255]))
})

it('keeps intermediate distances in an existing depth map', () => {
  const data = new Uint8ClampedArray([17, 17, 17, 255, 178, 178, 178, 255])
  controlMap({ data, width: 2, height: 1 }, { kind: 'depth', threshold: 128, whiteInk: false })
  expect([...data]).toEqual([17, 17, 17, 255, 178, 178, 178, 255])
})

function edgeRows(contrast: (y: number) => number) {
  const width = 12,
    height = 20
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const v = i % width < 6 ? 0 : contrast(Math.floor(i / width))
    data.set([v, v, v, 255], i * 4)
  }
  controlMap({ data, width, height }, { kind: 'canny', threshold: 120, whiteInk: false })
  return Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => (data[4 * (x + y * width)] === 255 ? '#' : '.')).join(''),
  )
}

it('thins a sharp step to a single contour without tracing the frame', () => {
  expect(edgeRows(() => 255)).toEqual(['............', ...Array<string>(18).fill('.....#......'), '............'])
})

it('keeps a faint edge only where connected to a strong one, even against the scan direction', () => {
  expect(edgeRows(() => 24)[2]).toBe('............')
  expect(edgeRows((y) => 24 + Math.max(y - 6, 0) * 3)[2]).toBe('.....#......')
})
