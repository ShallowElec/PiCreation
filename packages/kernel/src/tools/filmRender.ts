/** What an agent sees of the film and how it hands a checked cut to the project's export queue. */
import { z } from 'zod'
import { callUnderWay } from '../activity'
import { accountOf, requireScope } from '../auth'
import { NoFfmpeg } from '../film/ffmpeg'
import { PER_SHEET } from '../film/preview'
import { assessFilm, filmAvailable, filmPlan, filmProof, latestFilm } from '../filmAcceptance'
import { nameIn } from '../plain'
import { checkFilmMedia } from '../routes/film'
import type { Session } from '../session'
import { CANCELLED } from '../shared/activity'
import type { FilmGoal } from '../shared/creation'
import { filmId, filmRecords, FIRST_CUT, readFilm, type FilmExport } from '../shared/film'
import { filmUnderWay, type FilmIssue, type FilmJob } from '../shared/filmExport'
import { followAgain, followCut } from '../shared/followCut'
import { UNKNOWN } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { lengthText } from '../shared/shotLength'
import { shotAt } from '../shared/shotPlaces'
import { clipAt, pictureLength, playedCut, type Cut } from '../shared/timeline'
import { exportCheck } from '../taskResult'
import { installs, type Act } from './acts'
import { asked } from './asked'
import { checkDownload } from './compute'
import { filmAt, filmCaller, filmFields, shotIn, type FilmToolsOptions } from './filmContext'
import { handle } from './handles'
import { backgroundEntry } from './longWork'
import type { ToolContext, ToolRegistry } from './registry'

/** Checked during `acts`, never decided again once the gate has let this particular call through. */
const installing = new WeakSet<ToolContext>()

export async function filmInstall(options: Pick<FilmToolsOptions, 'render'>, ctx: ToolContext): Promise<ReturnType<typeof installs>> {
  const missing = await options.render.missing(ctx.signal)
  if (missing) {
    checkDownload(ctx, missing.bytes)
    installing.add(ctx)
  }
  return installs(missing)
}

export const renderCaller = (ctx: ToolContext) => ({
  ...filmCaller(ctx),
  signal: ctx.signal,
  stands: ctx.stands,
  install: installing.has(ctx),
})

const captions = asked('字幕', z.enum(['none', 'srt', 'embedded', 'burn']).optional(), {
  words: { none: '不导出', srt: '单独 SRT', embedded: '内嵌字幕', burn: '烧录字幕' },
})
const mark = asked('显示 AI 生成标识', z.boolean().optional())
const output = z.strictObject({
  ...filmFields,
  format: asked('格式', z.enum(['mp4', 'webm']).optional()),
  captions,
  mark,
})
const exportInput = output.extend({
  exports: asked('批量导出', z.array(output).min(1).optional()),
  cancel: asked('取消任务', z.array(handle('j')).min(1).optional(), { count: '个任务' }),
})
type Export = z.infer<typeof exportInput>

const second = z.number().nonnegative()
const shot = z.union([handle('h'), z.int().positive(), z.string().regex(/^\d+$/)])
const lookInput = z.strictObject({
  ...filmFields,
  shots: z
    .union([z.literal(true), z.array(shot).min(1)])
    .optional()
    .describe('The original storyboard, all shots or those listed in order'),
  from: second.optional(),
  to: second.optional(),
  count: z.int().positive().optional(),
  at: z.union([second, z.array(second).min(1)]).optional(),
  page: z.int().positive().default(1),
  captions,
  mark,
})
type Look = z.infer<typeof lookInput>

function samples({ at, from, to, count, page }: Look, cut: Cut) {
  const length = pictureLength(cut)
  if (!length) throw new KernelError('invalid', 'No pictures. Add shots with edit_shots or place clips with edit_cut first.')
  const frame = (seconds: number) => Math.floor(seconds * cut.fps + 1e-7)
  const outside = () => new KernelError('invalid', `Use read_film and choose a time from 0 to just before ${length / cut.fps} seconds.`)
  const start = (page - 1) * PER_SHEET
  let total: number
  let frames: number[]
  if (at !== undefined) {
    if (from !== undefined || to !== undefined || count !== undefined)
      throw new KernelError('invalid', 'Give at for exact times, or from, to and count to sample a stretch, not both.')
    const ordered = [...new Set((typeof at === 'number' ? [at] : at).map(frame))].sort((a, b) => a - b)
    if (ordered.at(-1)! >= length) throw outside()
    frames = ordered.slice(start, start + PER_SHEET)
    total = ordered.length
  } else {
    const first = frame(from ?? 0)
    const end = to === undefined ? length : Math.ceil(to * cut.fps - 1e-7)
    if (end <= first || end > length || (to !== undefined && to <= (from ?? 0))) throw outside()
    total = Math.min(count ?? 9, end - first)
    frames = Array.from({ length: Math.min(PER_SHEET, total - start) }, (_, i) =>
      total === 1 ? first : first + Math.round(((start + i) * (end - first - 1)) / (total - 1)),
    )
  }
  if (!frames.length) throw new KernelError('invalid', `Use a page from 1 to ${Math.ceil(total / PER_SHEET)}.`)
  return { frames, more: total > start + frames.length }
}

function picture(args: Look, ctx: ToolContext, options: FilmToolsOptions) {
  const { episode, cut, doc, offering } = filmAt(ctx, options, args)
  const { shots } = args
  if (!shots) return followCut(doc, episode, cut, offering)
  const chosen = shots === true ? episode.story.shots : shots.map((id) => shotIn(episode, String(id)))
  if (new Set(chosen.map(({ id }) => id)).size !== chosen.length)
    throw new KernelError('invalid', 'List each shot once. To see repeated takes use edit_cut, then preview the cut.')
  const board = { ...episode, story: { ...episode.story, shots: chosen } }
  return followCut(doc, board, { ...followAgain(cut), id: FIRST_CUT }, offering)
}

const captionChoice = (cut: Cut, choice: Look['captions']) => choice ?? (cut.muted.includes('captions') ? 'none' : 'burn')

function issueOf(ctx: ToolContext, cut: Cut, { message, item, code }: FilmIssue): string {
  const shot = item && cut.clips.find(({ id }) => id === item)?.shotId
  const where = [item && ctx.handles.of('i', item), shot && ctx.handles.of('h', shot)].filter(Boolean).join('/')
  const fix: Partial<Record<FilmIssue['code'], string>> = {
    'empty-picture': 'Add clips or follow the storyboard with edit_cut.',
    'empty-clip': 'Use generate and edit_shots to choose a take, or replace the clip with edit_cut.',
    'missing-media': 'Replace the missing source with edit_cut or edit_captions_and_sound.',
    'source-range': 'Trim the clip within the source with edit_cut.',
    'audio-overflow': 'Shorten the sound with edit_captions_and_sound or extend the cut.',
    'caption-overflow': 'Move or shorten the caption with edit_captions_and_sound.',
    'caption-font': 'Choose captions: "embedded" or "srt", or install the font.',
    'caption-burn': 'Choose captions: "embedded" or "srt".',
    encoder: 'Try another format (mp4 or webm) or check FFmpeg.',
    uninstalled: 'Check the FFmpeg installation, then call export_film again.',
    disconnected: 'Reconnect the server, then retry.',
    room: 'Free space on the project disk, then retry.',
  }
  return `${where ? `${where}: ` : ''}${message}. ${fix[code] ?? 'Use read_film to review it.'}`
}

/** Per-session ownership is narrower than the account: interrupting another job must still be asked about. */
const own = new WeakMap<Session, { actor: string; ids: Set<string> }>()

/** Use the inspected file, not the cut now on display. Even a requested SRT can be empty and not delivered. */
function delivered(session: Session, { id, output }: FilmJob): string {
  const node = session.bus.document.nodes[filmId('export', output!.episodeId, id)]
  const record = node && filmRecords.export.safeParse(node.params)
  if (!record?.success) return ''
  const { video, frames, fps, subtitles } = record.data
  const size = video.width && video.height ? ` · ${video.width}×${video.height}` : ''
  return ` · ${lengthText(video.duration ?? frames / fps)}${size}${subtitles ? ' · 单独 SRT' : ''}`
}

/** Both the job and its saved record keep the name at export, even after a rename. */
export function exportVersion({ handles }: ToolContext, job: FilmJob | undefined, saved?: { episodeId: string; record: FilmExport }) {
  const label = (episode: string, cut: string, name: string) =>
    ` 导出版本：${handles.of('c', filmId('cut', episode, cut))}「${nameIn(name)}」。`
  if (saved) return label(saved.episodeId, saved.record.cutId, saved.record.name)
  return job?.output ? label(job.output.episodeId, job.output.cutId, job.cut) : ''
}

export const isFilmTarget = (goal: FilmGoal | undefined, episode: string, cut: string) =>
  !goal?.unresolvedCut && (!goal?.episode || goal.episode === episode) && (!goal?.cut || (goal.awaitingCopy?.cut ?? goal.cut) === cut)

/** An older export can still be downloaded. That does not make it the requested delivery. */
export async function checkFilmExport(ctx: ToolContext, episodeId: string, record: FilmExport) {
  const { session, filmGoal } = ctx
  const { cutId } = record
  const episode = readFilm(session.bus.document.nodes).film.episodes.find((e) => e.id === episodeId)
  if (!episode?.exports.includes(record) || !(await filmAvailable(session, record)))
    return { available: false, note: 'File missing or changed. Check read_film and export_film again.' }
  if (!isFilmTarget(filmGoal, episodeId, cutId) || latestFilm(episode, cutId, filmGoal?.format)?.id !== record.id)
    return { available: true, note: 'Not the latest requested output. Check read_film before delivery.' }
  const status = await assessFilm(session, { ...filmGoal, episode: episodeId, cut: cutId }, ctx.offering?.(), ctx.exportIntents)
  // A later timeline check cannot stand in for the file. Reading a previous turn's output is not a new export.
  if (status.delivery?.exportId === record.id && ctx.turn && session.activity?.get(record.id)?.turn === ctx.turn) {
    const check = exportCheck(episodeId, record)
    check.reviewPoints = status.delivery.reviewPoints
    if (status.delivery.reviewBlocker) check.reviewBlocker = status.delivery.reviewBlocker
    ctx.inspection?.(check)
  }
  const note = status.delivered
    ? `已核对成片文件与当前剪辑。${status.next}`
    : `尚未通过交付核验：${status.reason ? `${status.reason}。` : ''}${status.next}。`
  return { available: true, note }
}

/** Both export tools keep the renderer's proof on the job, even if nobody calls wait_for_run. */
export function followExports(jobs: FilmJob[], { session, handles }: ToolContext): Set<string> {
  const ids = new Set(jobs.map(({ id }) => id))
  const { activity, films } = session
  const record = callUnderWay.getStore()
  const call = record && activity?.get(record.id)
  if (!activity || !call) return ids
  const at = Date.now()
  const finish = (job: FilmJob) => {
    const { id, state, error } = job
    if (filmUnderWay(job) || !ids.delete(id)) return
    if (!ids.size) unwatch()
    const ms = Date.now() - at
    if (state === 'done') {
      const title = activity.get(id)?.title
      activity.end(id, {
        ms,
        outcome: 'done',
        filmProof: filmProof(session, id),
        ...(title && { title: `已${title}${delivered(session, job)}` }),
      })
    } else if (state === 'interrupted') activity.end(id, { ms, reason: '项目已关闭，导出中断' })
    else activity.end(id, { ms, outcome: 'failed', reason: state === 'cancelled' ? CANCELLED : (error ?? UNKNOWN) })
  }
  const unwatch = films.watch(finish)
  for (const { id, cut, output } of jobs) {
    const { format, episodeId, cutId } = output!
    const name = nameIn(activity.cut(cut))
    const title = `导出成片「${name}」· ${format.toUpperCase()}（${handles.of('j', id)}）`
    const entry = backgroundEntry(id, at, title, call)
    const target = filmId('cut', episodeId, cutId)
    if (session.bus.document.nodes[target]) entry.targets = [{ id: target, name }]
    activity.begin(entry)
    // The first job can already have ended by the time the caller receives the batch.
    finish(films.get(id)!)
  }
  return ids
}

function requests(args: Export) {
  const { cancel, exports, ...one } = args
  if ((cancel && exports) || ((cancel || exports) && Object.keys(one).length))
    throw new KernelError('invalid', 'Give one output, exports for a batch, or cancel with job handles, not a mix.')
  return cancel ? [] : (exports ?? [one])
}

function outputs(args: Export, ctx: ToolContext, options: FilmToolsOptions) {
  return requests(args).map((choice) => {
    const { doc, cut, episode, offering, stillOpen } = filmAt(ctx, options, choice)
    const expected = followCut(doc, episode, cut, offering)
    const goal = isFilmTarget(ctx.filmGoal, episode.id, cut.id) ? ctx.filmGoal : undefined
    const output = {
      documentId: ctx.session.documentId,
      episodeId: episode.id,
      cut,
      format: choice.format ?? goal?.format ?? 'mp4',
      captions: captionChoice(expected, choice.captions ?? (goal?.captions === undefined ? undefined : goal.captions ? 'burn' : 'none')),
      mark: choice.mark,
    }
    return { output, expected, stillOpen }
  })
}

/** A saved cut alone does not name the take it plays. Pinned clips, unlike following ones, need no live card. */
function exportTargets(checked: ReturnType<typeof outputs>, ctx: ToolContext): string[] {
  const targets = new Set<string>()
  for (const { output, expected } of checked) {
    const { episodeId, cut } = output
    targets.add(filmId('cut', episodeId, cut.id))
    // Only the original, unedited cut also takes its order and timing from the storyboard.
    if (expected.follows) targets.add(filmId('story', episodeId))
    for (const [index, clip] of expected.clips.entries()) {
      if (clip.excluded || !clip.shotId) continue
      const stored = cut.clips[index]
      const joined = !expected.follows && stored?.shotId !== clip.shotId
      if (!clip.follows && (!joined || stored?.source)) continue
      const place = shotAt(ctx.session.bus.document.nodes, clip.shotId)
      targets.add(filmId('shot', place?.episode.id ?? episodeId, clip.shotId))
      // A selected card waiting for its first result can still be showing another card's picture.
      if (place?.card) targets.add(place.card)
      if (clip.source?.nodeId) targets.add(clip.source.nodeId)
    }
  }
  return [...targets]
}

function canCancel(ids: string[], ctx: ToolContext) {
  const account = accountOf(filmCaller(ctx).principal)
  for (const id of ids) {
    const job = ctx.session.films.get(id)
    if (!filmUnderWay(job) || job.by.id !== account)
      throw new KernelError('not-found', `${ctx.handles.of('j', id)} is not your active job. Use wait_for_run to check it.`)
  }
}

export function registerFilmRender(registry: ToolRegistry, options: FilmToolsOptions): void {
  registry.register({
    name: 'look_at_film',
    title: '预览成片',
    description:
      'Look at the export renderer’s frames of the open cut (or name a version). Use shots: true or a list of shot numbers or handles ' +
      'to see the storyboard instead. Times in seconds: at for one large frame or a list for a sheet; otherwise sample from (inclusive) ' +
      `to (exclusive), count defaults to 9, ${PER_SHEET} per page. Use the same captions and mark choices as export_film. Never installs FFmpeg.`,
    effect: 'read',
    input: lookInput,
    source: 'builtin',
    does: [],
    async run(args, ctx) {
      const cut = picture(args, ctx, options)
      const { frames, more } = samples(args, cut)
      const { clips } = playedCut(cut)
      const times = frames.map((n) => {
        const clip = clipAt(clips, n)!
        if (!clip.source || clip.source.kind === 'audio')
          throw new KernelError('invalid', issueOf(ctx, cut, { item: clip.id, code: 'empty-clip', message: '没有可预览的画面' }))
        const item = clip.shotId ? ctx.handles.of('h', clip.shotId) : ctx.handles.of('i', clip.id)
        return `${(n / cut.fps).toFixed(3)}s (${item}, frame ${n})`
      })
      const choice = { format: 'mp4' as const, captions: captionChoice(cut, args.captions), mark: args.mark }
      try {
        const image = await options.render.preview(ctx.session, cut, frames, choice, renderCaller(ctx))
        return {
          text: `${args.shots ? 'Shots' : 'Cut'} at ${cut.fps} fps: ${times.join(', ')}.${more ? ` Next: page ${args.page + 1}.` : ''}`,
          images: [image],
        }
      } catch (error) {
        if (error instanceof NoFfmpeg)
          throw new KernelError('unavailable', `${error.message}. Ask the person to make FFmpeg available, then retry look_at_film.`)
        if (error instanceof KernelError && !ctx.signal.aborted)
          throw new KernelError(error.code, `${error.message}. Check read_film for missing media or try captions: "none".`)
        throw error
      }
    },
  })

  const planned = new WeakMap<Export, ReturnType<typeof outputs>>()
  registry.register({
    name: 'export_film',
    title: '成片导出',
    description:
      'Checks the current or named cut and queues an export, not a delivery. Uses the requested format and captions, otherwise mp4, visible captions burnt in and the person’s AI mark setting. ' +
      'For several give exports: [{cut, format, captions, mark}, …]; all checked before any start, then one at a time. ' +
      'Use wait_for_run with the returned j handles for progress and full file links. Give cancel: ["j1"] alone to cancel.',
    effect: 'edit',
    input: exportInput,
    source: 'builtin',
    does: ['exportFilm', 'cancelFilm'],
    targets(args, ctx) {
      const checked = outputs(args, ctx, options)
      planned.set(args, checked)
      return exportTargets(checked, ctx)
    },
    async acts(args, ctx): Promise<Act[]> {
      const { principal } = filmCaller(ctx)
      requireScope(principal, 'edit')
      if (args.cancel) {
        // A review can end here, before run. A plan preview, however, has its own title.
        const record = callUnderWay.getStore()
        const { activity } = ctx.session
        if (record && activity?.get(record.id)?.tool === 'export_film') {
          const which = args.cancel.length === 1 ? ctx.handles.of('j', args.cancel[0]!) : `${new Set(args.cancel).size} 项`
          activity.amend(record.id, { title: `取消成片导出（${which}）` })
        }
        canCancel(args.cancel, ctx)
        const started = own.get(ctx.session)
        const mine = started?.actor === ctx.actor && args.cancel.every((id) => started.ids.has(id))
        const facts = args.cancel.map((id) => `取消「${nameIn(ctx.session.films.get(id)!.cut)}」的任务`)
        return [{ does: 'cancelFilm', known: [{ facts, ...(mine && { not: ['interrupt'] }) }] }]
      }
      if (principal && !principal.scopes.includes('own'))
        throw new KernelError('forbidden', 'Export requires own and edit. Ask the person to raise this connection to 全部.')
      requireScope(principal, 'own')
      if (filmUnderWay(ctx.session.films.job))
        throw new KernelError('conflict', `Wait for ${ctx.handles.of('j', ctx.session.films.job.id)} with wait_for_run before exporting.`)
      const checked = planned.get(args)!
      const install = await filmInstall(options, ctx)
      if (installing.has(ctx)) {
        const absent: string[] = []
        for (const { expected, output } of checked) {
          const { errors } = await checkFilmMedia(ctx.session, expected, output.captions, ctx.signal)
          absent.push(...errors.map((issue) => issueOf(ctx, expected, issue)))
        }
        if (absent.length) throw new KernelError('invalid', absent.join('\n'))
      }
      return checked.map(({ expected }) => ({ does: 'exportFilm', known: [install, { facts: [`剪辑「${nameIn(expected.name)}」`] }] }))
    },
    async run(args, ctx) {
      const caller = renderCaller(ctx)
      caller.signal.throwIfAborted()
      if (!caller.stands()) throw new KernelError('refused', 'Mode changed. Call export_film again for approval.')
      if (args.cancel) {
        canCancel(args.cancel, ctx)
        const ids = [...new Set(args.cancel)]
        await Promise.all(ids.map((id) => options.routes.cancelFilm(id, caller)))
        const lines = ids.map((id) => {
          const name = ctx.handles.of('j', id)
          const state = ctx.session.films.get(id)?.state
          return state === 'cancelled' ? `Cancelled: ${name}.` : `${name}: ${state ?? 'ended'} before cancellation.`
        })
        return { text: [...lines, 'Check with wait_for_run.'].join('\n') }
      }
      const checked = planned.get(args)!
      const errors: string[] = []
      const warnings: string[] = []
      for (const { output, expected } of checked) {
        caller.signal.throwIfAborted()
        const preflight = await options.routes.checkFilm(output, caller)
        const explain = (issue: FilmIssue) =>
          `${ctx.handles.of('c', filmId('cut', output.episodeId, output.cut.id))} ${issueOf(ctx, expected, issue)}`
        errors.push(...preflight.errors.map(explain))
        warnings.push(...preflight.warnings.map(explain))
        const goal = ctx.filmGoal
        if (!goal || preflight.errors.length) continue
        if (!isFilmTarget(goal, output.episodeId, expected.id)) {
          warnings.push('This is not the requested episode and cut. Use read_film to select the target.')
          continue
        }
        const { gap } = filmPlan(goal, playedCut(expected), preflight.durationFrames)
        if (gap) warnings.push(`尚未满足交付目标：${gap.reason}。${gap.next}。`)
        if (goal.format && goal.format !== output.format) warnings.push(`Use format: "${goal.format}" for delivery.`)
        if (goal.captions && (output.captions === 'none' || output.captions === 'srt'))
          warnings.push('Use captions: "burn" or "embedded" to include captions in the film.')
        if (goal.captions === false && output.captions !== 'none') warnings.push('Use captions: "none" for delivery.')
      }
      if (errors.length) throw new KernelError('invalid', ['No exports started.', ...errors, ...warnings].join('\n'))
      if (!checked.every(({ stillOpen }) => stillOpen()))
        throw new KernelError('conflict', 'The open cut changed. Use read_film and name the cut to export.')
      const jobs = await options.render.export(checked, caller)
      own.set(ctx.session, { actor: ctx.actor, ids: followExports(jobs, ctx) })
      const lines = jobs.map((job) => `${ctx.handles.of('j', job.id)}: ${job.state} (${job.output!.format}).${exportVersion(ctx, job)}`)
      return {
        text: [
          ...lines,
          'Not delivered yet. Call wait_for_run with these job handles to check the saved files and the current cut.',
          ...warnings,
        ].join('\n'),
      }
    },
  })
}
