import { expect, it } from 'vitest'
import type { Rect } from '../camera'
import { dock } from './usePromptEditing'

const box = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h })
const ROOM = box(64, 56, 1200, 730)
const TALK = box(840, 46, 436, 680)
const OPEN = { w: 320, need: 260, full: 260, keep: 220, least: 160 }
type Around = Partial<Parameters<typeof dock>[1]>
/** Where the open part of a card whose picture is 320 by 240 with its corner at `x`, `y` stands. */
const at = (x: number, y: number, around: Around = {}, present?: Parameters<typeof dock>[3], size = OPEN) =>
  dock(ROOM, { media: box(x, y, 320, 240), blocks: [], soft: [], others: [], ...around }, size, present)

it.each<[string, number, number, Around, { side: string; x?: number; y?: number; whole?: boolean }]>([
  ['under its picture where that has room', 500, 100, {}, { side: 'under', x: 500, y: 346 }],
  [
    'beside it where the room under it is another card’s',
    500,
    100,
    { others: [box(500, 380, 320, 280)] },
    { side: 'right', x: 836, y: 100 },
  ],
  [
    'on the left where the cards on the right are in its way too',
    500,
    100,
    { others: [box(500, 380, 320, 280), box(860, 100, 320, 280)] },
    { side: 'left', x: 164, y: 100 },
  ],
  [
    'under it all the same where it covers least of the cards all round',
    500,
    100,
    { others: [box(500, 560, 320, 280), box(860, 100, 320, 280), box(140, 100, 320, 280)] },
    { side: 'under' },
  ],
  ['beside a picture low in the window, up where it shows whole', 500, 600, {}, { side: 'right', y: 526 }],
  ['clear of what stands at the window’s foot', 500, 500, { blocks: [box(820, 700, 400, 80)] }, { side: 'right', y: 440 }],
  ['clear of a notice, where another side has room', 500, 100, { soft: [box(480, 400, 300, 300)] }, { side: 'right' }],
  ['over a notice, where nothing else has room', 500, 100, { soft: [box(0, 0, 1400, 900)] }, { side: 'under' }],
  [
    'at the free window edge when every side will be covered by the conversation',
    100,
    100,
    { talk: { ...TALK, x: 64, h: 100, maxHeight: TALK.h } },
    { side: 'over', x: 944 },
  ],
  [
    'over its picture, last',
    500,
    100,
    { blocks: [box(64, 400, 1200, 400), box(830, 56, 400, 400), box(64, 56, 420, 400)] },
    { side: 'over' },
  ],
  ['in its empty picture’s place, as what is written there', 500, 100, { inPlace: true }, { side: 'place', x: 500, y: 100 }],
])('a card’s open part goes %s', (_, x, y, around, expected) => {
  expect(at(x, y, around)).toMatchObject({ whole: true, ...expected })
})

it.each<[string, number, number, Around, { side: 'left' | 'right'; x: number; y: number }, { side: string; x: number; y: number }]>([
  [
    'stays just there while that holds it, though others are better',
    500,
    100,
    {},
    { side: 'left', x: 164, y: 160 },
    { side: 'left', x: 164, y: 160 },
  ],
  [
    'goes level with its picture again at its side, once its place no longer holds it',
    500,
    500,
    {},
    { side: 'left', x: 164, y: 580 },
    { side: 'left', x: 164, y: 500 },
  ],
  ['takes another side once its own has no room', 100, 100, {}, { side: 'left', x: -236, y: 100 }, { side: 'under', x: 100, y: 346 }],
])('an open part that has a place %s', (_, x, y, around, present, expected) => {
  expect(at(x, y, around, present)).toMatchObject(expected)
})

it.each([
  [0, 'under'],
  [1, 'right'],
] as const)('a short prompt has room to grow without moving when the toolbar takes %i extra pixels', (extra, side) => {
  // Below the toolbar there is room for seven lines exactly, or just short of it.
  const bar = { blocks: [box(560, 486, 200, 40 + extra)] }
  const start = at(500, 240, bar, undefined, { ...OPEN, full: OPEN.keep })
  expect(start.side).toBe(side)
  expect(at(500, 240, bar, { ...start, keyed: true })).toMatchObject({ ...start, whole: true })
})

it('the open part grows with its words where it is, then scrolls there, and goes elsewhere only once they are not being written', () => {
  // 190 high under the picture to the window's foot: room for three lines, and the words come to seven.
  const present = { side: 'under', x: 500, y: 596 } as const
  const placed = (keyed: boolean) => at(500, 350, {}, { ...present, keyed })
  expect(placed(true)).toMatchObject({ ...present, h: 190 })
  expect(placed(false).side).toBe('right')
})

it.each<[string, Around, { side: 'under' | 'right'; x: number; y: number }, object]>([
  ['comes over it, moves clear of it', { soft: [TALK] }, { side: 'right', x: 836, y: 100 }, { side: 'under', x: 500, y: 346 }],
  [
    'comes up to it from below, shows what is left there',
    { soft: [box(0, 560, 800, 300)] },
    { side: 'under', x: 500, y: 346 },
    { side: 'under', x: 500, y: 346, h: 214 },
  ],
  ['is beside it, stays', { soft: [TALK] }, { side: 'under', x: 500, y: 346 }, { side: 'under', x: 500, y: 346, h: 440 }],
  ['is a toast over it, stays', { passing: [TALK] }, { side: 'right', x: 836, y: 100 }, { side: 'right', x: 836, y: 100 }],
  [
    'leaves no side free, shows less of its words',
    { soft: [TALK, box(0, 300, 1400, 600)] },
    { side: 'under', x: 500, y: 346 },
    { side: 'left', y: 56, h: 244 },
  ],
  [
    'leaves only a short place under a toast, takes it rather than hide behind the conversation',
    { talk: { ...TALK, maxHeight: TALK.h }, soft: [box(0, 300, 1400, 600)], passing: [box(300, 150, 300, 60)] },
    { side: 'right', x: 836, y: 100 },
    { side: 'left', y: 56, h: 244 },
  ],
])('an open part being written, where what 小派 says %s', (_, around, present, expected) => {
  expect(at(500, 100, around, { ...present, keyed: true })).toMatchObject(expected)
})

it('a growing conversation moves the focused prompt only once, on the first line that covers it', () => {
  let present = at(650, 100)
  const moves: number[] = []
  // The prompt starts at 346. At 300 the conversation touches it but does not cover it yet.
  for (let h = 260; h <= TALK.h; h += 10) {
    const next = at(650, 100, { talk: { ...TALK, h, maxHeight: TALK.h } }, { ...present, keyed: true })
    if (next.x !== present.x || next.y !== present.y) moves.push(h)
    present = next
  }
  expect(moves).toEqual([310])
  expect(present.x + present.w).toBeLessThanOrEqual(TALK.x)
})

it.each([
  ['below the tallest the conversation can grow', 240, 240],
  ['below it as it stands when nowhere stays clear', TALK.h, 100],
] as const)('a prompt being written finds room %s', (_, maxHeight, clear) => {
  const talk = { ...box(0, 46, 1400, 100), maxHeight }
  const moved = at(500, 100, { talk }, { side: 'right', x: 836, y: 100, keyed: true })
  expect(moved.y).toBeGreaterThanOrEqual(talk.y + clear)
  expect(moved.y + OPEN.need).toBeLessThanOrEqual(ROOM.y + ROOM.h)
})

it('an open part being written moves from where the toolbar comes to leave it no room for a line', () => {
  const bar = { blocks: [box(560, 348, 200, 44)] }
  expect(at(500, 100, bar, { side: 'under', x: 500, y: 346, keyed: true })).toMatchObject({ side: 'under', y: 392 })
})

it('an open part keeps a place with room for a few of its words, where a new one would be found for more', () => {
  const present = { side: 'under', x: 500, y: 546 } as const
  expect(at(500, 300, {}, present)).toMatchObject({ ...present, h: 240 })
  expect(at(500, 300).side).toBe('right')
})

it('the open part of a card with more words than the room under it shows them all at a side instead', () => {
  expect([at(500, 230).side, at(500, 230, {}, undefined, { ...OPEN, full: 400 }).side]).toEqual(['under', 'right'])
})
