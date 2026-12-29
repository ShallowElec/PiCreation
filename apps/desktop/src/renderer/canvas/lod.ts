/**
 * Semantic zoom: how much of a picture is drawn for the width it takes on screen. Far away a picture is a landmark, not
 * something to work on, so it sheds what costs frames and what cannot be read at that size: the older results peeking
 * out, then its port, veil and status line, until it is a single coloured dot.
 */
import { CARD_CHROME, CARD_GAP } from '@picreation/kernel/shared/layout'
import type { Rect } from './camera'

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
 * World px above a frame that a frame name may take: the gap `besides` leaves between cards and the chrome over the top of
 * the card above. A taller name would lie on that card's control row.
 */
const NAME_ROOM = CARD_GAP + CARD_CHROME.top
/** CSS px a frame name is tall before it is scaled: its 16 px line and the 6 px under it (shell.css). */
const NAME_HEIGHT = 22

/**
 * How much a frame name is scaled in the world at `zoom`: back to one size on screen, as far as the room above its frame
 * allows; further out it shrinks with the world instead of covering the cards above.
 */
export const frameNameScale = (zoom: number): number => Math.min(1 / zoom, NAME_ROOM / NAME_HEIGHT)

/** The box a frame takes on the canvas around its own `box`: with its name over it, at any zoom. */
export const frameFootprint = (box: Rect): Rect => ({ ...box, y: box.y - NAME_ROOM, h: box.h + NAME_ROOM })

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

/**
 * The levels of detail for a node card. A finished still at rest keeps its connections but hides the title and prompt.
 * - `full`: the media, title row and prompt.
 * - `compact`: the title row drawn twice as large, the media and its state; no prompt.
 * - `block`: the media over a bar in the state's colour; no title or text.
 * - `dot`: one rounded box, ringed in the state's colour while busy or failed.
 */
export type Tier = 'full' | 'compact' | 'block' | 'dot'

/**
 * The on-screen width, in CSS pixels, from which a card is drawn at each tier, largest first. A card's own width picks
 * whether it shows its text at all, as a block or a dot cannot; whether that text is drawn in full or compact follows
 * the zoom alone, as a card of REFERENCE world px would be drawn, so one zoom draws every card's title at one size.
 */
const SIZE_FROM: readonly (readonly [Tier, number])[] = [
  ['compact', 110],
  ['block', 36],
  ['dot', 0],
]
const TEXT_FROM: readonly (readonly [Tier, number])[] = [
  ['full', 220],
  ['compact', 0],
]
/** World px of the card the zoom picks the text tier for: a square picture's width. */
const REFERENCE = 320

/**
 * How far past a bound, as a share of it, a card's width must go before the card leaves the tier it is in, so a zoom
 * that stops near a bound does not flip the cards there back and forth.
 */
const SLACK = 0.1

/** The tier of `bounds` that `width` falls in, having been at `previous`, which it keeps until SLACK past its bounds. */
function band(bounds: readonly (readonly [Tier, number])[], width: number, previous: Tier | undefined): Tier {
  const at = bounds.findIndex(([tier]) => tier === previous)
  const from = bounds[at]?.[1] ?? Infinity
  const upTo = bounds[at - 1]?.[1] ?? Infinity
  return previous !== undefined && width >= from * (1 - SLACK) && width < upTo * (1 + SLACK)
    ? previous
    : (bounds.find(([, least]) => width >= least)?.[0] ?? 'dot')
}

/**
 * How a card is drawn: its `tier`, and whether its title row says its name (`titled`). A held card too narrow on screen
 * for its name to read keeps its tier's ports and state, but draws no name, as the cards of its width beside it do not.
 */
export interface Drawn {
  tier: Tier
  titled: boolean
}

/** The size tier, `compact`, `block` or `dot`, of a card `screenWidth` CSS pixels wide, having been at `previous`. */
const sizeOf = (screenWidth: number, previous: Tier | undefined): Tier =>
  band(SIZE_FROM, screenWidth, previous === 'full' ? 'compact' : previous)

/** How a card of size tier `size` is drawn while the zoom draws text at tier `text`. */
function drawnAs(size: Tier, text: Tier, held: boolean): Drawn {
  const titled = size === 'compact'
  return { tier: titled || held ? text : size, titled }
}

/**
 * How a card `screenWidth` CSS pixels wide is drawn, having been at `previous`, while the zoom draws text at tier `text`.
 * A `held` card (selected, being dragged, or the target of a line or file being dropped) is being worked on, so it never
 * drops below `compact`.
 */
export const tierOf = (screenWidth: number, text: Tier, previous?: Tier, held = false): Drawn =>
  drawnAs(sizeOf(screenWidth, previous), text, held)

/**
 * The tier each node card was last drawn at. NodesLayer chooses a card's next tier with hysteresis, and what sits by a
 * card, as its recipe bar does, reads it, so it sits by the card as drawn rather than by the zoom as it is.
 */
export class CardTiers {
  private readonly drawn = new Map<string, Tier>()
  private readonly listeners = new Set<() => void>()
  /** The tier the zoom draws text at, kept for all cards at once, so no card's past holds it apart from the others. */
  private text: Tier | undefined
  /**
   * The size tier of the cards of each width in world px, kept for all of them at once as `text` is: cards of one width
   * at one zoom look alike, whichever of them was last drawn at another zoom.
   */
  private readonly sizes = new Map<number, Tier>()

  /** How card `id`, `width` world px wide, is drawn now at `zoom` (`tierOf`). */
  draw(id: string, width: number, zoom: number, held: boolean, writing = false): Drawn {
    this.text = band(TEXT_FROM, REFERENCE * zoom, this.text)
    const size = sizeOf(width * zoom, this.sizes.get(width))
    this.sizes.set(width, size)
    const drawn = drawnAs(size, writing ? 'full' : this.text, held)
    this.drawn.set(id, drawn.tier)
    return drawn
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
