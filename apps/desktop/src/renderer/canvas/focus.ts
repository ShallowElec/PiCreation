/**
 * The focus view: one picture looked into, with what made it around it, in
 * groups. Its inputs, and the text that feeds its prompt, stand to the left (输入), its older results recede behind it (历史), and its edit steps and the
 * plugins' depth cards run along the bottom (编辑, then one group each). This module says what each group holds, where
 * each card sits in the picture's plane, and where the camera looks from; FocusScene.tsx draws it.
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
  type Role,
} from '@picreation/kernel/shared/image'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { textBox } from '@picreation/kernel/shared/text'
import { depthPoint, MAX_ZOOM, MIN_ZOOM, PERSPECTIVE, type Camera, type Point, type Rect, type Viewport } from './camera'
import { editArea } from './editPage'
import { inspectorRest } from './geometry'
import type { EditPage } from './hooks/useEditPage'

/** One card of a group: what it stands for and its shape, height over width. */
export type FocusCard = { aspect: number } & (
  | { kind: 'input'; edge: string; from: string; role: Role }
  | { kind: 'text'; edge: string; from: string }
  | { kind: 'result'; index: number; asset: string }
  /** 原图, the picture as made, which its edit steps start from. */
  | { kind: 'base' }
  | { kind: 'step'; step: string }
  | { kind: 'plugin'; entry: Contribution<'depthCards'> }
)

export interface FocusGroup {
  name: string
  cards: FocusCard[]
  /** What the group bar counts: its cards, but for 历史 every older result, shown or not, and for 编辑 only its steps. */
  count: number
}

/** The card chosen: a group's place in the bar and the card's in the group. Nothing chosen is the picture itself. */
export interface FocusChoice {
  group: number
  card: number
}

/** The app's groups, by their place in the bar, which their keys (1, 2, 3) are. */
export const INPUTS = 0
export const HISTORY = 1
export const STEPS = 2
/** Older results drawn behind the picture; a card after them says how many more there are. */
const HISTORY_SHOWN = 8
/** The digits 1–9 choose a group, so the plugins' depth cards fill what the app's three leave. */
const PLUGIN_GROUPS = 6

const aspectOf = (r: { width: number; height: number } | undefined, fallback: number) => (r ? r.height / r.width : fallback)

/**
 * The groups of picture `id`: its inputs, with the text that feeds its prompt last as its port is, its older
 * results newest first, its edit steps after the picture as made, and each of `depthCards` (those shown in the page's
 * context, in order) as a group of its own. The app's three are always there, empty or not, so their keys stay put.
 */
export function focusGroups(doc: ProjectDocument, id: string, depthCards: readonly Contribution<'depthCards'>[]): FocusGroup[] {
  const node = doc.nodes[id]
  const p = readImage(node)
  if (!node || !p) return []
  // What has nothing made yet stands in the picture's own shape: before its first result, its recipe's.
  const { w, h } = nodeRect(node, p)
  const own = h / w
  const inputs: FocusCard[] = inputEdges(doc, id).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    return { kind: 'input', edge: edge.id, from: edge.from.node, role, aspect: aspectOf(source ? shownResult(source) : undefined, 0.75) }
  })
  const text = promptSource(doc, id)
  if (text) {
    const box = textBox(text.text.text)
    inputs.push({ kind: 'text', edge: text.edge.id, from: text.edge.from.node, aspect: box.h / box.w })
  }
  const older = p.results.flatMap((r, index) =>
    index === p.current ? [] : [{ kind: 'result' as const, index, asset: r.asset, aspect: aspectOf(r, own) }],
  )
  older.reverse()
  const steps: FocusCard[] = stepChain(p).map((l) => ({ kind: 'step', step: l.step.id, aspect: aspectOf(l.used ?? l.output, own) }))
  if (steps.length) steps.unshift({ kind: 'base', aspect: aspectOf(currentResult(p), own) })
  return [
    { name: '输入', cards: inputs, count: inputs.length },
    { name: '历史', cards: older.slice(0, HISTORY_SHOWN), count: older.length },
    { name: '编辑', cards: steps, count: stepsOf(p).length },
    ...depthCards
      .slice(0, PLUGIN_GROUPS)
      .map((entry) => ({ name: entry.data.title, cards: [{ kind: 'plugin' as const, entry, aspect: 0.75 }], count: 0 })),
  ]
}

/** What `card` stands for: the same for the same input, result, step or plugin card however the groups change. */
export function cardKey(card: FocusCard | { kind: 'step'; step: string }): string {
  switch (card.kind) {
    case 'input':
    case 'text':
      return `input ${card.edge}`
    case 'result':
      // Its file, not its place, which another result takes once one before it is deleted.
      return `result ${card.asset}`
    case 'base':
      return 'base'
    case 'step':
      return `step ${card.step}`
    case 'plugin':
      return `plugin ${card.entry.plugin} ${card.entry.id}`
  }
}

/** Where the card that `key` stands for is in `groups`; null when it is in none of them any more. */
export function findCard(groups: readonly FocusGroup[], key: string | null): FocusChoice | null {
  for (const [group, g] of groups.entries()) {
    const card = key === null ? -1 : g.cards.findIndex((c) => cardKey(c) === key)
    if (card >= 0) return { group, card }
  }
  return null
}

/** Group `group`'s first card, of 编辑 its first step rather than 原图, or the choice as it was when that group has none. */
export function chooseGroup(groups: readonly FocusGroup[], choice: FocusChoice | null, group: number): FocusChoice | null {
  const card = groups[group]?.cards.findIndex((c) => c.kind !== 'base') ?? -1
  return card < 0 ? choice : { group, card }
}

/**
 * The card `by` places on from `choice` in its group, stopping at either end. With nothing chosen, the first card of
 * group `start`: ←/→ start in 历史, ↑/↓ in 输入.
 */
export function stepChoice(groups: readonly FocusGroup[], choice: FocusChoice | null, by: -1 | 1, start: number): FocusChoice | null {
  if (!choice) return chooseGroup(groups, null, start)
  const last = (groups[choice.group]?.cards.length ?? 1) - 1
  return { group: choice.group, card: Math.max(0, Math.min(last, choice.card + by)) }
}

/**
 * Which picture's focus view the canvas holds, and how: the one `open` in depth, shown; the one being edited from its
 * focus view, hidden once the flatten has closed it, with its groups still slid out; else `solo`, the one picture
 * selected, built ahead and hidden. The scene stays the same through the editor, so Esc slides its groups back in
 * rather than building it again in place.
 */
export function focusState(
  open: string | null,
  editing: { node: string; focused?: boolean } | null,
  solo: string | null,
): { id: string; open: boolean; leaving: boolean } | null {
  const id = open ?? (editing ? (editing.focused ? editing.node : null) : solo)
  return id === null ? null : { id, open: id === open, leaving: editing !== null }
}

/** A card's place in the world: its box in the picture's plane and how far it stands out of that plane. */
export interface Placed extends Rect {
  z: number
}

export interface FocusLayout {
  /** Each group's cards, in the groups' and cards' order. */
  cards: Placed[][]
  /** The card after the older results drawn that says how many more there are, if there are. */
  more: Placed | null
  /**
   * In 3D, while an older result is chosen, where it stands, as wide as the widest drawn and as tall as the tallest (it
   * keeps its own size, from this box's top left): in front, beside the picture, so the two are seen side by side. In
   * its own place far back, perspective had drawn it small and towards the middle, so the camera, fitted to that, left
   * the deeper ones lifted from there off the window; just in front of the picture, it covered the picture and its tab.
   * Kept for none while none is chosen, so the camera keeps no room free for it.
   */
  lifted: Placed | null
  /**
   * The bottom edge of the picture in its tallest shape, the lowest the run row hangs from, RUN_ROW screen px tall at any
   * zoom (`focusCamera`), and how many world px wide that row may be there (`.focus-run`).
   */
  under: { y: number; room: number }
  /**
   * The picture in every shape it shows in, with room for its tab and its run button, then each card drawn, with room
   * for a tab above it and a name under it, as near as it comes: what the camera fits.
   */
  boxes: [Placed, ...Placed[]]
}

/** World px, at a picture 420 wide, that the layout is drawn in; it scales with the picture. */
const UNIT = 420
const INPUT = { w: 190, left: 270, gap: 44 }
/** Each older result's offset from the one in front of it, in 3D: up and to the right, and back. */
const FAN = { x: 60, y: -44, z: -130 }
/** World px at a picture 420 wide that the chosen card stands forward of its place, in 3D, so it reads as picked up. */
export const LIFT = 40
/** World px at a picture 420 wide between the picture and the older result chosen beside it. */
const BESIDE = 60
const ROW = { w: 140, below: 96, pitch: 176 }
/** Flat, the older results are a row of small cards above the picture, centred over it. */
const FLAT_HISTORY = { share: 0.3, gap: 20, above: 56 }
/** Room above a card for its tab, under a step for its name, and under the picture for its run button. */
const TAB = 30
const NAME = 28
const RUN = 60
/**
 * World px at a picture 420 wide that the run row may reach past either side of the picture: 12 short of the nearer of
 * the inputs' column (INPUT, 80 away) and an older result chosen beside it (BESIDE). Held to the picture's width, a
 * narrow picture left a failed step's 重试 no room beside 重新生成.
 */
const RUN_SIDE = Math.min(INPUT.left - INPUT.w, BESIDE) - 12

/** The largest box of height over width `aspect` that fits in `box`, in its top-right corner. */
function containTopRight(box: Rect, aspect: number): Rect {
  const w = Math.min(box.w, box.h / aspect)
  return { x: box.x + box.w - w, y: box.y, w, h: w * aspect }
}

/**
 * Where the picture at `rect` shows large in the shape `aspect`, height over width, of 原图 or a step chosen: about the
 * same middle and as much of the canvas, so it neither jumps nor seems to come nearer.
 */
export function stateBox(rect: Rect, aspect: number): Rect {
  const w = Math.sqrt((rect.w * rect.h) / aspect)
  const h = w * aspect
  return { x: rect.x + (rect.w - w) / 2, y: rect.y + (rect.h - h) / 2, w, h }
}

/**
 * Where each card of `groups` sits around the picture at `rect`: fanned back in 3D when `deep`, in rows when flat.
 * `olderChosen` says an older result is chosen, which then stands beside the picture. `lower` moves the row along the
 * bottom that many world px further down, to make room for the run row (`focusFit`).
 */
export function focusLayout(rect: Rect, groups: readonly FocusGroup[], deep: boolean, olderChosen = false, lower = 0): FocusLayout {
  const u = rect.w / UNIT
  const clampH = (w: number, aspect: number) => w * Math.min(1.3, Math.max(0.5, aspect))
  // The slot: the box about the picture's middle that holds it in each shape it shows in as cards of 编辑 are chosen.
  // What stands around the picture keeps clear of the slot, so choosing one moves none of it; the row would otherwise
  // slide away under the pointer.
  const states = [rect, ...(groups[STEPS]?.cards ?? []).map((c) => stateBox(rect, c.aspect))]
  const [slotW, slotH] = [Math.max(...states.map((s) => s.w)), Math.max(...states.map((s) => s.h))]
  const slot = { x: rect.x + (rect.w - slotW) / 2, y: rect.y + (rect.h - slotH) / 2, w: slotW, h: slotH }

  const inputs = groups[INPUTS]?.cards ?? []
  const heights = inputs.map((c) => clampH(INPUT.w * u, c.aspect))
  const column = heights.reduce((a, h) => a + h, 0) + Math.max(0, inputs.length - 1) * INPUT.gap * u
  let top = rect.y + rect.h / 2 - column / 2
  const inputCards = heights.map((h) => {
    const at = { x: slot.x - INPUT.left * u, y: top, w: INPUT.w * u, h, z: deep ? 10 * u : 0 }
    top += h + INPUT.gap * u
    return at
  })

  const history = groups[HISTORY]
  const older = history?.cards ?? []
  const flatW = rect.w * FLAT_HISTORY.share
  const flatH = Math.max(0, ...older.map((c) => flatW * c.aspect))
  // Centred over the picture, the row grows both ways as runs add results, so the view stays balanced about the picture;
  // but no further left than the inputs' column, which stands higher than the picture once it holds three or more.
  const shownCount = older.length + (history && history.count > older.length ? 1 : 0)
  const centred = rect.x + rect.w / 2 - (shownCount * flatW + Math.max(0, shownCount - 1) * FLAT_HISTORY.gap * u) / 2
  const rowStart = inputs.length ? Math.max(centred, slot.x + (INPUT.w - INPUT.left + FLAT_HISTORY.gap) * u) : centred
  // In 3D, each older result fills the slot moved back along the fan as far as its own shape lets it: at the
  // picture's width, a portrait result behind a landscape picture reached down through the row of steps. It keeps to
  // the slot's top-right corner, the way the fan runs: centred, a portrait result behind a landscape picture hid behind
  // it whole, where at the corner a strip of it shows beside the picture.
  const olderAt = (i: number, aspect: number): Placed =>
    deep
      ? {
          ...containTopRight({ ...slot, x: slot.x + FAN.x * u * (i + 1), y: slot.y + FAN.y * u * (i + 1) }, aspect),
          z: FAN.z * u * (i + 1),
        }
      : {
          x: rowStart + i * (flatW + FLAT_HISTORY.gap * u),
          y: slot.y - flatH - FLAT_HISTORY.above * u,
          w: flatW,
          h: flatW * aspect,
          z: 0,
        }
  const historyCards = older.map((c, i) => olderAt(i, c.aspect))
  const more = history && history.count > older.length ? olderAt(older.length, older.at(-1)?.aspect ?? rect.h / rect.w) : null
  const lifted =
    deep && olderChosen && historyCards.length
      ? {
          x: slot.x + slot.w + BESIDE * u,
          y: slot.y,
          w: Math.max(...historyCards.map((c) => c.w)),
          h: Math.max(...historyCards.map((c) => c.h)),
          z: LIFT * u,
        }
      : null

  const row = groups.slice(STEPS)
  const rowY = slot.y + slot.h + ROW.below * u + lower
  const rowAspects = row.flatMap((g) => g.cards.map((c) => c.aspect))
  // One height for every place in the row, the tallest card's, each card standing on its bottom: the names under them
  // then share a line, and the row's top, which focusFit keeps clear of the run row, is the tallest card's.
  const rowH = Math.max(0, ...rowAspects.map((a) => clampH(ROW.w * u, a)))
  // Centred under the picture, as the older results are over it, so the view stays balanced about it; but no further
  // left than the inputs' column, a gap clear of it.
  const rowW = rowAspects.length * ROW.pitch * u - (ROW.pitch - ROW.w) * u
  const rowCentred = rect.x + rect.w / 2 - rowW / 2
  const rowLeft = inputs.length ? Math.max(rowCentred, slot.x + (INPUT.w - INPUT.left + ROW.pitch - ROW.w) * u) : rowCentred
  let next = 0
  const rowCards = row.map((g) =>
    g.cards.map((c): Placed => {
      const h = clampH(ROW.w * u, c.aspect)
      return { x: rowLeft + next++ * ROW.pitch * u, y: rowY + rowH - h, w: ROW.w * u, h, z: deep ? 20 * u : 0 }
    }),
  )

  // Chosen, an input or a card of the row stands LIFT nearer in its place, which shows it further from the window's middle.
  const near = (at: Placed): Placed => ({ ...at, z: at.z + (deep ? LIFT * u : 0) })
  const others = [
    ...inputCards.map(near),
    ...rowCards.flat().map(near),
    ...historyCards,
    ...(more ? [more] : []),
    ...(lifted ? [lifted] : []),
  ]
  const boxes: FocusLayout['boxes'] = [
    { ...slot, z: 0, y: slot.y - TAB * u, h: slot.h + (TAB + RUN) * u },
    ...others.map((r) => ({ ...r, y: r.y - TAB * u, h: r.h + (TAB + NAME) * u })),
  ]
  const under = { y: slot.y + slot.h, room: slot.w + 2 * RUN_SIDE * u }
  return { cards: [inputCards, historyCards, ...rowCards], more, lifted, under, boxes }
}

/** The most of the room's width and height the picture with its tab and run button takes. */
const PICTURE_SHARE = { w: 0.62, h: 0.72 }

/**
 * The part of the window the focus view fits into: clear of the tool rail at the left, the clusters along the top, the
 * group bar along the bottom and, while it shows, the inspector where it rests: at the right, or in a narrow window a
 * sheet along the bottom, above which the group bar then stands (canvas2d.css). So no card sits under any of them.
 */
function focusArea(viewport: Viewport, inspector: boolean, page?: EditPage | null): Rect {
  if (page) return editArea(viewport, inspector)
  const { w, h } = viewport
  const side = { left: 88, right: 88, top: 72, bottom: 80 }
  if (inspector) {
    const panel = inspectorRest(viewport)
    if (panel.x > 0) side.right = w - panel.x + 32
    else side.bottom = h - panel.y + side.bottom
  }
  return { x: side.left, y: side.top, w: Math.max(1, w - side.left - side.right), h: Math.max(1, h - side.top - side.bottom) }
}

/**
 * Screen px the run row takes under the picture: `.focus-run`'s offset (10) and its button's height (30) in
 * canvas2d.css. It keeps that size on screen at any zoom (--control), so the smaller the view, the more world it takes.
 */
export const RUN_ROW = 40

/**
 * The camera on the focus view `layout` of the picture whose middle is `centre`: the picture in the middle of the free
 * part of the window, at its share of it. Where a card around it would leave that part, the view moves just far enough
 * to bring it in, and only when everything cannot fit does it show smaller. The run row keeps its size on screen, so in
 * a small window it reaches further below the picture than any world room kept for it.
 */
export function focusCamera(layout: FocusLayout, centre: Point, viewport: Viewport, inspector: boolean, page?: EditPage | null): Camera {
  const area = focusArea(viewport, inspector, page)
  const [right, bottom] = [area.x + area.w, area.y + area.h]
  // A card `z` out of the picture's plane shows on an edge of the free part (at `edge`, the window's middle at `middle`)
  // where a point of that plane this much further along would, at any zoom: so perspective comes to a flat fit.
  const out = (z: number, edge: number, middle: number) => (z * (edge - middle)) / PERSPECTIVE
  const { boxes, under } = layout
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
      (area.h - RUN_ROW) / (under.y - top),
    ),
  )
  const seat = (at: number, least: number, most: number) => Math.max(least, Math.min(most, at))
  return {
    x: seat(area.x + area.w / 2 - centre.x * z, area.x - left * z, right - (left + w) * z),
    y: seat(area.y + area.h / 2 - centre.y * z, area.y - top * z, bottom - Math.max((top + h) * z, under.y * z + RUN_ROW)),
    z,
  }
}

/** Screen px kept clear between the run row and the cards along the bottom. */
const RUN_CLEAR = 4

/**
 * The layout (focusLayout) for `viewport`, with the row along the bottom low enough that the run row fits above it on
 * screen as focusCamera shows it. The world room the layout keeps under the picture does not in a small window, where
 * 重新生成 touched the step cards. Zooming out cannot make the room, as the run row keeps its size on screen.
 */
export function focusFit(
  rect: Rect,
  groups: readonly FocusGroup[],
  deep: boolean,
  olderChosen: boolean,
  viewport: Viewport,
  inspector: boolean,
  page?: EditPage | null,
): FocusLayout {
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  let lower = 0
  let layout = focusLayout(rect, groups, deep, olderChosen)
  // The row moved down makes the view taller, which the camera then shows a little smaller: a few rounds close the gap.
  for (let round = 0; round < 12; round++) {
    const row = layout.cards.slice(STEPS).flat()
    const first = row[0]
    if (!first) break
    const camera = focusCamera(layout, centre, viewport, inspector, page)
    const shown = (y: number, z: number) => depthPoint(camera, { x: centre.x, y, z }, viewport).y
    const short = shown(layout.under.y, 0) + RUN_ROW + RUN_CLEAR - Math.min(...row.map((c) => shown(c.y, c.z)))
    if (short <= 0) break
    // By the screen px the row moves per world px it is moved down, and a pixel past, so the rounds end with room to spare.
    lower += (short + 1) / (shown(first.y + 1, first.z) - shown(first.y, first.z))
    layout = focusLayout(rect, groups, deep, olderChosen, lower)
  }
  return layout
}
