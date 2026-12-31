/** Dialogue, editorial checks and delivery for the saved cut open on the caller's page. */
import { randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { z } from 'zod'
import { accountOf, requireScope } from '../auth'
import { assessFilm } from '../filmAcceptance'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { filmRoutes, resolveAsset } from '../routes/film'
import { builtinAgent } from '../shared/agent'
import { applyCreation } from '../shared/applyCreation'
import { filmCalls, outputOptions } from '../shared/calls/film'
import { workprintCalls } from '../shared/calls/workprint'
import { refOf } from '../shared/creationMedia'
import { followCut } from '../shared/followCut'
import { cacheActionSchema, handoffOptionsSchema } from '../shared/workprint'
import { createSchema } from '../shared/filmCreation'
import { voiceCues } from '../shared/creationVoice'
import { exportIntentDecisionSchema, exportIntentKey, exportIntentWarnings, exportWarningRange } from '../shared/exportIntent'
import { readFilm, replaceEpisode, visualRisk, type FilmExport } from '../shared/film'
import { filmUnderWay, type OutputOptions } from '../shared/filmExport'
import { addFindings, repairPlan, timelineFindings } from '../shared/filmReview'
import { finishSchema } from '../shared/finish'
import { because } from '../shared/reason'
import { KernelError, type CallContext, type Handlers } from '../shared/rpc'
import { parseSubtitles, placeCues, placeSourceCues } from '../shared/subtitles'
import { newTakes, updatedNote } from '../shared/takes'
import { cutSources, detached, endOf, filmLength, laidOut, playedCut, type Caption, type Cut } from '../shared/timeline'
import { exportCheck, inspectionIssue, type Inspection } from '../taskResult'
import { cutMedia } from './cutMedia'
import { activeCutFor, checkCutTarget, isCutOf, cutRange, cutScope, cutTarget, saveAgentCut, saveFilm } from './cut'
import { MAX_TEXT } from './dispatcher'
import { filmInstall, followExports, renderCaller } from './filmRender'
import { downscale } from './picture'
import type { Confirm, ToolContext, ToolRegistry, ToolResult } from './registry'

const id = z.string().min(1).max(256)
const speech = {
  ...cutTarget,
  soundId: id.describe('A playing sound or a main video clip whose own sound has not been detached.'),
  captionIds: z.array(id).min(1).max(1000).optional().describe('Existing subtitles in speaking order. Keep their text and styling.'),
}
const output = z.strictObject({
  ...outputOptions.shape,
  ...cutScope,
  orientation: z
    .enum(['portrait', 'landscape'])
    .optional()
    .describe('1080×1920 or 1920×1080 unless size is supplied. Omit both to keep cut dimensions.'),
  format: z.enum(['mp4', 'webm']).default('mp4'),
  captions: z.enum(['none', 'srt', 'embedded', 'burn']).optional(),
})
type Active = ReturnType<typeof activeCutFor>
type Range = NonNullable<OutputOptions['range']>
type Images = NonNullable<ToolResult['images']>

/** Keep even a long transcript or a film with many warnings valid JSON under the dispatcher's cap. */
function report(summary: object, findings: unknown[], images?: Images, isError = false): ToolResult {
  const total = findings.length
  let room = MAX_TEXT - JSON.stringify(summary).length - 64
  let count = 0
  for (const finding of findings) {
    room -= JSON.stringify(finding).length + 1
    if (room < 0) break
    count++
  }
  if (count < findings.length) findings.length = count
  const text = JSON.stringify({ ...summary, findings, omitted: total - count })
  return { text, ...(images?.length && { images }), ...(isError && { isError }) }
}

/** An account or an edit tier alone does not identify an owner. Only the built-in turn carries its page's authority. */
export function cutOwner(ctx: ToolContext): CallContext {
  const by = ctx.callContext
  if (!by || ctx.actor !== builtinAgent(by.principal?.account) || ctx.account !== accountOf(by.principal))
    throw new KernelError('forbidden', '请从项目所有者的页面发起操作')
  requireScope(by.principal, 'own')
  requireScope(by.principal, 'edit')
  return by
}

/** Single-user kernels share one account, and a server account can have several signed-in devices. */
export function cutApproval(ctx: ToolContext, run = false): Pick<Confirm, 'scope' | 'approver'> {
  const by = cutOwner(ctx)
  const principal = by.principal ?? ctx.principal
  if (!ctx.client || by.client !== ctx.client || !principal || principal.kind === 'agent')
    throw new KernelError('forbidden', '请从当前项目页面确认操作')
  if (run) requireScope(principal, 'run')
  const { id, kind, device } = principal
  return {
    scope: 'own',
    approver: { id, kind, ...(device && { device: device.id }), scopes: run ? ['edit', 'run'] : ['edit'] },
  }
}

function authority(
  ctx: ToolContext,
  call: 'checkFilm' | 'exportFilm' | 'transcribeFilmSound' | 'finishFilm' | 'composeFilm' | keyof typeof workprintCalls,
): CallContext {
  const by = cutOwner(ctx)
  requireScope(by.principal, { ...filmCalls, ...workprintCalls }[call].scope)
  return { ...renderCaller(ctx), ...by }
}

/** Cancel just the film job this call started, not another one that takes its place. */
export async function withStop<T>(ctx: ToolContext, by: CallContext, id: string, work: T | Promise<T>): Promise<T> {
  const { films } = ctx.session
  const stop = () => {
    if (filmUnderWay(films.job) && films.job.id === id) void films.cancel(id, by.principal)
  }
  if (ctx.signal.aborted) stop()
  else ctx.signal.addEventListener('abort', stop, { once: true })
  try {
    return await work
  } finally {
    ctx.signal.removeEventListener('abort', stop)
  }
}

function dialogue(cut: Cut, soundId: string, captionIds?: string[]) {
  const layout = laidOut(cut)
  const source = layout.sounds.get(soundId)?.played ?? layout.clips.get(soundId)
  if (
    !source ||
    ('track' in source ? source.source.kind === 'image' : source.excluded || source.source?.kind !== 'video' || detached(cut).has(soundId))
  )
    throw new KernelError('not-found', '请选择正在播放的声音或未分离原声的视频片段')
  const track = 'track' in source ? source.track : 'picture'
  const { start, frames } = source
  if (source.retime?.freeze) throw new KernelError('invalid', '定格画面没有可对齐的声音')
  if (cut.locked.includes('captions') || cut.locked.includes(track)) throw new KernelError('refused', '轨道已锁定')
  const current = captionIds?.map((id) => {
    const caption = layout.captions.get(id)?.played
    if (!caption || caption.lane) throw new KernelError('not-found', '请选择当前剪辑中正在播放的对白字幕')
    return caption
  })
  if (current && (new Set(captionIds).size !== current.length || !current.every((cue, i) => !i || cue.start >= current[i - 1]!.start)))
    throw new KernelError('invalid', '请按时间顺序提供不重复的字幕')

  const positions = (timings: string | undefined, clock: 'trim' | 'source' | 'timeline') => {
    if (timings !== undefined) {
      let parsed
      try {
        parsed = parseSubtitles(timings)
      } catch (error) {
        throw because('字幕格式错误', error, 'invalid')
      }
      const { cues, skipped } = parsed
      const { placed } =
        clock === 'timeline'
          ? placeCues(cues, (seconds) => Math.max(0, seconds * cut.fps - start), frames)
          : placeSourceCues(cues, source, cut.fps, clock === 'trim', frames, true)
      if (current && (skipped || placed.length !== cues.length || current.length !== placed.length))
        throw new KernelError('invalid', '有效时间码和现有字幕数量必须一致；请检查时钟、选段和字幕顺序')
      return { placed, skipped: skipped + cues.length - placed.length }
    }
    if (!current) throw new KernelError('invalid', '请提供字幕时间码或要对齐的字幕')
    // Fit preserves pauses and relative lengths. It is not an estimate of individual word positions.
    const first = current[0]!.start
    const span = Math.max(...current.map(endOf)) - first
    const at = (frame: number) => Math.round(((frame - first) * frames) / span)
    return { placed: current.map((cue) => ({ start: at(cue.start), frames: at(endOf(cue)) - at(cue.start), text: cue.text })), skipped: 0 }
  }
  function aligned(timings?: string, clock: 'trim' | 'source' | 'timeline' = 'trim') {
    const { placed, skipped } = positions(timings, clock)
    if (!placed.length || placed.some(({ frames }) => frames < 1))
      throw new KernelError('invalid', '选段内没有可用的字幕时间，请检查时间码或加长声音')
    const existing = new Set<string>()
    const key = (cue: { start: number; frames: number; text: string }) => JSON.stringify([cue.start, cue.frames, cue.text])
    if (!current) for (const { played } of layout.captions.values()) if (played && !played.lane) existing.add(key(played))
    const changes = new Map<string, Caption>()
    for (const [i, cue] of placed.entries()) {
      const { soundId: _old, ...caption } = current?.[i] ?? { id: randomUUID(), text: cue.text, soundId: undefined }
      const next = { ...caption, start: start + cue.start, frames: cue.frames, review: true, ...(track !== 'picture' && { soundId }) }
      if (existing.has(key(next))) continue
      if (!current) existing.add(key(next))
      changes.set(next.id, next)
    }
    const captions = current ? cut.captions.map((c) => changes.get(c.id) ?? c) : [...cut.captions, ...changes.values()]
    return { captions, changes, skipped, duplicates: placed.length - changes.size }
  }
  return { source, aligned }
}

/** A saved record is evidence about that export, not proof the cut has not changed since. */
async function inspection(
  ctx: ToolContext,
  episodeId: string,
  record: FilmExport,
  range: Range,
  images: Images | undefined,
  findings: object[],
  check: Inspection,
) {
  const { id: exportId, fps, frames, video } = record
  const origin = record.range?.start ?? 0
  const resolve = resolveAsset(ctx.session)
  if (!(await resolve(video.asset))) throw new KernelError('not-found', '找不到已导出的成片文件')
  const samples: { frame: number; image: number; asset?: string }[] = []
  for (const [i, offset] of [0, Math.floor(frames / 2), frames - 1].entries()) {
    const frame = origin + offset
    if (!images) break
    if (frame < range.start || frame >= range.end || samples.at(-1)?.frame === frame) continue
    const { asset } = record.stills[i]!
    const path = await resolve(asset)
    if (!path) throw new KernelError('not-found', '找不到导出记录中的验片画面')
    images.push({ asset, ...(await downscale(path)) })
    samples.push({ frame, image: images.length, asset })
  }
  for (const { code, message, range: measured, key } of check.findings ?? []) {
    if (!measured) {
      findings.push({ exportId, code, message })
      continue
    }
    const start = Math.max(range.start, measured.start)
    const end = Math.min(range.end, measured.end)
    findings.push({
      exportId,
      code,
      start,
      end,
      ...((measured.start !== start || measured.end !== end) && { measuredRange: measured }),
      ...(visualRisk(code) && { message }),
      ...(key && { key, accepted: ctx.exportIntents?.has(key) ?? false }),
    })
  }
  const goal = ctx.filmGoal
  if (goal?.review?.episodeId === episodeId && goal.review.cutId === record.cutId) {
    const { delivery } = await assessFilm(ctx.session, goal, ctx.offering?.(), ctx.exportIntents)
    if (delivery?.episodeId === episodeId && delivery.exportId === exportId && delivery.asset === video.asset) {
      const points = delivery.reviewPoints
      if (range.start === origin && range.end === origin + frames) {
        check.reviewPoints = points
        if (delivery.reviewBlocker) check.reviewBlocker = delivery.reviewBlocker
      } else check.reviewPoints = points?.filter((p) => p.frame >= range.start && p.frame < range.end)
    }
  }
  const issue = inspectionIssue(check, ctx.exportIntents)
  return {
    exportId,
    ...(issue && { needsReview: issue }),
    ...(check.reviewPoints?.some((p) => p.intentKey && !ctx.exportIntents?.has(p.intentKey)) && {
      reviewAction: '已导出，切点仍待本人复核。请在成片的「本地检测」中核对后标为创作意图，或修改剪辑。',
    }),
    created: record.created,
    asset: video.asset,
    width: video.width,
    height: video.height,
    duration: video.duration,
    frames,
    fps,
    audio: record.audio,
    srt: !!record.subtitles,
    quality: record.quality,
    outputRange: { start: origin, end: origin + frames },
    inspectedRange: range,
    samples,
  }
}

export function registerCutDelivery(
  registry: ToolRegistry,
  parts: KernelParts,
  processes: ProcessSupervisor,
  workprints: Handlers<typeof workprintCalls>,
): void {
  const { routes, render } = filmRoutes(parts, processes)
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account), now: Date.now }
  const active = (ctx: ToolContext, target: Parameters<typeof checkCutTarget>[1]) => {
    ctx.signal.throwIfAborted()
    const before = activeCutFor(ctx, options)
    checkCutTarget(before, target)
    return before
  }
  const show = (ctx: ToolContext, action: string, { episode, cut, rev }: Active, frame: number, clip?: string) =>
    ctx.progress(`剪辑 · ${action}`, { episodeId: episode.id, cutId: cut.id, rev, frame, ...(clip && { clip }) })
  const saved = (ctx: ToolContext, before: Active) => ({
    documentId: ctx.session.documentId,
    episodeId: before.episode.id,
    cut: before.stored,
  })
  const commit = async (ctx: ToolContext, before: Active, data: ReturnType<ReturnType<typeof dialogue>['aligned']>, method: string) => {
    ctx.signal.throwIfAborted()
    const { changes, captions, skipped, duplicates } = data
    const rev = changes.size
      ? await saveAgentCut(ctx, options, before, { ...before.cut, captions }, '对齐字幕', '让文字跟随实测对白时间')
      : before.rev
    if (changes.size) {
      const first = changes.values().next().value!
      if (typeof first.start === 'number') show(ctx, '对齐字幕', { ...before, rev }, first.start, first.id)
      await ctx.session.written(rev)
    }
    return report({ rev, method, changed: changes.size, skipped, duplicates }, [...changes.values()])
  }
  registry.register({
    name: 'finish_cut',
    does: ['film.save'],
    title: '全片调整与本地审片',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    description:
      'Use local media only. grade matches exposure and colour, optionally to a reference clip; mix analyzes dialogue and ducks music; reframe changes canvas size and follows a subject with editable keys. box is normalized programme [left,top,right,bottom] at absolute frame. audit writes timeline findings, never sends frames or identifies actors. repair takes open review ids and shows the complete plan before applying safe local steps. It never generates, approves a charge, or marks a repair as reviewed.',
    input: z.strictObject({ ...cutTarget, operation: finishSchema }),
    confirm(args, ctx) {
      if (args.operation.type !== 'repair') return
      authority(ctx, 'finishFilm')
      const { episode, cut } = active(ctx, args)
      const plan = repairPlan(episode, cut, args.operation.ids)
      if (plan.length !== args.operation.ids.length) throw new KernelError('conflict', '审片问题已变化，请重新确认')
      return {
        title: `确认「${cut.name}」的修复计划？`,
        ...cutApproval(ctx),
        details: [
          { type: 'text', text: '仅应用本地修复。需生成的镜头须另行确认，手动项保持原样。' },
          ...plan.map(({ frame, label }) => ({ type: 'fact' as const, label: `第 ${frame + 1} 帧`, value: label })),
        ],
        accept: '应用本地修复',
      }
    },
    async run(args, ctx) {
      const by = authority(ctx, 'finishFilm')
      const before = active(ctx, args)
      const { operation } = args
      const label = { grade: '统一色调', mix: '智能混音', reframe: '智能构图', audit: '本地审片', repair: '按计划修复' }[operation.type]
      const focus = operation.type === 'grade' || operation.type === 'reframe' ? operation.ids?.[0] : undefined
      const frame = operation.type === 'audit' ? operation.range?.start : operation.type === 'reframe' ? operation.frame : undefined
      show(ctx, label, before, frame ?? before.selection?.frame ?? 0, focus)
      const job = randomUUID()
      const result = await withStop(ctx, by, job, routes.finishFilm({ ...saved(ctx, before), rev: before.rev, operation }, job, by))
      const { cut, findings, notices, repaired } = result
      const fixed = new Set(repaired)
      const episode = addFindings(before.episode, before.cut, findings, randomUUID, options.now())
      const reviews = fixed.size
        ? episode.reviews.map((r) => (fixed.has(r.id) && r.cutId === cut.id ? { ...r, status: 'changed' as const } : r))
        : episode.reviews
      const rev = await saveAgentCut(ctx, options, before, cut, label, notices[0], reviews)
      if (rev !== before.rev) await ctx.session.written(rev)
      const first = findings[0]
      show(ctx, label, { ...before, rev }, first?.frame ?? frame ?? before.selection?.frame ?? 0, first?.item ?? focus)
      const summary = { rev, changed: rev !== before.rev, added: reviews.length - before.episode.reviews.length, repaired: repaired.length }
      return report(
        { ...summary, notices: notices.slice(0, 10).map((n) => n.slice(0, 300)), moreNotices: Math.max(0, notices.length - 10) },
        findings,
      )
    },
  })
  registry.register({
    name: 'compose_cut',
    does: ['film.save'],
    title: '按内容创作剪辑',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    description:
      'Analyze locally; apply:true writes a reversible edit. trackMask follows an effect mask on clip id at zero-based stack index. matchCut slips incoming video id to match the outgoing image. transcript moves/deletes timed caption ids across all tracks. beats uses timeline music item, speech pauses and motion. reference analyzes a project video ref or matches its style. pacing finds dragging, repeated or crowded shots; optimize to edit. broll adds silent overlays using project refs or dialogue. trailer extracts an independent version, picks/avoid are main clip IDs; keep revelations out. localize takes voiceCues ids plus translated text and/or finished audio refs from search_cut_media. No frames sent, no generation. All intervals are absolute [start,end) frames.',
    input: z.strictObject({ ...cutTarget, operation: createSchema, apply: z.boolean().default(false) }),
    confirm(args, ctx) {
      const op = args.operation
      if (!args.apply || (op.type !== 'transcript' && !(op.type === 'localize' && op.replaceAudio))) return
      authority(ctx, 'composeFilm')
      const { cut, episode } = active(ctx, args)
      const title =
        op.type === 'transcript'
          ? `在「${cut.name}」中同步${op.action === 'delete' ? '删去' : '移动'}对白和所有轨道的对应片段？`
          : `在「${cut.name}」的配音区间替换原声？`
      const ids = new Set(op.type === 'transcript' ? op.ids : op.lines.filter((line) => line.audio).map((line) => line.cue))
      const cues = op.type === 'transcript' ? playedCut(cut).captions.filter((cue) => !cue.lane) : voiceCues(cut, episode)
      const details = cues
        .filter((cue) => ids.has(cue.id))
        .map((cue) => ({
          type: 'fact' as const,
          label: `第 ${cue.start + 1} 至 ${endOf(cue)} 帧`,
          value: cue.text,
        }))
      if (!details.length) throw new KernelError('invalid', '找不到需要修改的对白，请重新选择')
      return { title, details, accept: '确认修改', decline: '不修改', ...cutApproval(ctx) }
    },
    async run(args, ctx) {
      const by = authority(ctx, 'composeFilm')
      const before = active(ctx, args)
      const { operation } = args
      const label = {
        trackMask: '跟踪遮罩',
        matchCut: '匹配切换',
        transcript: '文本剪辑',
        beats: '节拍剪辑',
        reference: '分析参考片',
        pacing: '优化节奏',
        broll: '补充画面',
        trailer: '剪预告片',
        localize: '字幕与配音',
      }[operation.type]
      const frame = ('range' in operation ? operation.range?.start : undefined) ?? before.selection?.frame ?? 0
      show(ctx, label, before, frame)
      const job = randomUUID()
      const proposal = await withStop(ctx, by, job, routes.composeFilm({ ...saved(ctx, before), rev: before.rev, operation }, job, by))
      const { cut, points } = proposal
      ctx.signal.throwIfAborted()
      const now = activeCutFor(ctx, options)
      if (!isCutOf(now, args) || !newTakes(before.cut, now.cut)) throw new KernelError('conflict', '剪辑已更改，请重新分析')
      const note = updatedNote(before.cut, now.cut, before.episode, operation)
      const notices = note ? [`${note}，请核对`, ...proposal.notices] : proposal.notices
      let rev = before.rev
      if (args.apply && cut) {
        const episode = applyCreation(before.episode, before.cut, cut)
        rev = await saveFilm(ctx, options, before, replaceEpisode(before.film, episode), label, proposal.notices[0])
        if (rev !== before.rev) await ctx.session.written(rev)
      }
      const changed = rev !== before.rev
      const trailer = changed && cut && cut.id !== before.cut.id
      const length = filmLength(playedCut(cut ?? before.cut))
      const focus = points[0]
      const at = Math.min(focus?.frame ?? frame, Math.max(0, (changed && !trailer ? length : filmLength(playedCut(before.cut))) - 1))
      show(ctx, changed ? label : `预览${label}`, { ...before, rev }, at, focus?.item)
      return report(
        {
          rev,
          changed,
          applicable: !!cut,
          frames: length,
          ...(trailer && { created: { id: cut.id, name: cut.name } }),
          notices: notices.slice(0, 10).map((notice) => notice.slice(0, 280)),
          moreNotices: Math.max(0, notices.length - 10),
        },
        points,
      )
    },
  })
  registry.register({
    name: 'transcribe_cut',
    does: ['transcribeFilmSound', 'film.save'],
    title: '转写对白并对齐字幕',
    source: 'builtin',
    effect: 'run',
    audience: ['builtin'],
    description:
      'Local owner only. Transcribe a saved sound trim or main video with local Whisper at source speed. Add timed, reviewable subtitles without duplicates, or retime matching captionIds. Needs run and edit. No remote fallback.',
    input: z.strictObject({ ...speech, language: z.enum(['auto', 'zh', 'en']).default('auto') }),
    async acts(_, ctx) {
      authority(ctx, 'transcribeFilmSound')
      return [{ does: 'transcribeFilmSound', known: [await filmInstall({ render }, ctx)] }, { does: 'film.save' }]
    },
    async run(args, ctx) {
      const by = authority(ctx, 'transcribeFilmSound')
      const before = active(ctx, args)
      const { soundId, language, captionIds } = args
      const { source, aligned } = dialogue(before.cut, soundId, captionIds)
      show(ctx, '转写对白', before, source.start, soundId)
      const job = randomUUID()
      const srt = await withStop(ctx, by, job, routes.transcribeFilmSound({ ...saved(ctx, before), soundId, language }, job, by))
      return commit(ctx, before, aligned(srt), 'whisper')
    },
  })
  registry.register({
    name: 'align_cut_captions',
    does: ['film.save'],
    title: '对齐对白字幕',
    source: 'builtin',
    effect: 'edit',
    description:
      'Align actual SRT/VTT timings to a playing trim, respecting speed. Clock: source file (default), trim at original speed, or timeline. With captionIds retain those subtitles instead of appending. With IDs alone proportionally fit their span to the sound, not word recognition.',
    input: z.strictObject({
      ...speech,
      timings: z.string().trim().min(1).max(200000).optional(),
      clock: z.enum(['source', 'trim', 'timeline']).default('source'),
    }),
    async run(args, ctx) {
      const before = active(ctx, args)
      const { soundId, timings, clock, captionIds } = args
      const { source, aligned } = dialogue(before.cut, soundId, captionIds)
      show(ctx, '对齐字幕', before, source.start, soundId)
      return commit(ctx, before, aligned(timings, clock), timings ? clock : 'proportional-fit')
    },
  })

  function request(ctx: ToolContext, before: Active, args: z.infer<typeof output>) {
    const { orientation, format, quality } = args
    const size =
      args.size ??
      (orientation === 'portrait' ? { width: 1080, height: 1920 } : orientation === 'landscape' ? { width: 1920, height: 1080 } : undefined)
    if (size && orientation && (orientation === 'portrait' ? size.width >= size.height : size.width <= size.height))
      throw new KernelError('invalid', '导出尺寸与横竖屏方向不符')
    const { cut } = before
    const range = cutRange(cut, args)
    const captions = args.captions ?? (cut.muted.includes('captions') || !cut.captions.some((c) => !c.lane) ? 'none' : 'burn')
    const scoped = args.range || args.itemId || args.shotId
    return {
      range,
      params: { ...saved(ctx, before), format, captions, ...(scoped && { range }), ...(size && { size }), ...(quality && { quality }) },
    }
  }
  function preflight({ episode, cut }: Active, range?: Range) {
    return JSON.stringify(['preflight', episode.id, cut.id, range?.start, range?.end])
  }
  function archived(before: Active, args: z.infer<typeof output> & { exportId?: string | undefined }) {
    const record = before.episode.exports.find((r) => r.id === args.exportId && r.cutId === before.cut.id)
    if (!record) throw new KernelError('not-found', '请选择这版剪辑的导出记录')
    const start = record.range?.start ?? 0
    const end = start + record.frames
    const range = args.shotId || args.itemId ? cutRange(before.cut, args) : (args.range ?? { start, end })
    if (range.start < start || range.end > end || ((args.shotId || args.itemId) && record.fps !== before.cut.fps))
      throw new KernelError('invalid', '所选时段不属于这条导出记录，请按成片帧率和范围重新选择')
    return { record, range, check: exportCheck(before.episode.id, record, range) }
  }
  const includeStills = z
    .boolean()
    .optional()
    .describe('Only when visual evidence was requested. Asks before sending any thumbnails to the model.')
  function confirmStills(ctx: ToolContext, name: string, ranges: Range[], origin?: number) {
    if (!ctx.recipient) throw new KernelError('refused', '无法确认接收验片画面的模型，未发送')
    return {
      title: `允许小派查看「${name}」的验片画面？`,
      ...cutApproval(ctx),
      details: [
        { type: 'fact' as const, label: '本轮接收模型', value: ctx.recipient },
        {
          type: 'text' as const,
          text:
            origin !== undefined
              ? '只发送所选范围内已有的首、中、尾帧缩略图。范围内没有留存帧时，从该成片截取区间中间的一帧。不发送原片或声音。'
              : '将下列范围内的首、中、尾帧缩略图发给本轮对话使用的模型。本地检查无需发送。',
        },
        ...ranges.map(({ start, end }) => ({
          type: 'fact' as const,
          label: origin === undefined ? '剪辑范围' : '成片范围',
          value: origin
            ? `第 ${start - origin + 1} 至 ${end - origin} 帧（原剪辑第 ${start + 1} 至 ${end} 帧）`
            : `第 ${start + 1} 至 ${end} 帧`,
        })),
      ],
      accept: '小派看画面',
      decline: '不发送',
    }
  }
  registry.register({
    name: 'audit_cut',
    does: [],
    title: '检查剪辑与成片',
    source: 'builtin',
    effect: 'read',
    audience: ['builtin'],
    maxImages: 3,
    description:
      'Preflight the active timeline. With exportId review that immutable output. accepted:true keeps the measured finding but the person confirmed it as intentional. For visual review use includeStills:true and the affected absolute range [start,end). The person approves specific frames before sending. No images by default. Never claim a visual pass from preflight alone.',
    input: output.extend({ ...cutTarget, exportId: id.optional(), includeStills }),
    confirm(args, ctx) {
      if (!args.includeStills) return
      authority(ctx, 'checkFilm')
      const before = active(ctx, args)
      const { record, range, check } = archived(before, args)
      ctx.inspection?.({ ...check, issue: '尚未完成画面复核。未获同意时不会发送画面，请在导出记录中核对。' })
      return confirmStills(ctx, record.name, [range], record.range?.start ?? 0)
    },
    async run(args, ctx) {
      const by = authority(ctx, 'checkFilm')
      const before = active(ctx, args)
      if (args.exportId) {
        const { record, range, check } = archived(before, args)
        ctx.progress(`剪辑 · 检查成片「${record.name}」`)
        const findings: object[] = []
        const images: Images | undefined = args.includeStills ? [] : undefined
        const historicalExport = await inspection(ctx, before.episode.id, record, range, images, findings, check)
        if (images && !images.length) {
          // Never substitute frames outside consent or frames of the current cut.
          const frame = Math.floor((range.start + range.end) / 2)
          const local = frame - (record.range?.start ?? 0)
          const shot = await cutMedia(parts, processes, ctx, ({ still }) =>
            still(record.video, false, () => ({ local, seconds: local / record.fps, fps: record.fps })),
          )
          images.push(shot.image)
          historicalExport.samples.push({ frame, image: 1 })
        }
        active(ctx, args)
        ctx.inspection?.(check)
        return report(
          {
            rev: before.rev,
            range,
            fps: record.fps,
            durationFrames: record.frames,
            historicalExport,
            evidence: 'Saved output only, not the current cut. Older exports may lack visual checks. No warning is not a visual pass.',
          },
          findings,
          images,
        )
      }
      const { range, params } = request(ctx, before, args)
      show(ctx, '检查画面与声音', before, range.start, args.itemId)
      const { errors, warnings, codec, durationFrames } = await routes.checkFilm(params, by)
      const findings: object[] = [...errors.map((error) => ({ ...error, blocking: true })), ...warnings]
      active(ctx, args)
      ctx.inspection?.({
        scope: preflight(before, params.range),
        ...(errors.length && { issue: `导出预检未通过：${errors[0]!.message}` }),
        ...(errors.length && !params.range && { blockedCut: { episode: before.episode.id, cut: before.cut.id, error: errors[0]! } }),
      })
      timelineFindings(before.cut, before.episode, range, before.film.entities, (finding, evidence) => findings.push(evidence ?? finding))
      return report(
        {
          rev: before.rev,
          range,
          fps: before.cut.fps,
          durationFrames,
          codec,
          blocked: errors.length,
          evidence: 'Timeline and media preflight only. Export for measured black/silence.',
        },
        findings,
      )
    },
  })
  const intentInput = z.strictObject({ ...cutTarget, exportId: id, key: exportIntentDecisionSchema.shape.key })
  function intent(args: z.infer<typeof intentInput>, ctx: ToolContext) {
    const by = cutOwner(ctx)
    if (!ctx.exportDecision || !ctx.client || by.client !== ctx.client || by.principal?.kind === 'agent')
      throw new KernelError('forbidden', '请从当前项目页面确认创作意图')
    const before = active(ctx, args)
    const record = before.episode.exports.find((r) => r.id === args.exportId && r.cutId === args.cutId)
    const warning = record && exportIntentWarnings(record).find((w) => exportIntentKey(args.episodeId, record, w) === args.key)
    if (!record || !warning) throw new KernelError('conflict', '请重新检查成片并选择一条可确认的提示')
    if (ctx.exportIntents?.has(args.key)) throw new KernelError('refused', '这条提示已确认为创作意图')
    return { before, record, warning, measured: exportWarningRange(record, warning)!, decide: ctx.exportDecision }
  }
  registry.register({
    name: 'confirm_export_intent',
    does: [],
    title: '确认成片创作意图',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    description:
      'Only when the person says one measured finding is intentional. Copy exportId and the exact key from audit_cut or export_cut. Asks the person about that full measured interval, even if the audit covered only part. Do not retry after refusal. No media is shared.',
    input: intentInput,
    confirm(args, ctx) {
      const { before, record, warning, measured } = intent(args, ctx)
      const origin = record.range?.start ?? 0
      const frames = `第 ${measured.start - origin + 1} 至 ${measured.end - origin} 帧`
      const risk = warning.code === 'black' ? '黑场' : warning.code === 'silence' ? '长静音' : '画面风险'
      return {
        title: `确认「${record.name}」的这处${risk}是创作意图？`,
        ...cutApproval(ctx),
        details: [
          { type: 'fact', label: '剪辑', value: `${before.episode.name} · ${before.cut.name}` },
          { type: 'fact', label: '成片', value: `${record.fps} 帧/秒 · 文件 ${record.video.asset.slice(0, 12)}` },
          { type: 'fact', label: '成片时段', value: `${warning.start}–${warning.end} 秒（${frames}）` },
          { type: 'fact', label: '检测提示', value: warning.message },
          { type: 'text', text: '只记住本项目这版剪辑中相同成片的这一处提示。检测结果和其他问题会保留，可在导出记录中撤回。' },
        ],
        accept: '确认是创作意图',
        decline: '保留待核对',
      }
    },
    async run(args, ctx) {
      const { before, measured, decide } = intent(args, ctx)
      show(ctx, '确认创作意图', before, measured.start)
      const { cutId: _cut, ...decision } = args
      await decide({ ...decision, intentional: true })
      return { text: JSON.stringify({ exportId: args.exportId, key: args.key, accepted: true }) }
    },
  })
  registry.register({
    name: 'cache_cut',
    does: [],
    title: '管理剪辑预览',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    description:
      'Inspect the current cut preview cache, build low-resolution video proxies or pre-render [start,end) only on request. Assets are video refs from read_cut; omit to proxy all. Never changes original media or export quality. Limit is per project in bytes.',
    input: z.strictObject({ ...cutTarget, action: cacheActionSchema }),
    confirm({ action }, ctx) {
      if (action.type !== 'clear' && action.type !== 'limit') return
      authority(ctx, 'filmCache')
      return {
        title: action.type === 'clear' ? '清空本项目的预览缓存？' : `将本项目的缓存限额改为 ${Math.round(action.bytes / 1024 ** 2)} MiB？`,
        ...cutApproval(ctx),
        details: [{ type: 'text' as const, text: '仅清理代理与预渲染文件，不影响原片或成片。' }],
        accept: '继续',
        decline: '取消',
      }
    },
    async run(args, ctx) {
      const by = authority(ctx, 'filmCache')
      const before = active(ctx, args)
      const job = randomUUID()
      const action = args.action
      if (action.type === 'proxy' && action.assets) {
        const assets = new Map(
          cutSources(before.cut)
            .filter((s) => s.kind === 'video')
            .map((s) => [refOf(s.asset), s.asset]),
        )
        action.assets = action.assets.map((ref) => {
          const asset = assets.get(ref)
          if (!asset) throw new KernelError('invalid', '请选择当前剪辑的视频素材')
          return asset
        })
      }
      show(ctx, '预览缓存', before, action.type === 'render' ? action.range.start : (before.selection?.frame ?? 0))
      const status = await withStop(ctx, by, job, workprints.filmCache({ ...saved(ctx, before), rev: before.rev, action }, job, by))
      return report({ bytes: status.bytes, limit: status.limit, proxies: status.proxies.length, renders: status.renders.length }, [
        ...status.proxies.map(({ asset, bytes }) => ({ ref: refOf(asset), bytes })),
        ...status.renders.map(({ range, bytes }) => ({ range, bytes })),
      ])
    },
  })
  registry.register({
    name: 'handoff_cut',
    does: [],
    title: '检查并打包剪辑',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    description:
      'Preflight a private handoff ZIP: scoped editable PiCreation project, OTIO with original media, dialogue subtitles, aligned WAV stems and/or a reference movie. package:true asks the person before building and sends only their page the save link. No upload.',
    input: z.strictObject({ ...cutTarget, options: handoffOptionsSchema, package: z.boolean().default(false) }),
    confirm(args, ctx) {
      if (!args.package) return
      authority(ctx, 'handoffFilm')
      const { cut } = active(ctx, args)
      const { project, otio, stems, subtitles, reference } = args.options
      const list = [
        project && '精简工程',
        otio && 'OTIO 时间线',
        subtitles && '对白字幕',
        stems?.length && `${stems.length} 条分轨声音`,
        reference && '参考片',
      ].filter(Boolean)
      return {
        title: `打包「${cut.name}」供你保存？`,
        ...cutApproval(ctx),
        details: [
          { type: 'fact' as const, label: '包含', value: list.join('、') },
          {
            type: 'text' as const,
            text:
              project || otio
                ? '包含完整原片和原声，包括没剪进成片的部分、静音素材及文件元数据。精简工程还会保留已排除的镜头。不会自动发送。'
                : '只准备下载，不对外发送。',
          },
        ],
        accept: '打包',
        decline: '取消',
      }
    },
    async run(args, ctx) {
      const by = authority(ctx, 'handoffFilm')
      const before = active(ctx, args)
      const request = { ...saved(ctx, before), rev: before.rev, options: args.options }
      show(ctx, args.package ? '打包剪辑' : '检查交付', before, before.selection?.frame ?? 0)
      const { warnings, errors, missing, files, bytes } = await workprints.checkHandoff(request, by)
      const issues = [
        ...errors.map((message) => ({ blocking: true, message })),
        ...warnings.map((message) => ({ message })),
        ...missing.map((asset) => ({ missing: refOf(asset) })),
      ]
      if (!args.package || errors.length) return report({ files, bytes, blocked: errors.length }, issues, undefined, errors.length > 0)
      active(ctx, args)
      const job = randomUUID()
      const result = await withStop(ctx, by, job, workprints.handoffFilm(request, job, by))
      if (!result.download) throw new KernelError('unavailable', '没有可保存的交付包')
      parts.emit('handoff', { account: accountOf(by.principal), name: result.name, download: result.download })
      return report({ files, name: result.name, readyForSave: true, expiresInMinutes: 10 }, issues)
    },
  })
  function version(before: Active, versionId?: string): Active {
    if (!versionId || versionId === before.cut.id) return before
    const stored = before.episode.cuts.find((cut) => cut.id === versionId)
    if (!stored) throw new KernelError('invalid', '找不到该剪辑版本')
    return { ...before, stored, cut: followCut(before.document, before.episode, stored, before.offering) }
  }
  registry.register({
    name: 'export_cut',
    does: ['exportFilm'],
    title: '导出并验片',
    source: 'builtin',
    effect: 'edit',
    audience: ['builtin'],
    maxImages: 6,
    description:
      'Owner only. Save outputs sequentially. Optional versionId selects a language/version from this episode without switching. Omit scope for all tracks or give a range [start,end), shotId or itemId per output. Inspect findings and needsReview: a file is not a visual pass. Use audit_cut with exportId and a flagged range for consent-based visual review. At most two outputs when sharing approved thumbnails.',
    input: z.strictObject({
      ...cutTarget,
      includeStills,
      outputs: z
        .array(
          output.extend({ mark: z.boolean().optional(), versionId: id.optional(), name: z.string().trim().min(1).max(128).optional() }),
        )
        .min(1)
        .max(12),
    }),
    async acts(_, ctx) {
      authority(ctx, 'exportFilm')
      return [{ does: 'exportFilm', known: [await filmInstall({ render }, ctx)] }]
    },
    confirm(args, ctx) {
      if (!args.includeStills) return
      authority(ctx, 'exportFilm')
      if (args.outputs.length > 2) throw new KernelError('invalid', '发送验片画面时每次最多选择两份输出')
      const before = active(ctx, args)
      const selected = args.outputs.map((out) => version(before, out.versionId))
      return confirmStills(
        ctx,
        [...new Set(selected.map((item) => item.cut.name))].join('、'),
        args.outputs.map((out, i) => cutRange(selected[i]!.cut, out)),
      )
    },
    async run(args, ctx) {
      const by = authority(ctx, 'exportFilm')
      const before = active(ctx, args)
      if (args.includeStills && args.outputs.length > 2) throw new KernelError('invalid', '发送验片画面时每次最多选择两份输出')
      const requests = args.outputs.map((out) => {
        const selected = version(before, out.versionId)
        return { ...request(ctx, selected, out), selected }
      })
      const findings: object[] = []
      let blocked = 0
      for (const [i, { params, selected }] of requests.entries()) {
        const { errors, warnings } = await routes.checkFilm(params, by)
        active(ctx, args)
        ctx.inspection?.({
          scope: preflight(selected, params.range),
          ...(errors.length && { issue: `导出预检未通过：${errors[0]!.message}` }),
        })
        blocked += errors.length
        for (const error of errors) findings.push({ output: i + 1, blocking: true, ...error })
        for (const warning of warnings) findings.push({ output: i + 1, ...warning })
      }
      if (blocked) return report({ blocked, exports: [] }, findings, undefined, true)
      const exports = []
      const images: Images | undefined = args.includeStills ? [] : undefined
      for (const [i, { range, params, selected }] of requests.entries()) {
        const current = activeCutFor(ctx, options)
        if (
          current.episode.id !== before.episode.id ||
          !equal(current.cut, before.cut) ||
          !equal(version(current, selected.cut.id).cut, selected.cut)
        )
          return report({ error: '剪辑已更改，请重新检查', exports }, findings, images, true)
        ctx.signal.throwIfAborted()
        show(ctx, `导出并验片 ${i + 1}/${requests.length}`, current, range.start, args.outputs[i]!.itemId)
        const mark = args.outputs[i]!.mark ?? parts.preferences(accountOf(by.principal)).aiMark
        const job = await routes.exportFilm({ ...params, mark, name: args.outputs[i]!.name }, by)
        followExports([job], ctx)
        const ended = await withStop(ctx, by, job.id, ctx.session.films.finished(job.id))
        if (ended.state !== 'done')
          return report({ error: ended.error ?? '导出已取消或中断', state: ended.state, exports }, findings, images, true)
        const episode = readFilm(ctx.session.bus.document.nodes).film.episodes.find((e) => e.id === before.episode.id)
        const record = episode?.exports.find((r) => r.id === job.id && r.cutId === selected.cut.id)
        if (!record) throw new KernelError('not-found', '找不到此次导出的验片记录')
        const check = exportCheck(selected.episode.id, record)
        ctx.inspection?.(check)
        exports.push({
          versionId: selected.cut.id,
          name: record.name,
          format: params.format,
          captions: params.captions,
          ...(await inspection(ctx, selected.episode.id, record, range, images, findings, check)),
        })
      }
      return report({ sourceRev: before.rev, rev: ctx.session.bus.rev, exports }, findings, images)
    },
  })
}
