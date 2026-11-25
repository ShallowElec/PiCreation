import { describe, expect, it } from 'vitest'
import type { Rect } from './camera'
import { intersects } from './geometry'
import { createIndex } from './spatial'

const entries = [
  { id: 'a', rect: { x: 0, y: 0, w: 200, h: 150 } },
  { id: 'b', rect: { x: 240, y: 0, w: 200, h: 150 } },
  { id: 'c', rect: { x: -700, y: -400, w: 300, h: 300 } },
  { id: 'd', rect: { x: 1000, y: 900, w: 1200, h: 800 } },
]
const bruteForce = (q: Rect) => entries.filter((e) => intersects(e.rect, q)).map((e) => e.id)

describe('createIndex', () => {
  it.each([
    ['touches a rect along its edge', { x: 200, y: 0, w: 40, h: 150 }, []],
    ['overlaps two rects', { x: 150, y: 100, w: 150, h: 100 }, ['a', 'b']],
    ['lies inside a rect', { x: 1500, y: 1000, w: 10, h: 10 }, ['d']],
    ['contains a rect at negative coordinates', { x: -800, y: -500, w: 600, h: 500 }, ['c']],
    ['lies outside every rect', { x: 5000, y: -5000, w: 300, h: 300 }, []],
    ['contains them all, far zoomed out', { x: -1e6, y: -1e6, w: 2e6, h: 2e6 }, ['a', 'b', 'c', 'd']],
  ])('finds what a full scan finds when the query %s', (_, q, found) => {
    expect(createIndex(entries).query(q)).toEqual(found)
    expect(createIndex(entries, 100).query(q)).toEqual(bruteForce(q))
  })

  it('returns a rect spanning many cells once', () => {
    const index = createIndex([{ id: 'wide', rect: { x: 0, y: 0, w: 5000, h: 5000 } }], 256)
    expect(index.query({ x: 100, y: 100, w: 4000, h: 4000 })).toEqual(['wide'])
  })

  it.each([
    ['left edge', { x: 0, y: 75 }, ['a']],
    ['top edge', { x: 100, y: 0 }, ['a']],
    ['right edge', { x: 200, y: 75 }, []],
    ['bottom edge', { x: 100, y: 150 }, []],
    ['edge two rects share', { x: 300, y: 0 }, ['right']],
  ])('counts a point on the %s as inside only on the left and top', (_, point, found) => {
    const index = createIndex([
      { id: 'a', rect: { x: 0, y: 0, w: 200, h: 150 } },
      { id: 'left', rect: { x: 250, y: 0, w: 50, h: 50 } },
      { id: 'right', rect: { x: 300, y: 0, w: 50, h: 50 } },
    ])
    expect(index.at(point)).toEqual(found)
  })

  it('looks at a small part of 5000 rects to find those in a viewport-sized area', () => {
    const looked = new Set<string>()
    const many = Array.from({ length: 5000 }, (_, n) => {
      const id = `p${n}`
      const at = { x: (n % 100) * 240, y: Math.floor(n / 100) * 190, w: 200, h: 150 }
      // Counts the entries whose rect the index reads, which is every candidate it visits.
      const rect = {
        get x() {
          looked.add(id)
          return at.x
        },
        y: at.y,
        w: at.w,
        h: at.h,
      }
      return { id, rect }
    })
    const index = createIndex(many)
    looked.clear()
    const view = { x: 4000, y: 3000, w: 1920, h: 1080 }
    const found = index.query(view)
    const visited = looked.size
    expect(found).toEqual(many.filter((e) => intersects(e.rect, view)).map((e) => e.id))
    expect(found.length).toBeGreaterThan(0)
    expect(visited).toBeLessThan(found.length * 2)
  })
})
