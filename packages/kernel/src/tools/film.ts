/** One view of the script, storyboard and timeline, in the same handles the editing and rendering tools take. */
import { z } from 'zod'
import { assessFilm, latestFilm } from '../filmAcceptance'
import type { FilmAssessment } from '../shared/creation'
import { filmId, filmName, readFilm } from '../shared/film'
import { followCut, shotRuns } from '../shared/followCut'
import { reviewFrame } from '../shared/reviews'
import { KernelError } from '../shared/rpc'
import { cardsOf, shotVersions } from '../shared/shots'
import type { StoryShot } from '../shared/story'
import { shotDisplayNumber } from '../shared/storyboard'
import { laidOut, pictureLength, type FilmSource } from '../shared/timeline'
import { filmAt, filmFields, sawFilm, type FilmAt, type FilmToolsOptions } from './filmContext'
import { registerFilmCut, sawCutTakes } from './filmCut'
import { isFilmTarget, registerFilmRender } from './filmRender'
import { canCaptionShots } from './filmSound'
import { registerFilmStory } from './filmStory'
import { registerManga } from './manga'
import type { Handles } from './handles'
import { excerpt } from './read'
import type { ToolContext, ToolRegistry } from './registry'
import { scenePage } from './storySuggestions'

const PARTS = ['script', 'shots', 'settings', 'cut', 'versions', 'materials'] as const
const request = z.strictObject({
  ...filmFields,
  parts: z.array(z.enum(PARTS)).min(1).optional().describe('The sections to read. Omit to see all of them.'),
  full: z.boolean().default(false).describe('Include whole passages, older versions, references, review notes and edit details.'),
  rev: z.int().nonnegative().optional(),
  offset: z.int().positive().optional(),
})

/** Jobs and the open cut can change without advancing rev. Equal text offsets need not refer to the same snapshot. */
interface FilmPage {
  offsets: Map<number, { start: number; next?: number }>
  acceptance: FilmAssessment & { job?: string }
}
const pages = new WeakMap<Handles, { rev: number; last: number; selections: Map<string, FilmPage> }>()

async function acceptance(ctx: ToolContext, { episode, cut, offering }: FilmAt): Promise<FilmPage['acceptance']> {
  const { session, filmGoal } = ctx
  const goal = { ...filmGoal, episode: episode.id, cut: cut.id }
  const { delivery: _delivery, ...status } = await assessFilm(session, goal, offering, ctx.exportIntents)
  if (!isFilmTarget(filmGoal, episode.id, cut.id))
    return { ...status, delivered: false, reason: '这不是目标剧集或剪辑', next: '切换到目标版本再核验' }
  const job = session.films.exporting(episode.id, cut.id) ?? latestFilm(episode, cut.id, goal.format)
  return { ...status, ...(job && { job: ctx.handles.of('j', job.id) }) }
}

async function readSections(ctx: ToolContext, at: FilmAt, { parts: requested, full, offset, rev }: z.infer<typeof request>) {
  const { film, episode, cut, doc, offering } = at
  const parts = requested ?? PARTS
  const { handles } = ctx
  const canEdit = ctx.canSuggestEdits && ctx.principal?.scopes.includes('edit')
  const versions = parts.includes('versions')
  const selection = JSON.stringify([episode.id, cut.id, full, parts, ctx.filmGoal, canEdit, versions && episode.activeCut])
  const saved = pages.get(handles)
  const page = saved?.rev === at.rev ? saved.selections.get(selection) : undefined
  const cursor = offset === undefined ? undefined : page?.offsets.get(offset)
  if ((offset === undefined) !== (rev === undefined) || (offset !== undefined && (rev !== at.rev || !cursor)))
    throw new KernelError('conflict', 'Call read_film again without rev or offset. Continue with that rev and its nextOffset together.')
  const status = offset === undefined ? await acceptance(ctx, at) : page!.acceptance
  const seen = new Set<string>()
  const shownCards = new Set<string>()
  const storyId = filmId('story', episode.id)
  const cutId = (id: string) => filmId('cut', episode.id, id)
  const cutRecord = cutId(cut.id)
  const item = (id: string) => handles.of('i', id)
  const shot = (id: string) => handles.of('h', id)
  const card = (id: string) => handles.of('p', id)
  const asset = (id: string) => handles.of('a', id)
  const version = (id: string) => handles.of('v', id)
  const source = ({ asset: file, poster, nodeId, ...info }: FilmSource) => ({
    ...(full ? info : { name: excerpt(info.name), kind: info.kind }),
    asset: asset(file),
    ...(nodeId && { card: card(nodeId) }),
    ...(full && poster && { poster: asset(poster) }),
  })
  const words = ({ id, imageIds, ...fields }: StoryShot) => ({ ...fields, id: shot(id), imageIds: imageIds.map(card) })
  const index = {
    rev: at.rev,
    episode: handles.of('e', episode.id),
    name: episode.name,
    cut: handles.of('c', cutRecord),
    episodes: film.episodes.map(({ id, name }) => ({ id: handles.of('e', id), name })),
  }
  const answer: Record<string, unknown> = { ...index, acceptance: status }
  const { unreadable } = readFilm(doc.nodes)
  if (unreadable.length) answer['unreadable'] = unreadable.map((id) => filmName(doc.nodes, id))
  if (parts.includes('script')) {
    const { script, title } = episode.story
    answer['script'] = { title, length: script.length, text: full ? script : script.slice(0, 240) }
  }
  if (parts.includes('shots')) {
    const records = new Map(episode.shots.map((one) => [one.id, one]))
    answer['shots'] = episode.story.shots.map((one, i) => {
      const { id, action } = one
      seen.add(filmId('shot', episode.id, id))
      const cards = cardsOf(doc.nodes, id).map(({ id }) => {
        shownCards.add(id)
        return card(id)
      })
      const record = records.get(id)
      return {
        ...(full ? words(one) : { id: shot(id), number: shotDisplayNumber(one, i), action: excerpt(action || one.source) }),
        seconds: shotRuns(doc, one, offering).seconds,
        cards,
        ...(record?.card && { chosen: card(record.card) }),
        settings: (record?.references ?? []).map(({ entityId, revisionId }) => ({
          setting: handles.of('b', entityId),
          version: version(revisionId),
        })),
        versions: shotVersions(doc, id).flatMap(({ card: on, result, source: plays, current, inUse }) =>
          full || current
            ? [{ card: card(on), asset: asset(result.asset), kind: plays.kind, current, inUse, ...(full && { plays: source(plays) }) }]
            : [],
        ),
      }
    })
  }
  if (parts.includes('settings')) {
    answer['settings'] = film.entities.map(({ id, kind, name, current, revisions }) => {
      seen.add(filmId('entity', id))
      return {
        id: handles.of('b', id),
        kind,
        name,
        current: version(current),
        revisions: revisions.flatMap(({ id, notes, references, ...rest }) =>
          full || id === current
            ? [{ id: version(id), notes: full ? notes : excerpt(notes), references: references.map(source), ...(full && rest) }]
            : [],
        ),
      }
    })
  }
  const view = parts.includes('cut') ? followCut(doc, episode, cut, offering) : undefined
  if (view) {
    seen.add(cutRecord)
    const { clips, sounds, captions } = laidOut(view)
    if (
      offset === undefined &&
      parts.includes('shots') &&
      canEdit &&
      !unreadable.includes(cutRecord) &&
      !status.reason &&
      !status.delivered &&
      !status.job &&
      !status.captions &&
      !ctx.filmGoal?.silent &&
      ctx.filmGoal?.captions !== false &&
      !cut.locked.includes('captions') &&
      !cut.muted.includes('captions') &&
      canCaptionShots(
        episode.story,
        [...clips.values()].filter((clip) => !clip.excluded),
      )
    ) {
      const args = JSON.stringify({ cut: index.cut, operations: [{ op: 'script' }] })
      status.next = `如需字幕，可先用 edit_captions_and_sound ${args} 将镜头对白加入字幕轨；否则可直接${status.next}`
    }
    const { id, clips: _clips, sounds: _sounds, captions: _captions, board, ...fields } = view
    const timeline = {
      ...fields,
      id: handles.of('c', cutId(id)),
      frames: pictureLength(view),
      ...(full && board && { board: board.map(({ id, frames }) => ({ shot: shot(id), frames })) }),
      clips: view.clips.map(({ id, shotId, source: file, trims, ...clip }) => ({
        ...(full ? clip : { name: excerpt(clip.name), frames: clip.frames, excluded: clip.excluded }),
        id: item(id),
        start: clips.get(id)!.start,
        ...(shotId && { shot: shot(shotId) }),
        ...(file && { source: source(file) }),
        ...(full && trims && { trims: Object.fromEntries(Object.entries(trims).map(([file, frame]) => [asset(file), frame])) }),
      })),
      sounds: view.sounds.map(({ id, start, source: file, ...sound }) => {
        const laid = sounds.get(id)
        const drawn = laid?.drawn
        const used = drawn?.source ?? file
        const stored = { ...sound, start: typeof start === 'number' ? start : [item(start[0]), ...start.slice(1)] }
        return {
          id: item(id),
          track: sound.track,
          start: drawn?.start,
          frames: drawn?.frames ?? 0,
          inFrame: drawn?.inFrame,
          speed: drawn?.speed,
          ...(!laid?.played && { excluded: true }),
          ...(used && { source: source(used) }),
          ...(full && { volume: sound.volume, fadeIn: sound.fadeIn, fadeOut: sound.fadeOut, transcript: sound.transcript, stored }),
        }
      }),
      captions: view.captions.map(({ id, soundId, start, ...caption }) => {
        const laid = captions.get(id)
        const stored = { ...caption, start: typeof start === 'number' ? start : [item(start[0]), start[1]] }
        return {
          id: item(id),
          text: full ? caption.text : excerpt(caption.text),
          start: laid?.drawn.start,
          frames: laid?.drawn.frames ?? 0,
          review: laid?.drawn.review,
          ...(!laid?.played && { excluded: true }),
          ...(soundId && { sound: item(soundId) }),
          ...(full && { stored }),
        }
      }),
      reviews: episode.reviews
        .filter((note) => note.cutId === id)
        .map((note) => {
          seen.add(filmId('review', episode.id, note.id))
          const { text, status, author, assignee, created } = note
          return {
            id: handles.of('w', note.id),
            status,
            frame: reviewFrame(note, view, episode),
            text: full ? text : excerpt(text),
            ...(full && { author, assignee, created }),
          }
        }),
    }
    timeline.captions.sort((a, b) => (a.start ?? Number.MAX_SAFE_INTEGER) - (b.start ?? Number.MAX_SAFE_INTEGER))
    answer['timeline'] = timeline
  }
  if (versions) {
    answer['versions'] = {
      cuts: episode.cuts.map(({ id, name }) => ({ id: handles.of('c', cutId(id)), name, open: id === episode.activeCut })),
      scripts: episode.history.map(({ id, name, created, story }) => ({
        id: version(id),
        name,
        created,
        ...(full && { story: { ...story, shots: story.shots.map(words) } }),
      })),
      exports: episode.exports.map(({ id, cutId: of, video, stills, subtitles, ...record }) => ({
        id: handles.of('j', id),
        cut: handles.of('c', cutId(of)),
        video: source(video),
        ...(full ? { ...record, stills: stills.map(source), subtitles } : { name: record.name, created: record.created }),
      })),
    }
  }
  if (parts.includes('materials')) {
    for (const { id } of film.materials) seen.add(filmId('material', id))
    answer['materials'] = film.materials.map(({ id, source: file, tags, collection, created }) => ({
      id: handles.of('m', id),
      source: source(file),
      ...(full && { tags, collection, created }),
    }))
    if (!film.materials.length && episode.story.shots.some(({ id }) => cardsOf(doc.nodes, id).some(({ p }) => p.results.length > 0)))
      answer['hint'] =
        'materials lists only items in the film’s media bin. Shot results don’t need to be in your personal library. ' +
        'See shots[].versions for all results and timeline.clips[].source for clip sources (read_film parts: ["shots", "cut"], full: true).'
  }
  // Allocate only after acceptance has resolved: two first pages can be in flight at once.
  const prior = pages.get(handles)
  const nextOffset = cursor?.next ?? (prior?.last ?? 0) + 1
  const { text, next } = scenePage(JSON.stringify(answer), at.rev, cursor?.start ?? 0, nextOffset)
  if (next !== undefined) {
    if (ctx.session.bus.rev !== at.rev) throw new KernelError('conflict', 'Project changed. Retry read_film without rev or offset.')
    if (cursor?.next) return { text }
    const book = prior?.rev === at.rev ? prior : { rev: at.rev, last: 0, selections: new Map<string, FilmPage>() }
    const snapshot: FilmPage = cursor ? page! : { acceptance: status, offsets: new Map() }
    if (cursor) cursor.next = nextOffset
    else book.selections.set(selection, snapshot)
    snapshot.offsets.set(nextOffset, { start: next })
    book.last = nextOffset
    if (book !== prior) pages.set(handles, book)
  } else {
    const script = parts.includes('script')
    const shots = parts.includes('shots')
    const node = doc.nodes[storyId]
    // Reading just the shot list does not let a later edit overwrite unseen changes to the script (or vice versa).
    if (script && shots) seen.add(storyId)
    else if (node && (script || shots)) {
      const { title, script: words, shots: list } = episode.story
      const params = { ...handles.seen(storyId)?.params, ...(script ? { title, script: words } : { shots: list }) }
      handles.told(storyId, { ...node, params })
    }
    handles.saw(seen, { document: doc, rev: at.rev })
    if (view) sawCutTakes(handles, view, at.rev)
    sawFilm(ctx, at, shownCards)
  }
  return { text }
}

export function registerFilmTools(registry: ToolRegistry, options: FilmToolsOptions): void {
  registry.register({
    name: 'read_film',
    title: '查看影片',
    description:
      'Read the open episode and cut, or name their handles. Reading a cut does not switch it: versions.cuts[].open marks the default for that episode. Pass cut again to edit a copy. JSON includes acceptance (ready pictures, delivery gaps, next step and job for wait_for_run), script, shots and generation cards, settings, timeline in frames, versions and media. Use full for complete records. edit_studio takes a/m media handles, h shot fields and b setting text or references. For a chunk, repeat the same request with rev and offset=nextOffset and join chunks as JSON. Call again after a conflicting edit.',
    effect: 'read',
    source: 'builtin',
    does: [],
    input: request,
    async run(args, ctx) {
      return readSections(ctx, filmAt(ctx, options, args), args)
    },
  })
  registerFilmStory(registry, options)
  registerManga(registry, options)
  registerFilmCut(registry, options)
  registerFilmRender(registry, options)
}
