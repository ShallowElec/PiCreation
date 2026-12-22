/**
 * The cards on the canvas that show a shot of a film (`ImageParams.shotId`). A version of the shot is a result of one of
 * them, and there is no other list. What the shot shows is worked out from them each time it is read, so the page, the
 * kernel and the agent tell the same, and a result that arrives is in the film by itself.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { IMAGE, inputEdges, kindOf, readImage, shownResult, type ImageParams, type Result } from './image'
import { shotAt } from './shotPlaces'
import type { FilmSource } from './timeline'

type Nodes = ProjectDocument['nodes']

/** A card of a shot and what it shows, as a film plays it; none while it has nothing to show. */
interface ShotCard {
  id: string
  p: ImageParams
  source?: FilmSource
}

export interface Version {
  card: string
  result: Result
  /** Its card shows this result: what the card is compared by, exported as and set in motion from. */
  current: boolean
  /** The shot shows it, wherever the film follows the shot. */
  inUse: boolean
}

/** What a shot shows, and the card it is on. */
export interface Shown {
  card: string
  source: FilmSource
}

function shotCard(node: NodeRecord): ShotCard | null {
  const p = node.type === IMAGE && typeof node.params['shotId'] === 'string' ? readImage(node) : null
  if (!p) return null
  const shown = shownResult(p)
  // A voice or a sound made for the shot is heard with it, and is no picture of it.
  if ((shown ? kindOf(shown) : p.recipe?.output) === 'audio') return null
  if (!shown) return { id: node.id, p }
  const { asset, width, height } = shown
  const source: FilmSource = {
    asset,
    kind: kindOf(shown),
    name: p.name,
    nodeId: node.id,
    width,
    height,
    ...('duration' in shown && shown.duration !== undefined && { duration: shown.duration }),
    ...('poster' in shown && shown.poster !== undefined && { poster: shown.poster }),
  }
  return { id: node.id, p, source }
}

/** Records never change once stored, so each card is read once, and each document's cards are sorted by shot once. */
const read = new WeakMap<NodeRecord, ShotCard | null>()
const sorted = new WeakMap<Nodes, ReadonlyMap<string, ShotCard[]>>()

/** The cards of shot `shot`, in the order the document has them. */
function cardsOf(nodes: Nodes, shot: string): readonly ShotCard[] {
  let byShot = sorted.get(nodes)
  if (!byShot) {
    const cards = Object.values(nodes).flatMap((node) => {
      let card = read.get(node)
      if (card === undefined) read.set(node, (card = shotCard(node)))
      return card ?? []
    })
    byShot = Map.groupBy(cards, ({ p }) => p.shotId!)
    sorted.set(nodes, byShot)
  }
  return byShot.get(shot) ?? []
}

/**
 * What shot `shot` shows: the card its record names, once that shows something. Until then the picture the card starts
 * from plays on, when it is one of the shot's: so 图生视频 changes nothing before the video is there. With no card named,
 * or one that is gone, the shot's first video, else its first picture.
 */
export function shotShows(doc: ProjectDocument, shot: string): Shown | undefined {
  const cards = cardsOf(doc.nodes, shot)
  const shows = (card: ShotCard | undefined): Shown | undefined => card?.source && { card: card.id, source: card.source }
  const by = (id: string | undefined) => (id === undefined ? undefined : cards.find((card) => card.id === id))
  const named = by(shotAt(doc.nodes, shot)?.card)
  const start = named && !named.source ? inputEdges(doc, named.id).findLast(({ role }) => role === 'first') : undefined
  return (
    shows(named) ??
    shows(by(start?.edge.from.node)) ??
    shows(cards.find(({ source }) => source?.kind === 'video')) ??
    shows(cards.find(({ source }) => source))
  )
}

/** Every version of shot `shot`: the results of its cards, in the order the document has them. */
export function shotVersions(doc: ProjectDocument, shot: string): Version[] {
  const shown = shotShows(doc, shot)?.card
  return cardsOf(doc.nodes, shot).flatMap(({ id, p }) =>
    p.results.map((result, i) => ({ card: id, result, current: i === p.current, inUse: i === p.current && id === shown })),
  )
}
