/**
 * The camera over the canvas. Flat, it is a pan and a zoom: a world point p shows at p·z + (x, y). Opening a picture
 * tilts the same camera into 3D around it, so the canvas never cuts to another view; `depth` 0 is the flat camera
 * exactly, and everything in between is the same scene seen from further round.
 */

export interface Camera {
  x: number
  y: number
  z: number
}

export interface Point {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface Viewport {
  w: number
  h: number
}

export const MIN_ZOOM = 0.05
export const MAX_ZOOM = 8

const clampZoom = (z: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))

/**
 * `z` times `factor`, within the zoom limits. A zoom already past one, as the library's camera can be just after it
 * takes over from a project's, only moves back towards the limits, never onto them in one step.
 */
export const zoomBy = (z: number, factor: number): number => Math.min(Math.max(MAX_ZOOM, z), Math.max(Math.min(MIN_ZOOM, z), z * factor))

export const toWorld = (cam: Camera, p: Point): Point => ({ x: (p.x - cam.x) / cam.z, y: (p.y - cam.y) / cam.z })
export const toScreen = (cam: Camera, p: Point): Point => ({ x: p.x * cam.z + cam.x, y: p.y * cam.z + cam.y })

/** Zooms by `factor` keeping the world point under the screen point `at` where it is. */
export function zoomAt(cam: Camera, at: Point, factor: number): Camera {
  const z = zoomBy(cam.z, factor)
  const k = z / cam.z
  return { x: at.x - (at.x - cam.x) * k, y: at.y - (at.y - cam.y) * k, z }
}

/**
 * Two fingers moved from `prev` to `next`: the camera zooms by how much further apart they are, about their old
 * midpoint, and moves that point to their new midpoint. Steps compose exactly, so moving one finger at a time ends
 * where moving both at once does.
 */
export function pinch(prev: readonly [Point, Point], next: readonly [Point, Point], cam: Camera): Camera {
  const mid = ([a, b]: readonly [Point, Point]): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  const span = ([a, b]: readonly [Point, Point]): number => Math.hypot(a.x - b.x, a.y - b.y)
  const [from, to] = [mid(prev), mid(next)]
  const before = span(prev)
  const zoomed = zoomAt(cam, from, before > 0 ? span(next) / before : 1)
  return { x: zoomed.x + to.x - from.x, y: zoomed.y + to.y - from.y, z: zoomed.z }
}

/** The camera that shows `rect` whole in the middle of the viewport, never zoomed in past `maxZoom`. */
export function fit(rect: Rect, view: Viewport, padding = 96, maxZoom = 1): Camera {
  const z = clampZoom(Math.min(maxZoom, (view.w - 2 * padding) / Math.max(1, rect.w), (view.h - 2 * padding) / Math.max(1, rect.h)))
  return { x: view.w / 2 - (rect.x + rect.w / 2) * z, y: view.h / 2 - (rect.y + rect.h / 2) * z, z }
}

/** How far a rect is grown on each side, in world units. */
export interface Border {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * The camera that shows `rect`, grown by `border`, as large as it fits and centred in `area` of the screen: the frame of
 * a picture being edited, with whatever its chosen step adds around it.
 */
export function fitInto(rect: Rect, area: Rect, border: Border = { left: 0, top: 0, right: 0, bottom: 0 }): Camera {
  const outer = {
    x: rect.x - border.left,
    y: rect.y - border.top,
    w: rect.w + border.left + border.right,
    h: rect.h + border.top + border.bottom,
  }
  const z = clampZoom(Math.min(area.w / outer.w, area.h / outer.h))
  return { x: area.x + area.w / 2 - (outer.x + outer.w / 2) * z, y: area.y + area.h / 2 - (outer.y + outer.h / 2) * z, z }
}

/**
 * The camera that shows `rect` in the middle of `area` of the screen at the zoom it has, zoomed out only as far as `rect`
 * needs to fit: on a phone, the selected picture in the room above its bar.
 */
export function centreIn(cam: Camera, rect: Rect, area: Rect): Camera {
  const z = Math.min(cam.z, fitInto(rect, area).z)
  return { x: area.x + area.w / 2 - (rect.x + rect.w / 2) * z, y: area.y + area.h / 2 - (rect.y + rect.h / 2) * z, z }
}

/**
 * How a project first shows when its page loads: all its pictures, or, with none, its middle at 100%. A flight into a
 * project's island in the library ends on this camera, so the page that loads next starts where the flight stopped.
 */
export const framing = (content: Rect | null, view: Viewport): Camera =>
  content ? fit(content, view) : { x: view.w / 2, y: view.h / 2, z: 1 }

/** The width, in CSS pixels, a detail layer of an open picture is laid out at; the camera shows it `depthScale` times that. */
export const LAYER_WIDTH = 360

/**
 * How many times its laid-out size an open picture's stack and its pulled-out card show: they grow with the window's
 * height, so on a large screen the stack fills it rather than sitting small in the middle.
 */
export const depthScale = (view: Viewport): number => Math.min(1.8, Math.max(1, view.h / 760))

/**
 * Where detail card `i` (1 is the first under the picture) of an open picture sits in the world: at the picture's
 * place, `i` gaps further down the stack as the stack opens, scaled from its laid-out width to the picture's. Scaled in
 * depth too, so the text standing up from the card (FACING) keeps its shape.
 */
export function cardTransform(rect: Rect, i: number, depth: number | string): string {
  const z = typeof depth === 'number' ? `${-i * layerGap(rect) * depth}px` : `calc(${depth} * ${-i * layerGap(rect)}px)`
  const k = rect.w / LAYER_WIDTH
  return `translate3d(${rect.x}px, ${rect.y}px, ${z}) scale3d(${k}, ${k}, ${k})`
}

/** How far apart an open picture's layers sit, in world units: close, so each layer covers only the top of the next. */
const layerGap = (rect: Rect): number => rect.h

/**
 * The card pulled out of an open picture's stack: its width, and how far right of the stack's middle its left edge
 * sits, so it still overlaps the stack like a card half drawn out of a deck.
 */
export const PULLED = { width: 400, from: 90 }

/**
 * Where the layer the camera centres on sits on screen when a picture is open, its stack shown `s` times its laid-out
 * size: on the window's middle line, and left of the middle by half of what the pulled-out card adds on the right, so
 * the stack and that card are centred together.
 */
function depthAnchor(view: Viewport, s: number): Point {
  const pulled = (PULLED.from + PULLED.width) * depthScale(view)
  // A little below the middle: the picture on top is nearer the camera, so it looks bigger and carries a label above it.
  return { x: view.w / 2 - (pulled - (LAYER_WIDTH / 2) * s) / 2, y: view.h / 2 + 40 * s }
}

/** How the camera sits when a picture is open: tilted back and turned a little. */
const DEPTH = { tilt: 40, turn: -10 }

/**
 * What turns the text on an open picture's cards back to face the camera, as the world turns by `var(--depth)` of the
 * way: the camera's turn and tilt undone, in the reverse order. Drawn in the tilted card's plane, text is skewed and
 * soft; facing the camera, it stands up from the card, sharp.
 */
export const FACING = `rotateZ(calc(var(--depth) * ${-DEPTH.turn}deg)) rotateX(calc(var(--depth) * ${-DEPTH.tilt}deg))`

/** The canvas's CSS perspective, in px: far, so the layers of an open picture look the same size however near they are. */
export const PERSPECTIVE = 3200

/** Space, in px, the whole stack of an open picture keeps from the window's top and bottom when it fits. */
const STACK_MARGIN = 72

/** The least share of its laid-out size a stack is shrunk to so that it fits: smaller, its cards' text would not read. */
const LEAST_STACK = 0.45

/** The largest scale at which the stack of `count` layers of `rect`'s shape, tilted back, fits in the window's height. */
function fittingScale(rect: Rect, view: Viewport, count: number): number {
  const card = (LAYER_WIDTH * rect.h) / rect.w
  const tilt = (DEPTH.tilt * Math.PI) / 180
  return (view.h - 2 * STACK_MARGIN) / ((count - 1) * card * Math.sin(tilt) + card * Math.cos(tilt))
}

/**
 * How many times its laid-out size an open picture's stack of `count` layers shows: `depthScale`, or less so that the
 * whole stack fits in the window, down to `LEAST_STACK`.
 */
const stackScale = (rect: Rect, view: Viewport, count: number): number =>
  Math.min(depthScale(view), Math.max(LEAST_STACK, fittingScale(rect, view, count)))

/**
 * The layer the camera centres on. While the whole stack of `count` layers fits in the window, that is its middle, so
 * the camera stands still and the stack sits centred; otherwise it is the layer in focus, and the camera follows it.
 */
const centredLayer = (rect: Rect, view: Viewport, focus: number, count: number): number =>
  fittingScale(rect, view, count) >= LEAST_STACK ? (count - 1) / 2 : focus

/**
 * The CSS transform of the world layer. With `depth` (0–1) and the open picture's rect, the camera swings from the flat
 * view to the tilted one; at 0 the result places every point exactly where the flat camera does. `focus` is the layer,
 * counted from the top of the stack of `count`, that the user is on; between whole numbers the camera is between two.
 */
export function worldTransform(cam: Camera, view: Viewport, open?: { rect: Rect; depth: number; focus: number; count: number }): string {
  if (!open || open.depth <= 0) return `translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`
  const { rect, depth: e, focus, count } = open
  const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  const from = toScreen(cam, c)
  const s = stackScale(rect, view, count)
  const to = depthAnchor(view, s)
  const z = cam.z + ((LAYER_WIDTH * s) / rect.w - cam.z) * e
  const x = from.x + (to.x - from.x) * e
  const y = from.y + (to.y - from.y) * e
  const lift = centredLayer(rect, view, focus, count) * layerGap(rect) * e
  return `translate(${x}px, ${y}px) rotateX(${DEPTH.tilt * e}deg) rotateZ(${DEPTH.turn * e}deg) scale3d(${z}, ${z}, ${z}) translateZ(${lift}px) translate(${-c.x}px, ${-c.y}px)`
}

/** How far the 2D canvas's camera tilts back and turns when it looks into a picture: less than DEPTH, so the cards' text still reads. */
const FOCUS_TURN = { tilt: 28, turn: -8 }

/**
 * The flat part of the 2D canvas's camera `e` (0–1) of the way from `from` to `to`: where the point `centre` shows on
 * screen, moving in a straight line, and the zoom, changing by the same factor each step so it never seems to rush.
 */
export function focusSwing(from: Camera, to: Camera, centre: Point, e: number): { at: Point; z: number } {
  const a = toScreen(from, centre)
  const b = toScreen(to, centre)
  return { at: { x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e }, z: from.z * (to.z / from.z) ** e }
}

/**
 * The world layer's transform while the 2D canvas looks into the picture whose middle is `centre`, `e` (0–1) of the way
 * from the flat camera `from` to `to`, tilting about the picture as it goes when `tilted`. At 0 it places every point
 * where `from` does, so opening and closing the focus view is one move of the camera.
 */
export function focusTransform(from: Camera, to: Camera, centre: Point, e: number, tilted: boolean): string {
  const { at, z } = focusSwing(from, to, centre, e)
  const t = tilted ? e : 0
  return `translate(${at.x}px, ${at.y}px) rotateX(${FOCUS_TURN.tilt * t}deg) rotateZ(${FOCUS_TURN.turn * t}deg) scale3d(${z}, ${z}, ${z}) translate(${-centre.x}px, ${-centre.y}px)`
}

/**
 * Where world point `p`, `z` world px out of the picture's plane, shows on the window of size `view` once the 2D canvas
 * has tilted into the focus view about `centre` with the camera `cam`: focusTransform at its end, then the canvas's
 * perspective about the window's middle.
 */
export function tiltedPoint(cam: Camera, centre: Point, p: Point & { z: number }, view: Viewport): Point {
  const [tilt, turn] = [(FOCUS_TURN.tilt * Math.PI) / 180, (FOCUS_TURN.turn * Math.PI) / 180]
  const [x, y, z] = [(p.x - centre.x) * cam.z, (p.y - centre.y) * cam.z, p.z * cam.z]
  // CSS applies a transform's functions from the right: the turn about the screen's axis, then the tilt back.
  const [tx, ty] = [x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn)]
  const [sy, sz] = [ty * Math.cos(tilt) - z * Math.sin(tilt), ty * Math.sin(tilt) + z * Math.cos(tilt)]
  const at = toScreen(cam, centre)
  const k = PERSPECTIVE / (PERSPECTIVE - sz)
  return { x: view.w / 2 + (at.x + tx - view.w / 2) * k, y: view.h / 2 + (at.y + sy - view.h / 2) * k }
}

/** Eases in and out, for the camera's swing. */
export const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)

/**
 * Where on screen the middle of detail card `i` of the open picture shows once the camera is at rest on layer `focus`:
 * the world and card transforms, then the canvas's perspective about the middle of the window.
 */
export function cardCentre(cam: Camera, view: Viewport, rect: Rect, i: number, focus: number, count: number): Point {
  const world = new DOMMatrix(worldTransform(cam, view, { rect, depth: 1, focus, count }))
  const p = world
    .multiply(new DOMMatrix(cardTransform(rect, i, 1)))
    .transformPoint(new DOMPoint(LAYER_WIDTH / 2, (LAYER_WIDTH * rect.h) / rect.w / 2))
  const k = PERSPECTIVE / (PERSPECTIVE - p.z)
  return { x: view.w / 2 + (p.x - view.w / 2) * k, y: view.h / 2 + (p.y - view.h / 2) * k }
}
