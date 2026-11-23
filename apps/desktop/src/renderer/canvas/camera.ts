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

/** How the camera sits when a picture is open: tilted back and turned, the picture left of centre, a fifth of the window wide, so its three sheets fit apart. */
const DEPTH = { tilt: 52, turn: -20, anchor: { x: 0.34, y: 0.5 }, share: 0.2 }

/**
 * The CSS transform of the world layer. With `depth` (0–1) and the open picture's rect, the camera swings from the flat
 * view to the tilted one; at 0 the result places every point exactly where the flat camera does.
 */
export function worldTransform(cam: Camera, view: Viewport, open?: { rect: Rect; depth: number }): string {
  if (!open || open.depth <= 0) return `translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`
  const { rect, depth: e } = open
  const c = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  const from = toScreen(cam, c)
  const to = { x: view.w * DEPTH.anchor.x, y: view.h * DEPTH.anchor.y }
  const zOpen = Math.min((view.w * DEPTH.share) / rect.w, (view.h * 0.5) / rect.h)
  const z = cam.z + (zOpen - cam.z) * e
  const x = from.x + (to.x - from.x) * e
  const y = from.y + (to.y - from.y) * e
  return `translate(${x}px, ${y}px) rotateX(${DEPTH.tilt * e}deg) rotateZ(${DEPTH.turn * e}deg) scale(${z}) translate(${-c.x}px, ${-c.y}px)`
}

/** Eases in and out, for the camera's swing. */
export const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
