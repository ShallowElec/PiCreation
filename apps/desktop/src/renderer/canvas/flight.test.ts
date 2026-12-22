import { describe, expect, it } from 'vitest'
import { toScreen, toWorld, type Camera } from './camera'
import { focusTransform, zoomPath } from './flight'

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

describe('focusTransform', () => {
  const from = { x: 40, y: -20, z: 0.6 }
  const to = { x: -700, y: -500, z: 2 }
  /** Where `css` puts world point (x, y, z), its functions applied from the right as a browser does: [x, y, z] in px. */
  const put = (css: string, x: number, y: number, z = 0) =>
    [...css.matchAll(/(\w+)\(([^)]*)\)/g)].reverse().reduce(
      ([x, y, z], [call, name, args = '']) => {
        const [a = 0, b = 0, c = 0] = args.split(',').map(parseFloat)
        const [sin, cos] = [Math.sin((a * Math.PI) / 180), Math.cos((a * Math.PI) / 180)]
        if (name === 'translate') return [x + a, y + b, z] as const
        if (name === 'scale3d') return [x * a, y * b, z * c] as const
        if (name === 'rotateX') return [x, y * cos - z * sin, y * sin + z * cos] as const
        if (name === 'rotateZ') return [x * cos - y * sin, x * sin + y * cos, z] as const
        throw new Error(`cannot follow ${call}`)
      },
      [x, y, z] as readonly [number, number, number],
    )

  // Turned or leaning at any moment of the flight, the picture would not face the camera, which it does all the way in.
  it.each([0, 0.2, 0.5, 0.8, 1])('keeps the picture an upright rectangle facing the camera at depth %d', (depth) => {
    const css = focusTransform(from, to, depth, viewport)
    const [left, top, right, bottom] = [500, 400, 920, 715]
    const [tl, tr, bl, br] = [put(css, left, top), put(css, right, top), put(css, left, bottom), put(css, right, bottom)]
    const near = (a: number, b: number) => Math.abs(a - b) < 1e-6
    expect({
      upright: near(tl[1], tr[1]) && near(bl[1], br[1]) && near(tl[0], bl[0]) && near(tr[0], br[0]),
      facing: [tl, tr, bl, br].every(([, , z]) => near(z, 0)),
      shape: (bl[1] - tl[1]) / (tr[0] - tl[0]),
    }).toEqual({ upright: true, facing: true, shape: expect.closeTo(315 / 420) as number })
  })

  it.each([
    ['starts where the canvas’s own camera has it', 0, from],
    ['lands where the focus view’s has it', 1, to],
  ])('%s', (_, depth, camera) => {
    const at = toScreen(camera, { x: 500, y: 400 })
    expect(put(focusTransform(from, to, depth, viewport), 500, 400)).toEqual([at.x, at.y, 0])
  })

  // The camera is fitted to cards whose depth grows with the zoom, as their size does (`depthPoint`).
  it('enlarges how far a card stands out of the picture’s plane as much as the card', () => {
    expect(put(focusTransform(from, to, 1, viewport), 500, 400, 30)[2]).toBe(30 * to.z)
  })
})
