import { describe, expect, it } from 'vitest'
import { rolesFor } from '@picreation/kernel/shared/image'
import { toScreen, toWorld } from './camera'
import type { Rect } from './camera'
import {
  bringInto,
  aligned,
  asDrawn,
  besides,
  cardRoom,
  clearOf,
  clearOfPanel,
  clearSpot,
  distributed,
  freeOf,
  inspectorRest,
  intersects,
  pictureFootprint,
  placeAround,
  snap,
  socketAt,
  TOOLBAR_EDGE,
  toolbarSpot,
  writable,
} from './geometry'

describe('clearOf', () => {
  // A 2000 × 1080 window less its edges, with the inspector over its right side, from 1664 to 1984 and 60 to 660.
  const room = { x: 72, y: 60, w: 1904, h: 956 }
  const inspector = { x: 1664, y: 60, w: 320, h: 600 }

  it.each([
    ['not at all when the card is in sight and clear', { x: 400, y: 200, w: 320, h: 400 }, inspector, { x: 0, y: 0 }],
    ['left, just clear of the inspector, when that is the shortest way', { x: 1500, y: 200, w: 320, h: 400 }, inspector, { x: -172, y: 0 }],
    ['down, below the inspector, when that is shorter', { x: 1700, y: 600, w: 200, h: 150 }, inspector, { x: 0, y: 76 }],
    ['up, into the room, when only its bottom is out of sight', { x: 400, y: 900, w: 320, h: 400 }, inspector, { x: 0, y: -284 }],
    [
      'into the room only, when no way clear of the inspector keeps it in',
      { x: 1300, y: 200, w: 700, h: 400 },
      { x: 688, y: 60, w: 1300, h: 900 },
      { x: -24, y: 0 },
    ],
    ['its top-left corner into sight when it is larger than the room', { x: -50, y: -50, w: 2400, h: 1200 }, null, { x: 122, y: 110 }],
  ])('moves a card %s', (_, card, cover, moved) => {
    expect(clearOf(card, room, cover, 16)).toEqual(moved)
  })
})

describe('bringInto', () => {
  // A 1600 × 970 window at 100%, its room right of the tool rail and below the project's pill.
  const room = { x: 64, y: 56, w: 1496, h: 874 }
  const cam = { x: 0, y: 0, z: 1 }

  it.each([
    ['pasted up under the pill comes down until its title is clear of it', { x: 80, y: 10, w: 1400, h: 700 }, { x: 0, y: 46, z: 1 }],
    ['already in the room stays put', { x: 80, y: 60, w: 1400, h: 700 }, null],
    ['past the right edge comes left until all of it shows', { x: 300, y: 100, w: 1400, h: 300 }, { x: -140, y: 0, z: 1 }],
  ])('a box of cards %s', (_, box, expected) => {
    expect(bringInto(box, room, cam)).toEqual(expected)
  })

  it('a box of cards larger than the room is zoomed out until it fits in it', () => {
    const moved = bringInto({ x: 0, y: 0, w: 3000, h: 600 }, room, cam)
    const corner = moved && toScreen(moved, { x: 0, y: 0 })
    const far = moved && toScreen(moved, { x: 3000, y: 600 })
    expect(corner!.x).toBeGreaterThanOrEqual(room.x - 1e-9)
    expect(corner!.y).toBeGreaterThanOrEqual(room.y)
    expect(far!.x).toBeLessThanOrEqual(room.x + room.w + 1e-9)
    expect(far!.y).toBeLessThanOrEqual(room.y + room.h)
  })
})

describe('toolbarSpot', () => {
  // A 1600 × 1000 window less its edges, and a toolbar 200 × 36 kept 12 px off what is selected.
  const room = { x: 64, y: 56, w: 1520, h: 888 }
  const size = { w: 200, h: 36 }
  const card = { x: 500, y: 400, w: 320, h: 300 }

  it.each<[string, Rect, Rect[], { x: number; y: number }]>([
    ['centred above the selection when there is room', card, [], { x: 560, y: 352 }],
    ['below the selection when above would cover the card there', card, [{ x: 500, y: 60, w: 320, h: 320 }], { x: 560, y: 712 }],
    // A picture above, at rest 200–320, whose control row would reach under the toolbar when hovered.
    [
      'below the selection when above would cover the control row of the picture there',
      card,
      [asDrawn({ x: 500, y: 200, w: 320, h: 120 }, null, true)],
      { x: 560, y: 712 },
    ],
    // A text above, at rest 200–320, that draws down to 380 now, as measured.
    [
      'below the selection when above would cover what the card there draws now',
      card,
      [asDrawn({ x: 500, y: 200, w: 320, h: 120 }, 180, false)],
      { x: 560, y: 712 },
    ],
    // A frame's name, 23 px high, from 330 to 353, which the toolbar centred above would cover.
    ['above the name of a frame there, still over the selection', card, [{ x: 480, y: 330, w: 150, h: 23 }], { x: 560, y: 282 }],
    ['above the column head of the selected parameter grid there', card, [{ x: 560, y: 340, w: 100, h: 16 }], { x: 560, y: 292 }],
    ['below the selection when above would leave the window', { ...card, y: 60 }, [], { x: 560, y: 372 }],
    ['inside the window when the selection runs off its side', { ...card, x: 1500 }, [], { x: 1384, y: 352 }],
    ['at the window’s top, over the selection, when below does not fit either', { x: 500, y: 40, w: 320, h: 900 }, [], { x: 560, y: 56 }],
    // The selection runs past the window's foot: pushed into it from below, the toolbar would lie on its control row.
    [
      'above the selection, over the card there, when the selection runs out of the window at the foot',
      { ...card, y: 120, h: 900 },
      [{ x: 500, y: 0, w: 320, h: 110 }],
      { x: 560, y: 72 },
    ],
    // A cell at the top of a grid under the top bar: its frame's name, 96–121, left of its middle, and another cell under it.
    [
      'above the selection slid right, past the name of a frame there, when above the name leaves the window',
      { x: 400, y: 140, w: 420, h: 300 },
      [
        { x: 380, y: 96, w: 180, h: 25 },
        { x: 400, y: 470, w: 420, h: 300 },
      ],
      { x: 572, y: 92 },
    ],
  ])('puts the toolbar %s', (_, box, others, at) => {
    expect(toolbarSpot(box, size, room, others, 12)).toEqual(at)
  })

  it.each([
    ['past the window’s right side', { ...card, x: 1700 }],
    ['under the tool rail', { ...card, x: 0, w: 60 }],
  ])('puts no toolbar for a selection wholly %s, which it would stand at the edge for', (_, box) => {
    expect(toolbarSpot(box, size, room, [], 12)).toBeNull()
  })

  it('puts the toolbar below a selection 70 px above the window’s foot when above covers a card', () => {
    // 70 px free below the selection in a 1600 × 1000 window, the inspector away.
    const free = clearOfPanel({ w: 1600, h: 1000 }, TOOLBAR_EDGE, null)
    const box = { x: 500, y: 400, w: 320, h: 530 }
    expect(toolbarSpot(box, size, free, [{ x: 500, y: 200, w: 320, h: 180 }], 12)).toEqual({ x: 560, y: 942 })
  })
})

describe('clearOfPanel', () => {
  const edge = { left: 64, top: 56, right: 8, bottom: 56, gap: 8 }
  /** The inspector where canvas2d.css rests it in a window `w` wide and 700 high: a sheet below 900 px, else at the right. */
  const panelIn = (w: number): Rect => (w < 900 ? { x: 0, y: 385, w, h: 315 } : { x: w - 336, y: 60, w: 320, h: 500 })

  it.each([600, 800, 1000])('leaves a window %i px wide room for the toolbar clear of the inspector', (w) => {
    const panel = panelIn(w)
    const room = clearOfPanel({ w, h: 700 }, edge, panel)
    expect(room.w).toBeGreaterThan(0)
    expect(room.h).toBeGreaterThan(0)
    expect(intersects(room, panel)).toBe(false)
  })
})

describe('freeOf', () => {
  it('leaves the room clear of the zoom pill, the minimap and the Agent’s line along the bottom of a 1600 × 1000 window', () => {
    const room = clearOfPanel({ w: 1600, h: 1000 }, TOOLBAR_EDGE, null)
    const floating = [
      { x: 1450, y: 944, w: 134, h: 40 },
      { x: 1384, y: 790, w: 200, h: 140 },
      { x: 512, y: 940, w: 576, h: 44 },
    ]
    const free = freeOf(room, floating)
    expect(floating.filter((f) => intersects(free, f))).toEqual([])
    expect(free.w * free.h).toBeGreaterThan(0.7 * room.w * room.h)
  })
})

describe('cardRoom', () => {
  const edge = { left: 72, top: 60, right: 24 }

  it.each([
    ['a portrait phone: above its sheet', { w: 390, h: 844 }, 500, { x: 72, y: 60, w: 294, h: 440 }],
    ['a landscape phone: no less than the least, even inside the sheet', { w: 844, h: 390 }, 100, { x: 72, y: 60, w: 748, h: 96 }],
    ['a window shorter than the least: not past its bottom', { w: 844, h: 120 }, 100, { x: 72, y: 60, w: 748, h: 60 }],
    ['no sheet: above the floor the minimap leaves', { w: 1000, h: 800 }, null, { x: 72, y: 60, w: 904, h: 676 }],
  ])('ends %s', (_, view, sheetTop, room) => {
    expect(cardRoom(view, edge, 64, sheetTop)).toEqual(room)
  })
})

describe('writable', () => {
  // The room clearOf is given in a 2000 × 1080 window.
  const room = { x: 72, y: 60, w: 1904, h: 956 }

  it.each([
    ['to 100 % about its middle from 25 %', { x: 900, y: 400, w: 80, h: 110 }, { x: 0, y: 0, z: 0.25 }, { x: -2820, y: -1365, z: 1 }],
    [
      'nowhere when it is already nearer and whole in sight',
      { x: 400, y: 100, w: 640, h: 880 },
      { x: 10, y: 20, z: 2 },
      { x: 10, y: 20, z: 2 },
    ],
    ['out until all of it fits, and into the room', { x: 100, y: 100, w: 1280, h: 1912 }, { x: 0, y: 0, z: 4 }, { x: 370, y: 10, z: 2 }],
  ])('brings a new picture’s card %s', (_, card, cam, to) => {
    expect(writable(card, cam, room, null, 16)).toEqual(to)
  })

  it.each([
    ['beside it', { w: 1600, h: 1000 }, { x: 1150, y: 300, w: 320, h: 420 }],
    ['above its sheet', { w: 860, h: 640 }, { x: 300, y: 300, w: 320, h: 300 }],
  ])('brings a new picture’s card clear of where the inspector will rest, %s, so selecting it once made moves nothing', (_, view, card) => {
    const inspector = inspectorRest(view)
    const sheetTop = inspector.x === 0 ? inspector.y - 16 : null
    const room = cardRoom(view, { left: 72, top: 60, right: 24 }, 64, sheetTop)
    const to = writable(card, { x: 0, y: 0, z: 1 }, room, inspector, 16)
    const made = { x: card.x * to.z + to.x, y: card.y * to.z + to.y, w: card.w * to.z, h: card.h * to.z }
    const moved = clearOf(made, room, inspector, 16)
    expect(Math.hypot(moved.x, moved.y)).toBeLessThan(1)
  })

  it('keeps a zoom under the least when the card is whole in sight, and only the least raises it', () => {
    const card = { x: 400, y: 300, w: 400, h: 400 }
    const cam = { x: 5, y: 7, z: 0.5 }
    expect(writable(card, cam, room, null, 16, 0)).toEqual(cam)
    expect(writable(card, cam, room, null, 16).z).toBe(1)
  })

  it('shrinks a card too big for the room below the least, only as far as it needs', () => {
    const to = writable({ x: 100, y: 100, w: 2000, h: 400 }, { x: 0, y: 0, z: 0.5 }, room, null, 16, 0)
    expect(to.z).toBeCloseTo((0.5 * 1904) / 2000)
  })

  it('brings a new picture’s card wider than a phone’s room whole into it, its run button with it', () => {
    // 390 × 844 less the rail on the left and the edges; the card is 320 wide at 100 %, wider than the room's 294.
    const narrow = { x: 72, y: 60, w: 294, h: 720 }
    const cam = { x: 0, y: 0, z: 0.25 }
    const card = { x: 300, y: 300, w: 80, h: 110 }
    const to = writable(card, cam, narrow, null, 16)
    const [a, b] = [card, { x: card.x + card.w, y: card.y + card.h }].map((p) => toScreen(to, toWorld(cam, p)))
    expect(to.z).toBeCloseTo(294 / 320)
    expect(a?.x).toBeGreaterThanOrEqual(narrow.x - 1e-9)
    expect(b?.x).toBeLessThanOrEqual(narrow.x + narrow.w + 1e-9)
    expect(a?.y).toBeGreaterThanOrEqual(narrow.y)
    expect(b?.y).toBeLessThanOrEqual(narrow.y + narrow.h)
  })
})

describe('besides', () => {
  const source = { x: 0, y: 0, w: 200, h: 150 }
  const size = { w: 200, h: 150 }

  it('puts a variant to the right of its source when there is room', () => {
    expect(besides(source, size, [source])).toEqual({ x: 292, y: 0 })
  })

  it('goes below when the right is taken', () => {
    // Below the source's control row, which hovering or selecting it shows.
    expect(besides(source, size, [source, { x: 240, y: 0, w: 200, h: 150 }])).toEqual({ x: 0, y: 338 })
  })

  it('keeps going right when every place around is taken', () => {
    const taken = [source, { x: 240, y: 0, w: 200, h: 150 }, { x: -500, y: -500, w: 960, h: 520 }, { x: -500, y: 200, w: 940, h: 400 }]
    expect(besides(source, size, taken)).toEqual({ x: 584, y: 0 })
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
      { x: -392, y: -50 },
      { x: -100, y: -100 },
      { x: 192, y: -50 },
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
    // Eleven gaps up or down keep the cards' title, description and control row a gap clear of it; sideways would take more.
    expect(Math.abs(Math.min(...placed.map((p) => p.y)) - -100)).toBe(440)
    expect(placed[0]?.x).toBe(-392)
  })

  it.each([
    ['above', { x: -160, y: 200, w: 320, h: 240 }],
    ['below', { x: -160, y: -500, w: 320, h: 240 }],
  ])('keeps a new card and its control row clear of the card and control row of a neighbour %s', (_, neighbour) => {
    const size = { w: 320, h: 240 }
    const [at] = placeAround([size], { x: 0, y: 0 }, [neighbour])
    expect(intersects(pictureFootprint({ ...at!, ...size }), pictureFootprint(neighbour))).toBe(false)
  })

  it('takes a place inside the view over a nearer one outside it', () => {
    const taken = { x: -150, y: -150, w: 300, h: 300 }
    const view = { x: -400, y: -1000, w: 800, h: 1200 }
    const placed = placeAround(sizes, { x: 0, y: 0 }, [taken], view)
    expect(Math.max(...placed.map((p, i) => p.y + sizes[i]!.h))).toBeLessThan(-150)
  })
})

describe('clearSpot', () => {
  // A new card 320 by 240 asked for with its middle at the origin.
  const size = { w: 320, h: 240 }
  it.each<[string, Rect[], { x: number; y: number }]>([
    ['where it was asked for on an empty canvas', [], { x: 0, y: 0 }],
    ['where it was asked for when its ports keep a gap from another card', [{ x: 252, y: -120, w: 320, h: 240 }], { x: 0, y: 0 }],
    ['clear of the card it would cover, the shortest way out: up', [{ x: -160, y: -120, w: 320, h: 240 }], { x: 0, y: -440 }],
    ['right of the picture its wire came from, which it would overlap', [{ x: -400, y: -120, w: 320, h: 240 }], { x: 200, y: 0 }],
    ['down from a card a gap above, whose control row its title would cover', [{ x: -160, y: -400, w: 320, h: 240 }], { x: 0, y: 160 }],
  ])('goes %s', (_, others, middle) => {
    expect(clearSpot({ x: 0, y: 0 }, size, others)).toEqual(middle)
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
