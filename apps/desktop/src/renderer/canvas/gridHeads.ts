/**
 * The heads of a parameter grid's frame: over each column the value its pictures share on the grid's first axis, beside
 * each row the second axis's, each at the middle of the pictures that have it. They are read from what the pictures are
 * made with now (`cellWords`), so a cell changed in place joins the head of what it now is, and a name the person gave a
 * cell changes no head. A prompt grid's cells put in words no axis keeps, so it has none (`cellsOf`).
 */
import type { NodeRecord } from '@picreation/core'
import { readImage } from '@picreation/kernel/shared/image'
import { cellWords, type Names } from '@picreation/kernel/shared/sweep'
import type { Rect } from './camera'

interface GridHead {
  word: string
  /** The world x of the middle of a column's pictures, or the world y of a row's. */
  at: number
}

export interface GridHeads {
  cols: GridHead[]
  rows: GridHead[]
}

/** The heads of the grid among `members`, by the axes the first cell of one has; its pictures' boxes are `rectOf`'s. */
export function gridHeads(
  members: readonly NodeRecord[],
  rectOf: (id: string) => Rect | null,
  catalog: Parameters<typeof cellWords>[2],
  names: Names,
): GridHeads {
  const cols = new Map<string, number[]>()
  const rows = new Map<string, number[]>()
  let axes: string | undefined
  for (const n of members) {
    const p = readImage(n)
    const rect = rectOf(n.id)
    if (!p?.recipe || !p.gridAxes || !rect) continue
    // Another grid's cell framed with these has heads of its own kind, which would stand among these.
    const own = JSON.stringify(p.gridAxes)
    axes ??= own
    if (own !== axes) continue
    const [across, down] = cellWords(p.recipe, p.gridAxes, catalog, names)
    if (across) cols.set(across, [...(cols.get(across) ?? []), rect.x + rect.w / 2])
    if (down) rows.set(down, [...(rows.get(down) ?? []), rect.y + rect.h / 2])
  }
  return { cols: headsOf(cols), rows: headsOf(rows) }
}

const headsOf = (at: Map<string, number[]>): GridHead[] =>
  [...at].map(([word, all]) => ({ word, at: all.reduce((sum, x) => sum + x, 0) / all.length }))
