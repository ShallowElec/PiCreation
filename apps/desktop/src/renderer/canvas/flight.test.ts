import { describe, expect, it } from 'vitest'
import { toWorld, type Camera } from './camera'
import { FOCUS_SWING, flying, focusTransform, swingAt, zoomPath } from './flight'

const viewport = { w: 1600, h: 1000 }
const middle = (c: Camera) => toWorld(c, { x: viewport.w / 2, y: viewport.h / 2 })
const steps = (n: number) => Array.from({ length: n + 1 }, (_, i) => i / n)

describe('zoomPath', () => {
  const flights: [string, Camera, Camera][] = [
    ['far and deeper', { x: 10, y: 120, z: 0.5 }, { x: -2600, y: -1400, z: 2 }],
    ['far and further out', { x: -2600, y: -1400, z: 2 }, { x: 10, y: 120, z: 0.3 }],
    ['in place, deeper', { x: 0, y: 0, z: 0.5 }, { x: -1600, y: -1000, z: 1.5 }],
    ['across at one zoom', { x: 0, y: 0, z: 1 }, { x: -900, y: 300, z: 1 }],
  ]

  // A flight that starts or lands anywhere but on its cameras jumps at its ends.
  it.each(flights)('starts on the camera it leaves and lands on the one it was sent to: %s', (_, from, to) => {
    const path = zoomPath(from, to, viewport)
    expect([path(0), path(1)]).toEqual([from, to])
  })

  it.each(flights)('moves the window’s middle steadily on towards where it goes, never back: %s', (_, from, to) => {
    const path = zoomPath(from, to, viewport)
    const [a, b] = [middle(from), middle(to)]
    const span = Math.hypot(b.x - a.x, b.y - a.y)
    const along = steps(40).map((u) => {
      const m = middle(path(u))
      return span === 0 ? 0 : ((m.x - a.x) * (b.x - a.x) + (m.y - a.y) * (b.y - a.y)) / span
    })
    expect(along.every((d, i) => i === 0 || d >= along[i - 1]! - 1e-6)).toBe(true)
  })

  it('at one zoom at both ends, pans along the straight line between them and comes back to that zoom', () => {
    const from = { x: 0, y: 0, z: 1 }
    const to = { x: -900, y: 300, z: 1 }
    const path = zoomPath(from, to, viewport)
    const [a, b] = [middle(from), middle(to)]
    const off = steps(20).map((u) => {
      const m = middle(path(u))
      // How far the middle is off the line through a and b, in world px.
      return Math.abs((b.x - a.x) * (m.y - a.y) - (b.y - a.y) * (m.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y)
    })
    expect(Math.max(...off)).toBeLessThan(1e-6)
    expect(path(0.25).z).toBeCloseTo(path(0.75).z, 9)
  })

  it('zooms by the same factor in each equal step when it does not move', () => {
    const path = zoomPath({ x: 800, y: 500, z: 0.5 }, { x: 800, y: 500, z: 2 }, viewport)
    expect([path(0.25).z, path(0.5).z, path(0.75).z].map((z) => +z.toFixed(9))).toEqual([0.707106781, 1, 1.414213562])
  })
})

describe('swingAt', () => {
  const total = FOCUS_SWING.fly + FOCUS_SWING.tilt
  // The camera flies first and turns into 3D only once it has landed: a tilt during the flight blurs both moves.
  it.each([
    ['at rest on the canvas', 0, { fly: 0, tilt: 0, flying: false }],
    ['halfway through the flight', 300 / total, { fly: 0.5, tilt: 0, flying: true }],
    ['as the flight lands', 600 / total, { fly: 1, tilt: 0, flying: false }],
    ['halfway through the tilt', 780 / total, { fly: 1, tilt: 0.5, flying: false }],
    ['open', 1, { fly: 1, tilt: 1, flying: false }],
  ])('%s', (_, depth, at) => {
    expect({ ...swingAt(FOCUS_SWING, depth), flying: flying(FOCUS_SWING, depth) }).toEqual(at)
  })

  it('without a tilt, flies for all of its time and never tilts', () => {
    const flat = { fly: 600, tilt: 0 }
    expect([0.5, 1].map((d) => swingAt(flat, d))).toEqual([
      { fly: 0.5, tilt: 0 },
      { fly: 1, tilt: 0 },
    ])
  })
})

describe('focusTransform', () => {
  const from = { x: 0, y: 0, z: 1 }
  const to = { x: -200, y: -100, z: 2 }
  const turned = (swing: { fly: number; tilt: number }, depth: number, tilted: boolean) =>
    /rotateX\((-?[\d.]+)deg\)/.exec(focusTransform(from, to, { x: 500, y: 400 }, depth, viewport, swing, tilted))?.[1]
  // The 3D view turned off or on while a focus view is open changes its layout at once, so the world turns with it.
  it.each([
    ['opened tilted and still tilted, turns all the way', FOCUS_SWING, 1, true, '28'],
    ['opened tilted and then turned flat, is flat', FOCUS_SWING, 1, false, '0'],
    ['opened flat and then turned tilted, turns all the way', { fly: 600, tilt: 0 }, 1, true, '28'],
    ['opened flat and then turned tilted, turns as it flies out', { fly: 600, tilt: 0 }, 0.5, true, '14'],
  ] as const)('a focus view %s', (_, swing, depth, tilted, deg) => {
    expect(turned(swing, depth, tilted)).toBe(deg)
  })
})
