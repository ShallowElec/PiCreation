import { expect, it } from 'vitest'
import { measureCamera } from './camera'

const viewport = { width: 1200, height: 800, incomplete: false }
const pose = (ms: number, progress: number) => ({ ms, x: 600 - 800 * progress, y: 400 + 600 * progress, z: 1 })
const times = [0, 33, 50, 67, 100, 150, 166, 183, 216, 250, 266, 300, 333, 350, 400]
const eased = times.map((ms) => pose(ms + 12_000, (1 - Math.cos((ms * Math.PI) / 400)) / 2))

it('recognizes a diagonal eased flight despite a long wait for the edit and uneven paint intervals', () => {
  const result = measureCamera({ ...viewport, frames: eased })
  expect(result).toMatchObject({ smooth: true, nonlinear: true, durationMs: 400, distancePx: 1000, maxGapMs: 50 })
  expect(result.maxDeviation).toBeGreaterThan(0.05)
})

it('does not mistake uneven sampling or partial first and last intervals for easing', () => {
  const frames = times.map((ms) => pose(ms, Math.max(0, Math.min(1, (ms - 31) / 329))))
  const result = measureCamera({ ...viewport, frames })
  expect(result).toMatchObject({ smooth: true, nonlinear: false })
  expect(result.maxDeviation).toBeCloseTo(0)
})

it.each([
  { problem: 'a stationary canvas', progress: [0] },
  { problem: 'a cut', progress: [0, 100] },
  { problem: 'too few distinct frames', progress: [0, 8, 31, 69, 92, 100] },
  { problem: 'a jump hidden between smaller steps', progress: [0, 1, 4, 8, 15, 51, 58, 66, 75, 84, 91, 96, 99, 100] },
  { problem: 'backtracking', progress: [0, 1, 5, 14, 28, 49, 37, 54, 73, 87, 94, 99, 100] },
])('rejects $problem as evidence of a glide', ({ progress }) => {
  const frames = progress.map((p, i) => pose(i * 30, p / 100))
  expect(measureCamera({ ...viewport, frames })).toMatchObject({ smooth: false, nonlinear: false })
})

it.each([
  { pause: 48, smooth: true },
  { pause: 200, smooth: false },
])('does not credit a $pause ms pause in a constant-speed move with easing', ({ pause, smooth }) => {
  const frames = Array.from({ length: 21 }, (_, i) => pose(16 * i + (i >= 10 ? pause : 0), i / 20))
  expect(measureCamera({ ...viewport, frames })).toMatchObject({ smooth, nonlinear: false, maxGapMs: 16 + pause })
})

it('rejects a zoom cut over a smooth pan', () => {
  const frames = eased.map((frame) => ({ ...frame, z: frame.ms < 12_200 ? 1 : 2 }))
  expect(measureCamera({ ...viewport, frames }).smooth).toBe(false)
})

it('does not certify a glide from a truncated recording', () => {
  expect(measureCamera({ ...viewport, frames: eased, incomplete: true })).toMatchObject({ smooth: false, nonlinear: false })
})
