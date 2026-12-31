/**
 * An episode's storyboard on the canvas: the frame its shots' cards stand in, and where a new card goes there. The page
 * and an agent's tools add a shot's card by the same command, which places it by these rules.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { Episode } from './film'
import { FRAME, membersOf, readFrame, type Box, type FrameParams } from './frame'
import { cardRects, readImage, nodeRect, settingsFor, type Recipe } from './image'
import { bounds, CARD_CHROME, CARD_GAP, CAST_ROW, CONTROL_ROW, intersects, NODE_SIZE, pictureFootprint } from './layout'
import { cardsOf } from './shots'
import { shotAt } from './shotPlaces'

/** Between the edge of the frame and the cards in it, as round grouped cards. */
const PAD = 40
/** Between a new frame and what stands above it: more than between cards, so that it reads as something of its own. */
const APART = 120
/** From the left of one card to the left of the next. */
const COLUMN = CARD_CHROME.left + NODE_SIZE + CARD_CHROME.right + CARD_GAP

const pictureBox = (node: NodeRecord) => {
  const p = readImage(node)
  return p && nodeRect(node, p)
}

const areaOf = (doc: ProjectDocument, id: string): Box => {
  const { position, params } = doc.nodes[id]!
  const { w, h } = params as FrameParams
  return { ...position, w, h }
}

/** The frames that hold cards of the shots of `episode`, the one with the most first, and of two in each other the inner. */
export function boardsOf(doc: ProjectDocument, episode: Pick<Episode, 'story'>): string[] {
  const cards = new Set(episode.story.shots.flatMap(({ id }) => cardsOf(doc.nodes, id).map((card) => card.id)))
  if (!cards.size) return []
  return Object.values(doc.nodes)
    .flatMap((node) => {
      if (!readFrame(node)) return []
      const held = membersOf(doc, node.id, pictureBox).filter((id) => cards.has(id)).length
      const { w, h } = areaOf(doc, node.id)
      return held ? [{ id: node.id, held, area: w * h }] : []
    })
    .toSorted((a, b) => b.held - a.held || a.area - b.area)
    .map(({ id }) => id)
}

/**
 * Whether frame `node`, which one step made with the cards of shots `beside` it, holds one of a shot that was added since:
 * taken back with that step, it would leave that card standing loose.
 */
export function holdsOthersShots(doc: ProjectDocument, node: NodeRecord, beside: ReadonlySet<string>): boolean {
  if (!readFrame(node)) return false
  const isShot = (id: string) => readImage(doc.nodes[id])?.shotId !== undefined
  return [...beside].some(isShot) && membersOf(doc, node.id, pictureBox).some((id) => !beside.has(id) && isShot(id))
}

/** A card to add, by the shape of what it makes or shows. */
export interface BoardCard {
  shot: string
  shape: Pick<Recipe, 'width' | 'height'>
}

export interface BoardPlaces {
  positions: { x: number; y: number }[]
  /** Frames to add, or, with the id of one, to open, as large as it has to be for the cards that go into it. */
  frames: { id?: string; box: Box }[]
}

const encloses = (outer: Box, { x, y, w, h }: Box): boolean =>
  outer.x <= x && outer.y <= y && outer.x + outer.w >= x + w && outer.y + outer.h >= y + h

const heightOf = ({ width, height }: BoardCard['shape']) => (NODE_SIZE * height) / width

/**
 * Where new cards of `episode` go: in its frame, at the place its shot has in the order of the board, or the next one
 * free there. A frame with no room grows down, or else to the right, but never over anything that is not in it; one that
 * cannot is left as it is, and the cards go in a new one, never into a frame round it that holds cards of another storyboard too.
 * The new one stands under everything on the canvas, with a place for every shot, so that the cards added later stand in
 * order without any being moved. Nothing already there moves.
 */
export function boardPlaces(doc: ProjectDocument, episode: Pick<Episode, 'story'>, cards: readonly BoardCard[]): BoardPlaces {
  const order = new Map(episode.story.shots.map(({ id }, i) => [id, i]))
  const cast = (shot: string) => (shotAt(doc.nodes, shot)?.settings.length ?? 0) * CAST_ROW
  const boxes = cards.map(({ shot, shape }) => ({ w: NODE_SIZE, h: heightOf(shape) + cast(shot) }))
  const row = CARD_CHROME.top + Math.max(...boxes.map(({ h }) => h)) + CARD_CHROME.bottom + CONTROL_ROW + CARD_GAP
  // A card lists the people and places that come along under it, which its own box leaves out.
  const drawn = Object.values(doc.nodes).flatMap((node) => {
    const p = readImage(node)
    if (!p?.recipe) return []
    const rect = nodeRect(node, p)
    return [{ ...rect, h: rect.h + settingsFor(doc, node.id, p.recipe).length * CAST_ROW }]
  })
  const taken = [...cardRects(doc), ...drawn].map(pictureFootprint)
  const areas = new Map(
    Object.values(doc.nodes).flatMap((node) => (node.type === FRAME && readFrame(node) ? [[node.id, areaOf(doc, node.id)]] : [])),
  )
  const used = new Set<string>()
  const fresh: Box[] = []

  /** The frames but `id` that are not round all of `area`: what stands there is theirs, also where they have room. */
  const besides = (area: Box, id?: string) => [...areas].flatMap(([other, box]) => (other === id || encloses(box, area) ? [] : [box]))

  /** The first place free for a card of `size` in `area`, that of frame `id`, from place `at` on, else before it. */
  const placeIn = (area: Box, size: { w: number; h: number }, at: number, id?: string) => {
    const others = [...taken, ...besides(area, id)]
    const columns = Math.max(1, Math.floor((area.w - 2 * PAD + CARD_GAP) / COLUMN))
    const rows = Math.floor((area.h - 2 * PAD + CARD_GAP) / row)
    const places = Array.from({ length: columns * rows }, (_, i) => i)
    for (const i of [...places.slice(at), ...places.slice(0, at).reverse()]) {
      const spot = {
        x: area.x + PAD + CARD_CHROME.left + (i % columns) * COLUMN,
        y: area.y + PAD + CARD_CHROME.top + Math.floor(i / columns) * row,
      }
      const box = pictureFootprint({ ...spot, ...size })
      if (box.x + box.w > area.x + area.w || others.some((other) => intersects(box, other))) continue
      taken.push(box)
      return spot
    }
    return undefined
  }

  /** `area` of frame `id` with room for one more row or column, where nothing but it stands there. */
  const more = (id: string, area: Box): Box | undefined => {
    const others = [...taken, ...besides(area, id), ...fresh]
    const down = { x: area.x, y: area.y + area.h, w: area.w, h: row }
    const right = { x: area.x + area.w, y: area.y, w: COLUMN, h: area.h }
    // A card that stands across the edge is in the frame, or was put there by a person: it is no reason not to grow.
    const clear = (strip: Box, across: (box: Box) => boolean) => others.every((box) => across(box) || !intersects(box, strip))
    if (area.w >= COLUMN + 2 * PAD - CARD_GAP && clear(down, (box) => box.y < down.y)) return { ...area, h: area.h + row }
    if (area.h >= row + 2 * PAD - CARD_GAP && clear(right, (box) => box.x < right.x)) return { ...area, w: area.w + COLUMN }
    return undefined
  }

  const inFrame = (id: string, size: { w: number; h: number }, at: number) => {
    // Twice at most: what stands across the edge may take the first row added.
    for (let area: Box | undefined = areas.get(id)!, tries = 0; area && tries < 3; area = more(id, area), tries++) {
      const spot = placeIn(area, size, at, id)
      if (!spot) continue
      used.add(id)
      areas.set(id, area)
      return spot
    }
    return undefined
  }

  /** Whether frame `id` holds a card of a shot in another storyboard too. */
  const isShared = (id: string) =>
    membersOf(doc, id, pictureBox).some((card) => {
      const shot = readImage(doc.nodes[card])?.shotId
      return shot !== undefined && !order.has(shot) && shotAt(doc.nodes, shot) !== undefined
    })
  // One that a person puts round several storyboards is not this one's own; one with a group of its shots in it is.
  const held = boardsOf(doc, episode)
  const boards = held.filter((id) => !(isShared(id) && held.some((other) => other !== id && encloses(areas.get(id)!, areas.get(other)!))))
  const positions = cards.map(({ shot }, i) => {
    const size = boxes[i]!
    // Another version of a shot leaves the places of the others to them.
    const at = cardsOf(doc.nodes, shot).length ? order.size : (order.get(shot) ?? order.size)
    for (const id of boards) {
      const spot = inFrame(id, size, at)
      if (spot) return spot
    }
    let area = fresh[0]
    let spot = area && placeIn(area, size, at)
    if (area && !spot) {
      area.h += row
      spot = placeIn(area, size, at)
    }
    if (spot) return spot
    const places = Math.max(order.size, cards.length)
    const columns = Math.ceil(Math.sqrt(places))
    const all = bounds([...taken, ...areas.values()])
    area = {
      x: all?.x ?? 0,
      y: all ? all.y + all.h + APART : 0,
      w: columns * COLUMN - CARD_GAP + 2 * PAD,
      h: Math.ceil(places / columns) * row - CARD_GAP + 2 * PAD,
    }
    fresh.push(area)
    return placeIn(area, size, at < places ? at : 0)!
  })
  return { positions, frames: [...[...used].map((id) => ({ id, box: areas.get(id)! })), ...fresh.map((box) => ({ box }))] }
}
