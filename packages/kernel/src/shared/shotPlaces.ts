/** Where a shot of a film stands, by its id alone, which is what its cards and clips name it by. */
import type { ProjectDocument } from '@picreation/core'
import { readFilm, type Episode, type Film } from './film'
import type { StoryShot } from './story'

export interface ShotPlace {
  episode: Episode
  shot: StoryShot
  /** The card chosen to show the shot, which may be gone since; none while nobody chose one. */
  card?: string
}

type Nodes = ProjectDocument['nodes']

function placesIn(film: Film): ReadonlyMap<string, ShotPlace> {
  const places = new Map<string, ShotPlace>()
  for (const episode of film.episodes) {
    const cards = new Map(episode.shots.map(({ id, card }) => [id, card]))
    for (const shot of episode.story.shots) {
      const card = cards.get(shot.id)
      if (!places.has(shot.id)) places.set(shot.id, { episode, shot, ...(card !== undefined && { card }) })
    }
  }
  return places
}

/** Every card asks for its shot on every change of the document, so the shots are found once for each set of records. */
const byFilm = new WeakMap<Film, ReadonlyMap<string, ShotPlace>>()
const byNodes = new WeakMap<Nodes, ReadonlyMap<string, ShotPlace>>()

/** The shot `id` in the storyboard of its episode; undefined for one that is in none, such as one deleted since. */
export function shotAt(nodes: Nodes, id: string): ShotPlace | undefined {
  let places = byNodes.get(nodes)
  if (!places) {
    const { film } = readFilm(nodes)
    places = byFilm.get(film) ?? placesIn(film)
    byFilm.set(film, places)
    byNodes.set(nodes, places)
  }
  return places.get(id)
}
