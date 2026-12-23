/**
 * What is done to a shot of a film as a whole, whose words, cards on the canvas and clips are records of their own: each
 * is one command, so all of it goes through or none, and one undo takes it back.
 */
import { CommandError, defineCommand, type Transaction } from '@picreation/core'
import { z } from 'zod'
import { filmEdit, filmName, filmPlace, readFilm, replaceEpisode, type Episode, type FilmEdit } from './shared/film'
import { readImage } from './shared/image'
import { shotAt, type ShotPlace } from './shared/shotPlaces'
import { keptWords, shotVersions } from './shared/shots'

/**
 * Stores and removes the records of a film an edit changed (`shared/film.ts` `filmEdit`). The cards of a shot that leaves
 * the storyboards with it keep its last words, as the document has them and not as whoever took it out last read them.
 */
export function storeFilm(tx: Transaction, { put, remove }: FilmEdit): void {
  const before = tx.document
  const { nodes } = before
  const { unreadable } = readFilm(nodes)
  for (const { id, params } of put) {
    // Whoever sent this was shown none of what is stored there, and would lose it without knowing.
    if (unreadable.includes(id)) throw new CommandError(`无法读取${filmName(nodes, id)}`)
    tx.put('nodes', { ...(nodes[id] ?? { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }), params })
  }
  for (const id of remove) tx.remove('nodes', id)
  for (const card of keptWords(before, tx.document)) tx.put('nodes', card)
}

/** Stores what `change` makes of `episode`. */
function editEpisode(tx: Transaction, episode: Episode, change: Partial<Episode>): void {
  const { nodes } = tx.document
  const { film } = readFilm(nodes)
  storeFilm(tx, filmEdit(film, replaceEpisode(film, { ...episode, ...change }), nodes, Date.now()))
}

/** The shot `id`, or a refusal when no storyboard has it. */
function shotIn(tx: Transaction, id: string): ShotPlace {
  const place = shotAt(tx.document.nodes, id)
  if (!place) throw new CommandError('找不到这个镜头')
  return place
}

/** The records of an episode's shots with `card` as the one that shows shot `shot`. */
const shownBy = (shots: Episode['shots'], shot: string, card: string): Episode['shots'] =>
  shots.some(({ id }) => id === shot)
    ? shots.map((record) => (record.id === shot ? { ...record, card } : record))
    : [...shots, { id: shot, references: [], card }]

/** Has the shot of `card` shown by it from now on. */
export function takeOver(tx: Transaction, card: string): void {
  const { episode, shot } = shotIn(tx, readImage(tx.node(card))?.shotId ?? '')
  editEpisode(tx, episode, { shots: shownBy(episode.shots, shot.id, card) })
}

/** Uses a version of a shot: its card shows that result, and the shot shows that card. */
const useVersion = defineCommand({
  id: 'shot.use',
  title: '选用版本',
  effect: 'edit',
  args: z.strictObject({ shot: z.string(), card: z.string(), asset: z.string() }),
  run(tx, { shot, card, asset }) {
    const { episode } = shotIn(tx, shot)
    const versions = shotVersions(tx.document, shot).filter((version) => version.card === card)
    const current = versions.findIndex(({ result }) => result.asset === asset)
    if (current < 0) throw new CommandError('找不到这个版本')
    const node = tx.node(card)
    tx.put('nodes', { ...node, params: { ...node.params, current } })
    editEpisode(tx, episode, { shots: shownBy(episode.shots, shot, card) })
  },
})

export const shotCommands = [useVersion]
