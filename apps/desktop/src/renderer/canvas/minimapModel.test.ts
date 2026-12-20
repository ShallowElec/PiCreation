import { describe, expect, it } from 'vitest'
import type { Rect } from './camera'
import {
  arrowAt,
  blockState,
  hit,
  mapModel,
  mapShown,
  mapSize,
  outlierAt,
  scaleOf,
  sightFor,
  viewOnMap,
  type MapFrame,
  type MapPicture,
} from './minimapModel'

const viewport = { w: 1000, h: 500 }
const picture = (id: string, x: number, y: number, over: Partial<MapPicture> = {}): MapPicture => ({
  id,
  rect: { x, y, w: 260, h: 195 },
  state: 'idle',
  liked: false,
  ...over,
})
/** Four pictures side by side around the origin: where the work is. */
const cluster = [picture('a', 0, 0), picture('b', 300, 0), picture('c', 0, 240), picture('d', 300, 240)]
const contains = (outer: Rect, inner: Rect) =>
  inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h

it.each([
  ['a failed run is', { node: 'n', state: 'failed', kind: 'generate', message: '显存不足' }, 'failed'],
  ['a run the app was closed on is not', { node: 'n', state: 'failed', kind: 'generate', message: '已中断', interrupted: true }, 'idle'],
  ['a run held after a restart is not', { node: 'n', state: 'queued', kind: 'generate', paused: true }, 'idle'],
] as const)('%s marked failed on the map', (_, run, state) => {
  expect(blockState(run, false)).toBe(state)
})

describe('mapModel', () => {
  it.each([
    // 260 × 195, a quarter of the window: twice its size is far less than two windows, the least the map covers.
    ['one picture, as two windows', [picture('a', 0, 0)], { w: 2000, h: 1000 }],
    // 560 × 435: still under a window either way.
    ['four pictures, as two windows', cluster, { w: 2000, h: 1000 }],
    // 1260 × 195: twice as wide, so the two take half the map's width.
    ['two pictures 1.26 windows across, at twice their width', [picture('a', 0, 0), picture('b', 1000, 0)], { w: 2520, h: 1260 }],
    // 5060 × 435, past three windows wide: half a window of room on each side, as it always had.
    [
      'two groups 4.5 windows apart, with half a window of room each side',
      [...cluster, ...cluster.map((p) => ({ ...p, id: `${p.id}2`, rect: { ...p.rect, x: p.rect.x + 4500 } }))],
      { w: 6060, h: 3030 },
    ],
  ])('frames %s, in the window’s shape', (_, pictures, size) => {
    const { bounds } = mapModel({ pictures, frames: [], viewport })
    expect(bounds.w).toBeCloseTo(size.w)
    expect(bounds.h).toBeCloseTo(size.h)
    expect(pictures.every((p) => contains(bounds, p.rect))).toBe(true)
  })

  it.each([
    ['one picture', [picture('a', 0, 0)]],
    ['four pictures', cluster],
  ])('leaves room on each side of the window’s area at zoom 1 around %s, much smaller than the window', (_, pictures) => {
    const model = mapModel({ pictures, frames: [], viewport })
    const size = mapSize(viewport)
    const content = {
      x: 0,
      y: 0,
      w: Math.max(...pictures.map((p) => p.rect.x + p.rect.w)),
      h: Math.max(...pictures.map((p) => p.rect.y + p.rect.h)),
    }
    // The camera centred on the content, as after making a picture or fitting the view.
    const camera = { x: viewport.w / 2 - (content.x + content.w / 2), y: viewport.h / 2 - (content.y + content.h / 2), z: 1 }
    const area = viewOnMap(model, size, camera, viewport)
    expect(area.x).toBeGreaterThanOrEqual(size.w / 4 - 1e-6)
    expect(area.y).toBeGreaterThanOrEqual(size.h / 4 - 1e-6)
    expect(area.x + area.w).toBeLessThanOrEqual((3 * size.w) / 4 + 1e-6)
    expect(area.y + area.h).toBeLessThanOrEqual((3 * size.h) / 4 + 1e-6)
  })

  it.each([
    ['one picture far to the right', [picture('e', 100_000, 0)], [{ angle: 0, count: 1, ids: ['e'] }]],
    ['one picture far below', [picture('s', 100, 50_000)], [{ angle: Math.PI / 2, count: 1, ids: ['s'] }]],
    [
      'two pictures far up and to the left, and one far to the right',
      [picture('nw1', -60_000, -30_000), picture('nw2', -61_000, -29_000), picture('e', 80_000, 100)],
      [
        { angle: 0, count: 1, ids: ['e'] },
        { angle: (5 * Math.PI) / 4, count: 2, ids: ['nw1', 'nw2'] },
      ],
    ],
  ])('points at %s with rim arrows, keeping the map on the rest', (_, far, expected) => {
    const pictures = [...cluster, ...far]
    const model = mapModel({ pictures, frames: [], viewport })
    expect(model.blocks.map((b) => b.id)).toEqual(['a', 'b', 'c', 'd'])
    // Far from shrinking everything to dots, the map covers about what a single picture gets.
    expect(model.bounds.w).toBeLessThanOrEqual(4 * viewport.w)
    expect(model.outliers.map(({ angle, count }) => ({ angle, count }))).toEqual(expected.map(({ angle, count }) => ({ angle, count })))
    const size = mapSize(viewport)
    expected.forEach(({ angle, ids }, n) => {
      const rects = pictures.filter((p) => ids.includes(p.id)).map((p) => p.rect)
      expect(rects.every((r) => contains(model.outliers[n]!.target, r))).toBe(true)
      expect(outlierAt(model, size, arrowAt(angle, size))).toBe(model.outliers[n])
    })
  })

  it.each([
    ['2.5 windows to the right', [picture('near', 2500, 0)]],
    ['3.5 windows to the right', [picture('near', 3500, 0)]],
    ['5 windows below', [picture('near', 0, 2500)]],
    [
      'a second group of four, 4.5 windows to the right',
      cluster.map((p) => ({ ...p, id: `${p.id}2`, rect: { ...p.rect, x: p.rect.x + 4500 } })),
    ],
  ])('keeps every picture on the map when what is off lies %s, and still readable', (_, off) => {
    const model = mapModel({ pictures: [...cluster, ...off], frames: [], viewport })
    expect(model.outliers).toEqual([])
    expect(model.blocks).toHaveLength(cluster.length + off.length)
    expect(195 * scaleOf(model, mapSize(viewport))).toBeGreaterThanOrEqual(4)
  })

  it('keeps its version for the same layout, however often it is rebuilt from fresh arrays', () => {
    const frames: MapFrame[] = [{ id: 'f', box: { x: -40, y: -40, w: 700, h: 600 }, name: '分组 1' }]
    const first = mapModel({ pictures: cluster.map((p) => ({ ...p })), frames: frames.map((f) => ({ ...f })), viewport })
    const again = mapModel({ pictures: cluster.map((p) => ({ ...p })), frames: frames.map((f) => ({ ...f })), viewport: { ...viewport } })
    expect(again.version).toBe(first.version)
  })

  it.each<[string, (p: MapPicture[], f: MapFrame[]) => [MapPicture[], MapFrame[]]]>([
    ['a picture moves', (p, f) => [[{ ...p[0]!, rect: { ...p[0]!.rect, x: 10 } }, ...p.slice(1)], f]],
    ['a picture starts running', (p, f) => [[{ ...p[0]!, state: 'running' }, ...p.slice(1)], f]],
    ['a picture is liked', (p, f) => [[{ ...p[0]!, liked: true }, ...p.slice(1)], f]],
    ['a picture is added', (p, f) => [[...p, picture('e', 600, 0)], f]],
    ['a frame is renamed', (p, f) => [p, [{ ...f[0]!, name: '分组 2' }]]],
    ['a frame grows', (p, f) => [p, [{ ...f[0]!, box: { ...f[0]!.box, w: 900 } }]]],
  ])('changes its version when %s', (_, change) => {
    const frames: MapFrame[] = [{ id: 'f', box: { x: -40, y: -40, w: 700, h: 600 }, name: '分组 1' }]
    const before = mapModel({ pictures: cluster, frames, viewport })
    const [pictures, changed] = change(cluster, frames)
    expect(mapModel({ pictures, frames: changed, viewport }).version).not.toBe(before.version)
  })
})

describe('sightFor', () => {
  const own = { x: 0, y: 0, w: 2000, h: 1000 }
  const was = { x: 2500, y: 0, w: 2000, h: 1000 }
  const grown = { x: 0, y: 0, w: 4500, h: 2250 }
  it.each([
    ['nothing while the map of the work holds the window', { x: 500, y: 200, w: 1000, h: 500 }, null],
    ['what it took in before while the map grown by it still holds the window', { x: 3000, y: 200, w: 1000, h: 500 }, was],
    ['the window with half of itself around it once past both', { x: 6000, y: 0, w: 1000, h: 500 }, { x: 5500, y: -250, w: 2000, h: 1000 }],
  ])('takes in %s', (_, seen, taken) => {
    expect(sightFor(seen, own, was, grown)).toEqual(taken)
  })

  it('grows the map to hold what it takes in, in the window’s shape', () => {
    const sight = { x: 6000, y: 3000, w: 2000, h: 1000 }
    const { bounds } = mapModel({ pictures: cluster, frames: [], viewport, sight })
    expect({ holds: contains(bounds, sight) && cluster.every((p) => contains(bounds, p.rect)), shape: bounds.w / bounds.h }).toEqual({
      holds: true,
      shape: viewport.w / viewport.h,
    })
  })
})

describe('hit', () => {
  const model = mapModel({
    pictures: [...cluster, picture('top', 100, 100), { ...picture('tiny', 2000, 0), rect: { x: 2000, y: 0, w: 4, h: 4 } }],
    frames: [{ id: 'f', box: { x: -40, y: -40, w: 1200, h: 900 }, name: '分组 1' }],
    viewport,
  })

  it.each([
    ['a picture', { x: 400, y: 50 }, 0, 'b'],
    ['two overlapping pictures, the one drawn last', { x: 150, y: 150 }, 0, 'top'],
    ['near a tiny picture, within the slop', { x: 2010, y: 2 }, 12, 'tiny'],
    ['empty space', { x: 1500, y: 1500 }, 12, null],
    ['empty space inside a frame', { x: 900, y: 700 }, 12, null],
  ])('finds what is under %s', (_, point, slop, id) => {
    expect(hit(model, point, slop)?.id ?? null).toBe(id)
  })
})

describe('mapShown', () => {
  const big = { pictures: [picture('a', 0, 0), picture('far', 4000, 0)], frames: [] }
  const small = { pictures: cluster, frames: [] }
  const [large, laptop, smallest] = [
    { w: 1600, h: 1000 },
    { w: 1366, h: 700 },
    { w: 1024, h: 640 },
  ]
  it.each([
    ['auto', small, large, false],
    ['auto', big, large, true],
    ['auto', big, laptop, true],
    ['auto', big, smallest, false],
    // A 1280 × 800 laptop: the map would take a corner the cards need.
    ['auto', big, { w: 1280, h: 800 }, false],
    ['shown', small, large, true],
    ['shown', big, smallest, true],
    ['hidden', big, large, false],
  ] as const)('with %s, opens the map for that content in that window: %#', (setting, content, window, shown) => {
    expect(mapShown(setting, content, window)).toBe(shown)
  })
})

describe('mapSize', () => {
  it.each([[{ w: 1920, h: 1080 }], [{ w: 640, h: 480 }], [{ w: 390, h: 844 }]])(
    'takes at most a tenth of a %o window, in its shape',
    (window) => {
      const size = mapSize(window)
      expect(size.w * size.h).toBeLessThanOrEqual(0.1 * window.w * window.h + 1)
      expect(size.w / size.h).toBeCloseTo(window.w / window.h, 1)
    },
  )
})
