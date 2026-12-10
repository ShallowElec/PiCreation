/**
 * Reviewing a stack: a picture node is the stack of its recipe's results, and review shows them one at a time, large,
 * or all at once in a grid, to step through, like and pick the one the picture shows. Several pictures, such as one
 * recipe made with several models, are reviewed as one stack, in canvas order. This is the state and its changes;
 * ReviewView draws it and the canvas's keys drive it.
 */
import type { PicturePick } from '@picreation/kernel/shared/delivery'
import type { Rect } from './camera'

/** Result `result` of picture `node`. */
export interface ReviewItem {
  node: string
  result: number
}

export interface Review {
  ids: readonly string[]
  /** Every result of `ids`, as review opened. */
  items: readonly ReviewItem[]
  /** The shown result's place among those shown (`shownOf`). */
  index: number
  grid: boolean
  likedOnly: boolean
  /** Flying back to the canvas: nothing changes any more. */
  leaving: boolean
  /** The last step through the results, which the view slides the strip for once: a new step is a new object. */
  stepped: Step | null
}

/** A step from the result shown to the next or the previous one, `toward` the way its key points. */
export interface Step {
  from: ReviewItem
  toward: 1 | -1
}

/** A picture's results and the one it shows, as the document has them now; nothing when it is gone. */
export type Stacks = (id: string) => { results: readonly { liked?: boolean | undefined }[]; current: number } | null | undefined

const same = (a: ReviewItem, b: ReviewItem) => a.node === b.node && a.result === b.result
const liked = (stacks: Stacks, i: ReviewItem) => !!stacks(i.node)?.results[i.result]?.liked

/** Review of every result of `ids`, at the first picture's current one; nothing when there are fewer than two. */
export function openReview(ids: readonly string[], stacks: Stacks): Review | null {
  const items = ids.flatMap((node) => (stacks(node)?.results ?? []).map((_, result) => ({ node, result })))
  const [first] = items
  if (!first || items.length < 2) return null
  const index = items.findIndex((i) => i.node === first.node && i.result === stacks(first.node)?.current)
  return { ids, items, index: Math.max(0, index), grid: false, likedOnly: false, leaving: false, stepped: null }
}

/**
 * The results shown: those still in the document (an undo elsewhere may have taken some), and of those only the liked
 * ones while `likedOnly`.
 */
export const shownOf = (r: Review, stacks: Stacks): ReviewItem[] =>
  r.items.filter((i) => stacks(i.node)?.results[i.result] && (!r.likedOnly || liked(stacks, i)))

/** The result shown large: at `index`, or the last when fewer are shown now, as after unliking one of liked only. */
export function currentOf(r: Review, stacks: Stacks): ReviewItem | undefined {
  const shown = shownOf(r, stacks)
  return shown[Math.min(r.index, shown.length - 1)]
}

/** The next result shown, the first after the last. */
export const next = (r: Review, stacks: Stacks): Review => step(r, stacks, 1)

/** The previous result shown, the last before the first. */
export const prev = (r: Review, stacks: Stacks): Review => step(r, stacks, -1)

// The step keeps the key's way also where the index wraps round, so the strip moves the way the key points. In the grid
// a step only moves the highlight: no strip slides for it, then or once the grid closes.
function step(r: Review, stacks: Stacks, by: 1 | -1): Review {
  const from = currentOf(r, stacks)
  const count = shownOf(r, stacks).length
  if (r.leaving || !from) return r
  const index = (Math.min(r.index, count - 1) + by + count) % count
  return { ...r, index, stepped: r.grid ? r.stepped : { from, toward: by } }
}

/**
 * How far the strip of results travels on a step from the result laid out at `from` to the one at `to`, in a window
 * `width` wide: the result stepped to starts just past the window's edge on the side the key points to and the one
 * left goes just past the other, so neither shows up or vanishes inside the window.
 */
export function stripTravel(toward: 1 | -1, from: Pick<Rect, 'x' | 'w'>, to: Pick<Rect, 'x' | 'w'>, width: number): number {
  return toward > 0 ? Math.max(width - to.x, from.x + from.w) : Math.max(to.x + to.w, width - from.x)
}

/** A result drawn on the strip, as element `key`: `offset` along the strip from where it lies when it is the one shown. */
export interface OnStrip {
  key: string
  item: ReviewItem
  offset: number
}

/** The strip a step slides: the result shown, at its own place, and those it left behind that may still show. */
export interface Strip {
  shown: OnStrip
  trail: OnStrip[]
}

/** The element key of a result as it is first drawn. */
export const keyOf = (i: ReviewItem) => `${i.node}:${i.result}`

/**
 * The strip after a step `toward` one way to `to`, from results laid out at `laid` in a window `width` wide, and how far
 * the strip moved under them (`shift`), which the view makes up for at once and then slides away. The result stepped to
 * comes from where it already lies ahead on the strip, as on a step back while the strip still slides; else from just
 * past the window's edge the key points to, also when an earlier copy of it, round the end of the results, is still
 * going out the other way. Everything already on the strip keeps its place on it, so nothing that shows vanishes.
 */
export function stepStrip(
  strip: Strip,
  to: ReviewItem,
  toward: 1 | -1,
  laid: (item: ReviewItem) => Pick<Rect, 'x' | 'w'>,
  width: number,
): Strip & { shift: number } {
  const all = [strip.shown, ...strip.trail]
  const ahead = all.find((e) => same(e.item, to) && e.offset * toward > 0)
  const shift = ahead ? -ahead.offset : -toward * stripTravel(toward, laid(strip.shown.item), laid(to), width)
  const taken = new Set(all.map((e) => e.key))
  let key = keyOf(to)
  for (let copy = 1; taken.has(key); copy++) key = `${keyOf(to)}#${copy}`
  return {
    shown: ahead ? { ...ahead, offset: 0 } : { key, item: to, offset: 0 },
    trail: all.filter((e) => e !== ahead).map((e) => ({ ...e, offset: e.offset + shift })),
    shift,
  }
}

export const toggleGrid = (r: Review): Review => (r.leaving ? r : { ...r, grid: !r.grid })

/**
 * Shows only the liked results, or all again. The result shown stays when it is among them; an unliked one gives way
 * to the next liked one after it, else the last.
 */
export function toggleLikedOnly(r: Review, stacks: Stacks): Review {
  if (r.leaving) return r
  const was = currentOf(r, stacks)
  const toggled = { ...r, likedOnly: !r.likedOnly }
  const shown = shownOf(toggled, stacks)
  if (!was) return { ...toggled, index: 0 }
  const from = r.items.findIndex((i) => same(i, was))
  const at = shown.findIndex((i) => r.items.findIndex((j) => same(i, j)) >= from)
  return { ...toggled, index: at < 0 ? Math.max(0, shown.length - 1) : at }
}

/** Shows `item` large, out of the grid. */
export function show(r: Review, stacks: Stacks, item: ReviewItem): Review {
  const at = shownOf(r, stacks).findIndex((i) => same(i, item))
  return r.leaving || at < 0 ? r : { ...r, index: at, grid: false }
}

/** What liking the shown result does: that result and its new mark. */
export function like(r: Review, stacks: Stacks): { item: ReviewItem; liked: boolean } | null {
  const item = currentOf(r, stacks)
  return r.leaving || !item ? null : { item, liked: !liked(stacks, item) }
}

/** The shown result when picking it would change something: not once flying back, nor the one its picture shows. */
export function pickable(r: Review, stacks: Stacks): ReviewItem | null {
  const item = currentOf(r, stacks)
  return r.leaving || !item || stacks(item.node)?.current === item.result ? null : item
}

/** The shown result to make its picture's current one, and review flying back. */
export function pick(r: Review, stacks: Stacks): { item: ReviewItem; review: Review } | null {
  const item = pickable(r, stacks)
  return item && { item, review: leave(r) }
}

export const leave = (r: Review): Review => ({ ...r, leaving: true })

/**
 * What exporting takes: every result in the grid, else the one shown. A picture's current result is taken as it shows,
 * after its edit steps, as the canvas has it; another as it was made.
 */
export function picksOf(r: Review, stacks: Stacks): PicturePick[] {
  const shown = r.grid ? shownOf(r, stacks) : [currentOf(r, stacks) ?? []].flat()
  return shown.map(({ node, result }) => (stacks(node)?.current === result ? { node } : { node, result }))
}
