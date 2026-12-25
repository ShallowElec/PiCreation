/**
 * Tidying: laying pictures out again, without overlaps, in an order that reads. Pictures joined by lines go left to
 * right along them, so what feeds what reads in the direction it runs; the rest are packed in rows in reading order.
 * The page (⇧T) and the agents' `arrange` tool both tidy by it, so either moves the same pictures to the same places.
 */
import type { NodeRecord, Position as Point, ProjectDocument } from '@picreation/core'
import { frameAround, membersOf, readFrame, type Box as Rect } from './frame'
import { nodeRect, readImage } from './image'
import { bounds, CARD_CHROME, CARD_GAP, cardFootprint, cardRect, cardRoom, intersects, orderGroups, pictureFootprint } from './layout'
import { onCanvas } from './nodeTypes'

/** The space between tidied pieces, in world units: between cards, past their titles and ports (`cardFootprint`). */
const GAP = 24
/**
 * The space between two columns joined by lines: room on the wires between them for a wire's mid-label, about 90 px
 * wide, with the ports at either end left clear to click.
 */
const LINKED_GAP = 120
/** The margin inside a frame: what a new frame leaves around its pictures (`frameAround`). */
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
    x += Math.max(...column.map((i) => i.rect.w)) + LINKED_GAP
    h = Math.max(h, y - GAP)
  }
  return { ...bounds(group.map((i) => i.rect))!, size: { w: x - LINKED_GAP, h }, places }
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

/** Where a node other than a frame is drawn, as the canvas draws it (renderer/canvas/hooks/useScene.ts); a saved view is not. */
const drawn = (node: NodeRecord): Rect | null => {
  if (readFrame(node) || !onCanvas(node.type)) return null
  const p = readImage(node)
  return p ? nodeRect(node, p) : cardRect(node)
}

/**
 * The box node `node`'s card takes on the canvas, all it draws included: its title and ports, a picture's control row,
 * and the room a text may grow into (`cardRoom`). Null for a frame or a saved view, which draw no card.
 */
function footprintOf(node: NodeRecord): Rect | null {
  const rect = drawn(node)
  return rect && (readImage(node) ? pictureFootprint(rect) : cardFootprint(cardRoom(node)))
}

/**
 * A new frame named `name` around the cards of `nodes`, as grouping them makes one: the same margin round all each card
 * draws, above its title as below a picture's control row, so a card showing its row stays inside. Frames and saved
 * views among `nodes` are left out; null when that leaves none.
 */
export const frameAroundCards = (nodes: readonly NodeRecord[], name: string) =>
  frameAround(
    nodes.flatMap((n) => footprintOf(n) ?? []),
    name,
  )

/**
 * A frame's full area, folded or not: it decides the frame's members, so a folded frame laid out as its small card
 * would have what is put beside it land in that area and join the group.
 */
const areaOf = (doc: ProjectDocument, id: string): Rect | null => {
  const node = doc.nodes[id]
  const f = readFrame(node)
  return node && f ? { ...node.position, w: f.w, h: f.h } : null
}

/** Whether frame area `inner` is inside `outer`: smaller, so that of two frames each holding the other's middle, one is. */
const nests = (inner: Rect, outer: Rect) => inner.w * inner.h < outer.w * outer.h && middleIn(inner, outer)

/** What lies in frame `frame`: its members, and the frames inside it. */
function lyingIn(doc: ProjectDocument, frame: string, area: Rect): string[] {
  const frames = Object.keys(doc.nodes).filter((id) => {
    const inner = areaOf(doc, id)
    return inner !== null && nests(inner, area)
  })
  return [...membersOf(doc, frame, drawn), ...frames]
}

/**
 * Room for selected `pieces` that all lie in one frame (the innermost, when frames nest): from where they start to the
 * frame's right edge less its margin, so they wrap inside it. None when they do not share a frame.
 */
function roomFor(doc: ProjectDocument, ids: readonly string[], pieces: readonly { rect: Rect }[]): Rect | undefined {
  const picked = new Set(ids)
  const holder = Object.keys(doc.nodes)
    .flatMap((id) => {
      const area = picked.has(id) ? null : areaOf(doc, id)
      return area && lyingIn(doc, id, area).filter((m) => picked.has(m)).length === picked.size ? [area] : []
    })
    .sort((a, b) => a.w * a.h - b.w * b.h)[0]
  const start = bounds(pieces.map((p) => p.rect))
  if (!holder || !start) return undefined
  // `tidy` starts a margin inside the box it is given, so the box starts a margin before the pieces.
  const x = start.x - PAD
  const y = start.y - PAD
  return { x, y, w: holder.x + holder.w - x, h: holder.y + holder.h - y }
}

/** `doc` once `moves` are made. */
const applied = (doc: ProjectDocument, moves: readonly Move[]): ProjectDocument => ({
  ...doc,
  nodes: { ...doc.nodes, ...Object.fromEntries(moves.map((m) => [m.id, { ...doc.nodes[m.id]!, position: m.position }])) },
})

/** Whether frame `id` has the same members in `after` as in `doc`. */
const sameMembers = (doc: ProjectDocument, after: ProjectDocument, id: string) =>
  membersOf(doc, id, drawn).sort().join() === membersOf(after, id, drawn).sort().join()

/** Whether every frame of `doc` has the same members in `after`. */
function sameGroups(doc: ProjectDocument, after: ProjectDocument): boolean {
  return Object.keys(doc.nodes).every((id) => !readFrame(doc.nodes[id]) || sameMembers(doc, after, id))
}

/** Whether every frame has the same members once `moves` are made. */
const keepsGroups = (doc: ProjectDocument, moves: readonly Move[]): boolean => sameGroups(doc, applied(doc, moves))

/**
 * Lays `ids` out with `tidy`, in the room `within` gives the blocks, if any. A frame among them is one block, by its
 * full area, and carries what is in it along, as dragging it does; a frame inside a larger one goes with the larger.
 * Whether every group stays whole is the caller's to check (`keepsGroups`).
 */
function arrange(doc: ProjectDocument, ids: readonly string[], within?: (pieces: readonly { rect: Rect }[]) => Rect | undefined): Move[] {
  // The outermost frame first, so it claims what is in the frames inside it too.
  const frames = ids
    .flatMap((id) => {
      const area = areaOf(doc, id)
      return area ? [{ id, area }] : []
    })
    .sort((a, b) => b.area.w * b.area.h - a.area.w * a.area.h)
  const carrier = new Map<string, string>()
  for (const { id, area } of frames) {
    if (carrier.has(id)) continue
    const inner = frames.filter((o) => nests(o.area, area))
    for (const m of [...membersOf(doc, id, drawn), ...inner.map((o) => o.id)]) if (!carrier.has(m)) carrier.set(m, id)
  }
  // A card is laid out by all it draws, its title above and its ports either side, and a picture's by its control row
  // too, so none of them meets another's, even with the row showing; a frame draws within its area.
  const cards = new Set<string>()
  const pieces = ids.flatMap((id) => {
    const node = doc.nodes[id]
    if (!node || carrier.has(id)) return []
    const area = areaOf(doc, id)
    if (area) return [{ id, rect: area }]
    const rect = footprintOf(node)
    if (rect) cards.add(id)
    return rect ? [{ id, rect }] : []
  })
  const lift = (id: string) => carrier.get(id) ?? id
  const edges = Object.values(doc.edges).map((e) => ({ from: lift(e.from.node), to: lift(e.to.node) }))
  const carried = Map.groupBy(carrier.keys(), (id) => carrier.get(id)!)
  const moves = tidy(pieces, edges, within?.(pieces))
    .map((m) => (cards.has(m.id) ? { id: m.id, position: { x: m.position.x + CARD_CHROME.left, y: m.position.y + CARD_CHROME.top } } : m))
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
    .filter((m) => {
      const at = doc.nodes[m.id]!.position
      return at.x !== m.position.x || at.y !== m.position.y
    })
  return moves
}

/** Where node `id` is drawn once `at` has moved it there, all its card draws included, or a frame's full area. */
function boxAt(doc: ProjectDocument, id: string, at: Point | undefined): Rect | null {
  const node = doc.nodes[id]
  if (!node) return null
  const moved = at ? { ...node, position: at } : node
  return readFrame(moved) ? areaOf({ ...doc, nodes: { ...doc.nodes, [id]: moved } }, id) : footprintOf(moved)
}

/**
 * `moves`, which tidy selected `ids` among themselves, shifted as one block the least it takes for none of the selected
 * cards to come within a gap of anything else, while every frame keeps its members. Laid out among themselves only, they
 * could be left lying over the cards round them, which a tidy is there to end. As they are when nothing overlaps, or
 * when no place within a hundred gaps is free.
 */
function clearOfOthers(doc: ProjectDocument, ids: readonly string[], moves: readonly Move[]): Move[] {
  const at = new Map(moves.map((m) => [m.id, m.position]))
  // A selected frame carries what lies in it, as it does when tidied.
  const moving = new Set([
    ...ids,
    ...ids.flatMap((id) => {
      const area = areaOf(doc, id)
      return area ? lyingIn(doc, id, area) : []
    }),
  ])
  const pieces = [...moving].flatMap((id) => boxAt(doc, id, at.get(id)) ?? [])
  // A frame the selection lies in holds it, so its area is where the selection may be, not something in its way.
  const others = Object.keys(doc.nodes).flatMap((id) => {
    if (moving.has(id)) return []
    const area = areaOf(doc, id)
    if (area && lyingIn(doc, id, area).some((m) => moving.has(m))) return []
    return boxAt(doc, id, undefined) ?? []
  })
  if (pieces.every((p) => others.every((o) => !intersects(p, o)))) return [...moves]
  const shifted = (d: Point): Move[] =>
    [...moving].flatMap((id) => {
      const from = at.get(id) ?? doc.nodes[id]?.position
      if (!from) return []
      const position = { x: from.x + d.x, y: from.y + d.y }
      const now = doc.nodes[id]!.position
      return position.x === now.x && position.y === now.y ? [] : [{ id, position }]
    })
  const free = (d: Point) =>
    pieces.every((p) => {
      const near = { x: p.x + d.x - GAP, y: p.y + d.y - GAP, w: p.w + 2 * GAP, h: p.h + 2 * GAP }
      return others.every((o) => !intersects(near, o))
    })
  // Rings of places a gap apart, further out each time, the nearest of each ring first, as new cards are placed.
  for (let ring = 1; ring <= 100; ring++) {
    const steps: Point[] = []
    for (let i = -ring; i <= ring; i++) steps.push({ x: i, y: -ring }, { x: i, y: ring }, { x: -ring, y: i }, { x: ring, y: i })
    steps.sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y))
    for (const step of steps) {
      const d = { x: step.x * CARD_GAP, y: step.y * CARD_GAP }
      if (!free(d)) continue
      const tried = shifted(d)
      if (keepsGroups(doc, tried)) return tried
    }
  }
  return [...moves]
}

/** The moves that tidy `target` in `doc`, as `tidyMoves` makes them, whether or not every frame keeps its members. */
function movesFor(doc: ProjectDocument, target: TidyTarget): Move[] {
  if (target === 'canvas') return arrange(doc, Object.keys(doc.nodes))
  if ('ids' in target)
    return clearOfOthers(
      doc,
      target.ids,
      arrange(doc, target.ids, (pieces) => roomFor(doc, target.ids, pieces)),
    )
  const area = areaOf(doc, target.frame)
  return area ? arrange(doc, lyingIn(doc, target.frame, area), () => area) : []
}

/**
 * The moves that tidy `target` in `doc`, leaving out what stays where it is. A frame's pictures, or selected ones that
 * share a frame, wrap at its width; a selection then moves clear of the cards round it (`clearOfOthers`), so an empty
 * list means it neither moved nor lies over anything. Null when the moves would take a picture out of a frame or put
 * one in, as when a frame's pictures, tidied, would not fit in it (`tidyGrowing` then says how the frames would).
 */
export function tidyMoves(doc: ProjectDocument, target: TidyTarget): Move[] | null {
  const moves = movesFor(doc, target)
  return keepsGroups(doc, moves) ? moves : null
}

/** A frame's new size, its top-left where it is. */
export interface Grown {
  id: string
  w: number
  h: number
}

/**
 * For a tidy of `target` that `tidyMoves` refuses: its moves, and the frames whose members they change grown to the
 * right and down to hold those members where the moves put them, all each card draws and the margin a new frame leaves
 * included, so a tidy that would push pictures past a frame's edge can take the frame along. A frame that keeps its
 * members stays as it is, however near its edge they lie. Null where the moves keep every frame's members, and where
 * growing cannot: a member moved left of or above its frame, or a frame grown over a card that is not its own.
 */
export function tidyGrowing(doc: ProjectDocument, target: TidyTarget): { moves: Move[]; frames: Grown[] } | null {
  const moves = movesFor(doc, target)
  if (keepsGroups(doc, moves)) return null
  const moved = applied(doc, moves)
  const frames = Object.keys(doc.nodes).flatMap((id): Grown[] => {
    const area = areaOf(moved, id)
    if (!area || sameMembers(doc, moved, id)) return []
    const held = bounds(membersOf(doc, id, drawn).flatMap((m) => footprintOf(moved.nodes[m]!) ?? []))
    if (!held) return []
    const w = Math.max(area.w, held.x + held.w + PAD - area.x)
    const h = Math.max(area.h, held.y + held.h + PAD - area.y)
    return w === area.w && h === area.h ? [] : [{ id, w, h }]
  })
  const grown: ProjectDocument = {
    ...moved,
    nodes: {
      ...moved.nodes,
      ...Object.fromEntries(frames.map(({ id, w, h }) => [id, { ...moved.nodes[id]!, params: { ...moved.nodes[id]!.params, w, h } }])),
    },
  }
  return frames.length && sameGroups(doc, grown) ? { moves, frames } : null
}
