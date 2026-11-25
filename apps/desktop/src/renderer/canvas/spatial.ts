/**
 * A uniform grid over world rects, so asking what lies in a region or under a point looks only at the rects in the
 * cells it covers instead of at every rect on the canvas. Built whole from a snapshot; nothing is updated in place.
 */
import type { Point, Rect } from './camera'
import { intersects } from './geometry'

export interface SpatialIndex {
  /** The ids whose rect overlaps `rect` (touching edges do not count), each once, in the order they were given. */
  query(rect: Rect): string[]
  /** The ids whose rect holds `point`, its left and top edges included and its right and bottom ones not, in the order given. */
  at(point: Point): string[]
}

interface Cell {
  cx: number
  cy: number
  /** Positions in the entries, ascending. */
  members: number[]
}

/** The smallest cell, in world units, so tiny pictures do not spread the grid over too many cells. */
const MIN_CELL = 256

/**
 * Indexes `entries` in cells of `cell` world units. By default a cell is twice the median width, so a typical
 * rect sits in at most four cells and a query looks at few rects that it then rejects.
 */
export function createIndex(entries: readonly { id: string; rect: Rect }[], cell = defaultCell(entries)): SpatialIndex {
  const cells = new Map<string, Cell>()
  const span = (r: Rect) => ({
    x0: Math.floor(r.x / cell),
    y0: Math.floor(r.y / cell),
    x1: Math.floor((r.x + r.w) / cell),
    y1: Math.floor((r.y + r.h) / cell),
  })
  entries.forEach(({ rect }, n) => {
    const s = span(rect)
    for (let cx = s.x0; cx <= s.x1; cx++)
      for (let cy = s.y0; cy <= s.y1; cy++) {
        const key = `${cx},${cy}`
        const found = cells.get(key)
        if (found) found.members.push(n)
        else cells.set(key, { cx, cy, members: [n] })
      }
  })

  /** Each entry in the cells `s` covers once, in entry order. */
  const candidates = (s: ReturnType<typeof span>): number[] => {
    const seen = new Set<number>()
    const take = (c: Cell | undefined) => c?.members.forEach((n) => seen.add(n))
    // Zoomed far out, a region covers more cells than are filled: walking the filled ones is then the shorter way.
    if ((s.x1 - s.x0 + 1) * (s.y1 - s.y0 + 1) > cells.size) {
      for (const c of cells.values()) if (c.cx >= s.x0 && c.cx <= s.x1 && c.cy >= s.y0 && c.cy <= s.y1) take(c)
    } else for (let cx = s.x0; cx <= s.x1; cx++) for (let cy = s.y0; cy <= s.y1; cy++) take(cells.get(`${cx},${cy}`))
    return [...seen].sort((a, b) => a - b)
  }

  const pick = (ns: number[], keep: (r: Rect) => boolean) =>
    ns.flatMap((n) => {
      const e = entries[n]
      return e && keep(e.rect) ? [e.id] : []
    })

  return {
    query: (q) => pick(candidates(span(q)), (r) => intersects(r, q)),
    at: (p) => pick(candidates(span({ ...p, w: 0, h: 0 })), (r) => r.x <= p.x && p.x < r.x + r.w && r.y <= p.y && p.y < r.y + r.h),
  }
}

function defaultCell(entries: readonly { rect: Rect }[]): number {
  const widths = entries.map((e) => e.rect.w).sort((a, b) => a - b)
  return Math.max(MIN_CELL, 2 * (widths[Math.floor(widths.length / 2)] ?? 0))
}
