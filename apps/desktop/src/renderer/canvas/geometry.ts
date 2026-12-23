/** Where pictures sit on the canvas and how edges run between them. */
import { socketsFor, type Recipe, type Role, type Socket } from '@picreation/kernel/shared/image'
import { CONTROL_ROW, intersects, NODE_SIZE, pictureFootprint, placeAround } from '@picreation/kernel/shared/layout'
import { fitInto, type Camera, type Point, type Rect } from './camera'

// The kernel lays out agents' pictures by the same boxes and rules.
export { nodeRect } from '@picreation/kernel/shared/image'
export {
  aligned,
  besides,
  bounds,
  CARD_CHROME,
  cardFootprint,
  cardRect,
  distributed,
  intersects,
  orderGroups,
  pictureFootprint,
  placeAround,
  type Alignment,
} from '@picreation/kernel/shared/layout'

/**
 * Where the middle of a new card of `size` asked for with its middle at `at` goes: there when it comes no nearer than a
 * gap to any of `others`, else at the nearest place that does, searched outward, so a new card never lands on another;
 * inside world box `view` too when there is such a place there.
 */
export function clearSpot(at: Point, size: { w: number; h: number }, others: Rect[], view?: Rect): Point {
  const [corner] = placeAround([size], at, others, view)
  return corner ? { x: corner.x + size.w / 2, y: corner.y + size.h / 2 } : at
}

/** How big the media of a new picture made with `recipe` is. */
export const draftSize = (recipe: Pick<Recipe, 'width' | 'height'>) => ({
  w: NODE_SIZE,
  h: (NODE_SIZE * recipe.height) / recipe.width,
})

/** Where the media of a new picture made with `recipe` goes, its middle at `at`. */
export function draftRect({ at, recipe }: { at: Point; recipe: Pick<Recipe, 'width' | 'height'> }): Rect {
  const { w, h } = draftSize(recipe)
  return { x: at.x - w / 2, y: at.y - h / 2, w, h }
}

/** Whether a card on node box `r` lies in world box `view` whole, chrome and control row too, as `placeAround` looks for. */
export function seenIn(r: Rect, view: Rect): boolean {
  const f = pictureFootprint(r)
  return f.x >= view.x && f.y >= view.y && f.x + f.w <= view.x + view.w && f.y + f.h <= view.y + view.h
}

/**
 * The box a card takes at most: `rest`, its `cardBox`, grown to `drawn` px high, all it shows now as measured on the
 * page, and for a picture drawn in full (`row`) to its control row, which hovering it shows. The wires and the selection
 * toolbar keep clear of it, so a row that appears later comes up over neither.
 */
export const asDrawn = (rest: Rect, drawn: number | null, row: boolean): Rect => ({
  ...rest,
  h: Math.max(rest.h + (row ? CONTROL_ROW : 0), drawn ?? 0),
})

/** How far a span from `at`, `size` long, moves to lie within `from`–`to`; one longer than that keeps its start in. */
const into = (at: number, size: number, from: number, to: number): number =>
  size > to - from || at < from ? from - at : Math.min(0, to - (at + size))

/**
 * The camera that brings `box` into `room`, both in the world as camera `cam` sees it: the least move that does, or for
 * a box larger than the room the zoom that fits it there; null when it is in the room already.
 */
export function bringInto(box: Rect, room: Rect, cam: Camera): Camera | null {
  if (box.x >= room.x && box.y >= room.y && box.x + box.w <= room.x + room.w && box.y + box.h <= room.y + room.h) return null
  if (box.w > room.w || box.h > room.h) {
    return fitInto(box, { x: room.x * cam.z + cam.x, y: room.y * cam.z + cam.y, w: room.w * cam.z, h: room.h * cam.z })
  }
  const dx = Math.min(0, room.x + room.w - box.x - box.w) || Math.max(0, room.x - box.x)
  const dy = Math.min(0, room.y + room.h - box.y - box.h) || Math.max(0, room.y - box.y)
  return { ...cam, x: cam.x + dx * cam.z, y: cam.y + dy * cam.z }
}

/**
 * How far, in screen px, the camera moves a selected `card` so all of it is in `room` and at least `gap` clear of
 * `cover`, a panel floating over the canvas: the least it takes, and nothing when it already is. Of the four ways out
 * from under the panel it takes the shortest that keeps the card in the room; with none, the card only comes into the
 * room. A card larger than the room keeps its top-left corner in sight.
 */
export function clearOf(card: Rect, room: Rect, cover: Rect | null, gap: number): Point {
  const x = into(card.x, card.w, room.x, room.x + room.w)
  const y = into(card.y, card.h, room.y, room.y + room.h)
  const at = { ...card, x: card.x + x, y: card.y + y }
  const under = cover && intersects(at, { x: cover.x - gap, y: cover.y - gap, w: cover.w + 2 * gap, h: cover.h + 2 * gap })
  if (!under) return { x, y }
  const ways = [
    { x: cover.x - gap - (at.x + at.w), y: 0 },
    { x: cover.x + cover.w + gap - at.x, y: 0 },
    { x: 0, y: cover.y - gap - (at.y + at.h) },
    { x: 0, y: cover.y + cover.h + gap - at.y },
  ].filter((w) => into(at.x + w.x, at.w, room.x, room.x + room.w) === 0 && into(at.y + w.y, at.h, room.y, room.y + room.h) === 0)
  const [least] = ways.sort((a, b) => Math.abs(a.x) + Math.abs(a.y) - Math.abs(b.x) - Math.abs(b.y))
  return least ? { x: x + least.x, y: y + least.y } : { x, y }
}

/**
 * Where the selection toolbar, `size` on screen, goes for a selection drawn at `box` on screen: centred `gap` above it,
 * or `gap` above what it would cover there when that is all no taller than itself, as a frame's name, or `gap` below
 * the selection, or above it slid sideways just past those names, over the selection and inside `room` still: the first
 * of them that stays in `room` and covers none of `others`, the other cards and labels on screen. When none does, it
 * goes above the selection, pushed into `room` if it must, so its actions are always in reach. A spot out of the room
 * never counts as clear: pushed in from below, the toolbar would lie on the selection's own control row, which it is
 * there to serve. Returns its top-left corner; null while the selection lies wholly out of `room`, where a toolbar
 * pushed in would stand at the edge for nothing in sight.
 */
export function toolbarSpot(box: Rect, size: { w: number; h: number }, room: Rect, others: Rect[], gap: number): Point | null {
  if (!intersects(box, room)) return null
  const x = box.x + box.w / 2 - size.w / 2
  const above = { x, y: box.y - gap - size.h }
  const below = { x, y: box.y + box.h + gap }
  const covered = (p: Point) => others.filter((o) => intersects({ ...p, ...size }, o))
  const fits = (p: Point) => p.y >= room.y && p.y + size.h <= room.y + room.h && covered(p).length === 0
  // A label is passed over, the toolbar still above the selection; a card above is not, which below would be nearer.
  const labels = covered(above)
  const names = labels.length > 0 && labels.every((o) => o.h <= size.h)
  const over = names ? [{ x, y: Math.min(...labels.map((o) => o.y)) - gap - size.h }] : []
  // Slid along, it stays over the selection, so it still reads as the selection's; the side it moves less to first.
  const from = Math.max(box.x, room.x)
  const to = Math.min(box.x + box.w, room.x + room.w) - size.w
  const sideways = names
    ? [Math.min(...labels.map((o) => o.x)) - gap - size.w, Math.max(...labels.map((o) => o.x + o.w)) + gap]
        .filter((v) => v >= from && v <= to)
        .sort((a, b) => Math.abs(a - x) - Math.abs(b - x))
        .map((v) => ({ x: v, y: above.y }))
    : []
  const at = [above, ...over, below, ...sideways].find(fits) ?? above
  const within = (v: number, from: number, to: number) => Math.max(from, Math.min(v, to))
  return { x: within(at.x, room.x, room.x + room.w - size.w), y: within(at.y, room.y, room.y + room.h - size.h) }
}

/**
 * Screen px the selection toolbar keeps off the window's edges: the tool rail at the left and the bars along the top.
 * The bottom has no bar; what stands there (the zoom pill, the minimap, the Agent's line) is kept off where it is.
 */
export const TOOLBAR_EDGE = { left: 64, top: 56, right: 8, bottom: 8, gap: 8 }

/**
 * The room in a `view` window `edge` px inside its sides and `edge.gap` px clear of the inspector `panel` where it rests:
 * left of it while it stands at the right edge, above it while it is a sheet along the bottom. Which one it is is read
 * off the panel, whichever leaves more room, so the room follows wherever the stylesheet puts the line between them.
 */
export function clearOfPanel(
  view: { w: number; h: number },
  edge: { left: number; top: number; right: number; bottom: number; gap: number },
  panel: Rect | null,
): Rect {
  const whole = { x: edge.left, y: edge.top, w: view.w - edge.right - edge.left, h: view.h - edge.bottom - edge.top }
  if (!panel) return whole
  const left = { ...whole, w: panel.x - edge.gap - edge.left }
  const above = { ...whole, h: panel.y - edge.gap - edge.top }
  return Math.max(left.w, 0) * left.h >= Math.max(above.h, 0) * above.w ? left : above
}

/**
 * The part of `room` clear of each of `covers`, things floating over the canvas: for each that reaches into it, the
 * largest of what is left of, right of, above and below it.
 */
export function freeOf(room: Rect, covers: readonly Rect[]): Rect {
  return covers.reduce((r, c) => {
    if (!intersects(r, c)) return r
    const sides = [
      { ...r, w: c.x - r.x },
      { ...r, x: c.x + c.w, w: r.x + r.w - (c.x + c.w) },
      { ...r, h: c.y - r.y },
      { ...r, y: c.y + c.h, h: r.y + r.h - (c.y + c.h) },
    ]
    return sides.reduce((best, s) => (Math.max(s.w, 0) * Math.max(s.h, 0) > best.w * best.h ? s : best), { ...r, w: 0, h: 0 })
  }, room)
}

/** The window width, in px, below which the inspector is a sheet along the bottom (`isSheet` in narrow.ts). */
const SHEET_BELOW = 900

/**
 * Where the inspector rests in a `view` window, as canvas2d.css places it: 320 px wide, 60 px from the top and 16 from
 * the right and bottom, or below SHEET_BELOW a sheet over the bottom 45%. For what must keep clear of it before it is
 * drawn, as a new picture's card that becomes a selected one, or where only the window's size is at hand.
 */
export function inspectorRest(view: { w: number; h: number }): Rect {
  if (view.w < SHEET_BELOW) return { x: 0, y: view.h * 0.55, w: view.w, h: view.h * 0.45 }
  return { x: view.w - 16 - 320, y: 60, w: 320, h: view.h - 76 }
}

/** The least height, in px, worth bringing a card to above a phone's sheet: less would shrink it to a speck. */
const NARROW_ROOM = 96

/**
 * The room a selected card is brought within in a `view` window: `edge` px off the left, top and right, and above
 * `floor` px off the bottom (the minimap's). With a sheet along the bottom, whose top is `sheetTop`, it ends above that
 * instead, but never less than NARROW_ROOM high and never past the window: when even that does not fit above the sheet
 * (a rotated phone), the card may overlap it, which beats shrinking it to a speck.
 */
export function cardRoom(
  view: { w: number; h: number },
  edge: { left: number; top: number; right: number },
  floor: number,
  sheetTop: number | null,
): Rect {
  const bottom = sheetTop === null ? view.h - floor : Math.min(Math.max(sheetTop, edge.top + NARROW_ROOM), view.h)
  return { x: edge.left, y: edge.top, w: view.w - edge.left - edge.right, h: Math.max(bottom - edge.top, 1) }
}

/**
 * The camera that brings `card`, on screen under `cam`, to where it can be used: at zoom `least` or nearer, staying
 * as near as it is, but never nearer than lets all of it fit `room`, zoomed about the card's middle and then moved by
 * `clearOf`. A new picture's description and controls are drawn at the world's scale, so far out they cannot be read.
 */
export function writable(card: Rect, cam: Camera, room: Rect, cover: Rect | null, gap: number, least = 1): Camera {
  const z = Math.min(Math.max(cam.z, least), (cam.z * room.w) / card.w, (cam.z * room.h) / card.h)
  const k = z / cam.z
  const mid = { x: card.x + card.w / 2, y: card.y + card.h / 2 }
  const scaled = { x: mid.x - (card.w * k) / 2, y: mid.y - (card.h * k) / 2, w: card.w * k, h: card.h * k }
  const move = clearOf(scaled, room, cover, gap)
  return { x: mid.x - (mid.x - cam.x) * k + move.x, y: mid.y - (mid.y - cam.y) * k + move.y, z }
}

/** The rect spanned by two corners, in either order. */
export const spanned = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x),
  h: Math.abs(a.y - b.y),
})

/** A port, counted from the top: its place among the inputs of a picture, or of a video. */
export const slot = (port: Socket): number => Math.max(socketsFor('image').indexOf(port), socketsFor('video').indexOf(port))

/** Where a line arriving in `role` ends: on the target's left edge, level with that role's socket (its third). */
const edgeEnd = (to: Rect, role: Role): Point => ({ x: to.x, y: to.y + (to.h * (slot(role) + 0.5)) / 3 })

/**
 * The socket a line dragged to height `y` over `target` snaps to: the nearest of the roles it may take, or the nearest
 * of its `sockets` when it may take none, so the reason can be shown there.
 */
export function socketAt(target: Rect, y: number, usable: readonly Role[], sockets: readonly Role[]): Role {
  const away = (r: Role) => Math.abs(edgeEnd(target, r).y - y)
  return [...(usable.length ? usable : sockets)].sort((a, b) => away(a) - away(b))[0] ?? 'reference'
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
