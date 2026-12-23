/** Where a shot of a film stands, by its id alone, which is what its cards and clips name it by. */
import type { ProjectDocument } from '@picreation/core'
import { readFilm, type Episode, type Film } from './film'
import type { ShotSetting } from './shotWords'
import type { StoryShot } from './story'

export interface ShotPlace {
  episode: Episode
  shot: StoryShot
  /** The card chosen to show the shot, which may be gone since; none while nobody chose one. */
  card?: string
  /** What the shot is bound to that is seen in it. */
  settings: readonly ShotSetting[]
}

type Nodes = ProjectDocument['nodes']

function placesIn(film: Film): ReadonlyMap<string, ShotPlace> {
  const places = new Map<string, ShotPlace>()
  const entities = new Map(film.entities.map((entity) => [entity.id, entity]))
  for (const episode of film.episodes) {
    const records = new Map(episode.shots.map((record) => [record.id, record]))
    for (const shot of episode.story.shots) {
      if (places.has(shot.id)) continue
      const { card, references = [] } = records.get(shot.id) ?? {}
      const settings = references.flatMap(({ entityId, revisionId }): ShotSetting[] => {
        const entity = entities.get(entityId)
        const revision = entity?.revisions.find(({ id }) => id === revisionId)
        return entity && revision && entity.kind !== 'voice' ? [{ name: entity.name, description: revision.notes }] : []
      })
      places.set(shot.id, { episode, shot, ...(card !== undefined && { card }), settings })
    }
  }
  return places
}

/** Every card asks for its shot on every change of the document, so the shots are found once for each set of records. */
const byFilm = new WeakMap<Film, ReadonlyMap<string, ShotPlace>>()
const byNodes = new WeakMap<Nodes, ReadonlyMap<string, ShotPlace>>()

/** Every shot in a storyboard of the film `nodes` hold, by its id. */
export function shotPlaces(nodes: Nodes): ReadonlyMap<string, ShotPlace> {
  let places = byNodes.get(nodes)
  if (!places) {
    const { film } = readFilm(nodes)
    places = byFilm.get(film) ?? placesIn(film)
    byFilm.set(film, places)
    byNodes.set(nodes, places)
  }
  return places
}

/** The shot `id` in the storyboard of its episode; undefined for one that is in none, such as one deleted since. */
export const shotAt = (nodes: Nodes, id: string): ShotPlace | undefined => shotPlaces(nodes).get(id)

/**
 * The shot of `episode` that shot `id` is by now, as somebody joined it to another, and the card that showed it until then;
 * `id` itself while a storyboard has it, or where nobody knows.
 */
export function shotNow({ story, shots }: Pick<Episode, 'story' | 'shots'>, id: string): { id: string; card?: string | undefined } {
  const joins = shots.flatMap(({ id: to, joined = [] }) => joined.map((one) => ({ ...one, to })))
  const joinOf = (shot: string) => joins.find((one) => one.shot === shot)
  // In a file written by hand two shots can each be joined to the other, which leads back.
  const past = new Set<string>()
  let now = id
  while (!past.has(now) && !story.shots.some((shot) => shot.id === now)) {
    past.add(now)
    now = joinOf(now)?.to ?? now
  }
  return { id: now, card: now === id ? undefined : joinOf(id)?.card }
}
