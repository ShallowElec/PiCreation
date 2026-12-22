/**
 * How the canvas's camera flies into a picture's focus view and out again: along van Wijk and Nuij's path, which
 * zooms out on the way and back in so that the screen moves at about one speed however far and deep the flight goes
 * ("Smooth and efficient zooming and panning", 2003, the path d3-zoom flies too).
 */
import type { Camera, Viewport } from './camera'

/** How much the path zooms out on the way: van Wijk and Nuij found √2 the most comfortable to follow. */
const RHO = Math.SQRT2

/**
 * The cameras along the flight from `from` to `to` in a window of `viewport`, by `u` from 0 to 1, each share of
 * `u` the same share of the path's length as the eye sees it. The window's middle moves on the straight line between
 * its two ends; the zoom follows from it.
 */
export function zoomPath(from: Camera, to: Camera, viewport: Viewport): (u: number) => Camera {
  // A camera as the world point in the window's middle and how much of the world the window's width shows.
  const middle = (c: Camera) => ({ x: (viewport.w / 2 - c.x) / c.z, y: (viewport.h / 2 - c.y) / c.z, w: viewport.w / c.z })
  const a = middle(from)
  const b = middle(to)
  const [dx, dy] = [b.x - a.x, b.y - a.y]
  const d = Math.hypot(dx, dy)
  const camera = (x: number, y: number, w: number): Camera => {
    const z = viewport.w / w
    return { x: viewport.w / 2 - x * z, y: viewport.h / 2 - y * z, z }
  }
  // In place, the path is a zoom alone, by the same factor in each equal step.
  if (d < 1e-6) return (u) => (u <= 0 ? from : u >= 1 ? to : camera(a.x + dx * u, a.y + dy * u, a.w * (b.w / a.w) ** u))
  const r = (i: 0 | 1) => {
    const [w, sign] = i === 0 ? [a.w, 1] : [b.w, -1]
    const k = (b.w * b.w - a.w * a.w + sign * RHO ** 4 * d * d) / (2 * w * RHO * RHO * d)
    return Math.log(Math.sqrt(k * k + 1) - k)
  }
  const [r0, r1] = [r(0), r(1)]
  const length = (r1 - r0) / RHO
  return (u) => {
    // Its ends exactly, so a flight lands on the camera it was sent to, not one rounded near it.
    if (u <= 0) return from
    if (u >= 1) return to
    const s = RHO * u * length + r0
    const along = (a.w / (RHO * RHO * d)) * (Math.cosh(r0) * Math.tanh(s) - Math.sinh(r0))
    return camera(a.x + dx * along, a.y + dy * along, (a.w * Math.cosh(r0)) / Math.cosh(s))
  }
}

/**
 * The world layer's transform while the canvas looks into a picture, `depth` (0–1) along the flight from the canvas's
 * camera `from` to the focus view's `to`. At 0 it places every point where `from` does, so opening and closing the focus
 * view is one move of the camera. It scales depth too, or what stands out of the picture's plane would keep its distance
 * from it at every zoom.
 */
export function focusTransform(from: Camera, to: Camera, depth: number, viewport: Viewport): string {
  const { x, y, z } = zoomPath(from, to, viewport)(depth)
  return `translate(${x}px, ${y}px) scale3d(${z}, ${z}, ${z})`
}
