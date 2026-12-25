/**
 * Where pictures go on the canvas: placing new ones clear of the others, and lining several up. The page lays out what
 * the person does by these rules and the kernel what agents do, so a picture an agent adds lands where one the person
 * adds would.
 */
import type { NodeRecord, Position as Point } from '@picreation/core'
import type { Box as Rect } from './frame'
import { holdsWords, readWords, TEXT_ROOM, textBox } from './text'

/** A new picture's width on the canvas, in world units. */
export const NODE_SIZE = 320

/** The box of a node drawn as a card, which has no picture to take its shape from: a text's or a note's, or any other's. */
export const cardRect = (node: NodeRecord): Rect => ({
  x: node.position.x,
  y: node.position.y,
  ...(holdsWords(node) ? textBox(readWords(node)?.text ?? '') : { w: 240, h: 160 }),
})

/**
 * The box a node drawn as a card keeps free when cards are placed and tidied: a text's or a note's is as tall as its
 * words may grow (`TEXT_ROOM`), any other's is the box it is drawn in.
 */
export const cardRoom = (node: NodeRecord): Rect => (holdsWords(node) ? { ...node.position, ...TEXT_ROOM } : cardRect(node))

export function bounds(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y }
}

export const intersects = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Boxes in reading order, such as frames: in rows from the top, a box starting within half its height of a row's first
 * box joining that row, and each row from the left.
 */
export function orderGroups<T extends Rect>(frames: readonly T[]): T[] {
  const rows: T[][] = []
  for (const frame of [...frames].sort((a, b) => a.y - b.y)) {
    const row = rows.at(-1)
    const first = row?.[0]
    if (row && first && frame.y - first.y <= Math.min(first.h, frame.h) / 2) row.push(frame)
    else rows.push([frame])
  }
  return rows.flatMap((row) => row.sort((a, b) => a.x - b.x))
}

/**
 * World px a card draws around its node's box on the 2D canvas at full detail: its title row above, a picture's
 * description below, and its ports, which hang 26 px out of either side. New cards are placed clear of the others by
 * these, so no title, description or port lands on another card's.
 */
export const CARD_CHROME = { top: 28, right: 26, bottom: 40, left: 26 }

/** World px a card grows by for each person or place that comes along with it: a chip, and the gap before it (canvas2d.css). */
export const CAST_ROW = 32

/** World px that placing new cards (`besides`, `placeAround`) leaves between one card's footprint and the next. */
export const CARD_GAP = 40

/** The box a card takes on the canvas, its chrome and all, around node box `r`. */
export const cardFootprint = (r: Rect): Rect => ({
  x: r.x - CARD_CHROME.left,
  y: r.y - CARD_CHROME.top,
  w: r.w + CARD_CHROME.left + CARD_CHROME.right,
  h: r.h + CARD_CHROME.top + CARD_CHROME.bottom,
})

/**
 * World px a picture's control row adds under its card past `CARD_CHROME.bottom`: the gap above it and up to two rows
 * of chips, 66 px, rounded up. The row shows while the card is hovered or selected, so tidying, a frame round pictures,
 * a new card's place, the toolbar and the wires keep it free, and a hovered or selected card covers nothing below it. A
 * picture selected alone grows no further: its prompt field scrolls past what the row leaves it (`.node.card2d
 * .card2d-line .card2d-field` in canvas2d.css), the inspector has the whole of it, and its results and a failed run's
 * reason are drawn over its media (`.card2d-over`). The line that says what a result did not follow takes 24 px more,
 * out of `CARD_GAP` while the row has two rows.
 */
export const CONTROL_ROW = 80

/** The box a picture's card takes with its control row showing, around node box `r`. */
export const pictureFootprint = (r: Rect): Rect => {
  const box = cardFootprint(r)
  return { ...box, h: box.h + CONTROL_ROW }
}

/** The size of the box (`pictureFootprint`) a picture of size `s` takes. */
const grown = (s: { w: number; h: number }) => ({
  w: s.w + CARD_CHROME.left + CARD_CHROME.right,
  h: s.h + CARD_CHROME.top + CARD_CHROME.bottom + CONTROL_ROW,
})
/** The node box's top-left corner in a card whose chrome starts at `p`. */
const inner = (p: Point): Point => ({ x: p.x + CARD_CHROME.left, y: p.y + CARD_CHROME.top })

/**
 * Where a new picture of `size` goes beside `source`: right of it, below, below right, left, then above, the first
 * place where its card comes no nearer than a gap to any other's, chrome and control row and all (`pictureFootprint`),
 * so the row neither shows on hover or selection comes over the other. Variants grow next to what they came from, so
 * kinship shows as nearness instead of as another line.
 */
export function besides(source: Rect, size: { w: number; h: number }, others: Rect[], gap = CARD_GAP): { x: number; y: number } {
  const from = pictureFootprint(source)
  const card = grown(size)
  const taken = others.map(pictureFootprint)
  const below = from.y + from.h + gap
  const candidates = [
    { x: from.x + from.w + gap, y: from.y },
    { x: from.x, y: below },
    { x: from.x + from.w + gap, y: below },
    { x: from.x - gap - card.w, y: from.y },
    { x: from.x, y: from.y - gap - card.h },
  ]
  const padded = (r: Rect): Rect => ({ x: r.x - gap / 2, y: r.y - gap / 2, w: r.w + gap, h: r.h + gap })
  const free = (p: { x: number; y: number }) => taken.every((o) => !intersects(padded({ ...p, ...card }), o))
  const found = candidates.find(free)
  if (found) return inner(found)
  // Everything around is taken: keep going right until there is room.
  for (let x = from.x + from.w + gap; ; x += card.w + gap) if (free({ x, y: from.y })) return inner({ x, y: from.y })
}

/**
 * Where pictures of `sizes`, brought in together, go around `at`: in rows of up to ⌈√n⌉ (one row for up to three),
 * each row centred, the block centred on `at`, or moved the least it can to where its cards come no nearer than a gap
 * to the card of any picture in `others`, chrome and control row and all (`pictureFootprint`). A place inside `view`
 * wins over a nearer one outside it, so what comes in is seen arriving. Returns each picture's top-left corner, in order.
 */
export function placeAround(given: { w: number; h: number }[], at: Point, others: Rect[], view?: Rect, gap = CARD_GAP): Point[] {
  const sizes = given.map(grown)
  const taken = others.map(pictureFootprint)
  const columns = sizes.length <= 3 ? sizes.length : Math.ceil(Math.sqrt(sizes.length))
  const rows = Array.from({ length: Math.ceil(sizes.length / columns) }, (_, i) => sizes.slice(i * columns, (i + 1) * columns))
  const rowWidth = (row: typeof sizes) => row.reduce((sum, s) => sum + s.w, 0) + gap * (row.length - 1)
  const width = Math.max(0, ...rows.map(rowWidth))
  const offsets: Point[] = []
  let y = 0
  for (const row of rows) {
    const tallest = Math.max(...row.map((s) => s.h))
    let x = (width - rowWidth(row)) / 2
    for (const s of row) {
      offsets.push({ x, y: y + (tallest - s.h) / 2 })
      x += s.w + gap
    }
    y += tallest + gap
  }
  const block = { w: width, h: Math.max(0, y - gap) }
  // The chrome is not even round a card: shifting by half the difference keeps one card's node box centred on `at`.
  const middle = {
    x: at.x + (CARD_CHROME.right - CARD_CHROME.left) / 2,
    y: at.y + (CARD_CHROME.bottom + CONTROL_ROW - CARD_CHROME.top) / 2,
  }
  const start = { x: middle.x - block.w / 2, y: middle.y - block.h / 2 }
  const free = (p: Point) => taken.every((o) => !intersects({ x: p.x - gap, y: p.y - gap, w: block.w + 2 * gap, h: block.h + 2 * gap }, o))
  const seen = (p: Point) =>
    !view || (p.x >= view.x && p.y >= view.y && p.x + block.w <= view.x + view.w && p.y + block.h <= view.y + view.h)
  // Rings of places a gap apart, further out each time; within a ring the nearest comes first.
  for (const fits of [(p: Point) => free(p) && seen(p), free]) {
    for (let ring = 0; ring <= 100; ring++) {
      const steps: Point[] = []
      for (let i = -ring; i <= ring; i++) steps.push({ x: i, y: -ring }, { x: i, y: ring }, { x: -ring, y: i }, { x: ring, y: i })
      steps.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))
      const found = steps.map((d) => ({ x: start.x + d.x * gap, y: start.y + d.y * gap })).find(fits)
      if (found) return offsets.map((o) => inner({ x: found.x + o.x, y: found.y + o.y }))
    }
  }
  // Nothing free within 100 gaps: a canvas that full gets them where they were asked for.
  return offsets.map((o) => inner({ x: start.x + o.x, y: start.y + o.y }))
}

export type Alignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'

/** New positions that line the pictures up along one edge or middle of the box around them all. */
export function aligned(items: { id: string; rect: Rect }[], how: Alignment): { id: string; position: { x: number; y: number } }[] {
  const box = bounds(items.map((i) => i.rect))
  if (!box) return []
  return items.map(({ id, rect }) => {
    const x = how === 'left' ? box.x : how === 'center' ? box.x + (box.w - rect.w) / 2 : how === 'right' ? box.x + box.w - rect.w : rect.x
    const y = how === 'top' ? box.y : how === 'middle' ? box.y + (box.h - rect.h) / 2 : how === 'bottom' ? box.y + box.h - rect.h : rect.y
    return { id, position: { x, y } }
  })
}

/** New positions with equal gaps between the pictures along one axis; the first and the last stay where they are. */
export function distributed(items: { id: string; rect: Rect }[], axis: 'x' | 'y'): { id: string; position: { x: number; y: number } }[] {
  const size = axis === 'x' ? 'w' : 'h'
  const sorted = [...items].sort((a, b) => a.rect[axis] - b.rect[axis])
  const first = sorted[0]
  const last = sorted.at(-1)
  if (!first || !last || sorted.length < 3) return []
  const used = sorted.reduce((sum, i) => sum + i.rect[size], 0)
  const gap = (last.rect[axis] + last.rect[size] - first.rect[axis] - used) / (sorted.length - 1)
  let at = first.rect[axis]
  return sorted.map(({ id, rect }) => {
    const position = axis === 'x' ? { x: at, y: rect.y } : { x: rect.x, y: at }
    at += rect[size] + gap
    return { id, position }
  })
}
