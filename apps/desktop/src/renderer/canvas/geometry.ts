/** Where pictures sit on the canvas and how edges run between them. */
import type { NodeRecord } from '@picreation/core'
import { currentResult, roles, type ImageParams, type Role } from '../../shared/image'
import type { Rect } from './camera'

/** A picture's box in world units: its width is the node's size, its height follows the picture's shape. */
export function nodeRect(node: NodeRecord, p: ImageParams): Rect {
  const result = currentResult(p)
  const aspect = result ? result.height / result.width : p.recipe ? p.recipe.height / p.recipe.width : 0.75
  return { x: node.position.x, y: node.position.y, w: p.size, h: p.size * aspect }
}

export function bounds(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null
  const x = Math.min(...rects.map((r) => r.x))
  const y = Math.min(...rects.map((r) => r.y))
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y }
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
 * Which role a point dropped on `target` gives a new input: its top third is a reference, the middle the picture to
 * redraw, the bottom the layout to follow. Points above or below count as the nearest third.
 */
export function zoneAt(target: Rect, y: number): Role {
  const third = Math.floor(((y - target.y) / target.h) * 3)
  return roles[Math.min(2, Math.max(0, third))] ?? 'reference'
}

/** An edge leaves the right side of its source and arrives at the left side of its target, level with its role's third. */
export function edgePath(from: Rect, to: Rect | { x: number; y: number }, role?: Role): string {
  const a = { x: from.x + from.w, y: from.y + from.h / 2 }
  const h = 'h' in to ? to.h : 0
  const b = { x: to.x, y: to.y + (role ? (h * (roles.indexOf(role) + 0.5)) / 3 : h / 2) }
  const d = Math.max(40, Math.abs(b.x - a.x) * 0.5)
  return `M ${a.x} ${a.y} C ${a.x + d} ${a.y} ${b.x - d} ${b.y} ${b.x} ${b.y}`
}
