import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { dragTrim, TrimBar, trimClock } from './TrimBar'

// The page's modules read the window and location at import; `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it.each([
  ['the start, from all of the video', null, 'start', 0.25, { start: 2.5, end: 10 }],
  ['the end, from all of the video', null, 'end', 0.6, { start: 0, end: 6 }],
  ['the start past the end', { start: 2, end: 5 }, 'start', 0.9, { start: 4.9, end: 5 }],
  ['the end before the start', { start: 2, end: 5 }, 'end', 0.1, { start: 2, end: 2.1 }],
  ['the start off the left of the track', { start: 2, end: 5 }, 'start', -0.3, { start: 0, end: 5 }],
  ['the end off the right of the track', { start: 2, end: 5 }, 'end', 1.4, { start: 2, end: 10 }],
] as const)('handles cannot cross and stay within the length: %s', (_, range, handle, share, kept) => {
  const moved = dragTrim(range, handle, share, 10, 0.1)
  expect(moved.start).toBeCloseTo(kept.start, 6)
  expect(moved.end).toBeCloseTo(kept.end, 6)
})

it.each([
  [0, '00:00.0'],
  [3.46, '00:03.5'],
  [64.5, '01:04.5'],
  [59.97, '01:00.0'],
])('a time of %s s reads %s', (seconds, text) => {
  expect(trimClock(seconds)).toBe(text)
})

it.each([
  ['→ moves it a frame later', {}, 2 + 1 / 24],
  ['⇧→ moves it a second later', { shiftKey: true }, 3],
])('the end handle with the focus: %s', async (_, keys, end) => {
  const onTrim = vi.fn()
  const page = mount(
    createElement(TrimBar, { style: {}, asset: `${'a'.repeat(64)}.mp4`, length: 4, fps: 24, value: { start: 0, end: 2 }, onTrim }),
  )
  await page.fire('keydown', '保留终点', { key: 'ArrowRight', ...keys })
  expect(onTrim).toHaveBeenCalledTimes(1)
  expect(onTrim.mock.calls[0]?.[0].end).toBeCloseTo(end, 2)
})
