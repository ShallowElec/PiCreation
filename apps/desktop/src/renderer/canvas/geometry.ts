/** Where pictures sit on the canvas and how edges run between them. */
import { rolesFor, type Role } from '@picreation/kernel/shared/image'
import type { Point, Rect } from './camera'

// The kernel lays out a project's miniature in the library by the same boxes, and agents' pictures by the same rules.
export { nodeRect } from '@picreation/kernel/shared/image'
export {
  aligned,
  besides,
  bounds,
  cardRect,
  distributed,
  intersects,
  orderGroups,
  placeAround,
  type Alignment,
} from '@picreation/kernel/shared/layout'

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

/** How much of `a` and `b` overlap, as an area. */
const overlap = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

/**
 * Which side of picture `own` its recipe bar hangs on, centred on it and `gap` away, all in world units: below, as a
 * caption does, unless that covers one of the `others`; then above, when that covers less of them.
 */
export function barSide(own: Rect, bar: { w: number; h: number; gap: number }, others: readonly Rect[]): 'below' | 'above' {
  const x = own.x + own.w / 2 - bar.w / 2
  const covered = (y: number) => others.reduce((sum, o) => sum + overlap({ x, y, w: bar.w, h: bar.h }, o), 0)
  const below = covered(own.y + own.h + bar.gap)
  return below > 0 && covered(own.y - bar.gap - bar.h) < below ? 'above' : 'below'
}

/** The rect spanned by two corners, in either order. */
export const spanned = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
})

/** A role's socket, counted from the top: its place among the inputs of a picture, or of a video. */
export const slot = (role: Role): number => Math.max(rolesFor('image').indexOf(role), rolesFor('video').indexOf(role))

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

/** Halfway along a line from `from` to `to` arriving in `role`, where its tag sits. */
export function edgeMiddle(from: Rect, to: Rect, role: Role): Point {
  const tip = edgeEnd(to, role)
  return { x: (from.x + from.w + tip.x) / 2, y: (from.y + from.h / 2 + tip.y) / 2 }
}

/** The start, the two control points and the end of the curve an edge is drawn as. */
function edgeCurve(from: Rect, to: Rect | Point, role?: Role): [Point, Point, Point, Point] {
  const a = { x: from.x + from.w, y: from.y + from.h / 2 }
  const b = 'h' in to && role ? edgeEnd(to, role) : 'h' in to ? { x: to.x, y: to.y + to.h / 2 } : to
  const d = Math.max(40, Math.abs(b.x - a.x) * 0.5)
  return [a, { x: a.x + d, y: a.y }, { x: b.x - d, y: b.y }, b]
}

/** An edge leaves the right side of its source and arrives at the left side of its target, at its role's socket. */
export function edgePath(from: Rect, to: Rect | Point, role?: Role): string {
  const [a, c1, c2, b] = edgeCurve(from, to, role)
  return `M ${a.x} ${a.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${b.x} ${b.y}`
}

/** A box the edge `edgePath` draws lies within: its curve never leaves the box round its ends and control points. */
export function edgeBox(from: Rect, to: Rect, role: Role): Rect {
  const points = edgeCurve(from, to, role)
  const xs = points.map((p) => p.x)
  const ys = points.map((p) => p.y)
  const [x, y] = [Math.min(...xs), Math.min(...ys)]
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }
}

/** A guide drawn while something snaps: a line at `at` on `axis`, from `from` to `to` along the other axis. */
export interface Guide {
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
}

export const sameGuides = (a: readonly Guide[], b: readonly Guide[]): boolean =>
  a.length === b.length && a.every((g, i) => g.axis === b[i]?.axis && g.at === b[i].at && g.from === b[i].from && g.to === b[i].to)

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
