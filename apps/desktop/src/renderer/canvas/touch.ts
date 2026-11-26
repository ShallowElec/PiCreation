/** What a finger on the canvas makes of a press: a tap, a drag or a long press, and when two taps are a double tap. */
import type { Point } from './camera'

/** How far, in screen pixels, a finger may wander and still be pressing where it went down: fingers are less exact than a mouse. */
export const TOUCH_SLOP = 8
/** How long, in ms, a finger held still makes a long press, which is what the right button's press is. */
const LONG_PRESS = 500
/** How soon, in ms, after one tap a second one has to come down, and how near it, in px, to make a double tap. */
const DOUBLE_TAP = { ms: 300, px: 24 }

export interface Stamp {
  at: Point
  t: number
}

/**
 * What a finger that went down at `down` and is at `now` makes: a long press once held for LONG_PRESS, before that a
 * drag once it has wandered past TOUCH_SLOP, and a tap otherwise. It is asked until the answer is not a tap.
 */
export function press(down: Stamp, now: Stamp): 'tap' | 'drag' | 'held' {
  if (now.t - down.t >= LONG_PRESS) return 'held'
  return Math.hypot(now.at.x - down.at.x, now.at.y - down.at.y) > TOUCH_SLOP ? 'drag' : 'tap'
}

/** Whether a tap that came down at `second` makes a double tap with one let go at `first`. */
export const isDoubleTap = (first: Stamp, second: Stamp): boolean =>
  second.t - first.t <= DOUBLE_TAP.ms && Math.hypot(second.at.x - first.at.x, second.at.y - first.at.y) <= DOUBLE_TAP.px
