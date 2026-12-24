import { kindOf, readImage, shownResult } from '@picreation/kernel/shared/image'
import type { Entity, EntityRevision, Film } from '@picreation/kernel/shared/film'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { randomId } from '../bridge'
import type { State, Store } from '../store'
import { toast } from '../toast'
import { changeFilm } from './project'

type Nodes = State['doc']['nodes']

/** What the cards of the canvas show, as sources. */
export function canvasMedia(store: Store): FilmSource[] {
  return Object.entries(store.state.doc.nodes).flatMap(([nodeId, node]) => {
    const image = readImage(node)
    const shown = image && shownResult(image)
    if (!image || !shown) return []
    const kind = kindOf(shown)
    return [
      {
        asset: shown.asset,
        kind,
        name: image.name,
        nodeId,
        ...('poster' in shown && shown.poster ? { poster: shown.poster } : {}),
        ...('duration' in shown && shown.duration ? { duration: shown.duration } : {}),
      },
    ]
  })
}

const pictured = ({ references }: EntityRevision) => references.some((source) => source.kind === 'image')

/** Whether pictures are what setting `entity` is known by: a voice has a sound, and a world only words. */
export const takesPictures = ({ kind }: Entity): boolean => kind !== 'voice' && kind !== 'world'

/** Whether setting `entity` as it is now has no picture that a shot could be made with. */
export const lacksPicture = (entity: Entity): boolean =>
  takesPictures(entity) && !entity.revisions.some((revision) => revision.id === entity.current && pictured(revision))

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
  return (takesPictures(entity) ? pictured(current) : current.references.length > 0 || current.notes !== '') || madeWith()
}

/** `film` with its shots that go by a version of setting `entityId` without a picture going by the one it is at. */
export function withCurrent<F extends Film>(film: F, entityId: string): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  if (!entity) return film
  const waits = new Set(entity.revisions.filter((revision) => !pictured(revision)).map(({ id }) => id))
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
 * `film` with picture `source` given to setting `entityId`: in place, or as a new version `revisionId` where the one it is
 * at stays as it is (`isFrozen`). The shots that went by one without a picture go on to it, as they waited for it; those
 * that have a picture keep it until somebody updates them.
 */
export function withPicture<F extends Film>(film: F, nodes: Nodes, entityId: string, source: FilmSource, revisionId: string): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  const current = entity?.revisions.find(({ id }) => id === entity.current)
  if (!entity || !current || current.references.some(({ asset }) => asset === source.asset)) return film
  const given: EntityRevision = { ...current, references: [...current.references, source] }
  const next: Entity = isFrozen(film, nodes, entity)
    ? { ...entity, revisions: [...entity.revisions, { ...given, id: revisionId, created: Date.now() }], current: revisionId }
    : { ...entity, revisions: entity.revisions.map((one) => (one === current ? given : one)) }
  return withCurrent({ ...film, entities: film.entities.map((one) => (one === entity ? next : one)) }, entityId)
}

/** Gives the setting `entity` picture `source`, from anywhere on the page, and says what became of it. */
export async function givePicture(store: Store, entity: Entity, source: FilmSource): Promise<void> {
  const { nodes } = store.state.doc
  const id = randomId()
  let older = false
  const given = await changeFilm(store, (film) => {
    const next = withPicture(film, nodes, entity.id, source, id)
    older =
      !!film.entities.find((one) => one.id === entity.id)?.revisions.some(pictured) && next.entities.some(({ current }) => current === id)
    return next
  })
  if (given) toast(older ? `已存为「${entity.name}」的新版本，镜头仍用旧版本` : `已设为「${entity.name}」的参考图`)
}
