import { describe, expect, it } from 'vitest'
import { currentOf, leave, next, openReview, pick, picksOf, prev, toggleGrid, toggleLikedOnly, type Review, type Stacks } from './review'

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
    expect(pick(leave(opened(FOUR)), FOUR)).toBeNull()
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
