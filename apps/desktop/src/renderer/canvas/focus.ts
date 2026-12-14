/**
 * The focus view: one picture looked into, with what made it around it, in
 * groups. Its inputs, and the text that gives it its description, stand to the left (输入), its older results recede behind it (历史), and its edit steps and the
 * plugins' depth cards run along the bottom (编辑, then one group each). This module says what each group holds, where
 * each card sits in the picture's plane, and where the camera looks from; FocusScene.tsx draws it.
 */
import type { ProjectDocument } from '@picreation/core'
import type { Contribution } from '@picreation/kernel/shared/api'
import { currentResult, inputEdges, promptSource, readImage, shownResult, type Role } from '@picreation/kernel/shared/image'
import { textBox } from '@picreation/kernel/shared/text'
import { fitInto, MAX_ZOOM, MIN_ZOOM, tiltedPoint, toScreen, type Camera, type Point, type Rect, type Viewport } from './camera'
import { inspectorRest } from './geometry'

/** One card of a group: what it stands for and its shape, height over width. */
export type FocusCard = { aspect: number } & (
  | { kind: 'input'; edge: string; from: string; role: Role }
  | { kind: 'text'; edge: string; from: string }
  | { kind: 'result'; index: number }
  | { kind: 'step'; step: string }
  | { kind: 'plugin'; entry: Contribution<'depthCards'> }
)

export interface FocusGroup {
  name: string
  cards: FocusCard[]
  /** What the group bar counts: its cards, or for 历史 every older result, shown or not. */
  count: number
  /** 编辑's: the shape of the picture as made, before its steps, which may have changed it, as the row starts with it. */
  base?: number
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
 * The groups of picture `id`: its inputs, with the text it takes its description from last as its port is, its older
 * results newest first, its edit steps, and each of `depthCards` (those shown in the page's context, in order) as a
 * group of its own. The app's three are always there, empty or not, so their keys stay put.
 */
export function focusGroups(doc: ProjectDocument, id: string, depthCards: readonly Contribution<'depthCards'>[]): FocusGroup[] {
  const p = readImage(doc.nodes[id])
  if (!p) return []
  const own = aspectOf(shownResult(p), 0.75)
  const inputs: FocusCard[] = inputEdges(doc, id).map(({ edge, role }) => {
    const source = readImage(doc.nodes[edge.from.node])
    return { kind: 'input', edge: edge.id, from: edge.from.node, role, aspect: aspectOf(source ? shownResult(source) : undefined, 0.75) }
  })
  const text = promptSource(doc, id)
  if (text) {
    const box = textBox(text.text.text)
    inputs.push({ kind: 'text', edge: text.edge.id, from: text.edge.from.node, aspect: box.h / box.w })
  }
  const older = p.results.flatMap((r, index) => (index === p.current ? [] : [{ kind: 'result' as const, index, aspect: aspectOf(r, own) }]))
  older.reverse()
  const steps: FocusCard[] = p.steps.map((s) => ({ kind: 'step', step: s.id, aspect: aspectOf(p.outputs[s.id], own) }))
  return [
    { name: '输入', cards: inputs, count: inputs.length },
    { name: '历史', cards: older.slice(0, HISTORY_SHOWN), count: older.length },
    { name: '编辑', cards: steps, count: steps.length, base: aspectOf(currentResult(p), own) },
    ...depthCards
      .slice(0, PLUGIN_GROUPS)
      .map((entry) => ({ name: entry.data.title, cards: [{ kind: 'plugin' as const, entry, aspect: 0.75 }], count: 0 })),
  ]
}

/** What `card` stands for: the same for the same input, result, step or plugin card however the groups change. */
export function cardKey(card: FocusCard): string {
  switch (card.kind) {
    case 'input':
    case 'text':
      return `input ${card.edge}`
    case 'result':
      return `result ${card.index}`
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

/** Group `group`'s first card, or the choice as it was when that group has none. */
export function chooseGroup(groups: readonly FocusGroup[], choice: FocusChoice | null, group: number): FocusChoice | null {
  return groups[group]?.cards.length ? { group, card: 0 } : choice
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
  /** The picture as it was before its steps, at the start of the bottom row while it has steps. */
  base: Placed | null
  /**
   * Tilted, while an older result is chosen, where it stands, as wide as the widest drawn and as tall as the tallest (it
   * keeps its own size, from this box's top left): in front, beside the picture, so the two are seen side by side. In
   * its own place far back, perspective had drawn it small and towards the middle, so the camera, fitted to that, left
   * the deeper ones lifted from there off the window; just in front of the picture, it covered the picture and its tab.
   * Kept for none while none is chosen, so the camera keeps no room free for it.
   */
  lifted: Placed | null
  /**
   * Everything drawn, with the tabs above the cards, the names under the steps and the run button under the picture:
   * what the camera fits.
   */
  bounds: Rect
  /** The picture's bottom edge, which the run row hangs from, RUN_ROW screen px tall at any zoom (`focusCamera`). */
  under: { x: number; y: number; w: number }
  /**
   * The picture, with room for its tab and its run button, then each card drawn, with room for a tab above it and a
   * name under it, as they stand tilted.
   */
  boxes: Placed[]
}

/** World px, at a picture 420 wide, that the layout is drawn in; it scales with the picture. */
const UNIT = 420
const INPUT = { w: 190, left: 270, gap: 44 }
/** Each older result's offset from the one in front of it, tilted: up and to the right, and back. */
const FAN = { x: 85, y: -55, z: -130 }
/** World px at a picture 420 wide that the chosen card stands forward of its place, tilted, so it reads as picked up. */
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

/** The largest box of height over width `aspect` that fits in `box`, in its top-right corner. */
function containTopRight(box: Rect, aspect: number): Rect {
  const w = Math.min(box.w, box.h / aspect)
  return { x: box.x + box.w - w, y: box.y, w, h: w * aspect }
}

/**
 * Where each card of `groups` sits around the picture at `rect`: fanned back in 3D when `tilted`, in rows when flat.
 * `olderChosen` says an older result is chosen, which then stands beside the picture. `lower` moves the row along the
 * bottom that many world px further down, to make room for the run row (`focusFit`).
 */
export function focusLayout(rect: Rect, groups: readonly FocusGroup[], tilted: boolean, olderChosen = false, lower = 0): FocusLayout {
  const u = rect.w / UNIT
  const clampH = (w: number, aspect: number) => w * Math.min(1.3, Math.max(0.5, aspect))

  const inputs = groups[INPUTS]?.cards ?? []
  const heights = inputs.map((c) => clampH(INPUT.w * u, c.aspect))
  const column = heights.reduce((a, h) => a + h, 0) + Math.max(0, inputs.length - 1) * INPUT.gap * u
  let top = rect.y + rect.h / 2 - column / 2
  const inputCards = heights.map((h) => {
    const at = { x: rect.x - INPUT.left * u, y: top, w: INPUT.w * u, h, z: tilted ? 10 * u : 0 }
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
  const rowStart = inputs.length ? Math.max(centred, rect.x + (INPUT.w - INPUT.left + FLAT_HISTORY.gap) * u) : centred
  // Tilted, each older result fills the picture's box moved back along the fan as far as its own shape lets it: at the
  // picture's width, a portrait result behind a landscape picture reached down through the row of steps. It keeps to
  // the box's top-right corner, the way the fan runs: centred, a portrait result behind a landscape picture hid behind
  // it whole, where at the corner a strip of it shows beside the picture.
  const olderAt = (i: number, aspect: number): Placed =>
    tilted
      ? {
          ...containTopRight({ x: rect.x + FAN.x * u * (i + 1), y: rect.y + FAN.y * u * (i + 1), w: rect.w, h: rect.h }, aspect),
          z: FAN.z * u * (i + 1),
        }
      : {
          x: rowStart + i * (flatW + FLAT_HISTORY.gap * u),
          y: rect.y - flatH - FLAT_HISTORY.above * u,
          w: flatW,
          h: flatW * aspect,
          z: 0,
        }
  const historyCards = older.map((c, i) => olderAt(i, c.aspect))
  const more = history && history.count > older.length ? olderAt(older.length, older.at(-1)?.aspect ?? rect.h / rect.w) : null
  const lifted =
    tilted && olderChosen && historyCards.length
      ? {
          x: rect.x + rect.w + BESIDE * u,
          y: rect.y,
          w: Math.max(...historyCards.map((c) => c.w)),
          h: Math.max(...historyCards.map((c) => c.h)),
          z: LIFT * u,
        }
      : null

  const steps = groups[STEPS]?.cards ?? []
  const rowY = rect.y + rect.h + ROW.below * u + lower
  const plugins = groups.slice(STEPS + 1)
  const baseAspect = steps.length ? [groups[STEPS]?.base ?? rect.h / rect.w] : []
  const rowAspects = [...baseAspect, ...steps.map((c) => c.aspect), ...plugins.flatMap((g) => g.cards.map((c) => c.aspect))]
  // One height for every slot, the tallest card's, each card standing on its bottom: the names under them then share
  // a line, and the row's top, which focusFit keeps clear of the run row, is the tallest card's.
  const slotH = Math.max(0, ...rowAspects.map((a) => clampH(ROW.w * u, a)))
  // Centred under the picture, as the older results are over it, so the view stays balanced about it; but no further
  // left than the inputs' column, a gap clear of it.
  const rowW = rowAspects.length * ROW.pitch * u - (ROW.pitch - ROW.w) * u
  const rowCentred = rect.x + rect.w / 2 - rowW / 2
  const rowLeft = inputs.length ? Math.max(rowCentred, rect.x + (INPUT.w - INPUT.left + ROW.pitch - ROW.w) * u) : rowCentred
  const slot = (j: number, aspect: number): Placed => {
    const h = clampH(ROW.w * u, aspect)
    return { x: rowLeft + j * ROW.pitch * u, y: rowY + slotH - h, w: ROW.w * u, h, z: tilted ? 20 * u : 0 }
  }
  const base = baseAspect[0] === undefined ? null : slot(0, baseAspect[0])
  const first = base ? 1 : 0
  const stepCards = steps.map((c, j) => slot(first + j, c.aspect))
  let next = first + steps.length
  const pluginCards = plugins.map((g) => g.cards.map((c) => slot(next++, c.aspect)))

  const cards = [inputCards, historyCards, stepCards, ...pluginCards]
  const others: Placed[] = [...cards.flat(), ...(more ? [more] : []), ...(base ? [base] : [])]
  const drawn: Placed[] = [{ ...rect, z: 0 }, ...others]
  const x = Math.min(...drawn.map((r) => r.x))
  const y = Math.min(...drawn.map((r) => r.y)) - TAB * u
  const right = Math.max(...drawn.map((r) => r.x + r.w))
  const bottom = Math.max(rect.y + rect.h + RUN * u, ...others.map((r) => r.y + r.h + (r.y > rect.y + rect.h ? NAME * u : 0)))
  const boxes = [
    { ...rect, z: 0, y: rect.y - TAB * u, h: rect.h + (TAB + RUN) * u },
    ...[...others, ...(lifted ? [lifted] : [])].map((r) => ({ ...r, y: r.y - TAB * u, h: r.h + (TAB + NAME) * u })),
  ]
  const under = { x: rect.x, y: rect.y + rect.h, w: rect.w }
  return { cards, more, base, lifted, bounds: { x, y, w: right - x, h: bottom - y }, under, boxes }
}

/** The most of the room's width and height the picture with its tab and run button takes. */
const PICTURE_SHARE = { w: 0.45, h: 0.55 }

/**
 * The part of the window the focus view fits into: clear of the tool rail at the left, the clusters along the top, the
 * group bar along the bottom and, while it shows, the inspector where it rests: at the right, or in a narrow window a
 * sheet along the bottom, above which the group bar then stands (canvas2d.css). So no card sits under any of them.
 */
function focusArea(viewport: Viewport, inspector: boolean): Rect {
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
 * The corners of the run row of `layout` on screen with `camera`: RUN_ROW px of world at the camera's zoom under the
 * picture, in its plane, so tilted, it shows a little shorter, as that plane leans back.
 */
function runRowShown(layout: FocusLayout, camera: Camera, show: (p: Point & { z: number }) => Point): Point[] {
  const { x, y, w } = layout.under
  return [x, x + w].flatMap((at) => [y, y + RUN_ROW / camera.z].map((down) => show({ x: at, y: down, z: 0 })))
}

/**
 * The flat camera that shows the whole focus view `layout` of the picture whose middle is `centre` in the free part of
 * the window, in its middle. It is fitted to what shows on screen, twice: tilted, the scene shows turned and leaning
 * back about the picture, so it is not where its flat bounds are, and the perspective is not quite linear; the run row
 * keeps its size on screen, so in a small window it reaches further below the picture than any world room kept for it.
 */
export function focusCamera(layout: FocusLayout, centre: Point, viewport: Viewport, inspector: boolean, tilted: boolean): Camera {
  const area = focusArea(viewport, inspector)
  const mid = { x: area.x + area.w / 2, y: area.y + area.h / 2 }
  // With little or nothing around it, the picture alone would fill the window: it stops at a share of the room.
  const picture = layout.boxes[0]
  const share = picture ? Math.min((PICTURE_SHARE.w * area.w) / picture.w, (PICTURE_SHARE.h * area.h) / picture.h) : MAX_ZOOM
  const most = Math.min(MAX_ZOOM, share)
  let camera = fitInto(layout.bounds, area)
  if (camera.z > most) {
    // Zooming out about the room's middle, which the flat fit is centred on.
    const k = most / camera.z
    camera = { x: mid.x - (mid.x - camera.x) * k, y: mid.y - (mid.y - camera.y) * k, z: most }
  }
  for (let round = 0; round < 2; round++) {
    const cam = camera
    const show = (p: Point & { z: number }) => (tilted ? tiltedPoint(cam, centre, p, viewport) : toScreen(cam, p))
    const shown = [
      ...layout.boxes.flatMap((b) => [b.x, b.x + b.w].flatMap((x) => [b.y, b.y + b.h].map((y) => show({ x, y, z: b.z })))),
      ...runRowShown(layout, cam, show),
    ]
    const [left, right] = [Math.min(...shown.map((p) => p.x)), Math.max(...shown.map((p) => p.x))]
    const [top, bottom] = [Math.min(...shown.map((p) => p.y)), Math.max(...shown.map((p) => p.y))]
    const z = Math.min(most, Math.max(MIN_ZOOM, cam.z * Math.min(area.w / (right - left), area.h / (bottom - top))))
    // Zooming by k keeps the picture's middle where it shows and moves every other point k times as far from it.
    const k = z / cam.z
    const at = toScreen(cam, centre)
    const to = { x: mid.x - ((left + right) / 2 - at.x) * k, y: mid.y - ((top + bottom) / 2 - at.y) * k }
    camera = { x: to.x - centre.x * z, y: to.y - centre.y * z, z }
  }
  return camera
}

/** Screen px kept clear between the run row and the cards along the bottom. */
const RUN_CLEAR = 4
/**
 * World px at a picture 420 wide that the run row may reach past either side of the picture: 12 short of the nearer of
 * the inputs' column (INPUT, 80 away) and an older result chosen beside it (BESIDE). Held to the picture's width, a
 * narrow picture left a failed step's 重试 no room beside 重新生成.
 */
const RUN_SIDE = Math.min(INPUT.left - INPUT.w, BESIDE) - 12
/** Screen px the run row keeps from an input beside it. */
const RUN_GAP = 8

/**
 * World px wide the run row under the picture of `layout` may be with `camera` (`.focus-run`): up to RUN_SIDE past
 * either side, but RUN_GAP short of any input beside it on screen, as tilted, the lower inputs of a column taller than
 * the picture come out towards it; never narrower than the picture.
 */
export function runRoom(layout: FocusLayout, camera: Camera, centre: Point, viewport: Viewport, tilted: boolean): number {
  const show = (p: Point & { z: number }) => (tilted ? tiltedPoint(camera, centre, p, viewport) : toScreen(camera, p))
  const { x, y, w } = layout.under
  const picture = runRowShown(layout, camera, show)
  const left = Math.min(...picture.map((p) => p.x))
  // World px along the row per screen px, at the picture's bottom edge.
  const perPx = w / (Math.max(...picture.map((p) => p.x)) - left)
  const most = (RUN_SIDE * w) / UNIT
  // Tilted, the row's ends show lower the further they reach: the inputs beside it are those beside it at its widest.
  const side = (room: number) => {
    const ends = [x + w / 2 - room / 2, x + w / 2 + room / 2].flatMap((at) =>
      [y, y + RUN_ROW / camera.z].map((down) => show({ x: at, y: down, z: 0 })),
    )
    const [top, bottom] = [Math.min(...ends.map((p) => p.y)), Math.max(...ends.map((p) => p.y))]
    const edges = (layout.cards[INPUTS] ?? []).flatMap((c) => {
      const corners = [c.x, c.x + c.w].flatMap((cx) => [c.y, c.y + c.h].map((cy) => show({ x: cx, y: cy, z: c.z })))
      const beside = Math.max(...corners.map((p) => p.y)) > top && Math.min(...corners.map((p) => p.y)) < bottom
      return beside ? [Math.max(...corners.map((p) => p.x))] : []
    })
    return Math.max(0, Math.min(most, ...edges.map((edge) => (left - edge - RUN_GAP) * perPx)))
  }
  return w + 2 * side(w + 2 * most)
}

/**
 * The layout (focusLayout) for `viewport`, with the row along the bottom low enough that the run row fits above it on
 * screen as focusCamera shows it. The world room the layout keeps under the picture does not: in a small window, and
 * tilted, where that row stands forward and so shows higher, 重新生成 touched the step cards. Zooming out cannot make
 * the room, as the run row keeps its size on screen.
 */
export function focusFit(
  rect: Rect,
  groups: readonly FocusGroup[],
  tilted: boolean,
  olderChosen: boolean,
  viewport: Viewport,
  inspector: boolean,
): FocusLayout {
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 }
  let lower = 0
  let layout = focusLayout(rect, groups, tilted, olderChosen)
  // The row moved down makes the view taller, which the camera then shows a little smaller: a few rounds close the gap.
  for (let round = 0; round < 12; round++) {
    const row = [...(layout.base ? [layout.base] : []), ...layout.cards.slice(STEPS).flat()]
    const first = row[0]
    if (!first) break
    const camera = focusCamera(layout, centre, viewport, inspector, tilted)
    const show = (p: Point & { z: number }) => (tilted ? tiltedPoint(camera, centre, p, viewport) : toScreen(camera, p))
    const shown = (x: number, y: number, z: number) => show({ x, y, z }).y
    const bottom = Math.max(...runRowShown(layout, camera, show).map((p) => p.y))
    const top = Math.min(...row.flatMap((c) => [shown(c.x, c.y, c.z), shown(c.x + c.w, c.y, c.z)]))
    const short = bottom + RUN_CLEAR - top
    if (short <= 0) break
    // By the screen px the row moves per world px it is moved down, and a pixel past, so the rounds end with room to spare.
    lower += (short + 1) / (shown(first.x, first.y + 1, first.z) - shown(first.x, first.y, first.z))
    layout = focusLayout(rect, groups, tilted, olderChosen, lower)
  }
  return layout
}
