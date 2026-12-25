/**
 * The camera over the canvas: a pan and a zoom, by which a world point p shows at p·z + (x, y). Looking into a picture
 * flies the same camera up to it (flight.ts), so the canvas never cuts to another view; it faces the canvas throughout,
 * and only what stands out of the picture's plane there shows in perspective (`depthPoint`).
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
 * Where the picture at `rect` shows large in the shape `aspect`, height over width, of the state looked at: about the
 * same middle and as much of the canvas, so it neither jumps nor seems to come nearer.
 */
export function stateBox(rect: Rect, aspect: number): Rect {
  const w = Math.sqrt((rect.w * rect.h) / aspect)
  const h = w * aspect
  return { x: rect.x + (rect.w - w) / 2, y: rect.y + (rect.h - h) / 2, w, h }
}

/** The camera that shows `to` just where `cam` shows `from`, a box of the same shape elsewhere on the canvas. */
export function sameSight(cam: Camera, from: Rect, to: Rect): Camera {
  const z = (cam.z * from.w) / to.w
  const at = toScreen(cam, from)
  return { x: at.x - to.x * z, y: at.y - to.y * z, z }
}

/** How a project first shows when its page loads: all its pictures, or, with none, its middle at 100%. */
export const framing = (content: Rect | null, view: Viewport): Camera =>
  content ? fit(content, view) : { x: view.w / 2, y: view.h / 2, z: 1 }

/** The canvas's CSS perspective, in px: far, so what stands out of a picture's plane in focus keeps its size. */
export const PERSPECTIVE = 3200

/** The CSS transform of the world layer for camera `cam`. */
export const worldTransform = (cam: Camera): string => `translate(${cam.x}px, ${cam.y}px) scale(${cam.z})`

/**
 * Where world point `p`, `z` world px in front of the canvas's plane, shows by camera `cam` in a focus view on a window
 * of size `view`: as `toScreen` has it, then nearer to or further from the window's middle by the canvas's perspective.
 */
export function depthPoint(cam: Camera, p: Point & { z: number }, view: Viewport): Point {
  const at = toScreen(cam, p)
  const k = PERSPECTIVE / (PERSPECTIVE - p.z * cam.z)
  return { x: view.w / 2 + (at.x - view.w / 2) * k, y: view.h / 2 + (at.y - view.h / 2) * k }
}

/** Eases in and out, for the camera's glides and flights. */
export const ease = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
