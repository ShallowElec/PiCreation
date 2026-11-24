import { describe, expect, it } from 'vitest'
import { fit, MAX_ZOOM, toScreen, toWorld, worldTransform, zoomAt } from './camera'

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
