/**
 * How the 2D canvas's camera flies into a picture's focus view and out again: along van Wijk and Nuij's path, which
 * zooms out on the way and back in so that the screen moves at about one speed however far and deep the flight goes
 * ("Smooth and efficient zooming and panning", 2003, the path d3-zoom flies too), and then tilts.
 */
import { ease, FOCUS_TURN, toScreen, type Camera, type Point, type Viewport } from './camera'

/** How much the path zooms out on the way: van Wijk and Nuij found √2 the most comfortable to follow. */
const RHO = Math.SQRT2

/**
 * The flat cameras along the flight from `from` to `to` in a window of `viewport`, by `u` from 0 to 1, each share of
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

/** How long, in ms, the camera flies into a focus view and how long it then tilts; a tilt of 0 does not tilt. */
export interface Swing {
  fly: number
  tilt: number
}

/** Into a picture: a flight, then the turn into 3D (design §6.1). */
export const FOCUS_SWING: Swing = { fly: 600, tilt: 360 }

/** `swing` stretched or shrunk to last `ms` in all, its flight and its tilt keeping their shares. */
export const swingOver = (swing: Swing, ms: number): Swing => {
  const k = ms / (swing.fly + swing.tilt)
  return { fly: swing.fly * k, tilt: swing.tilt * k }
}

/**
 * How far along its flight and its tilt the camera is, each eased from 0 to 1, at `depth` (0–1) of `swing`'s time:
 * the flight first, and the tilt only once the flight has landed. Going out, the same backwards.
 */
export function swingAt(swing: Swing, depth: number): { fly: number; tilt: number } {
  const t = Math.min(1, Math.max(0, depth)) * (swing.fly + swing.tilt)
  return {
    fly: swing.fly > 0 ? ease(Math.min(1, t / swing.fly)) : 1,
    tilt: swing.tilt > 0 ? ease(Math.max(0, (t - swing.fly) / swing.tilt)) : 0,
  }
}

/** Whether, at `depth` of `swing`, the camera is still flying rather than at rest or tilting. */
export const flying = (swing: Swing, depth: number): boolean => depth > 0 && depth * (swing.fly + swing.tilt) < swing.fly

/**
 * The world layer's transform while the 2D canvas looks into the picture whose middle is `centre`, `depth` (0–1) of
 * `swing`'s time from the flat camera `from` to `to`: along the flight, then tilting about the picture when `tilted`. At
 * 0 it places every point where `from` does, so opening and closing the focus view is one move of the camera.
 */
export function focusTransform(
  from: Camera,
  to: Camera,
  centre: Point,
  depth: number,
  viewport: Viewport,
  swing: Swing,
  tilted: boolean,
): string {
  const along = swingAt(swing, depth)
  // The 3D view turned off or on while the view is open lays it out flat or tilted at once (FocusScene.tsx), so the
  // tilt follows that, not the swing the view opened with; one that opened flat has no time to tilt in and tilts as it flies.
  const tilt = !tilted ? 0 : swing.tilt > 0 ? along.tilt : along.fly
  const cam = zoomPath(from, to, viewport)(along.fly)
  const at = toScreen(cam, centre)
  const z = cam.z
  return `translate(${at.x}px, ${at.y}px) rotateX(${FOCUS_TURN.tilt * tilt}deg) rotateZ(${FOCUS_TURN.turn * tilt}deg) scale3d(${z}, ${z}, ${z}) translate(${-centre.x}px, ${-centre.y}px)`
}
