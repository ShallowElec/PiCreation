import { describe, expect, it } from 'vitest'
import { rolesFor } from '@picreation/kernel/shared/image'
import { aligned, barSide, besides, distributed, intersects, placeAround, selectionBarAnchor, snap, socketAt } from './geometry'

describe('besides', () => {
  const source = { x: 0, y: 0, w: 200, h: 150 }
  const size = { w: 200, h: 150 }

  it('puts a variant to the right of its source when there is room', () => {
    expect(besides(source, size, [source])).toEqual({ x: 240, y: 0 })
  })

  it('goes below when the right is taken', () => {
    expect(besides(source, size, [source, { x: 240, y: 0, w: 200, h: 150 }])).toEqual({ x: 0, y: 230 })
  })

  it('keeps going right when every place around is taken', () => {
    const taken = [source, { x: 240, y: 0, w: 200, h: 150 }, { x: -500, y: -500, w: 960, h: 520 }, { x: -500, y: 200, w: 940, h: 400 }]
    expect(besides(source, size, taken)).toEqual({ x: 480, y: 0 })
  })
})

describe('placeAround', () => {
  const sizes = [
    { w: 200, h: 100 },
    { w: 200, h: 200 },
    { w: 200, h: 100 },
  ]

  it('lays a few pictures out in one row centred on the point, middles level', () => {
    expect(placeAround(sizes, { x: 0, y: 0 }, [])).toEqual([
      { x: -340, y: -50 },
      { x: -100, y: -100 },
      { x: 140, y: -50 },
    ])
  })

  it('goes into rows of ⌈√n⌉ for more', () => {
    const rows = new Set(placeAround(Array(5).fill({ w: 100, h: 100 }), { x: 0, y: 0 }, []).map((p) => p.y))
    expect(rows.size).toBe(2)
  })

  it('moves the block the least it can to clear the pictures already there', () => {
    const taken = { x: -150, y: -150, w: 300, h: 300 }
    const placed = placeAround(sizes, { x: 0, y: 0 }, [taken])
    expect(placed.every((p, i) => !intersects({ ...p, ...sizes[i]! }, taken))).toBe(true)
    // Eight gaps up or down keep a gap clear of it; sideways would take more.
    expect(Math.abs(Math.min(...placed.map((p) => p.y)) - -100)).toBe(320)
    expect(placed[0]?.x).toBe(-340)
  })

  it('takes a place inside the view over a nearer one outside it', () => {
    const taken = { x: -150, y: -150, w: 300, h: 300 }
    const view = { x: -400, y: -1000, w: 800, h: 1200 }
    const placed = placeAround(sizes, { x: 0, y: 0 }, [taken], view)
    expect(Math.max(...placed.map((p, i) => p.y + sizes[i]!.h))).toBeLessThan(-150)
  })
})

describe('socketAt', () => {
  const target = { x: 0, y: 100, w: 300, h: 300 }

  it.each([
    [90, ['reference', 'init', 'control'], 'reference'],
    [250, ['reference', 'init', 'control'], 'init'],
    [500, ['reference', 'init', 'control'], 'control'],
    [380, ['reference', 'init'], 'init'],
    [120, ['control'], 'control'],
    [120, [], 'reference'],
  ] as const)('snaps a line at y %d, with %j open, to %s', (y, usable, role) => {
    expect(socketAt(target, y, usable, rolesFor('image'))).toBe(role)
  })

  it.each([
    [250, 'first'],
    [500, 'last'],
  ] as const)('snaps a line at y %d over a video to its %s frame', (y, role) => {
    expect(socketAt(target, y, [], rolesFor('video'))).toBe(role)
  })
})

describe('aligned', () => {
  const items = [
    { id: 'a', rect: { x: 0, y: 0, w: 100, h: 50 } },
    { id: 'b', rect: { x: 200, y: 100, w: 50, h: 100 } },
  ]

  it.each([
    ['left', { a: { x: 0, y: 0 }, b: { x: 0, y: 100 } }],
    ['center', { a: { x: 75, y: 0 }, b: { x: 100, y: 100 } }],
    ['right', { a: { x: 150, y: 0 }, b: { x: 200, y: 100 } }],
    ['bottom', { a: { x: 0, y: 150 }, b: { x: 200, y: 100 } }],
  ] as const)('lines pictures up along the %s of the box around them', (how, expected) => {
    expect(Object.fromEntries(aligned(items, how).map((m) => [m.id, m.position]))).toEqual(expected)
  })
})

describe('distributed', () => {
  it('leaves equal gaps between pictures and keeps the outer two in place', () => {
    const moves = distributed(
      [
        { id: 'a', rect: { x: 0, y: 0, w: 100, h: 50 } },
        { id: 'c', rect: { x: 500, y: 0, w: 100, h: 50 } },
        { id: 'b', rect: { x: 120, y: 0, w: 200, h: 50 } },
      ],
      'x',
    )
    expect(moves.map((m) => [m.id, m.position.x])).toEqual([
      ['a', 0],
      ['b', 200],
      ['c', 500],
    ])
  })
})

describe('snap', () => {
  const other = { x: 300, y: 0, w: 200, h: 100 }

  it('nudges a dragged picture so its edge lines up with a nearby one, and draws the guide', () => {
    const result = snap({ x: 0, y: 103, w: 200, h: 100 }, [other], 8)
    expect(result.dy).toBe(-3)
    expect(result.guides).toEqual([{ axis: 'y', at: 100, from: 0, to: 500 }])
  })

  it('leaves a picture alone when nothing is within reach', () => {
    expect(snap({ x: 0, y: 150, w: 120, h: 30 }, [other], 8)).toEqual({ dx: 0, dy: 0, guides: [] })
  })
})

describe('selectionBarAnchor', () => {
  const left = { x: 0, y: 0, w: 200, h: 150 }
  const right = { x: 240, y: 0, w: 200, h: 150 }
  const under = { x: 0, y: 300, w: 200, h: 150 }

  // A status line is 10 world units under its picture and 26 px tall on screen: 13 units at zoom 2, 52 at zoom 0.5.
  it.each([
    { case: 'statuses on the bottom row, zoomed in', members: [left, right], says: [true, false], zoom: 2, y: 173 },
    { case: 'statuses on the bottom row, zoomed out', members: [left, right], says: [true, true], zoom: 0.5, y: 212 },
    { case: 'a status only on an upper row', members: [left, under], says: [true, false], zoom: 2, y: 450 },
    { case: 'no statuses', members: [left, right], says: [false, false], zoom: 2, y: 150 },
  ])('hangs the bar below every status line that reaches out of the box: $case', ({ members, says, zoom, y }) => {
    const box = { x: 0, y: 0, w: 440, h: Math.max(...members.map((r) => r.y + r.h)) }
    const items = members.map((rect, i) => ({ rect, showsStatus: says[i] ?? false }))
    expect(selectionBarAnchor(box, items, zoom)).toBe(y)
  })
})

describe('barSide', () => {
  // A 260 × 195 picture with a 308 × 170 bar centred on it, 12 away: below it reaches y 207–377, above it -182 to -12.
  const own = { x: 0, y: 0, w: 260, h: 195 }
  const bar = { w: 308, h: 170, gap: 12 }

  it.each([
    ['below when nothing is there', [], 'below'],
    ['below when the picture below is out of its reach', [{ x: 0, y: 400, w: 260, h: 195 }], 'below'],
    ['above when below would cover a picture and above is clear', [{ x: 0, y: 290, w: 260, h: 195 }], 'above'],
    [
      'above when it covers less there than below',
      [
        { x: 0, y: 220, w: 260, h: 195 },
        { x: 0, y: -400, w: 260, h: 300 },
      ],
      'above',
    ],
    [
      'below when above would cover more',
      [
        { x: 0, y: 340, w: 260, h: 195 },
        { x: 0, y: -400, w: 260, h: 380 },
      ],
      'below',
    ],
  ] as const)('hangs %s', (_, others, side) => {
    expect(barSide(own, bar, others)).toBe(side)
  })
})
