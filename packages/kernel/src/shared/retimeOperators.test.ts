import { expect, it } from 'vitest'
import { rateAt, sliceRetime, sourceAt, travel, untravel } from './retime'

const curve = [
  { frame: 0, speed: 0.5 },
  { frame: 4, speed: 2.5 },
  { frame: 8, speed: 0.5 },
]

it.each([
  [-2, -1],
  [3, 3.75],
  [4, 6],
  [5, 8.25],
  [10, 13],
])('maps timeline frame %i to source distance %f and back across a ramp and its handles', (frame, distance) => {
  const clock = { speed: 3, retime: { curve } }
  expect(travel(clock, frame)).toBeCloseTo(distance)
  expect(untravel(clock, distance)).toBeCloseTo(frame)
})

it.each([
  { reverse: false, samples: [10.875, 12.125, 13.875, 16.125, 18.375] },
  { reverse: true, samples: [21.125, 19.375, 17.125, 14.875, 13.125] },
])('keeps fractional source positions when trimming both slopes of a ramp (reverse=$reverse)', ({ reverse, samples }) => {
  const clip = { inFrame: 10, frames: 10, retime: { curve, phase: 0.125, reverse } }
  const trimmed = { ...sliceRetime(clip, 1, 5), frames: 5 }
  expect(rateAt(trimmed, 0)).toBe(reverse ? -1 : 1)
  expect(rateAt(trimmed, 5)).toBe(reverse ? -1.5 : 1.5)
  expect(samples.map((_, i) => sourceAt(trimmed, i))).toEqual(samples)
})

it('keeps half-frame positions across successive one-frame trims at uniform half speed', () => {
  let clip = { inFrame: 10, frames: 12, speed: 0.5 }
  const starts = []
  for (let i = 0; i < 4; i++) {
    clip = { ...clip, ...sliceRetime(clip, 1, clip.frames - 1), frames: clip.frames - 1 }
    starts.push(sourceAt(clip, 0))
  }
  expect(starts).toEqual([10.5, 11, 11.5, 12])
})

it('starts reverse playback inside the source and keeps the fractional in-point after a trim', () => {
  const clip = { inFrame: 20, frames: 4, speed: 1.5, retime: { reverse: true } }
  expect(sourceAt(clip, 0)).toBe(24.5)
  const trimmed = { ...clip, ...sliceRetime(clip, 1, 2), frames: 2 }
  expect(sourceAt(trimmed, 0)).toBe(23)
  expect(sourceAt(trimmed, 1)).toBe(21.5)
})

it('holds the chosen source frame across a trim even when the clip has a speed', () => {
  const clip = { inFrame: 20, frames: 40, speed: 2, retime: { freeze: true } }
  const trimmed = { ...clip, ...sliceRetime(clip, 12, 8), frames: 8 }
  expect(rateAt(trimmed, 0)).toBe(0)
  expect(sourceAt(trimmed, 7)).toBe(20)
})
