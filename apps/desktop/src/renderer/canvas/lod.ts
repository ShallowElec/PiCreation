/**
 * Semantic zoom: how much of a picture is drawn for the width it takes on screen. Far away a picture is a landmark, not
 * something to work on, so it sheds what costs frames and what cannot be read at that size: the older results peeking
 * out, then its port, veil and status line, until it is a single coloured dot.
 */

/**
 * - `full`: everything.
 * - `thumb`: no older results peeking out.
 * - `block`: a card with its smallest thumbnail, no port, no veil and no status line.
 * - `dot`: one coloured box that says its state.
 */
export type Lod = 'full' | 'thumb' | 'block' | 'dot'

/** Screen widths, in CSS pixels, from which a picture is drawn in each level. */
const FULL_FROM = 160
const THUMB_FROM = 48
const BLOCK_FROM = 12

/**
 * Below this zoom frame names grow a step, so the groups stay readable landmarks when the pictures are blocks and dots.
 * Above it they keep the same size on screen at every zoom.
 */
export const TITLES_GROW_BELOW = 0.25

/**
 * The level a picture `screenWidth` CSS pixels wide is drawn at. A `held` picture (selected, open, being dragged, or
 * the target of a line or file being dropped) is being worked on, so it keeps its bar, its status, its port and its
 * sockets at any zoom: it never drops below `thumb`.
 */
export function lodOf(screenWidth: number, held = false): Lod {
  if (screenWidth >= FULL_FROM) return 'full'
  if (screenWidth >= THUMB_FROM || held) return 'thumb'
  return screenWidth >= BLOCK_FROM ? 'block' : 'dot'
}

/** A level too small to show more than what the picture is: lines between two of them drop their tags and flow. */
export const isFar = (lod: Lod): boolean => lod === 'block' || lod === 'dot'
