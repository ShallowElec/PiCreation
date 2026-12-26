import { motionSchema } from '@picreation/kernel/shared/regions'
import { expect, it, vi } from 'vitest'
import { extendMotion, motionAt, traceMotion } from './MotionEditor'

// The renderer reads the host and desktop shell at import, before any editor is opened.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('a freehand turn on a wide frame gets the same speed along both legs despite uneven sampling', () => {
  const start = { x: 0, y: 0 }
  const turn = { x: 0.5, y: 0 }
  const end = { x: 0.5, y: 1 }
  const path = traceMotion([start, { x: 0.1, y: 0 }, turn, turn, { x: 0.5, y: 0.9 }, end], 800, 400)
  expect(path).toEqual([
    { ...start, t: 0 },
    { ...turn, t: 0.5 },
    { ...end, t: 1 },
  ])
})

it('a long winding stroke still reaches the release position at the end of the clip within the project point limit', () => {
  const stroke = Array.from({ length: 42 }, (_, i) => ({ x: i / 41, y: i % 2 }))
  const points = traceMotion(stroke, 800, 400)
  expect(motionSchema.safeParse({ subject: '飞鸟', points }).success).toBe(true)
  expect(motionAt(points, 0)).toMatchObject({ x: 0, y: 0 })
  expect(motionAt(points, 1)).toMatchObject({ x: 1, y: 1 })
  expect(points.slice(1, -1).some((p) => p.y === 0)).toBe(true)
})

const held = [
  { x: 0, y: 1, t: 0 },
  { x: 1, y: 0, t: 0.25 },
  { x: 1, y: 0, t: 0.75 },
  { x: 1, y: 1, t: 1 },
]

it.each([
  [4, 0.5, 0.5, 0.5],
  [8, 1, 0.5, 0.5],
  [8, 5, 1, 0],
  [8, 7, 1, 0.5],
] as const)('a %i-second preview follows the timed legs and hold at %s seconds', (duration, elapsed, x, y) => {
  expect(motionAt(held, elapsed / duration)).toMatchObject({ x, y })
})

it('extending a reused path makes room for the new leg without losing a timed pause or changing the original card', () => {
  const path = extendMotion(held, { x: 0, y: 1 })
  expect(motionAt(path, 0.375)).toMatchObject({ x: 1, y: 0 })
  expect(motionAt(path, 0.875)).toMatchObject({ x: 0.5, y: 1 })
  expect(motionAt(held, 0.875)).toMatchObject({ x: 1, y: 0.5 })
})
