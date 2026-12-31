/** A cue sheet rebuilt from the open cut, editable canvas cards and real project files. Never starts a run. */
import { equal } from '@picreation/core'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { OWNER } from '../auth'
import { ambienceGaps, boardFoley } from '../film/foley'
import { hasGain } from '../film/render'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { resolveAsset } from '../routes/film'
import { SETTLED, type BackendInfo, type BackendModel } from '../shared/api'
import type { CreateOf, MediaEntry } from '../shared/filmCreation'
import { creationMedia, privateText, refOf } from '../shared/creationMedia'
import { localizeCut, storyboardLines, voiceCues } from '../shared/creationVoice'
import { finishEdit } from '../shared/editCut'
import { readFilm, type Episode } from '../shared/film'
import { validFoleyName } from '../shared/foley'
import { cardTitle, currentResult, placeOf, ran, readImage, speechModels, stepChain, type ImageParams, type Result } from '../shared/image'
import { NODE_SIZE } from '../shared/layout'
import { mediaOf } from '../shared/media'
import { mediaKindOf } from '../shared/mediaId'
import { frame, itemId, type VoiceRole } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { says } from '../shared/shotWords'
import { speakersIn } from '../shared/shotTable'
import type { StoryShot } from '../shared/story'
import {
  audible,
  clipAt,
  endOf,
  framesLeft,
  playedCut,
  type Cut,
  type FilmSource,
  type PlayedClip,
  type SoundClip,
} from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget, reportPage, saveAgentCut } from './cut'
import { cutOwner } from './cutDelivery'
import { cutMedia } from './cutMedia'
import { pasteSoundCards, voiceCards } from './cutVoice'
import { MAX_TEXT } from './dispatcher'
import { changedStep, kindOf } from './edit'
import type { ToolContext, ToolRegistry } from './registry'

const tracks = ['dialogue', 'ambience', 'effects'] as const
const music = /乐曲|旋律|乐谱|钢琴曲|背景乐|歌唱|唱歌|[♪♫]|\b(?:melody|soundtrack|instrumental|singing)\b/iu
const soundOnly = (s: string) =>
  validFoleyName(s) && !music.test(s) && !s.includes('\0') && says(s) && !/^(?:静音|静默|无声|silence)$/iu.test(s)
const modelId = z.string().trim().min(1).max(512)
const input = z.strictObject({
  ...cutTarget,
  action: z.enum(['prepare', 'place']).default('prepare'),
  apply: z.boolean().default(false),
  speechModel: modelId.optional().describe('Ready text-to-speech model for speakers without a saved cast.'),
  effectsModel: modelId.optional().describe('Ready video-to-audio model for the selected picture intervals. Never music.'),
  tracks: z.array(z.enum(tracks)).min(1).max(3).optional(),
  shotId: itemId.optional(),
  cues: z.array(itemId).min(1).max(50).optional().describe('Only these cue ids from the latest sheet.'),
  sounds: z
    .array(
      z.strictObject({
        shotId: itemId,
        track: z.enum(['ambience', 'effects']),
        prompt: z.string().trim().min(1).max(256).refine(soundOnly, '只能填写非音乐的环境声或拟音，不要填写路径'),
        at: frame.optional().describe('Absolute frame in the shot; defaults to the shot start.'),
      }),
    )
    .max(50)
    .optional()
    .describe('Additional sound directions. Repeat these when placing the results.'),
  offset: z.int().nonnegative().optional().describe('For paged previews only.'),
})
type Args = z.infer<typeof input>
type Track = (typeof tracks)[number]
type Active = ReturnType<typeof activeCutFor>
type Item = {
  cue: string
  shotId?: string | undefined
  track: Track
  start: number
  frames: number
  speaker?: string
  text: string
  state: 'missing' | 'blocked' | 'prepared' | 'running' | 'ready' | 'placed'
  reason?: string
  subtitle?: 'missing' | 'present' | 'locked'
  model?: string
  voice?: string
  speed?: number
  pauseMs?: number
  breath?: number
  picture?: string
  what?: 'generate' | 'steps'
  ref?: string
}
type Job = {
  item: Item
  clip?: PlayedClip | undefined
  card?: ImageParams
  source?: FilmSource
  inFrame?: number
  existing?: string | undefined
}
const block = (item: Item, reason: string) => Object.assign(item, { state: 'blocked', reason })
const clean = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')
const bed = /^(?:环境(?:声|音效?|声音)?|背景(?:声|音)|底噪|房间声|氛围音|ambien[ct]e?|room tone)\s*[:：]\s*/iu
const naturalBed = /^(?:雨声|风声|海浪声|虫鸣|鸟鸣|流水声|街道底噪|rain|wind|ocean waves?)$/iu
const effect = /^(?:音效|拟音|声音|声响|sfx|fx|foley|sound(?: effects?)?)\s*[:：]\s*/iu
const clock = /^(?:\d{1,3}:\d\d(?:\.\d+)?|\d+(?:\.\d+)?(?:s|秒))\s+/iu
const score = /^(?:配乐|音乐|背景音乐|歌曲|伴奏|bgm|music|score|song|soundtrack)\s*[:：]/iu
const direction = (line: string) => bed.test(line) || effect.test(line) || clock.test(line) || score.test(line)

/** readShots keeps a cue's words but not its heading. The original line distinguishes e.g. 音效：雨点敲伞 from 配乐：雨点敲伞. */
function soundLines(shot: StoryShot, script: string) {
  const original = shot.source.trim()
  const sound = shot.sound.trim()
  if (sound && original.replace(/^[^:：\n]+[:：]\s*/u, '') === sound && direction(original)) return [original]
  if (sound) return sound.split(/\r?\n/u).map((line) => line.trim())
  if (shot.anchor && script.slice(shot.anchor.start, shot.anchor.end) !== shot.source) return []
  return original
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => direction(line) || /^(?:旁白|画外音|对白)[:：]/u.test(line) || speakersIn(line).length)
}

function sheet(active: Active, args: Args) {
  const { cut } = active
  const played = playedCut(cut)
  const jobs: Job[] = []
  const undirected: { shotId: string; tracks: Track[] }[] = []
  const { story } = active.episode
  const shots = new Map(story.shots.map((shot) => [shot.id, soundLines(shot, story.script)]))
  // Use the same filtered board for cue timing and placement. A named sound or music direction must never be spoken.
  const episode = {
    ...active.episode,
    story: {
      ...story,
      shots: story.shots.map((shot) => ({
        ...shot,
        sound: shots
          .get(shot.id)!
          .filter((line) => !direction(line))
          .join('\n'),
      })),
    },
  }
  const cues = voiceCues(cut, episode)
  const selected = (track: Track) => !args.tracks || args.tracks.includes(track)
  const scope = played.clips.filter((c) => c.shotId && (!args.shotId || args.shotId === c.shotId))
  if (args.shotId && !scope.length) throw new KernelError('not-found', '当前剪辑未播放这个镜头，请先核对分镜与时间线')
  const captions = new Map(cut.captions.map((c) => [c.id, c]))
  if (selected('dialogue'))
    for (const cue of cues) {
      const { id, speaker, text, start, frames } = cue
      const clip = clipAt(played.clips, start)
      if (args.shotId && args.shotId !== clip?.shotId) continue
      const caption = captions.get(id)
      const occupied = caption || played.captions.some((c) => !c.lane && c.start < endOf(cue) && start < endOf(c))
      const item: Item = {
        cue: id,
        shotId: clip?.shotId,
        track: 'dialogue',
        start,
        frames,
        speaker,
        text,
        state: 'missing',
        subtitle: occupied ? 'present' : cut.locked.includes('captions') ? 'locked' : 'missing',
      }
      const exists = played.sounds.find((s) => s.track === 'dialogue' && s.start < endOf(cue) && start < endOf(s))
      if (exists) {
        if (hasGain(exists) && (exists.transcript ? clean(exists.transcript) === clean(text) : exists.id === caption?.soundId))
          item.state = 'placed'
        else block(item, '对白区间已有其他录音或静音编辑，请先核对，未覆盖')
      }
      if (played.clips.some((c) => c.protected && c.start < endOf(cue) && start < endOf(c))) block(item, '镜头已保护')
      jobs.push({ item, clip, existing: exists?.source.asset })
    }
  const extra = args.sounds ?? []
  for (const { shotId, at } of extra)
    if (!scope.some((c) => c.shotId === shotId && (at === undefined || (c.start <= at && at < endOf(c)))))
      throw new KernelError('invalid', '补充音效的镜头或落点不在当前选段')
  const board = new Map(active.episode.story.shots.map((shot) => [shot.id, shot]))
  for (const clip of scope) {
    const shotId = clip.shotId!
    const shot = board.get(shotId)
    if (!shot) continue
    const lines = shots
      .get(shotId)!
      .filter((line) => !score.test(line) && soundOnly(line) && (direction(line) || !storyboardLines(line).length))
    const ambience = (line: string) => bed.test(line) || naturalBed.test(line)
    const beds = lines
      .filter(ambience)
      .map((line) => line.replace(bed, ''))
      .filter(soundOnly)
    const sound = lines
      .filter((line) => !ambience(line))
      .map((line) => (clock.test(line) ? line : `音效：${line.replace(effect, '')}`))
      .join('\n')
    const action = !storyboardLines(shot.action).length && soundOnly(shot.action) ? shot.action : '无'
    const { timed, cues: hints } = boardFoley({ sound, action }, clip, cut.fps)
    const directions = [
      ...beds.map((prompt) => ({ track: 'ambience' as const, prompt, at: clip.start })),
      ...timed.flatMap(({ frame, cue }) => (cue ? [{ track: 'effects' as const, prompt: cue.name, at: frame }] : [])),
      ...hints.map(({ name }) => ({ track: 'effects' as const, prompt: name, at: clip.start })),
      ...extra.filter((e) => e.shotId === shotId).map((e) => ({ ...e, at: e.at ?? clip.start })),
    ].filter(({ at, prompt }) => at >= clip.start && at < endOf(clip) && soundOnly(prompt))
    const unspecified = tracks.filter(
      (track) =>
        track !== 'dialogue' &&
        selected(track) &&
        !directions.some((d) => d.track === track) &&
        !played.sounds.some((s) => s.track === track && s.start < endOf(clip) && clip.start < endOf(s)),
    )
    if (unspecified.length) undirected.push({ shotId, tracks: unspecified })
    const seen = new Set<string>()
    for (const [i, { track, prompt: text, at }] of directions.entries()) {
      const key = `${track}:${at}:${text}`
      if (!selected(track) || seen.has(key)) continue
      seen.add(key)
      const end = directions.reduce((end, d) => (d.track === track && d.at > at ? Math.min(end, d.at) : end), endOf(clip))
      const holes = track === 'ambience' ? ambienceGaps(played, { start: at, end }) : []
      for (const { start, end: until } of holes.length ? holes : [{ start: at, end }]) {
        const item: Item = { cue: `${track}:${start}:${i}`, shotId, track, start, frames: until - start, text, state: 'missing' }
        const exists = played.sounds.find(
          (s) =>
            s.track === track &&
            s.start < until &&
            start < endOf(s) &&
            (s.start <= start || (track === 'effects' && clean(s.source.name).includes(clean(text)))),
        )
        if (exists) {
          if (!hasGain(exists)) block(item, '已有静音编辑，未叠加声音')
          else if (track === 'effects' && !clean(exists.source.name).includes(clean(text)))
            block(item, '落点已有其他音效，请先试听，未叠加声音')
          else item.state = 'placed'
        }
        jobs.push({ item, clip, existing: exists?.source.asset })
      }
    }
  }
  const chosen = jobs.filter(({ item }) => !args.cues || args.cues.includes(item.cue))
  if (args.cues?.some((id) => !chosen.some(({ item }) => item.cue === id))) throw new KernelError('conflict', '声音清单已变化，请重新读取')
  for (const { item, clip } of chosen) {
    if ([item.text, item.speaker, item.cue, item.shotId].some((s) => s && privateText.test(s)))
      throw new KernelError('invalid', '请移除声音清单中的路径、网址或凭据')
    if (clip?.protected) block(item, '镜头已保护')
    else if (cut.locked.includes(item.track) || !audible(cut, item.track)) block(item, '轨道已锁定、静音或未被独听')
  }
  if (undirected.some((d) => privateText.test(d.shotId))) throw new KernelError('invalid', '镜头标识中不能含有路径或凭据')
  return { jobs: chosen, cues, episode, undirected: args.cues ? [] : undirected }
}

/** Bind a scored segment to its picture and source clock, not a title, a node's mutable selection, or a whole untrimmed video. */
function stepId(job: Job, fps: number, input: string) {
  const { item, clip } = job
  const key = [
    clip!.source?.asset,
    clip!.inFrame,
    clip!.speed,
    clip!.retime,
    fps,
    item.start - clip!.start,
    item.frames,
    item.track,
    item.text,
    input,
  ]
  return `sound-${createHash('sha256').update(JSON.stringify(key)).digest('base64url')}`
}

const roleName = (name: string) => name.replace(/ · \d+ 帧$/u, '')

function speechMatch(card: ImageParams, job: Job, role: VoiceRole | undefined, requested: string | undefined) {
  const { recipe } = card
  const { speaker, text, start } = job.item
  if (recipe?.output !== 'audio' || !recipe.speech || recipe.prompt !== text || card.shotId) return false
  // A trim can move a finished reading; the words, speaker and acting direction must still match.
  if (job.card) {
    const same = card.name === job.card.name || (card.results.length > 0 && roleName(card.name) === roleName(job.card.name))
    return same && recipe.model === job.card.recipe!.model && equal(recipe.plugins, job.card.recipe!.plugins)
  }
  // A finished take can outlive its backend. An offline model is never a reason to ignore the saved cast.
  const expected = role?.model ?? requested
  return (
    (!expected || expected === recipe.model) &&
    (!role || role.voice === 'auto' || recipe.plugins?.[recipe.speech.plugin]?.['voice'] === role.voice) &&
    card.name.startsWith(`配音 · ${speaker} · `) &&
    card.name.endsWith(` · ${start} 帧`)
  )
}

function available(info: BackendInfo) {
  const effects = info.models.filter((m) => {
    if (
      !m.capabilities.includes('video-to-audio') ||
      m.approval ||
      m.lacking?.length ||
      m.unfit !== undefined ||
      placeOf(info, m.id) !== m.backend
    )
      return false
    const b = info.backends.find((b) => b.id === m.backend)
    return b?.ready && !b.machineOffline && !b.missing && b.key?.state !== 'invalid'
  })
  const terms = (m: BackendModel) => {
    const b = info.backends.find((b) => b.id === m.backend)!
    const licence = b.library?.items.find((entry) => entry.id === m.id)?.licence
    const restricted = licence?.commercial === false || m.id === 'controlfoley' || /非商用|非商业|non-commercial/iu.test(m.note ?? '')
    return {
      id: m.id,
      backend: m.backend,
      capabilities: m.capabilities.filter((c) => c === 'text-to-speech' || c === 'video-to-audio'),
      remote: !!(b.cloud || b.machine),
      licence: licence?.name ?? (m.id === 'controlfoley' ? 'CC-BY-NC-4.0' : '未标明'),
      restricted,
    }
  }
  const pick = (models: BackendModel[], id?: string) =>
    id
      ? models.find((m) => m.id === id)
      : (models.find((m) => !terms(m).remote && !terms(m).restricted) ?? models.find((m) => !terms(m).restricted))
  return { speech: speechModels(info), effects, terms, pick }
}

/** Exact labelled project takes only. A fuzzy match can put a different character or the wrong impact in the film. */
function recordings(active: Active) {
  const music = new Set(
    active.film.episodes.flatMap((e) =>
      e.cuts.flatMap((c) => c.sounds.flatMap((s) => (s.track === 'music' && s.source ? [s.source.asset] : []))),
    ),
  )
  const files = creationMedia(active.document, active.film, active.offering).filter(
    ({ source }) => source.kind === 'audio' && !music.has(source.asset) && soundOnly(source.name),
  )
  return (item: Item) => {
    const title = clean(item.text)
    const speaker = item.speaker
    if (!title || (speaker && active.cut.cast?.some((r) => r.speaker === speaker))) return []
    return files.filter(({ source }) => {
      const name = clean(source.name.replace(/\.[a-z\d]{2,5}$/iu, ''))
      return speaker ? name === clean(speaker) + title : name === title || name === (item.track === 'ambience' ? '环境声' : '拟音') + title
    })
  }
}

function place(cut: Cut, episode: Episode, jobs: Job[], notices: Set<string>) {
  let next = cut
  const media: MediaEntry[] = []
  const voice: CreateOf<'localize'>['lines'] = []
  const translated: typeof voice = []
  const sounds: SoundClip[] = []
  for (const { item, clip, source, inFrame = 0 } of jobs) {
    const { track, start, frames, text, cue, speed } = item
    if (track === 'dialogue') {
      const subtitle = item.subtitle === 'missing'
      if (!source && !(item.state === 'placed' && subtitle)) continue
      if (source) media.push({ source, ref: refOf(source.asset), description: '', uses: [] })
      ;(subtitle ? translated : voice).push({ cue, text, ...(source && { audio: refOf(source.asset) }), ...(speed && { speed }) })
    } else if (source) {
      const length = Math.min(frames, framesLeft({ source, inFrame }, cut.fps))
      const fade = Math.min(Math.floor(length / 3), Math.ceil(cut.fps * 0.04))
      sounds.push({
        id: randomUUID(),
        track,
        source,
        start: [clip!.id, start - clip!.start, 'picture'],
        frames: length,
        inFrame,
        volume: track === 'effects' ? 0.8 : 0.35,
        fadeIn: track === 'effects' ? 0 : fade,
        fadeOut: fade,
      })
    }
  }
  for (const mode of ['voice', 'translated'] as const) {
    const lines = mode === 'voice' ? voice : translated
    if (!lines.length) continue
    const result = localizeCut(next, episode, media, { type: 'localize', mode, fit: 'fit', lines }, randomUUID)
    for (const notice of result.notices) notices.add(notice)
    if (result.cut) next = result.cut
  }
  return sounds.length ? finishEdit(next, { ...next, sounds: [...next.sounds, ...sounds] }) : next
}

export function registerCutAudio(registry: ToolRegistry, parts: KernelParts, processes: ProcessSupervisor): void {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account), now: Date.now }
  const current = (args: Args, ctx: ToolContext) => {
    const by = cutOwner(ctx)
    if (ctx.client !== by.client || (ctx.client && !parts.views.of(ctx.client) && parts.views.active(ctx.account!)))
      throw new KernelError('forbidden', '请从当前账号的项目页准备声音')
    const active = activeCutFor(ctx, options)
    checkCutTarget(active, args)
    if (parts.current() !== ctx.session) throw new KernelError('conflict', '项目已切换，请重新读取剪辑')
    if (readFilm(active.document.nodes).unreadable.length) throw new KernelError('refused', '影片记录不完整，请先修复后再准备声音')
    return active
  }
  const restrictions = new WeakMap<ToolContext, Set<string>>()
  const reports = new WeakMap<
    ToolContext['handles'],
    { target: Pick<Args, keyof typeof cutTarget>; client: string | undefined; text: string }
  >()
  registry.register({
    name: 'prepare_cut_audio',
    does: ['canvas.paste', 'film.save'],
    title: '准备配音与音效',
    effect: 'edit',
    source: 'builtin',
    audience: ['builtin'],
    input,
    description:
      'Copy the read_cut target. Preview dialogue, subtitles, ambience and foley gaps by cue, in cut frames. Use sounds only for additional non-musical directions. apply:true prepares independent missing cards; no run, no audio or images sent. Use propose_plan for the returned generate and steps batches separately; generate with matching what, wait_for_run, read_cut, then repeat with action:place, apply:true to fit verified takes and fill missing subtitles. Never replace an occupied take. Repeat filters and sounds. Use performanceVoice cast for preset changes.',
    confirm(args, ctx) {
      if (!args.apply || args.offset !== undefined || args.action !== 'prepare') return
      const active = current(args, ctx)
      const { terms, speech, effects } = available(options.catalog(ctx.account ?? OWNER))
      const restricted = [...speech, ...effects].filter((m) => terms(m).restricted)
      if (!restricted.length) return
      const { jobs } = sheet(active, args)
      const ids = new Set(
        jobs.flatMap(({ item }) =>
          item.state !== 'missing'
            ? []
            : [
                item.track === 'dialogue'
                  ? (active.cut.cast?.find((r) => r.speaker === item.speaker)?.model ?? args.speechModel)
                  : args.effectsModel,
              ],
        ),
      )
      const limited = restricted.filter((m) => ids.has(m.id))
      if (!limited.length) return
      restrictions.set(ctx, new Set(limited.map((m) => JSON.stringify(terms(m)))))
      return {
        title: '确认本片仅用于非商业用途？',
        details: limited.map((m) => ({
          type: 'fact' as const,
          label: m.name,
          value: `${terms(m).licence} · 仅限非商用，本次仅准备声音卡，不提交生成`,
        })),
        accept: '仅限非商用',
        decline: '换模型',
      }
    },
    async run(args, ctx) {
      const active = current(args, ctx)
      if (args.offset !== undefined) {
        const report = reports.get(ctx.handles)
        if (!report || report.client !== ctx.client || args.apply) throw new KernelError('conflict', '请重新读取声音清单')
        checkCutTarget(active, report.target)
        return { text: reportPage(report, args.offset).text }
      }
      reports.delete(ctx.handles)
      const { cut, document } = active
      const { jobs, cues, episode, undirected } = sheet(active, args)
      const items = jobs.map((j) => j.item)
      const preparing = args.apply && args.action === 'prepare'
      const missing = jobs.filter(({ item }) => item.state === 'missing')
      if (args.apply && (missing.length > 50 || JSON.stringify({ items, undirected }).length > MAX_TEXT))
        throw new KernelError('invalid', '请用 shotId、tracks 或 cues 分批应用，每批至多 50 个声音落点')
      const account = ctx.account ?? OWNER
      const info = options.catalog(account)
      const { speech, effects, pick, terms } = available(info)
      const step = parts.contributions.get('editSteps', 'picreation.steps-video', 'soundtrack')
      const notices = new Set<string>()
      if (episode.story.script.trim() && !jobs.length && !args.shotId && !args.tracks)
        notices.add('剧本中未找到对应时间线的声音提示，请先核对分镜、角色：台词和音效落点。')
      const found = new Map<string, ReturnType<typeof terms>>()
      const cards = missing.length
        ? Object.values(document.nodes).flatMap((node) => {
            const card = readImage(node)
            return card && (card.recipe?.output === 'audio' || card.steps.some((s) => s.kind === 'picreation.steps-video:soundtrack'))
              ? [{ id: node.id, card }]
              : []
          })
        : []
      const open = new Set(ctx.session.openRequests(account).flatMap((r) => (r.node && !SETTLED.has(r.status) ? [r.node] : [])))
      const running = new Map(ctx.session.runs.states().map((s) => [s.node, s]))
      const imported = missing.length ? recordings(active) : undefined
      const resolve = resolveAsset(ctx.session)
      const create: Job[] = []
      const models = new Map<string, BackendModel>()
      const lines = missing.filter(({ item }) => item.track === 'dialogue')
      const cast = new Map(cut.cast?.map((r) => [r.speaker, r]))
      for (const { item } of lines) {
        const role = cast.get(item.speaker!)
        if ([role?.voice, role?.emotion, cues.find((cue) => cue.id === item.cue)?.emotion].some((s) => s && privateText.test(s)))
          throw new KernelError('invalid', '请移除配音设定中的路径、网址或凭据')
        const model = pick(speech, role?.model ?? args.speechModel)
        if (model) models.set(item.cue, model)
      }
      for (const [model, batch] of Map.groupBy(lines, (j) => models.get(j.item.cue))) {
        if (!model) continue
        const { candidates, result } = voiceCards(info, cut, cues, { model: model.id, lines: batch.map(({ item }) => ({ cue: item.cue })) })
        for (const notice of result.notices) notices.add(notice)
        candidates.forEach(({ params, line }, i) => {
          const job = batch[i]!
          job.card = params
          const { voice, speed, pauseMs, breath } = line
          Object.assign(job.item, { voice, speed, pauseMs, breath })
        })
      }
      await cutMedia(parts, processes, ctx, async ({ segment, sound }) => {
        const measured = new Map<string, Awaited<ReturnType<typeof sound>>>()
        const segments = new Map<string, Result>()
        for (const job of jobs) {
          const { item, clip } = job
          if (item.state === 'placed' && job.existing && !(await resolve(job.existing)))
            block(item, '在用录音文件缺失，请先重新关联，未覆盖原编辑')
          if (item.state !== 'missing') continue
          const { track, start, frames, text } = item
          const dialogue = track === 'dialogue'
          const model = dialogue ? models.get(item.cue) : pick(effects, args.effectsModel)
          const known = cards.find(({ card }) => {
            if (dialogue) return speechMatch(card, job, cast.get(item.speaker!), args.speechModel)
            const input = currentResult(card)
            return input?.kind === 'video' && card.steps.some((s) => s.id === stepId(job, cut.fps, input.asset))
          })
          const takes: FilmSource[] = []
          if (known) {
            const { card, id } = known
            item.picture = ctx.handles.of('p', id)
            ctx.handles.saw([id], active)
            const run = running.get(id)
            if (run && run.state !== 'failed') {
              if (run.state === 'queued' && run.paused) block(item, '已有暂停任务，请由原提交者恢复，勿重复提交')
              else item.state = 'running'
              continue
            }
            if (open.has(id) || ctx.session.lostJob(id, account)) {
              block(item, '已有待找回的请求，请先用 recover_run 查明结果，勿重复扣费')
              continue
            }
            const result = currentResult(card)
            const link = stepChain(card)[0]
            const used = dialogue ? card.recipe?.model : link?.step.settings['model']
            const original = (dialogue ? speech : effects).find((m) => m.id === used)
            if (original) {
              found.set(original.id, terms(original))
              item.model = original.id
            }
            if (dialogue) {
              if (result && ran(result) && result.kind === 'audio' && equal(result.made.recipe, card.recipe))
                takes.push(mediaOf(cardTitle(document, card), result, id))
              else if (
                result ||
                card.steps.length ||
                !equal(card.recipe, job.card?.recipe) ||
                Object.values(document.edges).some((e) => e.to.node === id)
              ) {
                block(item, '配音卡或模型已修改，请核对现有版本，不重复生成')
                continue
              }
            } else {
              if (
                link?.step.kind !== 'picreation.steps-video:soundtrack' ||
                !link.step.on ||
                link.step.settings['keep'] !== false ||
                link.step.settings['prompt'] !== text ||
                card.steps.length !== 1
              ) {
                block(item, '音效步骤已修改，请先核对输入和提示词')
                continue
              }
              // The input card already has a video before generation. Only a fresh, separate output has the requested score.
              if (link.fresh && link.used && link.used.asset !== result?.asset)
                takes.push(mediaOf(cardTitle(document, card), link.used, id))
              else if (link.used || used !== model?.id) {
                block(item, '音效步骤或模型已变化，请核对现有版本，不重复生成')
                continue
              }
            }
          }
          const generated = takes.length > 0
          takes.push(...imported!(item).map((m) => m.source))
          for (const take of takes) {
            if (!measured.has(take.asset)) measured.set(take.asset, await sound(take.asset))
            const file = measured.get(take.asset)
            if (!file) continue
            const source = { ...take, duration: file.duration }
            const inFrame = track === 'effects' && source.kind === 'audio' ? Math.floor(file.onset * cut.fps) : 0
            const left = framesLeft({ source, inFrame }, cut.fps)
            if (
              left < 1 ||
              (file.onset * cut.fps >= frames + inFrame && !dialogue) ||
              (track === 'ambience' && left < frames) ||
              (dialogue && file.duration * cut.fps > frames * 8)
            )
              continue
            job.source = source
            job.inFrame = inFrame
            item.ref = refOf(source.asset)
            item.state = 'ready'
            break
          }
          if (job.source) continue
          if (generated) {
            block(item, '录音缺失、静音或长度不适合，请核对原结果')
            continue
          }
          if (known && running.get(known.id)?.state === 'failed') {
            block(item, '上次运行失败，请检查候选卡和任务记录，核对费用后再决定是否重试')
            continue
          }
          if (!model) {
            const requested = dialogue ? speech : effects
            for (const choice of requested.slice(0, 4)) found.set(choice.id, terms(choice))
            block(
              item,
              dialogue
                ? '请启用角色指定或可运行的文字配音模型，检查音色和运行位置'
                : requested.some((m) => terms(m).restricted)
                  ? '受限模型须指定 effectsModel 并由本人确认仅限非商用'
                  : '请启用可运行的视频拟音模型并检查运行位置',
            )
            continue
          }
          const detail = terms(model)
          found.set(model.id, detail)
          item.model = model.id
          item.what = dialogue ? 'generate' : 'steps'
          if (detail.restricted && !restrictions.get(ctx)?.has(JSON.stringify(detail))) {
            block(item, '需确认仅限非商用，明确指定模型后再准备')
            continue
          }
          if (!dialogue) {
            if (!step?.enabled || step.data.retired) {
              block(item, '请启用「视频编辑」的音效步骤')
              continue
            }
            const source = clip!.source
            if (!source || source.kind === 'audio' || mediaKindOf(source.asset) !== source.kind || !(await resolve(source.asset))) {
              block(item, '请先为该镜头选定可读取的画面，再按画面拟音')
              continue
            }
            if (model.id === 'controlfoley' && frames / cut.fps < 0.64) {
              block(item, 'ControlFoley 至少需要 0.64 秒的画面')
              continue
            }
            const durations = model.limits?.durations
            if (durations?.length && !durations.includes(frames / cut.fps)) {
              block(item, '所选模型不支持这个画面时长，请调整落点或更换模型')
              continue
            }
            if (preparing && !known) {
              const from = start - clip!.start
              const key = JSON.stringify([clip!.id, from, frames])
              const media = segments.get(key) ?? (await segment(cut, clip!, source, { start: from, end: from + frames }, true))
              segments.set(key, media)
              const base = {
                id: stepId(job, cut.fps, media.asset),
                kind: kindOf(step),
                version: step.data.version,
                on: true,
                settings: step.data.defaults,
              }
              const edit = changedStep(base, step, { keep: false, model: model.id, prompt: text }, 1)
              job.card = {
                name: `${track === 'effects' ? '拟音' : '环境声'} · ${text} · ${start} 帧`,
                recipe: null,
                results: [media],
                current: 0,
                size: NODE_SIZE,
                steps: [edit],
                outputs: {},
              }
            }
          }
          if (known) item.state = 'prepared'
          else if (preparing) create.push(job)
        }
      })
      if (!equal(current(args, ctx).cut, cut)) throw new KernelError('conflict', '剪辑时码已变化，请重新读取')
      if (create.length) {
        const latest = options.catalog(account)
        const now = available(latest)
        const changed = create.some(({ item, card }) => {
          const m = now.pick(item.track === 'dialogue' ? now.speech : now.effects, item.model)
          const speech = card?.recipe?.speech
          return (
            !m ||
            !equal(now.terms(m), found.get(m.id)) ||
            (speech && latest.backends.find((b) => b.id === m.backend)?.plugin !== speech.plugin)
          )
        })
        if (changed || !equal(step, parts.contributions.get('editSteps', 'picreation.steps-video', 'soundtrack')))
          throw new KernelError('conflict', '声音模型、许可或运行位置已变化，请重新读取')
      }
      const batch = (what: 'generate' | 'steps') => [
        ...new Set(items.flatMap((i) => (i.what === what && i.state === 'prepared' && i.picture ? [i.picture] : []))),
      ]
      const report = (rev: number) =>
        JSON.stringify({
          rev,
          items,
          undirected,
          models: [...found.values()],
          notices: [...notices],
          generate: batch('generate'),
          steps: batch('steps'),
        })
      if (!args.apply) {
        const { documentId, rev, episodeId, cutId } = args
        const preview = { text: report(rev), client: ctx.client, target: { documentId, rev, episodeId, cutId } }
        const page = reportPage(preview)
        if (page.more) reports.set(ctx.handles, preview)
        return { text: page.text }
      }
      let rev = active.rev
      const next = args.action === 'place' ? place(cut, episode, jobs, notices) : cut
      if (report(rev).length + create.length * 48 + 32 > MAX_TEXT)
        throw new KernelError('invalid', '声音清单过长，请指定 shotId、tracks 或 cues 分批应用')
      if (create.length) {
        const ids = pasteSoundCards(
          ctx,
          create.map((j) => j.card!),
        )
        rev = ctx.session.bus.rev
        ids.forEach((id, i) => {
          Object.assign(create[i]!.item, { state: 'prepared', picture: ctx.handles.of('p', id) })
          ctx.cardProgress?.(`画布 · 准备声音（${i + 1}/${ids.length}）`, id, '独立配音与拟音卡，尚未提交生成')
        })
      } else if (next !== cut) {
        rev = await saveAgentCut(ctx, options, active, next, '补齐对白、字幕与现场声音', '只补有可听素材的空缺，不替换现有录音与字幕')
        const saved = playedCut(current({ ...args, rev }, ctx).cut)
        for (const { item, source } of jobs) {
          if (source && saved.sounds.some((s) => s.start === item.start && s.track === item.track && s.source.asset === source.asset))
            item.state = 'placed'
          if (item.subtitle === 'missing' && saved.captions.some((c) => !c.lane && c.start === item.start)) item.subtitle = 'present'
        }
      }
      return { text: report(rev) }
    },
  })
}
