/** Where pictures sit on the canvas and how edges run between them. */
import type { NodeRecord } from '@picreation/core'
import { rolesFor, type Role } from '@picreation/kernel/shared/image'
import type { Point, Rect } from './camera'

// The kernel lays out a project's miniature in the library by the same boxes.
export { nodeRect } from '@picreation/kernel/shared/image'

/** The box of a node drawn as a card, which has no picture to take its shape from. */
export const cardRect = (node: NodeRecord): Rect => ({ x: node.position.x, y: node.position.y, w: 240, h: 160 })

export function bounds(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y }
}

/** The gap, in world units, between a picture and the status line under it. */
export const STATUS_GAP = 10

/** The status line's height on screen, in px, at any zoom: its small run button (`.icon-button.small`). */
const STATUS_HEIGHT = 26

/**
 * The world y the bar under several selected pictures hangs from: the bottom of the `box` around them, or lower, past
 * the status lines that reach out of it, so each picture's run button stays in reach. A status line keeps its size on
 * screen, so how far it reaches into the world depends on the `zoom`.
 */
export function selectionBarAnchor(box: Rect, members: { rect: Rect; showsStatus: boolean }[], zoom: number): number {
  const reach = STATUS_GAP + STATUS_HEIGHT / zoom
  return Math.max(box.y + box.h, ...members.filter((m) => m.showsStatus).map((m) => m.rect.y + m.rect.h + reach))
}

export const intersects = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** The rect spanned by two corners, in either order. */
export const spanned = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
})

/**
 * Where a new picture of `size` goes beside `source`: right of it, below, below right, left, then above, the first
 * place no other picture overlaps with a gap around it. Variants grow next to what they came from, so kinship shows as
 * nearness instead of as another line.
 */
export function besides(source: Rect, size: { w: number; h: number }, others: Rect[], gap = 40): { x: number; y: number } {
  const below = source.y + source.h + gap * 2
  const candidates = [
    { x: source.x + source.w + gap, y: source.y },
    { x: source.x, y: below },
    { x: source.x + source.w + gap, y: below },
    { x: source.x - gap - size.w, y: source.y },
    { x: source.x, y: source.y - gap * 2 - size.h },
  ]
  const padded = (r: Rect): Rect => ({ x: r.x - gap / 2, y: r.y - gap / 2, w: r.w + gap, h: r.h + gap })
  const free = (p: { x: number; y: number }) => others.every((o) => !intersects(padded({ ...p, ...size }), o))
  const found = candidates.find(free)
  if (found) return found
  // Everything around is taken: keep going right until there is room.
  for (let x = source.x + source.w + gap; ; x += size.w + gap) if (free({ x, y: source.y })) return { x, y: source.y }
}

/**
 * Where pictures of `sizes`, brought in together, go around `at`: in rows of up to ⌈√n⌉ (one row for up to three),
 * each row centred, the block centred on `at`, or moved the least it can to where it comes no nearer than a gap to any
 * picture in `others`. A place inside `view` wins over a nearer one outside it, so what comes in is seen arriving.
 * Returns each picture's top-left corner, in order.
 */
export function placeAround(sizes: { w: number; h: number }[], at: Point, others: Rect[], view?: Rect, gap = 40): Point[] {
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
  const start = { x: at.x - block.w / 2, y: at.y - block.h / 2 }
  const free = (p: Point) => others.every((o) => !intersects({ x: p.x - gap, y: p.y - gap, w: block.w + 2 * gap, h: block.h + 2 * gap }, o))
  const seen = (p: Point) =>
    !view || (p.x >= view.x && p.y >= view.y && p.x + block.w <= view.x + view.w && p.y + block.h <= view.y + view.h)
  // Rings of places a gap apart, further out each time; within a ring the nearest comes first.
  for (const fits of [(p: Point) => free(p) && seen(p), free]) {
    for (let ring = 0; ring <= 100; ring++) {
      const steps: Point[] = []
      for (let i = -ring; i <= ring; i++) steps.push({ x: i, y: -ring }, { x: i, y: ring }, { x: -ring, y: i }, { x: ring, y: i })
      steps.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))
      const found = steps.map((d) => ({ x: start.x + d.x * gap, y: start.y + d.y * gap })).find(fits)
      if (found) return offsets.map((o) => ({ x: found.x + o.x, y: found.y + o.y }))
    }
  }
  // Nothing free within 100 gaps: a canvas that full gets them where they were asked for.
  return offsets.map((o) => ({ x: start.x + o.x, y: start.y + o.y }))
}

/** A role's socket, counted from the top: its place among the inputs of a picture, or of a video. */
const slot = (role: Role): number => Math.max(rolesFor('image').indexOf(role), rolesFor('video').indexOf(role))

/** Where a line arriving in `role` ends: on the target's left edge, level with that role's socket (its third). */
export const edgeEnd = (to: Rect, role: Role): Point => ({ x: to.x, y: to.y + (to.h * (slot(role) + 0.5)) / 3 })

/**
 * The socket a line dragged to height `y` over `target` snaps to: the nearest of the roles it may take, or the nearest
 * of its `sockets` when it may take none, so the reason can be shown there.
 */
export function socketAt(target: Rect, y: number, usable: readonly Role[], sockets: readonly Role[]): Role {
  const away = (r: Role) => Math.abs(edgeEnd(target, r).y - y)
  return [...(usable.length ? usable : sockets)].sort((a, b) => away(a) - away(b))[0] ?? 'reference'
}

/** An edge leaves the right side of its source and arrives at the left side of its target, at its role's socket. */
export function edgePath(from: Rect, to: Rect | Point, role?: Role): string {
  const a = { x: from.x + from.w, y: from.y + from.h / 2 }
  const b = 'h' in to && role ? edgeEnd(to, role) : 'h' in to ? { x: to.x, y: to.y + to.h / 2 } : to
  const d = Math.max(40, Math.abs(b.x - a.x) * 0.5)
  return `M ${a.x} ${a.y} C ${a.x + d} ${a.y} ${b.x - d} ${b.y} ${b.x} ${b.y}`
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

/** A guide drawn while something snaps: a line at `at` on `axis`, from `from` to `to` along the other axis. */
export interface Guide {
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
}

/**
 * How far to nudge `moving` so one of its edges or its middle lines up with another rect's, on each axis, when one is
 * within `threshold`; the closest wins. Returns the nudge and the guides that show what lined up.
 */
export function snap(moving: Rect, others: Rect[], threshold: number): { dx: number; dy: number; guides: Guide[] } {
  const lines = (r: Rect, axis: 'x' | 'y') => (axis === 'x' ? [r.x, r.x + r.w / 2, r.x + r.w] : [r.y, r.y + r.h / 2, r.y + r.h])
  const best = (axis: 'x' | 'y') => {
    let found: { d: number; at: number; other: Rect } | null = null
    for (const other of others) {
      for (const at of lines(other, axis)) {
        for (const own of lines(moving, axis)) {
          const d = at - own
          if (Math.abs(d) <= threshold && (!found || Math.abs(d) < Math.abs(found.d))) found = { d, at, other }
        }
      }
    }
    return found
  }
  const x = best('x')
  const y = best('y')
  const moved = { ...moving, x: moving.x + (x?.d ?? 0), y: moving.y + (y?.d ?? 0) }
  const guides: Guide[] = []
  if (x) guides.push({ axis: 'x', at: x.at, from: Math.min(moved.y, x.other.y), to: Math.max(moved.y + moved.h, x.other.y + x.other.h) })
  if (y) guides.push({ axis: 'y', at: y.at, from: Math.min(moved.x, y.other.x), to: Math.max(moved.x + moved.w, y.other.x + y.other.w) })
  return { dx: x?.d ?? 0, dy: y?.d ?? 0, guides }
}
