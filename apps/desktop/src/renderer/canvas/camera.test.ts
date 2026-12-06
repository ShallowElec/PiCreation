import { describe, expect, it } from 'vitest'
import { centreIn, fit, fitInto, focusSwing, MAX_ZOOM, pinch, tiltedPoint, toScreen, toWorld, worldTransform, zoomAt } from './camera'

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

describe('worldTransform', () => {
  it('is the flat camera exactly when the depth is 0, so opening a picture starts without a jump', () => {
    const cam = { x: 10, y: 20, z: 1.5 }
    const rect = { x: 100, y: 100, w: 200, h: 150 }
    expect(worldTransform(cam, { w: 1600, h: 1000 }, { rect, depth: 0, focus: 1, count: 5 })).toBe(
      worldTransform(cam, { w: 1600, h: 1000 }),
    )
  })
})

describe('focusSwing', () => {
  // The focus view opens from where the canvas is and lands on its own camera, so neither end jumps.
  it.each([
    ['starts at the canvas’s camera', 0, { x: 160, y: 320, z: 0.5 }],
    ['ends at the focus view’s camera', 1, { x: 1060, y: 520, z: 2 }],
  ])('%s', (_, e, cam) => {
    const centre = { x: 300, y: 400 }
    const from = { x: 10, y: 120, z: 0.5 }
    const to = { x: 460, y: -280, z: 2 }
    const { at, z } = focusSwing(from, to, centre, e)
    expect([at.x, at.y, z]).toEqual([cam.x, cam.y, cam.z])
    expect(toScreen(e === 0 ? from : to, centre)).toEqual(at)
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

describe('centreIn', () => {
  // A phone's room above its docked bar.
  const area = { x: 16, y: 16, w: 358, h: 300 }

  it.each([
    ['keeps the zoom of a picture that fits', { x: 0, y: 0, w: 200, h: 150 }, 1.2],
    ['zooms out until a large picture fits', { x: 0, y: 0, w: 1000, h: 600 }, 0.358],
  ])('centres the picture in the room and %s', (_, rect, z) => {
    const cam = centreIn({ x: -500, y: 900, z: 1.2 }, rect, area)
    expect(cam.z).toBeCloseTo(z)
    const middle = toScreen(cam, { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 })
    expect(middle.x).toBeCloseTo(area.x + area.w / 2)
    expect(middle.y).toBeCloseTo(area.y + area.h / 2)
  })
})

describe('tiltedPoint', () => {
  // A picture 400 × 300 about its middle at the window's, the camera at 1 ×.
  const view = { w: 1600, h: 900 }
  const cam = { x: 600, y: 300, z: 1 }
  const centre = { x: 200, y: 150 }
  const at = (x: number, y: number) => tiltedPoint(cam, centre, { x, y, z: 0 }, view)

  it('leans the picture back and turns it as the focus view draws it: its middle stays, its top edge shorter and rising to the right', () => {
    const [topLeft, topRight, bottomLeft, bottomRight] = [at(0, 0), at(400, 0), at(0, 300), at(400, 300)]
    const length = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(b.x - a.x, b.y - a.y)
    expect({
      middle: at(200, 150),
      topShorter: length(topLeft, topRight) < length(bottomLeft, bottomRight),
      risesRight: topRight.y < topLeft.y,
    }).toEqual({ middle: { x: 800, y: 450 }, topShorter: true, risesRight: true })
  })
})
