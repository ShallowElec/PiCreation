/**
 * The 3D view of a picture's page: the state looked at stands in the middle, with what went into the picture at its left
 * (its inputs, and the text that feeds its prompt), the older results of that state receding behind it, older ones of
 * 原图 behind those, and the plugins' depth cards under it. This module says which cards there are, where each sits in the
 * picture's plane, and where the camera looks from; FocusScene.tsx draws it.
 */
import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import {
  currentResult,
  inputEdges,
  nodeRect,
  promptSource,
  readImage,
  shownResult,
  stepChain,
  type Result,
  type Role,
} from '@picreation/kernel/shared/image'
import { choicesOf, isSame, type StepResult } from '@picreation/kernel/shared/steps'
import { textBox } from '@picreation/kernel/shared/text'
import { MAX_ZOOM, MIN_ZOOM, PERSPECTIVE, stateBox, type Camera, type Point, type Rect, type Viewport } from './camera'
import { editArea } from './editPage'

/** What stands around the picture, each with its shape, height over width. */
interface Shaped {
  aspect: number
}
type InputCard = Shaped & ({ kind: 'input'; edge: string; from: string; role: Role } | { kind: 'text'; edge: string; from: string })
/** An older result: of step `step`, or of the picture as made (null), and its place among those as they came, from 1. */
export type ResultCard = Shaped & { kind: 'result'; nth: number } & ({ step: null; result: Result } | { step: string; result: StepResult })
type PluginCard = Shaped & { kind: 'plugin'; entry: Contribution<'depthCards'> }
export type FocusCard = InputCard | ResultCard | PluginCard

export interface FocusCards {
  inputs: InputCard[]
  older: ResultCard[]
  /** How many older results of the picture as made are not among `older`, which a card behind them says. */
  rest: number
  plugins: PluginCard[]
  /** The shape of 原图 and of what each step made: every one the picture can take while the view is open. */
  shapes: number[]
}

/** Older results drawn behind the picture. */
const OLDER_SHOWN = 8

const aspectOf = (r: { width: number; height: number } | undefined, fallback: number) => (r ? r.height / r.width : fallback)

/**
 * What stands around picture `id` looked at as step `look` made it, or as made (null): its inputs, with the text that
 * feeds its prompt last as its port is, the older results, newest first, and `depthCards`, those shown in the page's
 * context, in order. Null for a node that is no picture.
 */
export function focusCards(
  doc: ProjectDocument,
  id: string,
  look: string | null,
  depthCards: readonly Contribution<'depthCards'>[],
): FocusCards | null {
  const node = doc.nodes[id]
  const p = readImage(node)
  if (!node || !p) return null
  // What has nothing made yet stands in the picture's own shape: before its first result, its recipe's.
  const { w, h } = nodeRect(node, p)
  const own = h / w
  const inputs: InputCard[] = inputEdges(doc, id).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    return { kind: 'input', edge: edge.id, from: edge.from.node, role, aspect: aspectOf(source ? shownResult(source) : undefined, 0.75) }
  })
  const text = promptSource(doc, id)
  if (text) {
    const box = textBox(text.text.text)
    inputs.push({ kind: 'text', edge: text.edge.id, from: text.edge.from.node, aspect: box.h / box.w })
  }
  const links = stepChain(p)
  const link = links.find((l) => l.step.id === look)
  const ofStep = link
    ? choicesOf(link).flatMap((result, i, all): ResultCard[] =>
        isSame(result, link.used)
          ? []
          : [{ kind: 'result', step: link.step.id, result, nth: all.length - i, aspect: aspectOf(result, own) }],
      )
    : []
  const ofBase = p.results
    .flatMap((result, i): ResultCard[] =>
      i === p.current ? [] : [{ kind: 'result', step: null, result, nth: i + 1, aspect: aspectOf(result, own) }],
    )
    .reverse()
  const older = [...ofStep, ...ofBase].slice(0, OLDER_SHOWN)
  return {
    inputs,
    older,
    // 浏览结果, which the card for the rest opens, holds those of the picture as made; a step's are all in the panel.
    rest: ofBase.length - older.filter((c) => c.step === null).length,
    plugins: depthCards.map((entry) => ({ kind: 'plugin', entry, aspect: 0.75 })),
    shapes: [aspectOf(currentResult(p), own), ...links.map((l) => aspectOf(l.used ?? l.output, own))],
  }
}

/** What `card` stands for: the same for the same input, result or plugin card however the cards around it change. */
export function cardKey(card: FocusCard): string {
  switch (card.kind) {
    case 'input':
    case 'text':
      return `input ${card.edge}`
    case 'result':
      // Its file, not its place, which another result takes once one before it is deleted; and whose it is, since a step
      // that changed nothing made the file it was given, and two of its runs the same one.
      return `result ${card.step ?? ''} ${card.result.asset} ${card.result.made?.at ?? ''}`
    case 'plugin':
      return `plugin ${card.entry.plugin} ${card.entry.id}`
  }
}

/** Every card around the picture, in the order the digits choose them: what went into it, its older results, the plugins'. */
export const cardsAround = ({ inputs, older, plugins }: FocusCards): FocusCard[] => [...inputs, ...older, ...plugins]

/**
 * The card `by` places on from `chosen` among those of its kind, stopping at either end; with none chosen, the nearest
 * older result.
 */
export function stepCard({ inputs, older, plugins }: FocusCards, chosen: FocusCard | null, by: -1 | 1): FocusCard | null {
  const rows: FocusCard[][] = [inputs, older, plugins]
  const row = rows.find((cards) => chosen && cards.includes(chosen))
  return (chosen && row ? row[Math.max(0, Math.min(row.length - 1, row.indexOf(chosen) + by))] : older[0]) ?? null
}

/** A card's place in the world: its box in the picture's plane and how far it stands out of that plane. */
export interface Placed extends Rect {
  z: number
}

export interface FocusLayout {
  /** Where each card stands, in the order of `FocusCards`. */
  inputs: Placed[]
  older: Placed[]
  plugins: Placed[]
  /** The card after the older results drawn that says how many more there are, if there are. */
  more: Placed | null
  /**
   * While an older result is chosen, where it stands, as wide as the widest drawn and as tall as the tallest (it keeps
   * its own size, from this box's top left): in front, beside the picture, so the two are seen side by side. In its own
   * place far back, perspective had drawn it small and towards the middle, so the camera, fitted to that, left the deeper
   * ones lifted from there off the window; just in front of the picture, it covered the picture. Kept for none while
   * none is chosen, so the camera keeps no room free for it.
   */
  lifted: Placed | null
  /**
   * The picture in every shape it shows in, then each card drawn, with room for a tab above it, in its place and, where
   * it comes nearer once chosen, there too: what the camera fits.
   */
  boxes: [Placed, ...Placed[]]
}

/** World px, at a picture 420 wide, that the layout is drawn in; it scales with the picture. */
const UNIT = 420
const INPUT = { w: 190, left: 270, gap: 44 }
/** Each older result's offset from the one in front of it: up and to the right, and back. */
const FAN = { x: 60, y: -44, z: -130 }
/** World px at a picture 420 wide that the chosen card stands forward of its place, so it reads as picked up. */
export const LIFT = 40
/** World px at a picture 420 wide between the picture and the older result chosen beside it. */
const BESIDE = 60
const ROW = { w: 140, below: 56, pitch: 176 }
/** Room above a card for its tab. */
const TAB = 30

/** The largest box of height over width `aspect` that fits in `box`, in its top-right corner. */
function containTopRight(box: Rect, aspect: number): Rect {
  const w = Math.min(box.w, box.h / aspect)
  return { x: box.x + box.w - w, y: box.y, w, h: w * aspect }
}

/**
 * Where each of `cards` sits around the picture at `rect`. `olderChosen` says an older result is chosen, which then
 * stands beside the picture.
 */
export function focusLayout(rect: Rect, cards: FocusCards, olderChosen = false): FocusLayout {
  const u = rect.w / UNIT
  const clampH = (w: number, aspect: number) => w * Math.min(1.3, Math.max(0.5, aspect))
  // The slot: the box about the picture's middle that holds it in each shape it shows in as its states are looked at.
  // What stands around the picture keeps clear of the slot, so looking at another moves none of it.
  const states = [rect, ...cards.shapes.map((aspect) => stateBox(rect, aspect))]
  const [slotW, slotH] = [Math.max(...states.map((s) => s.w)), Math.max(...states.map((s) => s.h))]
  const slot = { x: rect.x + (rect.w - slotW) / 2, y: rect.y + (rect.h - slotH) / 2, w: slotW, h: slotH }

  const heights = cards.inputs.map((c) => clampH(INPUT.w * u, c.aspect))
  const column = heights.reduce((a, h) => a + h, 0) + Math.max(0, heights.length - 1) * INPUT.gap * u
  let top = rect.y + rect.h / 2 - column / 2
  const inputs = heights.map((h) => {
    const at = { x: slot.x - INPUT.left * u, y: top, w: INPUT.w * u, h, z: 10 * u }
    top += h + INPUT.gap * u
    return at
  })

  // Each older result fills the slot moved back along the fan as far as its own shape lets it: at the picture's width, a
  // portrait result behind a landscape picture reached far below it. It keeps to the slot's top-right corner, the way the
  // fan runs: centred, a portrait result behind a landscape picture hid behind it whole, where at the corner a strip of
  // it shows beside the picture.
  const olderAt = (i: number, aspect: number): Placed => ({
    ...containTopRight({ ...slot, x: slot.x + FAN.x * u * (i + 1), y: slot.y + FAN.y * u * (i + 1) }, aspect),
    z: FAN.z * u * (i + 1),
  })
  const older = cards.older.map((c, i) => olderAt(i, c.aspect))
  const more = cards.rest ? olderAt(older.length, cards.older.at(-1)?.aspect ?? rect.h / rect.w) : null
  const lifted =
    olderChosen && older.length
      ? {
          x: slot.x + slot.w + BESIDE * u,
          y: slot.y,
          w: Math.max(...older.map((c) => c.w)),
          h: Math.max(...older.map((c) => c.h)),
          z: LIFT * u,
        }
      : null

  // One height for every place in the row, the tallest card's, each card standing on its bottom.
  const rowH = Math.max(0, ...cards.plugins.map((c) => clampH(ROW.w * u, c.aspect)))
  // Centred under the picture, so the view stays balanced about it; but no further left than the inputs' column, a gap
  // clear of it.
  const rowW = cards.plugins.length * ROW.pitch * u - (ROW.pitch - ROW.w) * u
  const rowCentred = rect.x + rect.w / 2 - rowW / 2
  const rowLeft = inputs.length ? Math.max(rowCentred, slot.x + (INPUT.w - INPUT.left + ROW.pitch - ROW.w) * u) : rowCentred
  const plugins = cards.plugins.map((c, i): Placed => {
    const h = clampH(ROW.w * u, c.aspect)
    return { x: rowLeft + i * ROW.pitch * u, y: slot.y + slot.h + ROW.below * u + rowH - h, w: ROW.w * u, h, z: 20 * u }
  })

  // Chosen, an input or a card of the row stands LIFT nearer in its place, which shows it further from the window's
  // middle: past the edge of the room, or, in a room that lies all to one side of that middle, further inside it.
  const both = (at: Placed): Placed[] => [at, { ...at, z: at.z + LIFT * u }]
  const others = [...inputs.flatMap(both), ...plugins.flatMap(both), ...older, ...(more ? [more] : []), ...(lifted ? [lifted] : [])]
  return {
    inputs,
    older,
    plugins,
    more,
    lifted,
    boxes: [{ ...slot, z: 0 }, ...others.map((r) => ({ ...r, y: r.y - TAB * u, h: r.h + TAB * u }))],
  }
}

/** The most of the room's width and height the picture takes: what stands around it needs the rest. */
const PICTURE_SHARE = { w: 0.62, h: 0.72 }

/**
 * The camera on the 3D view `layout` of the picture whose middle is `centre`: the picture in the middle of the page's
 * room (`editArea`, with `panel` and `library` open or not), at its share of it. Where a card around it would leave
 * that room, the view moves just far enough to bring it in, and only when everything cannot fit does it show smaller.
 */
export function focusCamera({ boxes }: FocusLayout, centre: Point, viewport: Viewport, panel: boolean, library = false): Camera {
  const area = editArea(viewport, panel, library)
  const [right, bottom] = [area.x + area.w, area.y + area.h]
  // A card `z` out of the picture's plane shows on an edge of the free part (at `edge`, the window's middle at `middle`)
  // where a point of that plane this much further along would, at any zoom: so perspective comes to a flat fit.
  const out = (z: number, edge: number, middle: number) => (z * (edge - middle)) / PERSPECTIVE
  const [cx, cy] = [viewport.w / 2, viewport.h / 2]
  const left = Math.min(...boxes.map((b) => b.x + out(b.z, area.x, cx)))
  const top = Math.min(...boxes.map((b) => b.y + out(b.z, area.y, cy)))
  const w = Math.max(...boxes.map((b) => b.x + b.w + out(b.z, right, cx))) - left
  const h = Math.max(...boxes.map((b) => b.y + b.h + out(b.z, bottom, cy))) - top
  const z = Math.max(
    MIN_ZOOM,
    Math.min(
      MAX_ZOOM,
      // With little or nothing around it, the picture alone would fill the window: it stops at a share of the room.
      (PICTURE_SHARE.w * area.w) / boxes[0].w,
      (PICTURE_SHARE.h * area.h) / boxes[0].h,
      area.w / w,
      area.h / h,
    ),
  )
  const seat = (at: number, least: number, most: number) => Math.max(least, Math.min(most, at))
  return {
    x: seat(area.x + area.w / 2 - centre.x * z, area.x - left * z, right - (left + w) * z),
    y: seat(area.y + area.h / 2 - centre.y * z, area.y - top * z, bottom - (top + h) * z),
    z,
  }
}
