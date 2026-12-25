import type { ProjectDocument } from '@picreation/core'
import type { Entity, EntityRevision, Film, OpenFilm } from './film'
import { readImage } from './image'
import type { FilmSource } from './timeline'

type Nodes = ProjectDocument['nodes']

export function newSetting(id: string, kind: Entity['kind'], name: string, version: string, created: number): Entity {
  const revision: EntityRevision = { id: version, created, notes: '', avoid: '', references: [], variant: '' }
  return { id, name: name.trim(), kind, revisions: [revision], current: revision.id }
}

export const compatibleReference = (entity: Entity, source: FilmSource) =>
  entity.kind === 'voice' ? source.kind === 'audio' : source.kind === 'image'

export const currentRevision = (entity: Entity): EntityRevision => entity.revisions.find((revision) => revision.id === entity.current)!

/** A version can be edited in place or copied first; existing bindings keep the version they name. */
export function revised(entity: Entity, patch: Partial<Omit<EntityRevision, 'created' | 'id'>>, id?: string, created = Date.now()): Entity {
  const current = currentRevision(entity)
  const next = { ...current, ...patch }
  if (id === undefined) return { ...entity, revisions: entity.revisions.map((r) => (r === current ? next : r)) }
  return { ...entity, current: id, revisions: [...entity.revisions, { ...next, id, created }] }
}

export function withReference(entity: Entity, source: FilmSource, add: boolean): Entity {
  const current = currentRevision(entity)
  if (current.references.some((reference) => reference.asset === source.asset) === add) return entity
  const references = add ? [...current.references, source] : current.references.filter((ref) => ref.asset !== source.asset)
  return revised(entity, { references })
}

const pictured = ({ references }: EntityRevision) => references.some((source) => source.kind === 'image')

/** Whether pictures are what setting `entity` is known by: a voice has a sound, and a world only words. */
export const takesPictures = ({ kind }: Entity): boolean => kind !== 'voice' && kind !== 'world'

/** Whether setting `entity` as it is now has no picture that a shot could be made with. */
export const lacksPicture = (entity: Entity): boolean =>
  takesPictures(entity) && !entity.revisions.some((revision) => revision.id === entity.current && pictured(revision))

/** A finished voice or world has no picture to wait for. An update of it must not move existing bindings. */
const ready = (entity: Entity, revision: EntityRevision) =>
  takesPictures(entity) ? pictured(revision) : revision.references.length > 0 || revision.notes !== ''

const usedBy = (film: Film, entity: Entity) =>
  film.episodes.some(({ shots }) =>
    shots.some(({ references }) => references.some((ref) => ref.entityId === entity.id && ref.revisionId === entity.current)),
  )

/**
 * Whether the version setting `entity` is at stays as it is, as shots go by it. One without a picture that nothing was made
 * with is still being written, though names in the shots may have bound it to them already.
 */
export function isFrozen(film: Film, nodes: Nodes, entity: Entity): boolean {
  const current = entity.revisions.find(({ id }) => id === entity.current)
  if (!current || !usedBy(film, entity)) return false
  const madeWith = () =>
    Object.values(nodes).some((node) =>
      readImage(node)?.results.some(({ made }) => made?.cast?.some(({ revisionId }) => revisionId === current.id)),
    )
  return ready(entity, current) || madeWith()
}

/** Move only shots waiting for an unfinished reference to the new current version. */
export function withCurrent<F extends Film>(film: F, entityId: string): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  if (!entity) return film
  const waits = new Set(
    entity.revisions.filter((revision) => !ready(entity, revision) && revision.id !== entity.current).map(({ id }) => id),
  )
  if (!waits.size) return film
  const episodes = film.episodes.map((episode) => ({
    ...episode,
    shots: episode.shots.map((shot) => ({
      ...shot,
      references: shot.references.map((ref) =>
        ref.entityId === entityId && waits.has(ref.revisionId) ? { ...ref, revisionId: entity.current } : ref,
      ),
    })),
  }))
  return { ...film, episodes }
}

/**
 * `film` with setting `entityId` described as `notes` say: in place, or as a new version `next` where the one it is at stays
 * as it is, which the shots that wait for its picture go on to.
 */
export function withNotes<F extends Film>(film: F, entityId: string, notes: string, next?: string): F {
  const entities = film.entities.map((one) => (one.id === entityId ? revised(one, { notes }, next) : one))
  return next === undefined ? { ...film, entities } : withCurrent({ ...film, entities }, entityId)
}

/**
 * How many shots of the open episode's storyboard go by an older version of setting `entityId`, how many of the others',
 * and which episodes those are in: one that is finished keeps its look until somebody updates it too.
 */
export function olderShots(film: OpenFilm, entityId: string): { open: number; others: number; episodes: string[] } {
  const current = film.entities.find(({ id }) => id === entityId)?.current
  const found = film.episodes.map(({ id, story, shots }) => {
    const older = shots.filter(
      (one) =>
        one.references.some((ref) => ref.entityId === entityId && ref.revisionId !== current) &&
        story.shots.some((shot) => shot.id === one.id),
    )
    return { id, count: older.length }
  })
  const others = found.filter(({ id, count }) => id !== film.activeEpisode && count)
  return {
    open: found.find(({ id }) => id === film.activeEpisode)?.count ?? 0,
    others: others.reduce((sum, { count }) => sum + count, 0),
    episodes: others.map(({ id }) => id),
  }
}

/** `film` with shot `shot`, or every shot of `episodes`, that has setting `entityId` going by the version it is at. */
export function withLatest<F extends Film>(film: F, entityId: string, which: { shot: string } | { episodes: readonly string[] }): F {
  const revisionId = film.entities.find(({ id }) => id === entityId)?.current
  if (revisionId === undefined) return film
  const goes = (episode: string, shot: string) => ('shot' in which ? shot === which.shot : which.episodes.includes(episode))
  const episodes = film.episodes.map((episode) => ({
    ...episode,
    shots: episode.shots.map((shot) =>
      goes(episode.id, shot.id)
        ? { ...shot, references: shot.references.map((ref) => (ref.entityId === entityId ? { ...ref, revisionId } : ref)) }
        : shot,
    ),
  }))
  return { ...film, episodes }
}

/**
 * `film` with picture `source` as the main one of setting `entityId`, before those it has: in place, or as a
 * new version `revisionId` where the one it is at stays as it is (`isFrozen`). The shots that went by one without a
 * picture go on to it, as they waited for it; those that have a picture keep it until somebody updates them.
 */
export function withPicture<F extends Film>(
  film: F,
  nodes: Nodes,
  entityId: string,
  source: FilmSource,
  revisionId: string,
  created = Date.now(),
): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  const current = entity && currentRevision(entity)
  if (!entity || !current || current.references[0]?.asset === source.asset) return film
  const references = [source, ...current.references.filter(({ asset }) => asset !== source.asset)]
  const next = revised(entity, { references }, isFrozen(film, nodes, entity) ? revisionId : undefined, created)
  return withCurrent({ ...film, entities: film.entities.map((one) => (one === entity ? next : one)) }, entityId)
}
