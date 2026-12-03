import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { Meter, Ring, SegmentedProgress, Sparkline } from './meters'

const numbers = (html: string, pattern: RegExp) => [...html.matchAll(pattern)].map((m) => Number(m[1]))
const fills = (html: string) => numbers(html, /width:([\d.]+)%/g)
const now = (html: string) => numbers(html, /aria-valuenow="([\d.]+)"/g)[0]
/** Widths are worked out in floating point, so 0.46 of a part is 46.00000000000001 %. */
const expectClose = (actual: number[], expected: number[]) => {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((a, i) => expect(a).toBeCloseTo(expected[i] ?? Number.NaN))
}

it.each<[string, Parameters<typeof Meter>[0], number[], number]>([
  ['a value inside its whole', { value: 0.5 }, [50], 50],
  ['a value past its whole', { value: 1.7 }, [100], 100],
  ['a value below nothing', { value: -0.2 }, [0], 0],
  ['a value that is not a number', { value: Number.NaN }, [0], 0],
  ['a value out of its own maximum', { value: 30, max: 120 }, [25], 25],
  [
    'parts that add up past the whole, the last cut to fit',
    { segments: [{ value: 0.5 }, { value: 0.4 }, { value: 0.3 }] },
    [50, 40, 10],
    100,
  ],
])('a meter shows %s within its track', (_, props, widths, value) => {
  const html = renderToStaticMarkup(<Meter {...props} />)
  expectClose(fills(html), widths)
  expect(now(html)).toBe(value)
})

it.each<[string, { size: number; progress: number }[], number[], number[], number]>([
  [
    'parts sized by their share of the total',
    [
      { size: 10, progress: 1 },
      { size: 11, progress: 0.46 },
      { size: 1.4, progress: 0 },
    ],
    [10 / 22.4, 11 / 22.4, 1.4 / 22.4],
    [100, 46, 0],
    67,
  ],
  [
    'parts of no known size sharing the bar equally',
    [
      { size: 0, progress: 0.5 },
      { size: 0, progress: 1 },
    ],
    [0.5, 0.5],
    [50, 100],
    75,
  ],
  [
    'progress past done or below nothing cut to fit',
    [
      { size: 1, progress: 1.5 },
      { size: 1, progress: -1 },
    ],
    [0.5, 0.5],
    [100, 0],
    50,
  ],
])('a segmented progress bar draws %s', (_, sizes, shares, filled, overall) => {
  const parts = sizes.map((s, i) => ({ ...s, key: String(i), legend: `第 ${i + 1} 个` }))
  const html = renderToStaticMarkup(<SegmentedProgress parts={parts} />)
  expectClose(numbers(html, /flex-grow:([\d.e-]+)/g), shares)
  expectClose(fills(html), filled)
  expect(now(html)).toBe(overall)
})

it.each([
  [1, 0],
  [2, 2],
])('a segmented progress bar of %i parts names %i in its legend', (count, named) => {
  const parts = Array.from({ length: count }, (_, i) => ({ key: String(i), size: 1, progress: 0, legend: `第 ${i + 1} 个` }))
  expect([...renderToStaticMarkup(<SegmentedProgress parts={parts} />).matchAll(/第 \d 个/g)]).toHaveLength(named)
})

it.each<[string, number[], number[]]>([
  ['a line scaled to its highest value', [0, 5, 10], [21, 11, 1]],
  ['a line of nothing along the bottom', [0, 0], [21, 21]],
  ['a value that is not a number as nothing', [Number.NaN, 4], [21, 1]],
])('a sparkline draws %s', (_, values, heights) => {
  const d = /d="([^"]+)"/.exec(renderToStaticMarkup(<Sparkline values={values} />))?.[1] ?? ''
  expect([...d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]))).toEqual(heights)
})

it.each([
  ['a quarter of its whole', 15, 60, 0.25],
  ['all of it once past its whole', 90, 60, 1],
  ['none of it below nothing', -5, 60, 0],
])('a ring fills %s', (_, value, max, share) => {
  const [, filled, around] = renderToStaticMarkup(<Ring value={value} max={max} />).match(/stroke-dasharray="([\d.]+) ([\d.]+)"/) ?? []
  expect(Number(filled) / Number(around)).toBeCloseTo(share, 2)
})
