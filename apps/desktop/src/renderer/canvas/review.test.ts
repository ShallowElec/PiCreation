import { describe, expect, it } from 'vitest'
import {
  currentOf,
  leave,
  next,
  openReview,
  pick,
  picksOf,
  prev,
  show,
  stepStrip,
  stripTravel,
  toggleGrid,
  toggleLikedOnly,
  type Review,
  type ReviewItem,
  type Stacks,
  type Strip,
} from './review'

/** Pictures by id, each its results' liked marks and its current result. */
const stacksOf =
  (pictures: Record<string, { liked: boolean[]; current?: number }>): Stacks =>
  (id) => {
    const p = pictures[id]
    return p && { results: p.liked.map((liked) => ({ liked })), current: p.current ?? 0 }
  }

const FOUR = stacksOf({ a: { liked: [false, false, false, false] } })
const opened = (stacks: Stacks, ids = ['a']): Review => {
  const r = openReview(ids, stacks)
  if (!r) throw new Error('review did not open')
  return r
}
const shownAt = (r: Review, stacks: Stacks) => currentOf(r, stacks)?.result

describe('openReview', () => {
  it.each([
    ['one picture with one result', stacksOf({ a: { liked: [false] } }), ['a']],
    ['a picture with none', stacksOf({ a: { liked: [] } }), ['a']],
    ['a picture that is gone', stacksOf({}), ['a']],
  ])('opens nothing for fewer than two results: %s', (_, stacks, ids) => {
    expect(openReview(ids, stacks)).toBeNull()
  })

  it('opens at the first picture’s current result, with the next pictures’ results after its own', () => {
    const stacks = stacksOf({ a: { liked: [false, false], current: 1 }, b: { liked: [false] } })
    const r = opened(stacks, ['a', 'b'])
    expect(r.items).toEqual([
      { node: 'a', result: 0 },
      { node: 'a', result: 1 },
      { node: 'b', result: 0 },
    ])
    expect(shownAt(r, stacks)).toBe(1)
  })
})

describe('stepping', () => {
  it.each([
    ['→ from the last wraps to the first', 3, next, 0],
    ['← from the first wraps to the last', 0, prev, 3],
    ['→ moves one on', 1, next, 2],
  ])('%s', (_, from, move, to) => {
    expect(shownAt(move({ ...opened(FOUR), index: from }, FOUR), FOUR)).toBe(to)
  })

  it('does not move while flying back', () => {
    expect(shownAt(next(leave(opened(FOUR)), FOUR), FOUR)).toBe(0)
  })

  it.each([
    ['→ from the last', 3, next, 1],
    ['← from the first', 0, prev, -1],
    ['→ in the middle', 1, next, 1],
    ['← in the middle', 2, prev, -1],
  ] as const)('a step %s goes the way its key points, from the result shown', (_, from, move, toward) => {
    expect(move({ ...opened(FOUR), index: from }, FOUR).stepped).toEqual({ from: { node: 'a', result: from }, toward })
  })

  it.each([
    ['the grid', (r: Review) => toggleGrid(r)],
    ['liked only', (r: Review) => toggleLikedOnly(r, FOUR)],
    ['a result chosen', (r: Review) => show(r, FOUR, { node: 'a', result: 3 })],
  ])('%s keeps the last step, so only a step slides the strip', (_, change) => {
    const stepped = next(opened(FOUR), FOUR)
    expect(change(stepped).stepped).toBe(stepped.stepped)
  })

  it('a step in the grid moves only the highlight, so closing the grid slides no strip for it', () => {
    const grid = toggleGrid(next(opened(FOUR), FOUR))
    const stepped = next(grid, FOUR)
    expect(shownAt(stepped, FOUR)).toBe(2)
    expect(toggleGrid(stepped).stepped).toBe(grid.stepped)
  })
})

describe('stepStrip', () => {
  const WIDTH = 1000
  // Results laid out alike in the window's middle, but for a narrow second one.
  const laid = (i: ReviewItem) => (i.result === 1 ? { x: 450, w: 100 } : { x: 300, w: 400 })
  const drawn = (strip: Strip, slid: number) =>
    new Map([strip.shown, ...strip.trail].map((e) => [e.key, { x: laid(e.item).x + e.offset + slid, w: laid(e.item).w }]))
  const past = ({ x, w }: { x: number; w: number }) => x + w <= 0 || x >= WIDTH

  it.each([
    ['→ → through four', 4, [1, 1]],
    ['→ ← back through four', 4, [1, -1]],
    ['← ← through four', 4, [-1, -1]],
    ['→ → round two', 2, [1, 1]],
    ['→ → → round two', 2, [1, 1, 1]],
  ] as const)(
    '%s, each step taken halfway through the last, moves nothing that shows, and leaves only the result shown in the window',
    (_, count, steps) => {
      let strip: Strip = { shown: { key: 'a:0', item: { node: 'a', result: 0 }, offset: 0 }, trail: [] }
      let slid = 0
      for (const toward of steps) {
        const to = { node: 'a', result: (strip.shown.item.result + toward + count) % count }
        const before = drawn(strip, slid)
        const next = stepStrip(strip, to, toward, laid, WIDTH)
        const after = drawn(next, slid - next.shift)
        for (const [key, at] of before) expect(after.get(key)).toEqual(at)
        const coming = after.get(next.shown.key)!
        expect(Math.sign(coming.x - laid(to).x)).toBe(toward)
        // It comes from where it shows already, else from past the edge the key points to.
        expect(before.has(next.shown.key) || (toward > 0 ? coming.x >= WIDTH : coming.x + coming.w <= 0)).toBe(true)
        const settled = drawn(next, 0)
        expect(next.trail.every((e) => past(settled.get(e.key)!))).toBe(true)
        strip = next
        slid = (slid - next.shift) / 2
      }
    },
  )
})

describe('stripTravel', () => {
  const WIDTH = 1000
  it.each([
    ['→ between pictures alike', 1, { x: 300, w: 400 }, { x: 300, w: 400 }],
    ['← between pictures alike', -1, { x: 300, w: 400 }, { x: 300, w: 400 }],
    ['→ from a wide picture to a narrow one', 1, { x: 100, w: 800 }, { x: 450, w: 100 }],
    ['← from a narrow picture to a wide one', -1, { x: 450, w: 100 }, { x: 100, w: 800 }],
  ] as const)('%s: the next comes in from past the edge the key points to as the one shown goes past the other', (_, toward, from, to) => {
    const travel = stripTravel(toward, from, to, WIDTH)
    // How far past the window's edges the result stepped to starts and the one left ends; both at least on the edge.
    const past = toward > 0 ? [to.x + travel - WIDTH, -(from.x + from.w - travel)] : [-(to.x + to.w - travel), from.x + travel - WIDTH]
    expect(Math.min(...past)).toBeGreaterThanOrEqual(0)
    expect(past).toContain(0)
  })
})

describe('toggleLikedOnly', () => {
  const LIKED = stacksOf({ a: { liked: [true, false, true, false] } })

  it.each([
    ['keeps a liked result shown', 2, 2],
    ['gives way to the next liked result after an unliked one', 1, 2],
    ['gives way to the last liked result when none comes after', 3, 2],
  ])('%s', (_, from, shown) => {
    expect(shownAt(toggleLikedOnly({ ...opened(LIKED), index: from }, LIKED), LIKED)).toBe(shown)
  })

  it('shows every result again, keeping the one shown', () => {
    const only = toggleLikedOnly({ ...opened(LIKED), index: 2 }, LIKED)
    expect(shownAt(toggleLikedOnly(only, LIKED), LIKED)).toBe(2)
  })

  it('shows the last liked result once the one shown is unliked and drops out', () => {
    const only = toggleLikedOnly({ ...opened(LIKED), index: 2 }, LIKED)
    const unliked = stacksOf({ a: { liked: [true, false, false, false] } })
    expect(shownAt(only, unliked)).toBe(0)
  })
})

describe('pick', () => {
  it('gives the shown result and flies back', () => {
    const picked = pick(next(next(opened(FOUR), FOUR), FOUR), FOUR)
    expect(picked?.item).toEqual({ node: 'a', result: 2 })
    expect(picked?.review.leaving).toBe(true)
  })

  it('picks nothing once flying back', () => {
    expect(pick(leave(next(opened(FOUR), FOUR)), FOUR)).toBeNull()
  })

  it('picks nothing on the result its picture already shows', () => {
    expect(pick(opened(FOUR), FOUR)).toBeNull()
  })
})

describe('picksOf', () => {
  const stacks = stacksOf({ a: { liked: [false, true, false], current: 1 } })

  it.each([
    ['the result shown, as made when it is not current', (r: Review) => ({ ...r, index: 2 }), [{ node: 'a', result: 2 }]],
    ['the current result as the picture shows it', (r: Review) => r, [{ node: 'a' }]],
    ['every result in the grid', toggleGrid, [{ node: 'a', result: 0 }, { node: 'a' }, { node: 'a', result: 2 }]],
    ['only the liked ones in the grid of liked only', (r: Review) => toggleGrid(toggleLikedOnly(r, stacks)), [{ node: 'a' }]],
  ])('exports %s', (_, change, picks) => {
    expect(picksOf(change(opened(stacks)), stacks)).toEqual(picks)
  })
})
