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

/**
 * The 2D canvas's levels of detail for a node card (the `canvas2d` preference):
 * - `full`: the title row, the media and the prompt.
 * - `compact`: the title row drawn twice as large, the media and its state; no prompt.
 * - `block`: the media at its smallest thumbnail over a bar in the state's colour; no title or text.
 * - `dot`: one rounded box, ringed in the state's colour while busy or failed.
 */
export type Tier = 'full' | 'compact' | 'block' | 'dot'

/** The on-screen width, in CSS pixels, from which a card is drawn at each tier, largest first. */
const TIER_FROM: readonly (readonly [Tier, number])[] = [
  ['full', 220],
  ['compact', 110],
  ['block', 36],
  ['dot', 0],
]

/**
 * How far past a bound, as a share of it, a card's width must go before the card leaves the tier it is in, so a zoom
 * that stops near a bound does not flip the cards there back and forth.
 */
const SLACK = 0.1

/**
 * The tier a card `screenWidth` CSS pixels wide is drawn at, having been at `previous`. A `held` card (selected, being
 * dragged, or the target of a line or file being dropped) is being worked on, so it never drops below `compact`.
 */
export function tierOf(screenWidth: number, previous?: Tier, held = false): Tier {
  const at = TIER_FROM.findIndex(([tier]) => tier === previous)
  const from = TIER_FROM[at]?.[1] ?? Infinity
  const upTo = TIER_FROM[at - 1]?.[1] ?? Infinity
  const tier =
    previous !== undefined && screenWidth >= from * (1 - SLACK) && screenWidth < upTo * (1 + SLACK)
      ? previous
      : (TIER_FROM.find(([, least]) => screenWidth >= least)?.[0] ?? 'dot')
  return held && (tier === 'block' || tier === 'dot') ? 'compact' : tier
}

/**
 * The tier each node card was last drawn at. NodesLayer chooses a card's next tier from it, with hysteresis, and what
 * sits by a card, as its recipe bar does, reads it, so it sits by the card as drawn rather than by the zoom as it is.
 */
export class CardTiers {
  private readonly drawn = new Map<string, Tier>()
  private readonly listeners = new Set<() => void>()

  /** The tier card `id`, `screenWidth` CSS px wide on screen, is drawn at now (`tierOf`). */
  draw(id: string, screenWidth: number, held: boolean): Tier {
    const tier = tierOf(screenWidth, this.drawn.get(id), held)
    this.drawn.set(id, tier)
    return tier
  }

  /** Node `id` is drawn, but not as a card. */
  forget(id: string): void {
    this.drawn.delete(id)
  }

  /** The tier card `id` is drawn at; undefined while it is not drawn as a card. */
  readonly of = (id: string): Tier | undefined => this.drawn.get(id)

  /** Tells those reading a tier that the cards have been drawn again, once they are on the page. */
  drew(): void {
    for (const listener of this.listeners) listener()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
