/**
 * What the minimap shows, worked out apart from drawing it: the part of the world it covers, the pictures and frames in
 * it, arrows on its rim for what lies far outside, and what is under a point. A stray picture far away would shrink
 * everything else to dots if the map covered it too, so the map covers where most things are and points at the rest.
 */
import type { Preferences, RunState } from '@picreation/kernel/shared/api'
import { toWorld, type Camera, type Point, type Rect, type Viewport } from './camera'
import { bounds as boundsOf, intersects } from './geometry'
import { runLook } from './runLook'
import { createIndex, type SpatialIndex } from './spatial'

/** What a block's colour says; liked is apart, since a liked picture can also be running or selected. */
export type BlockState = 'idle' | 'selected' | 'running' | 'failed'

/**
 * A picture's state on the map: failing and being made (or waiting to be) say more than being selected. A run the app
 * was closed on did not fail, and one held after a restart is not being made (`runLook`).
 */
export function blockState(run: RunState | undefined, selected: boolean): BlockState {
  const look = run && runLook(run)
  if (look === 'failed') return 'failed'
  if (look === 'queued' || look === 'running') return 'running'
  return selected ? 'selected' : 'idle'
}

export interface MapPicture {
  id: string
  rect: Rect
  state: BlockState
  liked: boolean
}

export interface MapFrame {
  id: string
  box: Rect
  name: string
}

/** Pictures far outside the map in one of eight directions: an arrow on the rim, and where clicking it goes. */
export interface Outlier {
  /** The direction's middle, in radians from the map's middle: 0 is to the right, π/2 down. */
  angle: number
  count: number
  /** The world box around them. */
  target: Rect
}

export interface MapModel {
  /** Changes when, and only when, what the static layer draws changes; the camera is not part of it. */
  version: number
  /** The world area the map covers, of the window's shape. */
  bounds: Rect
  blocks: MapPicture[]
  frames: MapFrame[]
  outliers: Outlier[]
  index: SpatialIndex
}

/** The share of the centres left out at each end: what is past it is too few to stretch the map for. */
const TRIM = 0.05
/** How many windows (at zoom 1) the map covers at least, either way, around content that fills more than one. */
const MIN_EXTENT = 3
/** How many times its own size the map frames little content at, so it takes about half the map. */
const ROOM = 2
/**
 * How many windows (at zoom 1) the map covers at least, either way, however little is on it: the window's area at
 * zoom 1 then takes half the map, leaving room on each side to click past it and to pan before it reaches the rim.
 */
const FLOOR_EXTENT = 2
/** A gap between pictures, in windows at zoom 1, that can part the work from what lies beyond; shorter gaps never do. */
const GAP = 3
/** The smallest a typical block may be drawn, in map px: past it, the map would only show dots. */
const MIN_BLOCK = 4
/** The share of the window the map may take. */
const MAX_AREA = 0.1
/** The largest map, in CSS px. */
const MAX_SIZE = { w: 240, h: 160 }
/** How far in from the rim an arrow sits, in map px. */
const ARROW_INSET = 9
/** How far from an arrow, in map px, a click still counts as on it. */
const ARROW_REACH = 10

const SECTORS = 8
const SECTOR = (2 * Math.PI) / SECTORS

const centre = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 })

/**
 * The range on one axis where most of `values` lie. Within the trimmed ends, gaps wider than `gap` part the values
 * into groups; the map starts on the largest group and takes in its neighbours, nearest first, while the span stays
 * within `widest`. So a stray is cut off only when covering it would leave the rest too small to read, and dense work,
 * however wide, is never cut. Trimming alone keeps every value of a small set, so a single stray would still count.
 */
function mainSpan(values: number[], gap: number, widest: number): [number, number] {
  const v = values.toSorted((a, b) => a - b)
  const last = v.length - 1
  const groups: [number, number][] = []
  for (let i = Math.floor(TRIM * last); i <= Math.ceil((1 - TRIM) * last); i++) {
    const g = groups.at(-1)
    if (g && v[i]! - v[g[1]]! <= gap) g[1] = i
    else groups.push([i, i])
  }
  let at = 0
  groups.forEach(([a, b], n) => {
    if (b - a > groups[at]![1] - groups[at]![0]) at = n
  })
  let [l, r] = [at, at]
  for (;;) {
    const left = l > 0 ? v[groups[r]![1]]! - v[groups[l - 1]![0]]! : Infinity
    const right = r < groups.length - 1 ? v[groups[r + 1]![1]]! - v[groups[l]![0]]! : Infinity
    if (Math.min(left, right) > widest) break
    if (left <= right) l--
    else r++
  }
  return [v[groups[l]![0]]!, v[groups[r]![1]]!]
}

/** `r` grown about its middle to at least `w` × `h`. */
function atLeast(r: Rect, w: number, h: number): Rect {
  const [nw, nh] = [Math.max(r.w, w), Math.max(r.h, h)]
  return { x: r.x - (nw - r.w) / 2, y: r.y - (nh - r.h) / 2, w: nw, h: nh }
}

/**
 * How wide the map is, on one axis, around content `c` wide in a window `v` wide. Wide content gets half a window of
 * room on each side, and the map at least MIN_EXTENT windows. Under one and a half windows that would leave the content
 * a speck in an empty map, so it is framed at ROOM times its size instead, though never tighter than FLOOR_EXTENT windows,
 * so the window's area at zoom 1 still has room around it.
 */
function extent(c: number, v: number): number {
  return Math.max(FLOOR_EXTENT * v, Math.min(ROOM * c, Math.max(c + v, MIN_EXTENT * v)))
}

/** FNV-1a over `text`: a version that two different layouts share once in four billion changes. */
function hash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return h >>> 0
}

const rectKey = (r: Rect) => `${r.x},${r.y},${r.w},${r.h}`

/**
 * The map of `pictures` and `frames` for a window `viewport`, which also takes in the world rect `sight`, the window's
 * part of the world or more (`sightFor`), when it is given.
 */
export function mapModel({
  pictures,
  frames,
  viewport,
  sight,
}: {
  pictures: MapPicture[]
  frames: MapFrame[]
  viewport: Viewport
  sight?: Rect
}): MapModel {
  const { w: vw, h: vh } = viewport
  const rects = [...pictures.map((p) => p.rect), ...frames.map((f) => f.box)]
  const centres = rects.map(centre)
  let content: Rect = { x: 0, y: 0, w: 0, h: 0 }
  if (centres.length) {
    // How wide the map may get with a typical block still MIN_BLOCK px, less the windows added around the core below.
    const sizes = rects.map((r) => Math.sqrt(r.w * r.h)).toSorted((a, b) => a - b)
    const legible = sizes[Math.floor(sizes.length / 2)]! / MIN_BLOCK
    const size = mapSize(viewport)
    const [x0, x1] = mainSpan(
      centres.map((c) => c.x),
      GAP * vw,
      legible * size.w - 3 * vw,
    )
    const [y0, y1] = mainSpan(
      centres.map((c) => c.y),
      GAP * vh,
      legible * size.h - 3 * vh,
    )
    const core = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    const near = { x: core.x - vw, y: core.y - vh, w: core.w + 2 * vw, h: core.h + 2 * vh }
    content = boundsOf([core, ...rects.filter((r) => intersects(r, near))]) ?? core
  }
  const around = atLeast({ ...centre(content), w: 0, h: 0 }, extent(content.w, vw), extent(content.h, vh))
  const grown = sight ? boundsOf([around, sight])! : around
  // The map has the window's shape, so a fit of the bounds fills it.
  const aspect = vw / vh
  const bounds = atLeast(grown, grown.h * aspect, grown.w / aspect)

  const blocks: MapPicture[] = []
  const far = new Map<number, Rect[]>()
  const middle = centre(bounds)
  for (const p of pictures) {
    if (intersects(p.rect, bounds)) {
      blocks.push(p)
      continue
    }
    const c = centre(p.rect)
    const sector = (Math.round(Math.atan2(c.y - middle.y, c.x - middle.x) / SECTOR) + SECTORS) % SECTORS
    far.set(sector, [...(far.get(sector) ?? []), p.rect])
  }
  const outliers = [...far.entries()]
    .sort(([a], [b]) => a - b)
    .map(([sector, rs]) => ({ angle: sector * SECTOR, count: rs.length, target: boundsOf(rs)! }))
  const shown = frames.filter((f) => intersects(f.box, bounds))
  const version = hash(
    [
      `${vw}x${vh}`,
      rectKey(bounds),
      ...pictures.map((p) => `p${p.id}:${rectKey(p.rect)}:${p.state}:${p.liked ? 1 : 0}`),
      ...frames.map((f) => `f${f.id}:${rectKey(f.box)}:${f.name}`),
    ].join('|'),
  )
  return { version, bounds, blocks, frames: shown, outliers, index: createIndex(blocks.map((b) => ({ id: b.id, rect: b.rect }))) }
}

/**
 * The picture at world `point`, or within `slop` of it, the one drawn last on top; else null. Frames are left out: a
 * click on the empty part of a large frame should glide there, not fit the whole frame.
 */
export function hit(model: MapModel, point: Point, slop = 0): { id: string; rect: Rect } | null {
  const ids = model.index.query({ x: point.x - slop, y: point.y - slop, w: 2 * slop, h: 2 * slop })
  const id = slop > 0 ? ids.at(-1) : model.index.at(point).at(-1)
  const block = id === undefined ? undefined : model.blocks.find((b) => b.id === id)
  return block ? { id: block.id, rect: block.rect } : null
}

/** The map's size on screen for a window `viewport`: the window's shape, small enough for MAX_AREA and MAX_SIZE. */
export function mapSize(viewport: Viewport): Viewport {
  const k = Math.min(Math.sqrt(MAX_AREA), MAX_SIZE.w / viewport.w, MAX_SIZE.h / viewport.h)
  return { w: Math.round(viewport.w * k), h: Math.round(viewport.h * k) }
}

/** Map px per world unit for a map of `size`; a map point is (world − bounds corner) × k. */
export const scaleOf = (model: MapModel, size: Viewport): number => Math.min(size.w / model.bounds.w, size.h / model.bounds.h)

export const toMap = (model: MapModel, size: Viewport, p: Point): Point => {
  const k = scaleOf(model, size)
  return { x: (p.x - model.bounds.x) * k, y: (p.y - model.bounds.y) * k }
}

export const fromMap = (model: MapModel, size: Viewport, p: Point): Point => {
  const k = scaleOf(model, size)
  return { x: model.bounds.x + p.x / k, y: model.bounds.y + p.y / k }
}

/** The window's part of the world for a `camera` over a window `viewport`. */
export function sightOf(camera: Camera, viewport: Viewport): Rect {
  return { ...toWorld(camera, { x: 0, y: 0 }), w: viewport.w / camera.z, h: viewport.h / camera.z }
}

const holds = (outer: Rect, r: Rect): boolean =>
  r.x >= outer.x && r.y >= outer.y && r.x + r.w <= outer.x + outer.w && r.y + r.h <= outer.y + outer.h

/**
 * What the map takes in besides the work (`mapModel`'s `sight`) while the window sees `seen`, so the map always shows
 * where the window is: nothing while the map of the work alone, `own`, holds the window; what it took in before, `was`,
 * while the map grown by that, `grown`, still holds it, so a pan does not rebuild the map at each step; else the window
 * with half of itself around it, for the pan to go on into.
 */
export function sightFor(seen: Rect, own: Rect, was: Rect | null, grown: Rect): Rect | null {
  if (holds(own, seen)) return null
  if (was && holds(grown, seen)) return was
  return { x: seen.x - seen.w / 2, y: seen.y - seen.h / 2, w: seen.w * 2, h: seen.h * 2 }
}

/** The window's part of the world, as a rect on a map of `size`; it can lie partly or wholly off the map. */
export function viewOnMap(model: MapModel, size: Viewport, camera: Camera, viewport: Viewport): Rect {
  const k = scaleOf(model, size)
  const corner = toMap(model, size, toWorld(camera, { x: 0, y: 0 }))
  return { x: corner.x, y: corner.y, w: (viewport.w / camera.z) * k, h: (viewport.h / camera.z) * k }
}

/** Where on a map of `size` the arrow pointing at `angle` sits: on the rim, inset a little, on the ray from the middle. */
export function arrowAt(angle: number, size: Viewport): Point {
  const [hw, hh] = [size.w / 2 - ARROW_INSET, size.h / 2 - ARROW_INSET]
  const [dx, dy] = [Math.cos(angle), Math.sin(angle)]
  const t = Math.min(Math.abs(dx) > 1e-9 ? hw / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? hh / Math.abs(dy) : Infinity)
  return { x: size.w / 2 + dx * t, y: size.h / 2 + dy * t }
}

/** The outlier whose arrow is at map point `p`, if any. */
export function outlierAt(model: MapModel, size: Viewport, p: Point): Outlier | null {
  return (
    model.outliers.find((o) => {
      const a = arrowAt(o.angle, size)
      return Math.hypot(a.x - p.x, a.y - p.y) <= ARROW_REACH
    }) ?? null
  )
}

/**
 * A window smaller than this either way, in px, leaves the cards too little room for the map to take a corner of it: the
 * smallest window, 1024×640, is, and so is a 1280×800 laptop's, beside the inspector; a 1366×700 one is not.
 */
const SMALL_WINDOW = { w: 1300, h: 680 }

/**
 * Whether the map is open. `auto` opens it only once the content no longer fits the window at half size: with a few
 * pictures there is nothing to find, and it would only cover the canvas. In a small window it stays folded into its
 * toggle on the zoom pill.
 */
export function mapShown(
  setting: Preferences['minimap'],
  content: { pictures: readonly { rect: Rect }[]; frames: readonly { box: Rect }[] },
  viewport: Viewport,
): boolean {
  if (setting !== 'auto') return setting === 'shown'
  if (viewport.w < SMALL_WINDOW.w || viewport.h < SMALL_WINDOW.h) return false
  const box = boundsOf([...content.pictures.map((p) => p.rect), ...content.frames.map((f) => f.box)])
  return !!box && (box.w / 2 > viewport.w || box.h / 2 > viewport.h)
}
