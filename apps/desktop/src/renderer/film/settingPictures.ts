import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { cardTitle, readImage, shownResult, type Recipe } from '@picreation/kernel/shared/image'
import { mediaOf } from '@picreation/kernel/shared/media'
import { readFilm, type Entity } from '@picreation/kernel/shared/film'
import { lacksPicture, olderShots, withLatest, withPicture } from '@picreation/kernel/shared/settingPictures'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { makePicture, once } from '../actions'
import { allSaved, send } from '../actions/commands'
import { randomId } from '../bridge'
import type { SaidCost } from '../canvas/prices'
import { holds, type Store } from '../store'
import { toast } from '../toast'
import { changeFilm } from './project'

function cardMedia(doc: ProjectDocument, nodeId: string): FilmSource | undefined {
  const image = readImage(doc.nodes[nodeId])
  if (!image) return
  const shown = shownResult(image)
  return shown && mediaOf(cardTitle(doc, image), shown, nodeId)
}

/** What the cards of the canvas show, as sources. */
export function canvasMedia(store: Store): FilmSource[] {
  const { doc } = store.state
  return Object.keys(doc.nodes).flatMap((id) => cardMedia(doc, id) ?? [])
}

/** Has card `id` go by the version setting `entityId` is at: its shot, where it follows that, else the card alone. */
export function updateOnCard(store: Store, id: string, entityId: string): void {
  const p = readImage(store.state.doc.nodes[id])
  if (p?.cast) void send('image.updateSetting', { id, entityId }, { store })
  else if (p?.shotId !== undefined) {
    const shot = p.shotId
    void changeFilm(store, (now) => withLatest(now, entityId, { shot }))
  }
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
const madeFor = new WeakMap<Store, Map<string, { id: string; stop?: () => void }>>()
const madeOf = (store: Store) => madeFor.get(store) ?? madeFor.set(store, new Map()).get(store)!

/** The cards that picture setting `entityId` as made here, and those made for another one, which are not offered to it. */
export function madeHere(store: Store, entityId: string): { own: ReadonlySet<string>; others: ReadonlySet<string> } {
  const of = (own: boolean) => new Set([...madeOf(store)].flatMap(([card, { id }]) => ((id === entityId) === own ? [card] : [])))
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
    const { current } = store.operation()
    const visit = keep && randomId()
    if (visit && !((await keep(visit)) && current() && (await allSaved('生成', [])))) return
    if (!current() || !holds(store.state, 'edit') || !holds(store.state, 'run')) return
    await makePicture(store, recipe, said, { added: (card) => becomesMain(store, entity.id, card, current), visit })
  })

function becomesMain(store: Store, entityId: string, card: string, current: () => boolean): void {
  const made = madeOf(store)
  made.get(card)?.stop?.()
  let seen: NodeRecord | undefined
  const look = () => {
    const { doc } = store.state
    const node = doc.nodes[card]
    // The creation can be answered before its broadcast. Only a card seen here can have disappeared.
    if (!current() || (seen && !node)) {
      stop()
      made.delete(card)
      return
    }
    if (node === seen) return
    seen = node
    const source = cardMedia(doc, card)
    if (!source) return
    stop()
    made.set(card, { id: entityId })
    const now = readFilm(doc.nodes).film.entities.find(({ id }) => id === entityId)
    if (now && lacksPicture(now)) void givePicture(store, now, source)
  }
  const stop = store.subscribe(look)
  made.set(card, { id: entityId, stop })
  look()
}
