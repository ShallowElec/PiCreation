/** Delivery concerns the playing cut, not a conversation, a storyboard count or the fact that an export was requested. */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { equal } from '@picreation/core'
import { sha256Of } from './download'
import { hasGain, preflightCut } from './film/render'
import type { Session } from './session'
import type { FilmAssessment, FilmGoal } from './shared/creation'
import { readFilm, type Episode, type FilmExport } from './shared/film'
import type { CaptionExport } from './shared/filmExport'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED, type Offering } from './shared/image'
import { mediaKindOf } from './shared/mediaId'
import { shotAt } from './shared/shotPlaces'
import { cardOfShot } from './shared/shots'
import { audible, captionLines, endOf, filmLength, playedCut, type Cut, type PlayedClip, type PlayedCut } from './shared/timeline'
import { exportCheck, inspectionIssue, reviewIssue } from './taskResult'

/** Bind a copy-only request to the stored edit, not to the media the storyboard currently resolves for it. */
export const cutStamp = (cut: Episode['cuts'][number]) => createHash('sha256').update(JSON.stringify(cut)).digest('hex')

/** Independent voices can repeat the same words without changing the text or the frame ranges. */
function mayGroupDifferently({ captions }: PlayedCut): boolean {
  const ends = new Set<string>()
  for (const line of captions) {
    if (line.lane || !line.frames || !line.text.trim()) continue
    if (ends.has(`${line.start} ${line.text}`)) return true
    ends.add(`${endOf(line)} ${line.text}`)
  }
  return false
}

/** Leave earlier proofs byte-for-byte intact when a cut uses none of the new playback controls. */
function withPlayback(base: unknown[], ...settings: unknown[]) {
  if (settings.some((value) => value !== undefined)) base.push(settings)
  return base
}

function picture(c: PlayedClip) {
  const effects = c.effects?.filter((effect) => !effect.disabled)
  const take = [c.shotId, c.source?.asset, c.source?.kind, c.inFrame, c.frames, c.speed]
  const framing = [c.fit, c.zoom, c.panX, c.panY, c.transition, c.transitionFrames, c.volume]
  return withPlayback(
    [take, framing],
    c.transform,
    c.keyframes,
    c.grade,
    effects?.length ? effects : undefined,
    c.blend,
    c.retime,
    c.master,
    c.spatial,
  )
}

/** Bind the renderer's inspection to the actual takes, trims, sound and words, not to their names or a project revision. */
function proof(episode: string, cut: PlayedCut, record: FilmExport | undefined, captioned: boolean): string {
  const clips = cut.clips.map(picture)
  const sounds = cut.sounds
    .filter((s) => audible(cut, s.track))
    .map((s) => {
      const mix = [s.track, s.source.asset, s.start, s.frames, s.inFrame, s.speed, s.volume, s.fadeIn, s.fadeOut]
      return withPlayback(mix, s.keyframes, s.retime, s.master, s.spatial)
    })
  const cue = (c: PlayedCut['captions'][number]) => [c.start, c.frames, c.text]
  const captions = cut.captions.map((c) => withPlayback(cue(c), c.lane, c.style, c.animation, c.timings, c.positions))
  const frames = record?.frames ?? filmLength(cut)
  const data: unknown[] = [
    [episode, cut.id, cut.fps, cut.width, cut.height, audible(cut, 'dialogue')],
    clips,
    sounds,
    [captions, cut.captionSize, cut.captionHeight, cut.muted.includes('captions'), captioned],
  ]
  if (record) {
    const { video, id, fps, audio, subtitles } = record
    data.push(
      [id, record.created, video.asset, video.width, video.height, video.duration, frames, fps, audio, subtitles],
      record.warnings?.map(({ code }) => code),
    )
  }
  if (cut.overlays?.length) data.push({ overlays: cut.overlays.map((c) => [c.start, c.lane, picture(c)]) })
  if (cut.captionStyle) data.push({ captionStyle: cut.captionStyle })
  for (const layer of cut.adjustments ?? []) {
    if (layer.disabled || layer.start >= frames) continue
    const effects = layer.effects.filter((effect) => !effect.disabled)
    if (effects.length) data.push({ start: layer.start, frames: layer.frames, effects })
  }
  if ((captioned || record?.subtitles) && captions.length > 1 && mayGroupDifferently(cut)) {
    // Keep existing proofs where the actual cue boundaries haven't changed, including overlapping lines.
    const ordered = (lines: PlayedCut['captions']) => lines.sort((a, b) => a.start - b.start).map(cue)
    const groups = ordered(captionLines(cut))
    if (!equal(groups, ordered(captionLines(cut, 'legacy')))) data.push(groups)
  }
  return `${captioned ? 'cc' : 'video'}:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`
}

/** A local review concerns the playing timeline, independent of its name and any particular export. */
export const reviewStamp = (episode: string, cut: PlayedCut) => proof(episode, cut, undefined, true)

// The run's activity keeps this over a restart. Manual exports need no agent activity to be usable in this session.
const rendered = new WeakMap<Session, Map<string, string>>()

export function rememberFilmExport(session: Session, episode: string, cut: Cut, choice: CaptionExport, record: FilmExport): string {
  let proofs = rendered.get(session)
  if (!proofs) rendered.set(session, (proofs = new Map()))
  const played = playedCut(cut)
  const captioned = (choice === 'burn' || choice === 'embedded') && captionLines(played).length > 0
  const stamp = proof(episode, played, record, captioned)
  proofs.set(record.id, stamp)
  return stamp
}

export const filmProof = (session: Session, id: string) => rendered.get(session)?.get(id) ?? session.activity?.get(id)?.filmProof

async function fileOf(session: Session, asset: string) {
  const path = session.project.peekAsset(asset)
  if (!path) return
  const file = await lstat(path).catch(() => undefined)
  if (file?.isFile() && file.size > 0) return { path, file }
}

/** The asset name identifies the stored bytes. Stream them once, again only if the file changes. */
const checked = new WeakMap<Session, Map<string, { stamp: string; valid: Promise<boolean> }>>()

export async function filmAvailable(session: Session, { video }: FilmExport): Promise<boolean> {
  return video.kind === 'video' && mediaKindOf(video.asset) === 'video' && assetAvailable(session, video.asset)
}

export async function assetAvailable(session: Session, asset: string): Promise<boolean> {
  const found = await fileOf(session, asset)
  if (!found) return false
  const { path, file } = found
  const stamp = `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}`
  let files = checked.get(session)
  if (!files) checked.set(session, (files = new Map()))
  const last = files.get(asset)
  if (last?.stamp === stamp) return last.valid
  const valid = sha256Of(path).then(
    (hash) => asset.startsWith(`${hash}.`),
    () => false,
  )
  files.set(asset, { stamp, valid })
  return valid
}

export function latestFilm(episode: Episode, cut: string, format?: FilmGoal['format']) {
  return episode.exports.find((record) => record.cutId === cut && (!format || record.video.asset.endsWith(`.${format}`)))
}

export const fullExport = ({ range }: FilmExport, frames: number) => !range || (range.start === 0 && range.end === frames)

const exportAgain = '按目标设置重新导出，等待文件保存后再核验'
const checkCut = '检查目标剧集和剪辑，再继续制作'
const absent = { shots: 0, ready: 0, captions: 0, seconds: 0, script: false, delivered: false, next: checkCut }

// Splitting a storyboard shot does not add a shot. A clip placed directly in the cut has no storyboard id.
const shotKey = (clip: PlayedClip) => (clip.shotId ? `shot:${clip.shotId}` : `clip:${clip.id}`)

// A layer over a shot is not another shot, but a cut can play entirely on its overlay lanes.
const shotClips = (cut: PlayedCut): PlayedClip[] => (cut.clips.length ? cut.clips : (cut.overlays ?? cut.clips))

/** The same objective gaps can be reported before encoding and after inspecting the result. */
export function filmPlan(goal: FilmGoal, cut: PlayedCut, frames: number) {
  const lines = captionLines(cut).filter((line) => endOf(line) <= frames)
  const shots = new Set(shotClips(cut).map(shotKey)).size
  const seconds = frames / cut.fps
  const facts = { shots, seconds, captions: lines.length }
  const unmet = (reason: string, next: string) => ({ ...facts, gap: { reason, next } })
  if (goal.shots !== undefined && goal.shots !== shots)
    return unmet(`需要 ${goal.shots} 个镜头，当前 ${shots} 个`, '按目标调整当前剪辑中的镜头')
  if (goal.seconds !== undefined && Math.round(goal.seconds * cut.fps) !== frames)
    return unmet(`需要 ${goal.seconds} 秒，当前 ${Number(seconds.toFixed(3))} 秒`, '调整剪辑时长并核对字幕时间')
  if (goal.orientation === 'landscape' && cut.width <= cut.height) return unmet('需要横屏成片', '调整剪辑分辨率为横屏')
  if (goal.orientation === 'portrait' && cut.height <= cut.width) return unmet('需要竖屏成片', '调整剪辑分辨率为竖屏')
  if ((goal.captions || goal.chineseCaptions) && !lines.length) return unmet('没有有效字幕', '在画面范围内添加非空字幕')
  if (goal.chineseCaptions && !lines.some((line) => /\p{Script=Han}/u.test(line.text)))
    return unmet('字幕中未找到中文', '给当前剪辑添加中文字幕')
  const music = audible(cut, 'music') && cut.sounds.some((s) => s.track === 'music' && hasGain(s))
  if (goal.music === false && music) return unmet('剪辑中仍有可听的配乐轨', '将配乐轨静音或移除配乐')
  if (goal.music && !music) return unmet('剪辑没有可听的配乐轨', '添加配乐并检查音量和静音设置')
  return { ...facts, gap: undefined }
}

export async function assessFilm(
  session: Session,
  goal: FilmGoal,
  offering: Offering = NOTHING_OFFERED,
  accepted?: ReadonlySet<string>,
): Promise<FilmAssessment> {
  if (goal.unresolvedCut) return { ...absent, reason: '无法唯一确定指定的剪辑版本' }
  if (goal.awaitingCopy && !goal.cut) return { ...absent, reason: '无法唯一确定要另存的原版剪辑' }
  const { document } = session.bus
  const { episodes } = readFilm(document.nodes).film
  const episode = episodes.find((e) => goal.episode === undefined || goal.episode === e.id)
  if (!episode) return { ...absent, reason: '找不到目标剧集' }
  const stored = episode.cuts.find((c) => goal.cut === undefined || goal.cut === c.id)
  if (!stored) return { ...absent, reason: '找不到目标剪辑' }
  const cut = followCut(document, episode, stored, offering)
  const played = playedCut(cut)
  const record = latestFilm(episode, cut.id, goal.format)
  const saved = record && filmProof(session, record.id)
  const captioned = saved?.startsWith('cc:') ?? false
  const wantsWords = goal.chineseCaptions || goal.captions
  const withWords = wantsWords ?? (record ? captioned || !!record.subtitles : !cut.muted.includes('captions'))
  const { errors, durationFrames } = await preflightCut(cut, async (asset) => (await fileOf(session, asset))?.path, {
    captions: withWords ? 'burn' : 'none',
  })
  const broken = new Set(errors.map((issue) => issue.item))
  const missing = new Set<string>()
  let generating = false
  for (const clip of shotClips(played)) {
    if (broken.has(clip.id)) missing.add(shotKey(clip))
    if (!clip.follows || !clip.shotId) continue
    const card = shotAt(document.nodes, clip.shotId)?.card ?? cardOfShot(document, clip.shotId)
    if (card && session.runs.has(card)) {
      generating = true
      missing.add(shotKey(clip))
    }
  }
  const { gap, shots, captions, seconds } = filmPlan(goal, played, durationFrames)
  const facts = { shots, ready: shots - missing.size, seconds, captions, script: !!episode.story.script.trim() }
  const needs = (reason: string, next: string, preflight?: FilmAssessment['preflight']): FilmAssessment => ({
    ...facts,
    delivered: false,
    reason,
    next,
    ...(preflight && { preflight }),
  })
  const source = goal.original
  if (source?.touched) {
    const original = episode.cuts.find((c) => c.id === source.cut)
    if (!original || cutStamp(original) !== source.stamp)
      return needs('要求只改副本，但本次任务也修改了原版', '请核对并还原原版的改动，再验收副本')
  }
  if (session.films.exporting(episode.id, cut.id)) return { ...needs('成片仍在排队或导出', '等待导出并核对保存的文件'), exporting: true }
  if (!shots) return needs('时间线没有画面', episode.story.shots.length ? '把分镜放入当前剪辑' : '添加分镜或放入已有画面', 'empty-picture')
  if (generating) return needs('镜头画面仍在生成', '等待生成结束，再检查剪辑采用的版本')
  if (errors.length) {
    const issue = errors[0]!
    if (missing.size) return needs(`${missing.size} 个镜头未就绪：${issue.message}`, '生成或替换缺失的画面，并检查截取范围', issue.code)
    if (played.overlays?.some((clip) => clip.id === issue.item))
      return needs(issue.message, '替换缺失的叠加画面，并检查截取范围', issue.code)
    return needs(issue.message, '调整声音或字幕，确保素材可用且不超出画面', issue.code)
  }
  if (gap) return needs(gap.reason, gap.next)
  if (goal.awaitingCopy)
    return { ...facts, delivered: false, next: goal.awaitingCopy.cut ? '核对副本并导出完整剪辑' : '将目标剪辑另存为指定副本' }
  if (!record) {
    const last = session.films.job
    if (last?.output?.episodeId === episode.id && last.output.cutId === cut.id && (!goal.format || last.output.format === goal.format))
      return needs(last.state === 'done' ? '找不到已导出的成片记录' : '上次导出未成功完成', exportAgain)
    if (goal.format && latestFilm(episode, cut.id)) return needs(`尚无 ${goal.format.toUpperCase()} 成片`, exportAgain)
    return { ...facts, delivered: false, next: '导出当前剪辑并等待文件保存' }
  }
  const job = session.films.get(record.id)
  const run = session.activity?.get(record.id)
  if ((job && job.state !== 'done') || (run && run.outcome !== 'done')) return needs('导出未成功完成', exportAgain)
  if (!saved) return needs('无法确认旧成片对应的剪辑版本', exportAgain)
  if (proof(episode.id, played, record, captioned) !== saved) return needs('成片与当前剪辑或镜头版本不一致', exportAgain)
  if (wantsWords && !captioned) return needs('成片中没有字幕', '选择烧录或内嵌字幕后重新导出')
  if (goal.captions === false && (captioned || record.subtitles)) return needs('导出包含不需要的字幕', '关闭导出字幕后重新导出')
  if (goal.silent === true && record.audio) return needs('成片仍有音轨', '静音原声和其他音轨后重新导出')
  if ((goal.silent === false || goal.music) && !record.audio) return needs('成片没有音轨', '检查原声或添加声音后重新导出')
  const { width, height, duration } = record.video
  if (width !== cut.width || height !== cut.height || record.fps !== cut.fps) return needs('成片尺寸或帧率不符', exportAgain)
  if (!fullExport(record, durationFrames)) return needs('只导出了部分剪辑', exportAgain)
  if (Math.abs(record.frames - durationFrames) > 1 || !duration || Math.abs(duration - seconds) > 1 / cut.fps + 0.001)
    return needs('成片时长与剪辑不一致', exportAgain)
  if (record.warnings?.some(({ code }) => code === 'incomplete-media')) return needs('导出检测到素材不完整', '替换损坏的素材后重新导出')
  if (!(await filmAvailable(session, record))) return needs('成片文件缺失、已更改或无法读取', exportAgain)
  if (document !== session.bus.document || session.films.exporting(episode.id, cut.id)) return needs('核验期间项目已更改', checkCut)
  const review = goal.music !== undefined && record.audio ? '仅核对了配乐轨，素材内的音乐和观感仍需预览确认' : '内容和观感仍需预览确认'
  const delivery: NonNullable<FilmAssessment['delivery']> = { episodeId: episode.id, exportId: record.id, asset: record.video.asset }
  const finding = goal.review
  if (finding?.episodeId === episode.id && finding.cutId === cut.id && finding.stamp === reviewStamp(episode.id, played)) {
    // Titles remain in the picture even when dialogue subtitles were omitted from the file.
    const omitted = !captioned && new Set(played.captions.filter((cue) => !cue.lane).map((cue) => cue.id))
    const points = new Map<string, NonNullable<typeof delivery.reviewPoints>[number]>()
    for (const issue of finding.findings) {
      if (!issue.points?.length) delivery.reviewBlocker ??= issue.reason
      for (const { frame, reason, caption, transition } of issue.points ?? []) {
        if (omitted && caption && omitted.has(caption)) continue
        if (frame >= record.frames) {
          delivery.reviewBlocker ??= issue.reason
          continue
        }
        const key = `${frame}:${reason}`
        // A fresh measurement of an old marker adds evidence; its wording alone cannot confer authority.
        if (transition) {
          const identity = JSON.stringify([finding.stamp, record.video.asset, frame, transition, reason])
          const intentKey = `cut:${createHash('sha256').update(identity).digest('hex')}`
          points.set(key, { frame, reason, intentKey })
        } else if (!points.has(key)) points.set(key, { frame, reason })
      }
    }
    // Keep the evidence chronological, independent of the owner's current answers.
    if (points.size) delivery.reviewPoints = [...points.values()].sort((a, b) => a.frame - b.frame)
  }
  if (accepted && (record.black.length || record.warnings?.length)) {
    const issue = inspectionIssue(exportCheck(episode.id, record), accepted)
    if (issue) {
      const status = needs(issue, '请核对成片提示，确认创作意图或修改后重新导出')
      return delivery.reviewPoints?.length || delivery.reviewBlocker ? { ...status, delivery } : status
    }
  }
  const issue = reviewIssue(delivery, accepted)
  if (issue) return { ...needs(issue, '查看成片并核对剪辑提示'), delivery }
  return { ...facts, delivered: true, delivery, next: `可交付成片；${review}` }
}
