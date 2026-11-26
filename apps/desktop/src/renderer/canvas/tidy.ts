/**
 * Tidying: laying pictures out again, without overlaps, in an order that reads. Pictures joined by lines go left to
 * right along them, so what feeds what reads in the direction it runs; the rest are packed in rows in reading order.
 * Pure, so an Agent tool can tidy as the canvas does.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { frameBox, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import { readImage } from '@picreation/kernel/shared/image'
import type { Point, Rect } from './camera'
import { bounds, cardRect, nodeRect } from './geometry'
import { orderGroups } from './navigation'

/** The space between tidied pictures, in world units. */
const GAP = 48
/** The margin inside a frame: what a new frame leaves around its pictures (actions/frame.ts `group`). */
const PAD = 40

export interface Move {
  id: string
  position: Point
}

/**
 * Pictures joined by lines, or one picture alone, laid out as one block. It sorts by where its pictures are now, the
 * box round them; `size` is the block's laid-out size and `places` its pictures' top-left corners inside it.
 */
interface Block extends Rect {
  size: { w: number; h: number }
  places: { id: string; x: number; y: number }[]
}

/** Columns by how many lines lead into a picture at most, from the left; each column top to bottom as they lie now. */
function blockOf(group: { id: string; rect: Rect }[], links: { from: string; to: string }[]): Block {
  const depth = new Map(group.map((i) => [i.id, 0]))
  const inside = links.filter((l) => depth.has(l.from))
  // Longest paths settle within n - 1 rounds; a cycle never settles, so the rounds stop there.
  for (let round = 1; round < group.length; round++) {
    let changed = false
    for (const { from, to } of inside) {
      const d = depth.get(from)! + 1
      if (d > depth.get(to)!) {
        depth.set(to, d)
        changed = true
      }
    }
    if (!changed) break
  }
  const places: Block['places'] = []
  let x = 0
  let h = 0
  for (const d of [...new Set(depth.values())].sort((a, b) => a - b)) {
    const column = group.filter((i) => depth.get(i.id) === d).sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x)
    let y = 0
    for (const { id, rect } of column) {
      places.push({ id, x, y })
      y += rect.h + GAP
    }
    x += Math.max(...column.map((i) => i.rect.w)) + GAP
    h = Math.max(h, y - GAP)
  }
  return { ...bounds(group.map((i) => i.rect))!, size: { w: x - GAP, h }, places }
}

/**
 * Where each of `items` goes once tidied, keeping the top-left of the box round them; inside `within`, a frame, from its
 * top-left past the margin and wrapping at its width instead. `edges` between items join them into blocks laid out left
 * to right along the lines; blocks are packed in rows in reading order, a row about √(their area) × 1.6 wide.
 */
export function tidy(items: readonly { id: string; rect: Rect }[], edges: readonly { from: string; to: string }[], within?: Rect): Move[] {
  const start = within ? { x: within.x + PAD, y: within.y + PAD } : bounds(items.map((i) => i.rect))
  if (!start) return []
  const known = new Set(items.map((i) => i.id))
  const links = edges.filter((e) => e.from !== e.to && known.has(e.from) && known.has(e.to))
  const root = new Map(items.map((i) => [i.id, i.id]))
  const find = (id: string): string => {
    const up = root.get(id)!
    return up === id ? id : find(up)
  }
  for (const { from, to } of links) root.set(find(from), find(to))
  const groups = Map.groupBy(items, (i) => find(i.id))
  const blocks = orderGroups([...groups.values()].map((group) => blockOf(group, links)))
  const width = within ? within.w - PAD * 2 : Math.sqrt(items.reduce((sum, i) => sum + i.rect.w * i.rect.h, 0)) * 1.6
  const moves: Move[] = []
  let x = 0
  let y = 0
  let row = 0
  for (const block of blocks) {
    if (x > 0 && x + block.size.w > width) {
      x = 0
      y += row + GAP
      row = 0
    }
    for (const p of block.places) moves.push({ id: p.id, position: { x: start.x + x + p.x, y: start.y + y + p.y } })
    x += block.size.w + GAP
    row = Math.max(row, block.size.h)
  }
  return moves
}

/** Whether the middle of `r` is inside `box`: what makes a node a member of a frame (shared/frame.ts `membersOf`). */
const middleIn = (r: Rect, box: Rect) => {
  const cx = r.x + r.w / 2
  const cy = r.y + r.h / 2
  return cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h
}

/** What can be tidied: some nodes, the pictures in one frame, or the whole canvas. */
export type TidyTarget = { ids: readonly string[] } | { frame: string } | 'canvas'

/** Where a node other than a frame is drawn, as the canvas draws it (hooks/useScene.ts). */
const drawn = (node: NodeRecord): Rect | null => {
  if (readFrame(node)) return null
  const p = readImage(node)
  return p ? nodeRect(node, p) : cardRect(node)
}

/**
 * The moves that tidy `target` in `doc`, leaving out what stays where it is. A frame among the nodes is laid out as one
 * block and carries what is in it along, as dragging it does, so tidying the canvas keeps every group whole; a frame
 * inside a larger one goes with the larger. Null when a frame's pictures, tidied, would not fit in it, since those
 * falling out would leave the group.
 */
export function tidyMoves(doc: ProjectDocument, target: TidyTarget): Move[] | null {
  const edges = Object.values(doc.edges).map((e) => ({ from: e.from.node, to: e.to.node }))
  const unchanged = (m: Move) => {
    const at = doc.nodes[m.id]?.position
    return at?.x === m.position.x && at.y === m.position.y
  }
  if (typeof target === 'object' && 'frame' in target) {
    const node = doc.nodes[target.frame]
    const f = readFrame(node)
    if (!node || !f) return []
    const box = { ...node.position, w: f.w, h: f.h }
    const items = membersOf(doc, target.frame, drawn).map((id) => ({ id, rect: drawn(doc.nodes[id]!)! }))
    const size = new Map(items.map((i) => [i.id, i.rect]))
    const moves = tidy(items, edges, box)
    const fits = moves.every((m) => middleIn({ ...size.get(m.id)!, ...m.position }, box))
    return fits ? moves.filter((m) => !unchanged(m)) : null
  }

  const ids = target === 'canvas' ? Object.keys(doc.nodes) : target.ids
  // The outermost frame first, so it claims what is in the frames inside it too.
  const frames = ids
    .flatMap((id) => {
      const node = doc.nodes[id]
      const f = readFrame(node)
      return node && f ? [{ id, area: { ...node.position, w: f.w, h: f.h } }] : []
    })
    .sort((a, b) => b.area.w * b.area.h - a.area.w * a.area.h)
  const carrier = new Map<string, string>()
  for (const { id, area } of frames) {
    if (carrier.has(id)) continue
    const inner = frames.filter((o) => o.id !== id && middleIn(o.area, area))
    for (const m of [...membersOf(doc, id, drawn), ...inner.map((o) => o.id)]) if (!carrier.has(m)) carrier.set(m, id)
  }
  const pieces = ids.flatMap((id) => {
    const node = doc.nodes[id]
    if (!node || carrier.has(id)) return []
    const f = readFrame(node)
    const rect = f ? frameBox(node, f) : drawn(node)
    return rect ? [{ id, rect }] : []
  })
  const lift = (id: string) => carrier.get(id) ?? id
  const moves = tidy(
    pieces,
    edges.map((e) => ({ from: lift(e.from), to: lift(e.to) })),
  )
  const carried = Map.groupBy(carrier.keys(), (id) => carrier.get(id)!)
  return moves
    .flatMap((m) => {
      const from = doc.nodes[m.id]!.position
      const dx = m.position.x - from.x
      const dy = m.position.y - from.y
      const along = (carried.get(m.id) ?? []).map((id) => {
        const at = doc.nodes[id]!.position
        return { id, position: { x: at.x + dx, y: at.y + dy } }
      })
      return [m, ...along]
    })
    .filter((m) => !unchanged(m))
}
