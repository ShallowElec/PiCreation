import { kindOf, readImage, shownResult, type Recipe } from '@picreation/kernel/shared/image'
import { readFilm, type Entity, type EntityRevision, type Film, type OpenFilm } from '@picreation/kernel/shared/film'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { makePicture, once } from '../actions'
import { allSaved, send } from '../actions/commands'
import { randomId } from '../bridge'
import type { SaidCost } from '../canvas/prices'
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
 * `film` with setting `entityId` described as `notes` say: in place, or as a new version `next` where the one it is at stays
 * as it is, which the shots that wait for its picture go on to.
 */
export function withNotes<F extends Film>(film: F, entityId: string, notes: string, next?: string): F {
  const entities = film.entities.map((one) => {
    if (one.id !== entityId) return one
    if (next === undefined) return { ...one, revisions: one.revisions.map((r) => (r.id === one.current ? { ...r, notes } : r)) }
    const current = one.revisions.find(({ id }) => id === one.current)!
    return { ...one, revisions: [...one.revisions, { ...current, id: next, created: Date.now(), notes }], current: next }
  })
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

/** Has card `id` go by the version setting `entityId` is at: its shot, where it follows that, else the card alone. */
export function updateOnCard(store: Store, id: string, entityId: string): void {
  const p = readImage(store.state.doc.nodes[id])
  if (p?.cast) void send('image.updateSetting', { id, entityId })
  else if (p?.shotId !== undefined) {
    const shot = p.shotId
    void changeFilm(store, (now) => withLatest(now, entityId, { shot }))
  }
}

/**
 * `film` with picture `source` as the main one of setting `entityId`, before those it has: in place, or as a
 * new version `revisionId` where the one it is at stays as it is (`isFrozen`). The shots that went by one without a
 * picture go on to it, as they waited for it; those that have a picture keep it until somebody updates them.
 */
export function withPicture<F extends Film>(film: F, nodes: Nodes, entityId: string, source: FilmSource, revisionId: string): F {
  const entity = film.entities.find(({ id }) => id === entityId)
  const current = entity?.revisions.find(({ id }) => id === entity.current)
  if (!entity || !current || current.references[0]?.asset === source.asset) return film
  const given: EntityRevision = { ...current, references: [source, ...current.references.filter(({ asset }) => asset !== source.asset)] }
  const next: Entity = isFrozen(film, nodes, entity)
    ? { ...entity, revisions: [...entity.revisions, { ...given, id: revisionId, created: Date.now() }], current: revisionId }
    : { ...entity, revisions: entity.revisions.map((one) => (one === current ? given : one)) }
  return withCurrent({ ...film, entities: film.entities.map((one) => (one === entity ? next : one)) }, entityId)
}

/** Gives the setting `entity` picture `source`, from anywhere on the page, and says what became of it. */
export async function givePicture(store: Store, entity: Entity, source: FilmSource): Promise<void> {
  const { nodes } = store.state.doc
  const id = randomId()
  let older = { open: 0, others: 0, episodes: [] as string[] }
  let episode = ''
  const given = await changeFilm(store, (film) => {
    const next = withPicture(film, nodes, entity.id, source, id)
    if (next.entities.some(({ current }) => current === id)) older = olderShots(next, entity.id)
    episode = film.activeEpisode
    return next
  })
  if (!given) return
  const { open, others } = older
  if (!open && !others) return void toast(`已设为「${entity.name}」的主图`)
  // The episodes it speaks of, should another be opened while it shows.
  const episodes = open ? [episode] : older.episodes
  const update = { label: '全部更新', run: () => void changeFilm(store, (film) => withLatest(film, entity.id, { episodes })) }
  const elsewhere = open && others ? `，其他集还有 ${others} 个` : ''
  toast(`${open ? open : `其他集还有 ${others}`} 个镜头${open ? '还' : ''}在用「${entity.name}」的旧版${elsewhere}`, 8000, update)
}

/** Which setting each picture made from a 说明 in this window is of, by its card. */
const madeFor = new WeakMap<Store, Map<string, string>>()
const madeOf = (store: Store) => madeFor.get(store) ?? madeFor.set(store, new Map()).get(store)!

/** The cards that picture setting `entityId` as made here, and those made for another one, which are not offered to it. */
export function madeHere(store: Store, entityId: string): { own: ReadonlySet<string>; others: ReadonlySet<string> } {
  const of = (own: boolean) => new Set([...madeOf(store)].flatMap(([card, id]) => ((id === entityId) === own ? [card] : [])))
  return { own: of(true), others: of(false) }
}

/**
 * Makes a picture of setting `entity` as a card of the canvas; it is the setting's main one as it comes in, if that has
 * none then. Words written but not kept yet are first saved by `keep`, in one undo step with the card. Until the kernel
 * answered, `State.starting` has the setting, and a second press orders nothing.
 */
export const makeFor = (
  store: Store,
  entity: Entity,
  recipe: Recipe,
  said: SaidCost | undefined,
  keep?: (visit: string) => Promise<boolean>,
): Promise<void> =>
  once(store, entity.id, undefined, async () => {
    const visit = keep && randomId()
    if (visit && !((await keep(visit)) && (await allSaved('生成', [])))) return
    await makePicture(store, recipe, said, { added: (card) => becomesMain(store, entity, card), visit })
  })

function becomesMain(store: Store, entity: Entity, card: string): void {
  madeOf(store).set(card, entity.id)
  const { documentId } = store.state
  const look = () => {
    const { nodes } = store.state.doc
    const source = canvasMedia(store).find(({ nodeId }) => nodeId === card)
    const isGone = store.state.documentId !== documentId
    if (!isGone && !source) return
    stop()
    const now = readFilm(nodes).film.entities.find(({ id }) => id === entity.id)
    if (!isGone && source && now && lacksPicture(now)) void givePicture(store, now, source)
  }
  const stop = store.subscribe(look)
  look()
}
