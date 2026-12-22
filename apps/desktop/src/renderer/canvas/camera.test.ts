import { describe, expect, it } from 'vitest'
import { depthPoint, fit, fitInto, MAX_ZOOM, pinch, toScreen, toWorld, zoomAt } from './camera'

describe('zoomAt', () => {
  it('keeps the world point under the cursor where it is', () => {
    const cam = { x: 120, y: -40, z: 0.8 }
    const cursor = { x: 500, y: 300 }
    const before = toWorld(cam, cursor)
    const after = zoomAt(cam, cursor, 2.5)
    expect(toScreen(after, before).x).toBeCloseTo(cursor.x)
    expect(toScreen(after, before).y).toBeCloseTo(cursor.y)
  })

  it('stops at the largest zoom', () => {
    expect(zoomAt({ x: 0, y: 0, z: 4 }, { x: 0, y: 0 }, 10).z).toBe(MAX_ZOOM)
  })

  it.each([
    ['below the smallest, zooming in', 0.01, 1.2, 0.012],
    ['below the smallest, zooming out', 0.01, 0.5, 0.01],
    ['above the largest, zooming out', 20, 0.5, 10],
  ])('moves a zoom past a limit back towards it without a jump: %s', (_, z, factor, expected) => {
    expect(zoomAt({ x: 0, y: 0, z }, { x: 0, y: 0 }, factor).z).toBeCloseTo(expected)
  })
})

describe('pinch', () => {
  const cam = { x: 120, y: -40, z: 0.8 }

  it("keeps the point under the fingers' midpoint fixed while pinching", () => {
    const mid = { x: 400, y: 300 }
    const under = toWorld(cam, mid)
    const after = pinch(
      [
        { x: 350, y: 300 },
        { x: 450, y: 300 },
      ],
      [
        { x: 300, y: 260 },
        { x: 500, y: 340 },
      ],
      cam,
    )
    expect(after.z).toBeCloseTo((cam.z * Math.hypot(200, 80)) / 100)
    expect(toScreen(after, under).x).toBeCloseTo(mid.x)
    expect(toScreen(after, under).y).toBeCloseTo(mid.y)
  })

  it("pans by the midpoint's movement", () => {
    const after = pinch(
      [
        { x: 100, y: 100 },
        { x: 300, y: 200 },
      ],
      [
        { x: 130, y: 80 },
        { x: 330, y: 180 },
      ],
      cam,
    )
    expect(after).toEqual({ x: cam.x + 30, y: cam.y - 20, z: cam.z })
  })
})

describe('fit', () => {
  it('centres the rect in the viewport and never zooms in past the limit', () => {
    const cam = fit({ x: 1000, y: 1000, w: 100, h: 50 }, { w: 800, h: 600 }, 50, 1)
    expect(cam.z).toBe(1)
    expect(toScreen(cam, { x: 1050, y: 1025 })).toEqual({ x: 400, y: 300 })
  })

  it('zooms out until the rect fits inside the padding', () => {
    const cam = fit({ x: 0, y: 0, w: 2000, h: 500 }, { w: 1000, h: 800 }, 100)
    expect(cam.z).toBeCloseTo(0.4)
  })
})

describe('fitInto', () => {
  // A landscape picture in edit mode's area: the window less the timeline below and the step's settings beside it.
  const picture = { x: 100, y: 50, w: 400, h: 300 }
  const area = { x: 380, y: 40, w: 1160, h: 868 }
  const inside = (cam: ReturnType<typeof fitInto>, x: number, y: number) => {
    const p = toScreen(cam, { x, y })
    return p.x >= area.x - 1e-6 && p.x <= area.x + area.w + 1e-6 && p.y >= area.y - 1e-6 && p.y <= area.y + area.h + 1e-6
  }

  it.each([
    ['right', { left: 0, top: 0, right: 200, bottom: 0 }],
    ['left', { left: 200, top: 0, right: 0, bottom: 0 }],
    ['top', { left: 0, top: 150, right: 0, bottom: 0 }],
    ['bottom', { left: 0, top: 0, right: 0, bottom: 150 }],
  ])('a pad grown to the %s keeps the whole frame in view', (_, border) => {
    const cam = fitInto(picture, area, border)
    const [x0, y0] = [picture.x - border.left, picture.y - border.top]
    const [x1, y1] = [picture.x + picture.w + border.right, picture.y + picture.h + border.bottom]
    expect([inside(cam, x0, y0), inside(cam, x1, y0), inside(cam, x0, y1), inside(cam, x1, y1)]).toEqual([true, true, true, true])
  })
})

describe('depthPoint', () => {
  // By a perspective of 3200 px, a point as far again behind the window shows half as far from its middle, and one
  // halfway to the eye twice as far.
  it.each([
    ['in the canvas’s plane where the flat canvas has it', 0, { x: 600, y: 300 }],
    ['behind it nearer the window’s middle', -1600, { x: 700, y: 375 }],
    ['in front of it further from the window’s middle', 800, { x: 400, y: 150 }],
  ])('shows a point %s', (_, z, shown) => {
    // At 2 ×, so a point's distance from the plane is twice its world px.
    expect(depthPoint({ x: 400, y: 200, z: 2 }, { x: 100, y: 50, z }, { w: 1600, h: 900 })).toEqual(shown)
  })
})
