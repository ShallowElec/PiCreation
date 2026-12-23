/**
 * The cards on the canvas that show a shot of a film (`ImageParams.shotId`). A version of the shot is a result of one of
 * them, and there is no other list. What the shot shows is worked out from them each time it is read, so the page, the
 * kernel and the agent tell the same, and a result that arrives is in the film by itself.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import {
  inputEdges,
  keptRecipe,
  kindOf,
  readImage,
  setInMotion,
  shownResult,
  takes,
  wordedRecipe,
  type ImageParams,
  type Offering,
  type Recipe,
  type Result,
} from './image'
import { shotAt } from './shotPlaces'
import type { Output } from './steps'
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
  /** What a film plays of it: the result, or what its card's edit steps made of it where the card shows that. */
  source: FilmSource
  /** Its card shows this result: what the card is compared by, exported as and set in motion from. */
  current: boolean
  /** The shot shows it, wherever the film follows the shot. */
  inUse: boolean
}

/** What a shot shows, and the card it is on. */
interface Shown {
  card: string
  source: FilmSource
}

/** `made`, a result of a card named `name` or what the card's edit steps made of one, as a film plays it. */
export function mediaOf(name: string, made: Result | Output): FilmSource {
  const { asset, width, height, duration } = made
  const poster = 'poster' in made ? made.poster : undefined
  return {
    asset,
    kind: kindOf(made),
    name,
    width,
    height,
    ...(duration !== undefined && { duration }),
    ...(poster !== undefined && { poster }),
  }
}

function shotCard(node: NodeRecord): ShotCard | null {
  const p = readImage(node)
  if (p?.shotId === undefined) return null
  const shown = shownResult(p)
  // A voice or a sound made for the shot is heard with it, and is no picture of it.
  if ((shown ? kindOf(shown) : p.recipe?.output) === 'audio') return null
  return { id: node.id, p, ...(shown && { source: { ...mediaOf(p.name, shown), nodeId: node.id } }) }
}

/** Records never change once stored, so each card is read once, and each document's cards are sorted by shot once. */
const read = new WeakMap<NodeRecord, ShotCard | null>()
const sorted = new WeakMap<Nodes, ReadonlyMap<string, ShotCard[]>>()

/** When the first result of a card was made; past any time for one with none, or one brought in. */
const madeAt = ({ p }: ShotCard) => p.results[0]?.made?.at ?? Number.MAX_VALUE

/**
 * The cards of shot `shot`, by when their first results were made and then in the order the document has them, which puts
 * a card last that an undo brings back.
 */
export function cardsOf(nodes: Nodes, shot: string): readonly ShotCard[] {
  let byShot = sorted.get(nodes)
  if (!byShot) {
    const cards = Object.values(nodes).flatMap((node) => {
      let card = read.get(node)
      if (card === undefined) read.set(node, (card = shotCard(node)))
      return card ?? []
    })
    byShot = Map.groupBy(
      cards.sort((a, b) => madeAt(a) - madeAt(b)),
      ({ p }) => p.shotId!,
    )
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

/**
 * The seconds of the video that shows shot `shot`: of its file, or, until the card that is to show it has one, of what
 * that is set to make, where its model lets one say how long. None while the shot shows a still.
 */
export function videoSeconds(doc: ProjectDocument, shot: string, offering: Offering): number | undefined {
  const named = shotAt(doc.nodes, shot)?.card
  const waiting = cardsOf(doc.nodes, shot).find(({ id, source }) => id === named && !source)?.p.recipe
  if (waiting?.output === 'video' && takes(offering, waiting).duration) return waiting.duration
  return shotShows(doc, shot)?.source.duration
}

/** The card of shot `shot` to go to on the canvas: the one that shows it, else the first that has yet to be made. */
export const cardOfShot = (doc: ProjectDocument, shot: string): string | undefined =>
  shotShows(doc, shot)?.card ?? cardsOf(doc.nodes, shot)[0]?.id

/**
 * Whether a new card that sets a picture in motion (`setInMotion`) is what its shot shows from then on: when that picture
 * is what the shot shows now. A video of another version is one more to choose from.
 */
export function takesOver(doc: ProjectDocument, ...card: Parameters<typeof setInMotion>): boolean {
  const source = setInMotion(...card)
  const shot = source === undefined ? undefined : readImage(doc.nodes[source])?.shotId
  return shot !== undefined && shotAt(doc.nodes, shot) !== undefined && shotShows(doc, shot)?.card === source
}

/**
 * The cards of the shots that are in a storyboard only `before` or only `after` an edit, as they are from then on where
 * that changes them. One that said what its shot does has the last of it as its own prompt once the shot is gone, and so
 * goes on making the same; when the shot is back, saying just that, the card follows it again.
 */
export function keptWords(before: ProjectDocument, after: ProjectDocument): NodeRecord[] {
  return Object.values(after.nodes).flatMap((node) => {
    const shot = node.params['shotId']
    if (typeof shot !== 'string') return []
    const was = shotAt(before.nodes, shot) !== undefined
    const recipe = was === (shotAt(after.nodes, shot) !== undefined) ? undefined : readImage(node)?.recipe
    if (!recipe) return []
    const { prompt } = was ? wordedRecipe(before, node.id, recipe) : keptRecipe(after, node.id, recipe)
    if (prompt === recipe.prompt) return []
    return { ...node, params: { ...node.params, recipe: { ...(node.params['recipe'] as Recipe), prompt } } }
  })
}

/** Every version of shot `shot`: the results of its cards, a card's together, in the order of `cardsOf`. */
export function shotVersions(doc: ProjectDocument, shot: string): Version[] {
  const shown = shotShows(doc, shot)?.card
  return cardsOf(doc.nodes, shot).flatMap(({ id, p, source }) =>
    p.results.map((result, i) => {
      const current = i === p.current
      const plays = current && source ? source : { ...mediaOf(p.name, result), nodeId: id }
      return { card: id, result, source: plays, current, inUse: current && id === shown }
    }),
  )
}
