/** Where a shot of a film stands, by its id alone, which is what its cards and clips name it by. */
import type { ProjectDocument } from '@picreation/core'
import { readFilm, type Entity, type Episode, type Film } from './film'
import type { Described } from './shotWords'
import type { StoryShot } from './story'

/** Which version of a setting a shot or a card goes by. */
export interface SettingRef {
  entityId: string
  revisionId: string
}

/** A setting that is seen in a picture, as the version a shot or a card goes by has it. */
export interface ShotSetting extends SettingRef, Described {
  kind: Exclude<Entity['kind'], 'voice'>
  /** What it is to be without. */
  avoid: string
  /** The pictures that show it, its main one first; none for a world, which its description alone tells of. */
  pictures: readonly string[]
  /** The setting has gone on to another version. */
  older?: true
}

export interface ShotPlace {
  episode: Episode
  shot: StoryShot
  /** The card chosen to show the shot, which may be gone since; none while nobody chose one. */
  card?: string
  /** What the shot is bound to that is seen in it. */
  settings: readonly ShotSetting[]
}

type Nodes = ProjectDocument['nodes']

/** The settings `refs` name, less those that are gone and voices, which are not seen. */
function settingsOf(entities: ReadonlyMap<string, Entity>, refs: readonly SettingRef[]): ShotSetting[] {
  return refs.flatMap(({ entityId, revisionId }): ShotSetting[] => {
    const entity = entities.get(entityId)
    const revision = entity?.revisions.find(({ id }) => id === revisionId)
    if (!entity || !revision || entity.kind === 'voice') return []
    const { name, kind } = entity
    const seen = kind === 'world' ? [] : revision.references.filter((source) => source.kind === 'image')
    const pictures = [...new Set(seen.map(({ asset }) => asset))]
    const older = revisionId !== entity.current && { older: true as const }
    return [{ entityId, revisionId, name, kind, description: revision.notes, avoid: revision.avoid, pictures, ...older }]
  })
}

interface Found {
  places: ReadonlyMap<string, ShotPlace>
  entities: ReadonlyMap<string, Entity>
}

function placesIn(film: Film): Found {
  const places = new Map<string, ShotPlace>()
  const entities = new Map(film.entities.map((entity) => [entity.id, entity]))
  for (const episode of film.episodes) {
    const records = new Map(episode.shots.map((record) => [record.id, record]))
    for (const shot of episode.story.shots) {
      if (places.has(shot.id)) continue
      const { card, references = [] } = records.get(shot.id) ?? {}
      places.set(shot.id, { episode, shot, ...(card !== undefined && { card }), settings: settingsOf(entities, references) })
    }
  }
  return { places, entities }
}

/** Every card asks for its shot on every change of the document, so the shots are found once for each set of records. */
const byFilm = new WeakMap<Film, Found>()
const byNodes = new WeakMap<Nodes, Found>()

function foundIn(nodes: Nodes): Found {
  let found = byNodes.get(nodes)
  if (!found) {
    const { film } = readFilm(nodes)
    found = byFilm.get(film) ?? placesIn(film)
    byFilm.set(film, found)
    byNodes.set(nodes, found)
  }
  return found
}

/** Every shot in a storyboard of the film `nodes` hold, by its id. */
export const shotPlaces = (nodes: Nodes): ReadonlyMap<string, ShotPlace> => foundIn(nodes).places

/** What setting `entityId` of the film `nodes` hold is called; undefined for one that is gone. */
export const settingName = (nodes: Nodes, entityId: string): string | undefined => foundIn(nodes).entities.get(entityId)?.name

/** The settings `refs` name in the film `nodes` hold, as they are now. */
export const settingsNamed = (nodes: Nodes, refs: readonly SettingRef[]): readonly ShotSetting[] =>
  refs.length ? settingsOf(foundIn(nodes).entities, refs) : []

/**
 * The settings a card with `params` goes by: those of its shot, less what was taken off this card, or its own where it
 * has some. Read without checking the rest, as cards ask on every change of the page.
 */
export function cardSettings(nodes: Nodes, params: Record<string, unknown> | undefined): readonly ShotSetting[] {
  const { shotId, cast, castOut } = params ?? {}
  const own = Array.isArray(cast) ? settingsNamed(nodes, cast as SettingRef[]) : undefined
  const settings = own ?? (typeof shotId === 'string' ? shotAt(nodes, shotId)?.settings : undefined) ?? []
  return Array.isArray(castOut) && castOut.length ? settings.filter(({ entityId }) => !castOut.includes(entityId)) : settings
}

/** Whether what a card with `params` is made with stands in the film too: the words of its shot, or settings. */
export const goesByFilm = (params: { shotId?: unknown; cast?: unknown } | null | undefined): boolean =>
  params?.shotId !== undefined || params?.cast !== undefined

/** What is a card's own of its settings, `own` until now, once setting `entityId` is taken off it. */
export const withoutSetting = (own: { cast?: SettingRef[]; castOut?: string[] }, entityId: string) =>
  own.cast ? { cast: own.cast.filter((ref) => ref.entityId !== entityId) } : { castOut: [...new Set([...(own.castOut ?? []), entityId])] }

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
