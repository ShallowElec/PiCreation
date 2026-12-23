/**
 * The cards on the canvas that show a shot of a film (`ImageParams.shotId`). A version of the shot is a result of one of
 * them, and there is no other list. What the shot shows is worked out from them each time it is read, so the page, the
 * kernel and the agent tell the same, and a result that arrives is in the film by itself.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { JoinedShot } from './film'
import {
  inputEdges,
  kindOf,
  NOTHING_OFFERED,
  readImage,
  setInMotion,
  shotPrompt,
  shownResult,
  takes,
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

function cardOf(node: NodeRecord): ShotCard | null {
  let card = read.get(node)
  if (card === undefined) read.set(node, (card = shotCard(node)))
  return card
}

/** What the card `id` of a shot shows. */
export const cardShows = (nodes: Nodes, id: string): FilmSource | undefined => (nodes[id] ? cardOf(nodes[id])?.source : undefined)

/**
 * When a card came to its shot; for one that was not told, when its first result was made, and past any time for one
 * without. Its results come and go, so only the time it was told keeps its place.
 */
const since = ({ p }: ShotCard) => p.shotSince ?? p.results[0]?.made?.at ?? Number.MAX_VALUE

/**
 * The cards of shot `shot`, by when they came to it (`since`) and then in the order the document has them, which puts a
 * card last that an undo brings back.
 */
export function cardsOf(nodes: Nodes, shot: string): readonly ShotCard[] {
  let byShot = sorted.get(nodes)
  if (!byShot) {
    const cards = Object.values(nodes).flatMap((node) => cardOf(node) ?? [])
    byShot = Map.groupBy(
      cards.sort((a, b) => since(a) - since(b)),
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

/** The card that is to show shot `shot` once it has something to show. */
function awaited(doc: ProjectDocument, shot: string): ShotCard | undefined {
  const named = shotAt(doc.nodes, shot)?.card
  return cardsOf(doc.nodes, shot).find(({ id, source }) => id === named && !source)
}

/**
 * The seconds `card` asks of a video; none where its model lets nobody say how long, or is one this computer does not
 * know, as what its recipe says may then mean nothing.
 */
function asked(card: ShotCard | undefined, offering: Offering): number | undefined {
  const recipe = card?.p.recipe
  if (recipe?.output !== 'video') return undefined
  if (offering !== NOTHING_OFFERED && !offering.models.some(({ id }) => id === recipe.model)) return undefined
  return takes(offering, recipe).duration ? recipe.duration : undefined
}

/**
 * The seconds of the video that shows shot `shot`: of its file, or, until the card that is to show it has one, those it
 * asks for. None while the shot shows a still.
 */
export const videoSeconds = (doc: ProjectDocument, shot: string, offering: Offering): number | undefined =>
  asked(awaited(doc, shot), offering) ?? shotShows(doc, shot)?.source.duration

/**
 * The seconds that were asked of the video that shows shot `shot`, or is to. Its file may be longer, as an engine makes
 * whole steps of frames.
 */
export function askedSeconds(doc: ProjectDocument, shot: string, offering: Offering): number | undefined {
  const shown = shotShows(doc, shot)?.card
  const showing = cardsOf(doc.nodes, shot).find(({ id }) => id === shown)
  return asked(awaited(doc, shot), offering) ?? asked(showing, offering)
}

/** Every card of `shots`, its voices and sounds among them. */
export const allCardsOf = (nodes: Nodes, shots: ReadonlySet<string>): NodeRecord[] =>
  Object.values(nodes).filter(({ params: { shotId } }) => typeof shotId === 'string' && shots.has(shotId))

/** The latest time a card came to its shot. The next one's is later, though the clock may have been set back. */
export const latestSince = (nodes: Nodes): number =>
  Object.values(nodes).reduce((latest, { params }) => Math.max(latest, Number(params['shotSince'] ?? 0)), 0)

/**
 * The cards of the shots `joined` as those of the shots they are one with by now, after what these have and in the order
 * they had. Where somebody else's edit had such a shot stay, it keeps its cards.
 */
export function joinedCards(nodes: Nodes, joined: readonly JoinedShot[], now: number): NodeRecord[] {
  if (!joined.length) return []
  const moved: Record<string, NodeRecord> = {}
  let since = latestSince(nodes)
  for (const { shot, to } of joined) {
    if (shotAt(nodes, shot)) continue
    const all = { ...nodes, ...moved }
    const order = cardsOf(all, shot).map(({ id }) => id)
    for (const node of allCardsOf(all, new Set([shot])).toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id))) {
      since = Math.max(since + 1, now)
      moved[node.id] = { ...node, params: { ...node.params, shotId: to, shotSince: since } }
    }
  }
  return Object.values(moved)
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
 * The cards of `doc` that an edit has parted from their shots or brought back to them, as they are from then on. One that
 * says what its shot does has the last of it as its own prompt once the shot is in no storyboard, and so goes on making
 * the same; `last` is the document that had the shot last, none where the card is to stay without. Such a card follows the
 * shot again when that is back, whatever it says by then.
 */
export function keptWords(doc: ProjectDocument, last: (shot: string, card: string) => ProjectDocument | undefined): NodeRecord[] {
  return Object.values(doc.nodes).flatMap((node) => {
    const { shotId: shot, lastWords, ...params } = node.params
    if (typeof shot !== 'string') return []
    const says = (prompt: string, marked: object) => {
      const recipe = { ...(params['recipe'] as Recipe), prompt }
      return [{ ...node, params: { ...params, shotId: shot, recipe, ...marked } }]
    }
    if (shotAt(doc.nodes, shot)) return lastWords ? says('', {}) : []
    const recipe = readImage(node)?.recipe
    const had = recipe && !recipe.prompt.trim() ? last(shot, node.id) : undefined
    const words = had && recipe && shotPrompt(had, shot, recipe.output)
    return words ? says(words, { lastWords: true }) : []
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
