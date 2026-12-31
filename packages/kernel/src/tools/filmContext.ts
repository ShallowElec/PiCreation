/** The film an agent sees and the one place its edits go through, including writes to the cards of a shot. */
import { equal, type Change, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { OWNER } from '../auth'
import type { filmRoutes } from '../routes/film'
import type { filmCalls } from '../shared/calls/film'
import {
  activeCut,
  activeEpisode,
  filmId,
  filmName,
  filmPlace,
  openFilm,
  readFilm,
  type Episode,
  type Film,
  type FilmEdit,
  type JoinedShot,
  type OpenFilm,
} from '../shared/film'
import { unedited } from '../shared/followCut'
import { FRAME } from '../shared/frame'
import { cardTitle, readImage, shownResult, type Offering, type Recipe } from '../shared/image'
import { mediaOf } from '../shared/media'
import { filmChange } from '../shared/reviews'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import type { StoryShot } from '../shared/story'
import { shotDisplayNumber } from '../shared/storyboard'
import type { FilmSource, StoredCut } from '../shared/timeline'
import type { Views } from '../views'
import { asked } from './asked'
import { overwrites } from './fresh'
import { handle, type Handles } from './handles'
import type { ToolContext } from './registry'

export interface FilmToolsOptions {
  views: Pick<Views, 'active' | 'of'>
  newId(): string
  now(): number
  catalog(account: string): Offering
  newRecipe(prompt: string, account: string): Recipe
  keptSource(model: string, account: string): Promise<Recipe['source']>
  routes: Handlers<typeof filmCalls>
  render: Pick<ReturnType<typeof filmRoutes>['render'], 'missing' | 'preview' | 'export'>
}

export const sourceField = asked('素材', z.union([handle('a'), handle('p'), handle('m')]))

export const filmFields = {
  episode: asked('剧集', handle('e').optional()),
  cut: asked('剪辑', handle('c').optional()),
}

interface Selection {
  episode?: string | undefined
  cut?: string | undefined
}

export interface FilmAt {
  film: OpenFilm
  episode: Episode
  cut: StoredCut
  doc: ProjectDocument
  rev: number
  offering: Offering
  now: number
  /** A page may have gone to a different cut while a transcription ran or a question waited. */
  stillOpen(): boolean
  selection: Selection
}

/** Naming an episode still follows its open cut. Each can change without changing the document's revision. */
const opened = new WeakMap<Handles, { episode?: string; cuts: Map<string, string> }>()
const cutKey = ({ episode, cut }: FilmAt) => filmId('cut', episode.id, cut.id)

/** Seeing a take on the storyboard is not reading the card's prompt, recipe or incoming lines. */
const shown = new WeakMap<Handles, Map<string, number>>()

export function sawFilmCard(ctx: ToolContext, id: string): boolean {
  const rev = shown.get(ctx.handles)?.get(id)
  return rev !== undefined && ctx.session.bus.writtenAt('nodes', id) <= rev
}

/** Whether the agent has been told of card `id`, however it is by now. */
export const knowsCard = (ctx: ToolContext, id: string): boolean => !!shown.get(ctx.handles)?.has(id) || ctx.handles.seen(id) !== undefined

/** The agent was told that cards `ids` are there, without what they hold. */
export function toldOfCards(ctx: ToolContext, ids: Iterable<string>): void {
  let seen = shown.get(ctx.handles)
  if (!seen) shown.set(ctx.handles, (seen = new Map()))
  for (const id of ids) if (!seen.has(id)) seen.set(id, -1)
}

export function sawFilm(ctx: ToolContext, at: FilmAt, cards?: ReadonlySet<string>): void {
  if (cards?.size) {
    let seen = shown.get(ctx.handles)
    if (!seen) shown.set(ctx.handles, (seen = new Map()))
    for (const id of cards) seen.set(id, at.rev)
  }
  if (at.selection.cut) return
  let last = opened.get(ctx.handles)
  if (!last) opened.set(ctx.handles, (last = { cuts: new Map() }))
  if (!at.selection.episode) last.episode = at.episode.id
  last.cuts.set(at.episode.id, at.cut.id)
}

/** A cut's handle stands for the record, not just its item: every episode begins with a cut called cut-1. */
export function filmAt(ctx: ToolContext, options: FilmToolsOptions, args: Selection = {}): FilmAt {
  const { document: doc, rev } = ctx.session.bus
  const account = ctx.account ?? OWNER
  const view = () => (ctx.client ? options.views.of(ctx.client) : options.views.active(account))?.view.film ?? { cuts: {} }
  const { film: records } = readFilm(doc.nodes)
  const page = view()
  const where = args.cut ? filmPlace(args.cut) : null
  const selected = args.episode ?? where?.episode
  const film = openFilm(records, { episode: selected ?? page.episode, cuts: page.cuts })
  const episode = activeEpisode(film)
  // Naming a cut targets just this call. It does not switch the page or the next unnamed edit.
  const cut = where?.item ? episode.cuts.find((one) => one.id === where.item) : activeCut(episode)
  if (!cut || (selected && selected !== episode.id) || (args.cut && args.cut !== filmId('cut', episode.id, cut.id)))
    throw new KernelError('not-found', 'That episode or cut is no longer here. Call read_film for the versions in this project.')
  return {
    film,
    episode,
    cut,
    doc,
    rev,
    offering: options.catalog(account),
    now: options.now(),
    selection: { episode: args.episode, cut: args.cut },
    stillOpen() {
      if (args.cut !== undefined) return true
      const current = view()
      if (
        ctx.session.bus.document === doc &&
        (selected ?? current.episode) === (selected ?? page.episode) &&
        current.cuts[episode.id] === page.cuts[episode.id]
      )
        return true
      // Following a write can report the implicit first episode and cut explicitly during export preflight.
      // Only a change of the resolved selection invalidates the operation.
      const currentFilm = readFilm(ctx.session.bus.document.nodes).film
      const now = activeEpisode(openFilm(currentFilm, { episode: selected ?? current.episode, cuts: current.cuts }))
      return now.id === episode.id && now.activeCut === cut.id
    },
  }
}

/** The page handlers check the real scopes and account. An external caller without a principal must not become the owner. */
export function filmCaller({ principal, remote, client, actor }: ToolContext): CallContext {
  if (!principal && actor.startsWith('external:'))
    throw new KernelError('forbidden', 'Use an agent connection with the required project rights for this operation.')
  return { ...(principal && { principal }), ...(remote && { remote }), ...(client && { client }) }
}

export function shotIn(episode: Episode, name: string): StoryShot {
  const shots = episode.story.shots
  const byId = shots.find(({ id }) => id === name)
  if (byId) return byId
  const found = shots.filter((shot, i) => shotDisplayNumber(shot, i) === name)
  if (found.length !== 1)
    throw new KernelError(
      'invalid',
      `The shot name ${JSON.stringify(name)} ${found.length ? 'is ambiguous' : 'was not found'}. Use a shot handle from read_film.`,
    )
  return found[0]!
}

/** Only a file the open project still uses is a source, even when a previous read gave its handle. */
export function filmSource(ctx: ToolContext, asset: string): FilmSource {
  const { nodes } = ctx.session.bus.document
  const card = readImage(nodes[asset])
  if (card) {
    const shown = shownResult(card)
    if (!shown) throw new KernelError('invalid', 'This card has no result. Call generate, then wait_for_run, or choose another source.')
    return mediaOf(cardTitle({ nodes }, card), shown, asset)
  }
  const { film } = readFilm(nodes)
  const material = film.materials.find(({ id, source }) => id === asset || source.asset === asset)
  if (material) return material.source
  for (const node of Object.values(nodes)) {
    const picture = readImage(node)
    if (!picture) continue
    const shown = shownResult(picture)
    const made = shown?.asset === asset ? shown : picture.results.find((one) => one.asset === asset)
    if (made) return mediaOf(cardTitle({ nodes }, picture), made, node.id)
  }
  for (const { revisions } of film.entities)
    for (const { references } of revisions) {
      const source = references.find((one) => one.asset === asset)
      if (source) return source
    }
  for (const { cuts, exports } of film.episodes) {
    for (const { clips, sounds } of cuts) {
      const item = clips.find((one) => one.source?.asset === asset) ?? sounds.find((one) => one.source?.asset === asset)
      if (item?.source) return item.source
    }
    for (const { video, stills } of exports) {
      if (video.asset === asset) return video
      const still = stills.find((one) => one.asset === asset)
      if (still) return still
    }
  }
  throw new KernelError('not-found', 'This media is no longer in the project. Call read_film for the available files.')
}

const STALE = 'Not changed: someone changed this part of the film. Call read_film again before editing it.'

/** Check the actual writes inside the transaction, including changes to cards and cuts made by the shot commands. */
function commitFilm(ctx: ToolContext, at: FilmAt, command: string, args: unknown) {
  const { session, handles, actor } = ctx
  const { bus } = session
  ctx.signal.throwIfAborted()
  if (!ctx.stands()) throw new KernelError('refused', 'The mode changed. Make the call again for approval.')
  const last = opened.get(handles)
  const otherEpisode = !at.selection.episode && last?.episode && last.episode !== at.episode.id
  const lastCut = last?.cuts.get(at.episode.id)
  if (!at.stillOpen() || (!at.selection.cut && (otherEpisode || (lastCut && lastCut !== at.cut.id))))
    throw new KernelError('conflict', 'The open episode or cut changed. Call read_film and choose the version to work on.')
  const changedByAnother = (id: string, table: Change['table'] = 'nodes') =>
    bus.writerBut(actor, table, id, handles.readAt([id])) !== undefined &&
    (table !== 'nodes' || !equal(handles.seen(id), bus.document.nodes[id]))
  let own: readonly Change[] = []
  let inspect: string | undefined
  const outcome = bus.execute({
    command,
    args,
    actor,
    baseRev: at.rev,
    ...session.stepAccount(ctx.account),
    ...(ctx.turn !== undefined && { turn: ctx.turn }),
    ...(ctx.turnLabel !== undefined && { turnLabel: ctx.turnLabel }),
    ...(session.effectOf(command) === 'destructive' && { grant: ctx.grant(command) }),
    unseen(changes) {
      own = changes
      const changed: Change[] = []
      for (const change of changes) {
        const { table, id, before, after } = change
        if (id === cutKey(at) && unedited(at.cut)) {
          const story = filmId('story', at.episode.id)
          if (changedByAnother(story) && !equal(handles.seen(story)?.params['shots'], at.episode.story.shots)) return STALE
        }
        if (table === 'edges' && before && 'to' in before) {
          const destination = before.to.node
          const read = Math.max(handles.readAt([id]), handles.readAt([destination]))
          if (!bus.writerBut(actor, table, id, read)) continue
          inspect = handles.of('p', destination)
          return STALE
        }
        if (!changedByAnother(id, table)) continue
        // A storyboard's frame opens or grows for the cards put into it: the command's own doing, which overwrites nobody.
        if (before && after && command === 'shot.edit' && 'type' in before && before.type === FRAME) continue
        // Choosing a take or joining shots changes their cards, but never edits a recipe on the agent's behalf.
        if (before && command === 'shot.edit' && sawFilmCard(ctx, id)) continue
        if (!before || !after || !handles.seen(id)) return STALE
        changed.push(change)
      }
      const name = (id: string) => (filmPlace(id) ? filmName(bus.document.nodes, id) : handles.of('p', id))
      return changed.length && overwrites(bus, actor, handles, changed, name) ? STALE : null
    },
  })
  if (!outcome.ok) {
    if (outcome.code === 'stale')
      throw new KernelError(
        'conflict',
        inspect ? `Not changed: a line into ${inspect} changed. Read its inputs with inspect_item before removing the shot.` : STALE,
      )
    throw new KernelError(
      outcome.code === 'denied' ? 'forbidden' : 'refused',
      `Not changed: ${outcome.message}. Check read_film and correct the operation.`,
    )
  }
  handles.wrote(own, outcome.rev)
  for (const { table, id, before, after } of own)
    if (table === 'nodes' && (!before || !after)) handles.saw([id], { document: bus.document, rev: outcome.rev })
  sawFilm(ctx, at)
  return { rev: outcome.rev, result: outcome.result, changed: own.length > 0 }
}

async function written(ctx: ToolContext, rev: number) {
  await ctx.session.written(rev).catch(() => {
    throw new KernelError(
      'unavailable',
      'Changed in memory but not saved to disk. Check the project folder and read_film before doing anything again.',
    )
  })
}

export async function writeFilm(ctx: ToolContext, at: FilmAt, command: string, args: unknown): Promise<unknown> {
  const outcome = commitFilm(ctx, at, command, args)
  if (outcome.changed) await written(ctx, outcome.rev)
  return outcome.result
}

export async function saveFilm(
  ctx: ToolContext,
  at: FilmAt,
  next: Film,
  joined?: JoinedShot[],
  review?: (edit: FilmEdit, commit: () => number) => Promise<number>,
): Promise<number | false> {
  const edit = filmChange(at.doc, at.film, next, at.offering, at.now)
  if (joined?.length) edit.joined = joined
  // The review desk and the script receipt need the committed revision, not the one after the disk write.
  const before = ctx.session.bus.rev
  const commit = () => commitFilm(ctx, at, 'film.save', edit).rev
  const rev = review ? await review(edit, commit) : commit()
  if (review && rev === before) return false
  if (rev !== before) await written(ctx, rev)
  return rev
}
