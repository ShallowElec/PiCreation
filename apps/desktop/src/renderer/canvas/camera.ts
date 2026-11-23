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

const MIN_ZOOM = 0.05
export const MAX_ZOOM = 8

const clampZoom = (z: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z))

export const toWorld = (cam: Camera, p: Point): Point => ({ x: (p.x - cam.x) / cam.z, y: (p.y - cam.y) / cam.z })
export const toScreen = (cam: Camera, p: Point): Point => ({ x: p.x * cam.z + cam.x, y: p.y * cam.z + cam.y })

/** Zooms by `factor` keeping the world point under the screen point `at` where it is. */
export function zoomAt(cam: Camera, at: Point, factor: number): Camera {
  const z = clampZoom(cam.z * factor)
  const k = z / cam.z
  return { x: at.x - (at.x - cam.x) * k, y: at.y - (at.y - cam.y) * k, z }
}

/** The camera that shows `rect` whole in the middle of the viewport, never zoomed in past `maxZoom`. */
export function fit(rect: Rect, view: Viewport, padding = 96, maxZoom = 1): Camera {
  const z = clampZoom(Math.min(maxZoom, (view.w - 2 * padding) / Math.max(1, rect.w), (view.h - 2 * padding) / Math.max(1, rect.h)))
  return { x: view.w / 2 - (rect.x + rect.w / 2) * z, y: view.h / 2 - (rect.y + rect.h / 2) * z, z }
}

/** The width, in CSS pixels, a detail layer of an open picture is laid out at; the camera shows it at about that size. */
export const LAYER_WIDTH = 440

/** How far apart an open picture's layers sit, in world units: enough that no layer hides the next, plus air. */
export const layerGap = (rect: Rect): number => Math.max(rect.h, rect.w * 0.8) * 1.2

/**
 * How the camera sits when a picture is open: tilted back and turned a little, the layer in focus below the
 * middle of the window, its detail layers about as wide as they are laid out.
 */
const DEPTH = { tilt: 50, turn: -14, anchor: { x: 0.46, y: 0.62 } }

/**
 * The CSS transform of the world layer. With `depth` (0–1) and the open picture's rect, the camera swings from the flat
 * view to the tilted one; at 0 the result places every point exactly where the flat camera does. `focus` is the layer,
 * counted from the top of the stack, that sits at the anchor; between whole numbers the camera is between two layers.
 */
export function worldTransform(cam: Camera, view: Viewport, open?: { rect: Rect; depth: number; focus: number }): string {
  if (!open || open.depth <= 0) return `translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`
  const { rect, depth: e, focus } = open
  const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  const from = toScreen(cam, c)
  const to = { x: view.w * DEPTH.anchor.x, y: view.h * DEPTH.anchor.y }
  const z = cam.z + (LAYER_WIDTH / rect.w - cam.z) * e
  const x = from.x + (to.x - from.x) * e
  const y = from.y + (to.y - from.y) * e
  const lift = focus * layerGap(rect) * e
  return `translate(${x}px, ${y}px) rotateX(${DEPTH.tilt * e}deg) rotateZ(${DEPTH.turn * e}deg) scale3d(${z}, ${z}, ${z}) translateZ(${lift}px) translate(${-c.x}px, ${-c.y}px)`
}

/** Eases in and out, for the camera's swing. */
export const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
