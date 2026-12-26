import { useLayoutEffect, useMemo, type RefObject } from 'react'
import { toScreen, toWorld, type Rect } from '../camera'
import { asDrawn, CARD_CHROME, clearOfPanel, freeOf, intersects, TOOLBAR_EDGE } from '../geometry'
import type { Navigation } from '../navigation'
import { cardBox, drawnBox } from '../NodeCard'
import type { View } from '../view'
import type { PositionGlide } from './usePositionGlide'
import type { Scene } from './useScene'

/** World px past its media that a card's title row, at its tallest (compact), and its prompt reach. */
const CARD_REACH = 2 * CARD_CHROME.top
/**
 * World px under its media that a card reaches, at most: its prompt and two rows of controls, as its results and a
 * failure's reason are drawn over its media. Only which cards are measured depends on it, so it errs long.
 */
const SELECTED_REACH = 200

/**
 * The part of canvas `root`, as `view` shows it, that stays in reach: right of the tool rail, under the top bar, in the
 * window and clear of the inspector.
 */
function roomOf(root: HTMLElement | null, view: View): Rect {
  const panel = root?.querySelector<HTMLElement>(':scope > .inspector')
  const rests = panel && { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
  return clearOfPanel(view.viewport, TOOLBAR_EDGE, rests ?? null)
}

interface Layout {
  scene: Scene
  placed: PositionGlide
  view: View
  rootRef: RefObject<HTMLElement | null>
  worldRef: RefObject<HTMLElement | null>
  navigation: Navigation
}

/** Where the current render leaves room for the camera, the floating panels and the wires. */
export function useCanvasLayout({ scene, placed, view, rootRef, worldRef, navigation }: Layout) {
  const { byId, cardById, frameById, frames, selected, hidden, index, near } = scene
  const { rectOf, restOf } = placed
  const { tiers } = view
  useLayoutEffect(() => {
    // A selected card is fitted as it is drawn close up: with its title, its prompt and a picture's control row, which
    // being selected shows, as measured while it is drawn in full; else with the row's usual height.
    const fitted = (id: string, rect: Rect): Rect => {
      const el = tiers.of(id) === 'full' ? worldRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`) : null
      return asDrawn(cardBox(rect, 'full'), el ? drawnBox(el, rect, 'full').h : null, byId.has(id))
    }
    navigation.places = {
      all: () => [...byId.values(), ...cardById.values()].map((i) => i.rect),
      selected: () =>
        [...selected].flatMap((id) => {
          const card = byId.get(id) ?? cardById.get(id)
          return card ? fitted(id, card.rect) : (frameById.get(id)?.box ?? [])
        }),
      groups: () => frames.map((f) => f.box),
    }
  }, [navigation, byId, cardById, frameById, frames, selected, tiers, worldRef])

  // The index knows where the document has each picture; one drawn away from there while it moves (dragged, just
  // dropped, gliding back after an undo) is in reach by where it is drawn.
  const resting = useMemo(() => new Set(index.query(near)), [index, near])
  const away = placed.away()
  const inReach = away.length ? new Set(resting) : resting
  for (const id of away) {
    const rect = rectOf(id)
    if (rect && intersects(rect, near)) inReach.add(id)
    else inReach.delete(id)
  }

  // The box a card on media `rect` draws at its tier, and that box as drawn now, measured on the page.
  const cardAt = (id: string, rect: Rect | null) => rect && cardBox(rect, tiers.of(id) ?? 'full')
  const drawnAt = (id: string, rect: Rect | null) => {
    const el = worldRef.current?.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`) ?? null
    return rect && drawnBox(el, rect, tiers.of(id) ?? 'full')
  }
  // How high each card draws, measured once until the canvas draws again: it does not change as the camera moves, and
  // the wires and the toolbar look on every frame of a pan, where a measure would lay the page out.
  const heights = new Map<string, number | null>()
  /** Card `id` on media `rect` as `asDrawn` has it, measured on the page when `measure` is set and not measured yet. */
  const drawnAs = (id: string, rect: Rect | null, measure: boolean): Rect | null => {
    const box = cardAt(id, rect)
    if (!box) return null
    let h = heights.get(id)
    if (measure && h === undefined) {
      h = drawnAt(id, rect)?.h ?? null
      heights.set(id, h)
    }
    return asDrawn(box, h ?? null, byId.has(id) && (tiers.of(id) ?? 'full') === 'full')
  }

  const cardOf = (id: string) => cardAt(id, restOf(id))
  // The toolbar goes below a card whose top has no room, so it measures the card's control row, which a selected one shows.
  const drawnOf = (id: string) => drawnAt(id, restOf(id))
  /** Where `elements` are drawn on the canvas's screen, those drawn at all. */
  const measured = (elements: Element[]): Rect[] => {
    const root = rootRef.current
    if (!root) return []
    const at = root.getBoundingClientRect()
    return elements
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ x: r.left - at.left, y: r.top - at.top, w: r.width, h: r.height }))
  }
  // What floats over the canvas along the bottom, on screen: the minimap and the zoom pill in the bottom-right corner,
  // and the Agent's line while it shows (an empty dock has no size).
  const floating = (): Rect[] =>
    measured([
      ...(rootRef.current?.querySelectorAll('.minimap.open .minimap-map, .zoom-cluster') ?? []),
      ...document.querySelectorAll('.agent-dock'),
    ])
  const inWorld = (r: Rect): Rect => ({ ...toWorld(view.camera, r), w: r.w / view.camera.z, h: r.h / view.camera.z })
  const onScreen = (r: Rect | null): Rect | null => r && { ...toScreen(view.camera, r), w: r.w * view.camera.z, h: r.h * view.camera.z }
  // The names of the frames not selected, which stand over the frames' top edges at one size at any zoom, so are measured.
  const frameNames = (): Rect[] =>
    measured(
      [...(worldRef.current?.querySelectorAll('.frame-name') ?? [])].filter(
        (el) => !selected.has(el.closest('[data-frame]')?.getAttribute('data-frame') ?? ''),
      ),
    ).map(inWorld)
  // A selected parameter grid's column heads sit above its own frame, so unlike its name they must also keep its toolbar clear.
  const gridHeads = (): Rect[] => measured([...(worldRef.current?.querySelectorAll('.grid-head') ?? [])]).map(inWorld)
  // The cards the toolbar could cover near world box `near`, as drawn, whose media the index has, which what they draw
  // round it reaches past; the frames' names; and the chrome in the corner, which it keeps off as off a card.
  const othersNear = (near: Rect) =>
    index
      .query({
        x: near.x - CARD_CHROME.right,
        y: near.y - SELECTED_REACH,
        w: near.w + CARD_CHROME.left + CARD_CHROME.right,
        h: near.h + SELECTED_REACH + CARD_REACH,
      })
      .flatMap((id) => (selected.has(id) || hidden.has(id) ? [] : (drawnAs(id, restOf(id), true) ?? [])))
      .concat(frameNames(), gridHeads(), floating().map(inWorld))
  /** The cards drawn in the window other than `id`, and the selection's toolbar, on screen: what the add panel keeps off. */
  const othersInView = (id: string): Rect[] => {
    const seen = inWorld({ x: 0, y: 0, ...view.viewport })
    return index
      .query({ x: seen.x, y: seen.y - SELECTED_REACH, w: seen.w, h: seen.h + SELECTED_REACH + CARD_REACH })
      .flatMap((other) => (other === id || hidden.has(other) ? [] : (onScreen(drawnAs(other, restOf(other), true)) ?? [])))
      .concat(measured([...(rootRef.current?.querySelectorAll('.toolbar2d') ?? [])]))
  }
  /**
   * The card a wire was drawn from, as the add panel keeps off it: its control row, which shows again as the pointer
   * comes back to it, and its ports, which hang out of either side.
   */
  const wiredFrom = (id: string): Rect | null => {
    const r = drawnAs(id, restOf(id), true)
    return r && { x: r.x - CARD_CHROME.left, y: r.y, w: r.w + CARD_CHROME.left + CARD_CHROME.right, h: r.h }
  }
  const toolbarRoom = (): Rect => roomOf(rootRef.current, view)
  // The window less all that floats over it, where an agent's pictures go (viewReport).
  const freeArea = (): Rect => freeOf(toolbarRoom(), floating())

  // A frame's name keeps one size on screen over its top edge as far as the room there allows (`--name-scale`); its size
  // is measured once until the canvas draws again, as a card's height is.
  const nameSizes = new Map<string, { w: number; h: number } | null>()
  const nameOf = (id: string): Rect | null => {
    const world = worldRef.current
    const box = rectOf(id)
    if (!world || !box) return null
    if (!nameSizes.has(id)) {
      const el = world.querySelector<HTMLElement>(`[data-frame="${CSS.escape(id)}"] > .frame-name`)
      nameSizes.set(id, el ? { w: el.offsetWidth, h: el.offsetHeight } : null)
    }
    const size = nameSizes.get(id)
    return size ? { x: box.x, y: box.y - size.h, ...size } : null
  }
  /**
   * What a wire is routed round for card `id` on media `rect`: the most it draws at any tier, with a picture's control
   * row, so a wire keeps its route as the zoom changes the tier, and with `measure`, as for a selected card, all it draws
   * in full. A frame's name counts at its size at 100%.
   */
  const routedAs = (id: string, rect: Rect | null, measure: boolean): Rect | null => {
    if (!rect) return null
    const full = asDrawn(cardBox(rect, 'full'), null, byId.has(id))
    const top = cardBox(rect, 'compact').y
    const drawn = measure && (tiers.of(id) ?? 'full') === 'full' ? drawnAs(id, rect, true) : null
    const bottom = Math.max(full.y + full.h, drawn ? drawn.y + drawn.h : -Infinity)
    return { ...full, y: top, h: bottom - top }
  }
  const obstacles = {
    routedAs,
    // A card draws its title and prompt round its media, a picture its control row too, and a selected one more, which
    // is measured; only cards whose media is near enough for that to reach `area` are looked at. A frame's name is
    // kept off as a card is: a wire through it cut the name in two.
    cardsIn: (area: Rect) =>
      index
        .query({ x: area.x, y: area.y - SELECTED_REACH, w: area.w, h: area.h + SELECTED_REACH + CARD_REACH })
        .flatMap((id) => (hidden.has(id) ? [] : (routedAs(id, rectOf(id), selected.has(id)) ?? [])))
        .concat(frames.flatMap((f) => nameOf(f.node.id) ?? []).filter((r) => intersects(r, area))),
    framesIn: (area: Rect) => frames.flatMap((f) => (!f.f.collapsed && intersects(f.box, area) ? [f.box] : [])),
    // The page's own controls and panels over the window, which the wires keep from under, the inspector and the
    // minimap too: measured once the canvas has drawn, since they stand still on screen while the camera moves.
    chrome: () =>
      measured([...document.querySelectorAll('.frame-header, .rail, .corner .star, .cluster, .inspector, .inspector-tab, .minimap-map')]),
  }
  return { inReach, measured, freeArea, toolbarRoom, cardOf, drawnOf, drawnAt, onScreen, othersNear, othersInView, wiredFrom, obstacles }
}
