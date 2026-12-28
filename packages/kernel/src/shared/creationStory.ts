import { equal } from '@picreation/core'
import type { CreateOf, Creation, CreationPoint, MediaEntry } from './filmCreation'
import { privateText, searchMedia } from './creationMedia'
import { changedLock, lockText } from './editCut'
import type { Episode } from './film'
import { rippleChapters } from './filmClocks'
import { wordsIn } from './shotLength'
import { says } from './shotWords'
import {
  clipAt,
  endOf,
  filmLength,
  framesLeft,
  pictureLength,
  playedCut,
  shortBy,
  sourceEnd,
  type Caption,
  type Cut,
  type Overlay,
  type PlayedClip,
  type PlayedCut,
} from './timeline'
import { arrangeRanges } from './transcriptEdit'

type Range = { start: number; end: number }
type Timed = { start: number; frames: number }
const intersects = (item: Timed, range: Range) => item.start < range.end && endOf(item) > range.start
const duration = ({ start, end }: Range) => end - start
const excerpt = (value: string) => (privateText.test(value) ? '' : value.trim().replace(/\s+/gu, ' ').slice(0, 36))

/** A line can run across cuts. Both sides need to know about it, including a shot already in progress at the in-point. */
function onPictures<T extends Timed>(clips: PlayedClip[], items: T[]) {
  const byClip = new Map<string, T[]>()
  for (const item of items) {
    for (let at = item.start; at < endOf(item);) {
      const clip = clipAt(clips, at)
      if (!clip) break
      const list = byClip.get(clip.id) ?? []
      list.push(item)
      byClip.set(clip.id, list)
      at = endOf(clip)
    }
  }
  return byClip
}

function speech(played: PlayedCut) {
  const lines = played.captions.filter((cue) => !cue.lane && cue.text.trim())
  const voiced = new Set(lines.map((cue) => cue.soundId))
  for (const sound of played.sounds) {
    if (sound.track === 'dialogue' && sound.transcript?.trim() && !voiced.has(sound.id))
      lines.push({ id: sound.id, start: sound.start, frames: sound.frames, text: sound.transcript })
  }
  return lines.sort((a, b) => a.start - b.start)
}

function plotOf(episode: Episode) {
  const shots = new Map(episode.story.shots.map((shot) => [shot.id, shot]))
  return (clip: PlayedClip) => {
    const shot = clip.shotId ? shots.get(clip.shotId) : undefined
    const words = shot ? wordsIn(shot.sound) : []
    const context = shot ? [shot.action, shot.scene, ...words, shot.people, shot.source] : []
    return { words, context: [...new Set([...context, clip.name].map((s) => s.trim()).filter((s) => says(s) && !privateText.test(s)))] }
  }
}

/** The spoiler boundary is on the original picture, not the end of a music bed or a fraction of the selection. */
export function trailerRange(cut: Cut, op: Pick<CreateOf<'trailer'>, 'range' | 'spoilerFrom'>): Range {
  const length = pictureLength(cut)
  const start = op.range?.start ?? 0
  const end = Math.min(length, op.range?.end ?? length, op.spoilerFrom ?? Math.floor(length * 0.8))
  if (end <= start) throw new Error('防剧透位置之前没有可用的画面，请调整选段或截止帧')
  return { start, end }
}

const reveal =
  /结局|剧终|终幕|真相大白|揭晓|凶手(?:就是|是)|谜底|大团圆|落幕|\b(?:spoiler|epilogue|ending|resolution|the end|killer is)\b/iu
const danger =
  /突[然发]|危机|失踪|袭击|爆炸|追[赶击逐]|逃|冲|破门|危险|救命|倒计时|快跑|[！!]|\b(?:attack|danger|escape|chase|suddenly|missing)\b/iu
const open = /[？?…]|悬念|未知|神秘|秘密|究竟|能否|门[后外]|未完|\b(?:mystery|secret|unknown|what if)\b/iu
const motive = /寻找|决定|发现|必须|为了|阻止|计划|线索|终于|\b(?:find|must|discover|plan|clue)\b/iu

interface Moment extends Range {
  clip: PlayedClip
  hook: number
  build: number
  ending: number
  text: string
  guards: Range[]
  focus?: Range
  minimum: number
}

type TrailerTask = Pick<CreateOf<'trailer'>, 'range' | 'spoilerFrom' | 'frames' | 'avoid'>

/** Assistants rank the same viable source windows, but build their own consent-scoped descriptions. */
export function trailerCandidates(cut: Cut, episode: Episode, task: TrailerTask): Pick<Moment, 'clip' | 'start' | 'end' | 'minimum'>[] {
  return moments(cut, episode, task, trailerRange(cut, task))
}

function moments(cut: Cut, episode: Episode, op: TrailerTask, range: Range) {
  const played = playedCut(cut)
  const plot = plotOf(episode)
  const lines = speech(played)
  // A linked cue guards the recording in place of its transcript. An independent subtitle guards only its visible text.
  let originals: Map<string, Caption> | undefined
  for (const cue of cut.captions) {
    if (cue.soundId && ((cue.lead ?? 0) < 0 || (cue.trail ?? 0) < 0)) (originals ??= new Map()).set(cue.id, cue)
  }
  if (originals) {
    for (const [i, line] of lines.entries()) {
      const original = originals.get(line.id)
      if (!original) continue
      const start = Math.max(0, line.start + Math.min(0, original.lead ?? 0))
      const end = endOf(line) - Math.min(0, original.trail ?? 0)
      lines[i] = { ...line, start, frames: end - start }
    }
  }
  const protectedLayers = played.overlays?.filter((layer) => layer.protected) ?? []
  const blocks = onPictures(
    played.clips,
    [...lines, ...protectedLayers].sort((a, b) => a.start - b.start),
  )
  const avoid = new Set(op.avoid)
  if (op.avoid && played.clips.filter((clip) => avoid.has(clip.id)).length !== avoid.size) throw new Error('待避开的镜头已不在主画面中')
  const choices: Moment[] = []
  for (const clip of played.clips) {
    if (avoid.has(clip.id) || !intersects(clip, range) || !clip.source || clip.source.kind === 'audio') continue
    let start = Math.max(range.start, clip.start)
    let end = Math.min(range.end, endOf(clip), clip.start + framesLeft(clip, played.fps))
    const guards: Range[] = []
    const cues: typeof lines = []
    for (const item of blocks.get(clip.id) ?? []) {
      const last = guards.at(-1)
      if (last && item.start < last.end) last.end = Math.max(last.end, endOf(item))
      else guards.push({ start: item.start, end: endOf(item) })
      if ('text' in item && item.start >= start && endOf(item) <= end) cues.push(item)
    }
    for (const block of guards) {
      if (block.start < start && block.end > start) start = block.end
      if (block.start < end && block.end > end) end = block.start
    }
    if (end <= start || (clip.protected && (start !== clip.start || end !== endOf(clip) || clip.transition !== 'cut'))) continue
    const context = plot(clip).context
    if (op.spoilerFrom === undefined && (context.some((s) => reveal.test(s)) || cues.some((c) => reveal.test(c.text)))) continue
    const anchor = cues.find((cue) => open.test(cue.text) || danger.test(cue.text)) ?? cues[0]
    const focus = guards.find((block) => block.start >= start && block.end <= end && (!anchor || intersects(anchor, block)))
    if (focus && duration(focus) > op.frames) continue
    if (anchor) context.unshift(anchor.text)
    const text = context.join(' ')
    const question = Number(open.test(text))
    const action = Number(danger.test(text))
    const goal = Number(motive.test(text))
    const minimum = clip.protected
      ? end - start
      : Math.max(focus ? duration(focus) : 1, Math.min(end - start, op.frames, Math.round(played.fps * 0.4)))
    if (minimum > op.frames) continue
    choices.push({
      clip,
      start,
      end,
      guards,
      focus,
      minimum,
      hook: 5 * action + 3 * question + goal,
      build: 4 * goal + 2 * action + Number(cues.length > 0),
      ending: 5 * question + action,
      text: excerpt(context.find((s) => danger.test(s) || open.test(s) || motive.test(s)) ?? context[0] ?? ''),
    })
  }
  return choices
}

function sequence(choices: Moment[], op: CreateOf<'trailer'>, fps: number) {
  if (op.picks) {
    const byId = new Map(choices.map((choice) => [choice.clip.id, choice]))
    const ordered = op.picks.map((id) => {
      const choice = byId.get(id)
      if (!choice) throw new Error('所选镜头不可用、需避开或无法完整保留对白，请检查选段、防剧透位置和时长')
      return choice
    })
    if (ordered.reduce((n, shot) => n + shot.minimum, 0) > op.frames)
      throw new Error('时长不足以容纳所选镜头和完整对白，请减少选镜或延长预告片')
    return ordered
  }
  if (!choices.length) throw new Error('没有合适的预告镜头，请补齐画面或调整选段、防剧透位置和时长')
  // Reserve the strongest unanswered question for the last beat. Keep the escalation in story order.
  const last = choices.reduce((best, shot) => (shot.ending >= best.ending ? shot : best))
  const other = choices.filter((shot) => shot !== last && shot.minimum + last.minimum <= op.frames)
  const first = (other.length ? other : choices).reduce((best, shot) => (shot.hook > best.hook ? shot : best))
  if (!other.length) return [first]
  const target = Math.max(op.frames >= fps * 2 ? 3 : 2, Math.round(op.frames / (fps * 1.6)))
  const middle: Moment[] = []
  let available = duration(first) + duration(last)
  let left = op.frames - first.minimum - last.minimum
  for (const shot of other.sort((a, b) => b.build - a.build)) {
    if (left < 1 || (middle.length + 2 >= target && available >= op.frames)) break
    if (shot === first || shot.minimum > left) continue
    middle.push(shot)
    left -= shot.minimum
    available += duration(shot)
  }
  return [first, ...middle.sort((a, b) => a.start - b.start), last]
}

function trailer(cut: Cut, episode: Episode, op: CreateOf<'trailer'>, newId: () => string): Creation {
  if (episode.cuts.some((version) => version.name === op.name)) throw new Error('剪辑名称已使用，请为预告片填写新名称')
  const range = trailerRange(cut, op)
  const shots = sequence(moments(cut, episode, op, range), op, cut.fps)
  const id = newId()
  if (!id || id.length > 256 || id === cut.id || episode.cuts.some((version) => version.id === id))
    throw new Error('剪辑版本 ID 无效或已存在')
  // Short hook, progressively quicker cuts, then space for the question. Reserve whole lines before dividing the budget.
  const weights = shots.map((_, i) => (!i ? 1.3 : i === shots.length - 1 ? 2 : 2.2 - i / (shots.length - 1)))
  let weight = weights.reduce((a, b) => a + b)
  let minimum = shots.reduce((n, shot) => n + shot.minimum, 0)
  let available = shots.reduce((n, shot) => n + duration(shot), 0)
  let left = Math.min(op.frames, available)
  const points: CreationPoint[] = []
  const ranges = shots.map((shot, i) => {
    minimum -= shot.minimum
    available -= duration(shot)
    const share = Math.round((left * weights[i]!) / weight)
    weight -= weights[i]!
    const frames = Math.min(duration(shot), left - minimum, Math.max(shot.minimum, left - available, share))
    let start = Math.max(
      shot.start,
      Math.min(shot.end - frames, (shot.focus?.start ?? shot.start) - Math.round((frames - shot.minimum) / 3)),
    )
    let end = start + frames
    for (const block of shot.guards) {
      if (block.start < start && block.end > start) start = block.end
      if (block.start < end && block.end > end) end = block.start
    }
    left -= end - start
    const role = !i ? '开场钩子' : i === shots.length - 1 ? '开放结尾' : '情节推进'
    points.push({ frame: start, end, item: shot.clip.id, label: `${role} · ${end - start} 帧${shot.text ? ` · ${shot.text}` : ''}` })
    return { start, end }
  })
  const { follows: _follows, ...extract } = arrangeRanges(cut, ranges, newId)
  const frames = ranges.reduce((n, span) => n + duration(span), 0)
  const notices = [
    `另存「${op.name}」：${shots.length} 个镜头，${frames} 帧（上限 ${op.frames} 帧），原剪辑不变。`,
    `${op.picks ? '按指定顺序选镜' : '按剧情线索选镜'}，不取第 ${range.end} 帧及之后的画面${op.spoilerFrom === undefined ? '，并避开明确的结局线索' : ''}。`,
  ]
  if (frames < op.frames) notices.push('可用片段或完整对白不足以填满目标时长，未重复或拉伸画面。')
  return { cut: { ...extract, id, name: op.name }, points, notices }
}

/** Never move a suggested insert into another shot just because the intended moment is covered. */
function freeWindow(range: Range, overlays: Overlay[]) {
  let start = range.start
  let best = { start, end: start }
  for (const layer of overlays) {
    if (layer.start >= range.end) break
    if (layer.start - start > duration(best)) best = { start, end: layer.start }
    start = Math.max(start, endOf(layer))
  }
  return range.end - start > duration(best) ? { start, end: range.end } : best
}

function broll(cut: Cut, episode: Episode, media: readonly MediaEntry[], op: CreateOf<'broll'>, newId: () => string): Creation {
  if (cut.locked.includes('picture')) throw new Error(lockText('picture'))
  const played = playedCut(cut)
  const range = op.range ?? { start: 0, end: filmLength(played) }
  const byRef = new Map(media.map((entry) => [entry.ref, entry.source]))
  const existing = (played.overlays ?? []).sort((a, b) => a.start - b.start)
  const protectedShots = played.clips.filter((clip) => clip.protected)
  const added: Overlay[] = []
  const points: CreationPoint[] = []
  const notices: string[] = []
  const add = (ref: string, start: number, frames: number, inFrame: number, reason: string) => {
    const source = byRef.get(ref)
    const end = start + frames
    if (!source || source.kind === 'audio') throw new Error('请从本项目选择图片或视频作为补画面')
    if (source.kind === 'image' && inFrame) throw new Error('静态图片没有源入点')
    if (frames > framesLeft({ source, inFrame }, cut.fps)) throw new Error('补画面超出素材可用时长，请调整源入点或长度')
    if (start < range.start || end > range.end) throw new Error('补画面超出所选时间范围')
    const overlaps = (item: Timed) => intersects(item, { start, end })
    if (protectedShots.some(overlaps)) throw new Error('补画面不能遮挡受保护的镜头')
    if (existing.some(overlaps) || added.some(overlaps)) throw new Error('补画面与已有或待添加的叠加画面重叠')
    const id = newId()
    added.push({
      id,
      source,
      name: source.name,
      start,
      frames,
      inFrame,
      lane: 1,
      speed: 1,
      fit: 'cover',
      volume: 0,
      transition: 'cut',
      transitionFrames: 0,
    })
    const item = clipAt(played.clips, start)?.id
    points.push({ frame: start, end, item, label: `${excerpt(source.name) || '补画面'} · ${reason}` })
    if (source.kind === 'video' && source.duration === undefined) notices.push(`第 ${start} 帧的素材时长未知，请预览核对出点。`)
  }
  if (op.placements) {
    for (const { ref, start, frames, inFrame = 0 } of op.placements) add(ref, start, frames, inFrame, `指定素材，从源第 ${inFrame} 帧起`)
  } else {
    const plot = plotOf(episode)
    const used = new Set<string>()
    const candidates = media.filter(({ source }) => source.kind !== 'audio')
    const matches = op.query ? searchMedia(candidates, op.query) : undefined
    const minimum = Math.max(1, Math.round(cut.fps / 2))
    const limit = op.limit ?? 5
    const lines = speech(played).filter((cue) => intersects(cue, range))
    const byClip = onPictures(played.clips, lines)
    const tail = pictureLength(cut)
    const windows: (Range & { clip?: PlayedClip; cues: typeof lines })[] = played.clips
      .filter((clip) => intersects(clip, range))
      .map((clip) => ({ clip, start: clip.start, end: endOf(clip), cues: byClip.get(clip.id) ?? [] }))
    if (range.end > tail) windows.push({ start: tail, end: range.end, cues: lines.filter((cue) => endOf(cue) > tail) })
    for (const { clip, start, end, cues } of windows) {
      if (added.length >= limit) break
      const context = clip && !op.query ? plot(clip).context : []
      for (let i = 0; i < Math.max(1, cues.length) && added.length < limit; i++) {
        const cue = cues[i]
        const frame = Math.max(start, range.start, cue?.start ?? 0)
        const stop = Math.min(end, range.end, cues[i + 1]?.start ?? end, cue ? Math.max(endOf(cue), frame + minimum) : end)
        if (stop <= frame) continue
        const gap = (label: string) => points.push({ frame, end: stop, item: clip?.id, label: `未补画面 · ${label}` })
        const window = freeWindow({ start: frame, end: stop }, existing)
        if (clip?.protected || duration(window) < minimum) {
          gap(clip?.protected ? '镜头已保护' : '没有足够的空闲画面')
          continue
        }
        const query = op.query ?? [cue?.text, ...context].filter(Boolean).join(' ')
        const match =
          query &&
          (matches ?? searchMedia(candidates, query, { focused: true })).find(({ ref }) => {
            const source = byRef.get(ref)!
            return source.asset !== clip?.source?.asset && !used.has(ref) && framesLeft({ source, inFrame: 0 }, cut.fps) >= minimum
          })
        if (!match) {
          gap(query ? `未找到匹配「${excerpt(query) || '当前情节'}」的其他可用素材` : '没有情节或对白线索，请填写关键词')
          continue
        }
        const source = byRef.get(match.ref)!
        const length = framesLeft({ source, inFrame: 0 }, cut.fps)
        const frames = Math.min(2 * cut.fps, length, duration(window))
        const center = cue ? cue.start + cue.frames / 2 : (window.start + window.end) / 2
        const at = Math.max(window.start, Math.min(window.end - frames, Math.round(center - frames / 2)))
        const sample = Math.round((match.second ?? 0) * cut.fps - frames / 2)
        const inFrame = source.kind === 'image' ? 0 : Math.max(0, Math.min(length - frames, sample))
        add(
          match.ref,
          at,
          frames,
          inFrame,
          `${op.query ? '关键词' : cue ? '对白' : '分镜'}「${excerpt(query) || '当前情节'}」 · ${excerpt(match.reason) || '本地素材匹配'}`,
        )
        used.add(match.ref)
      }
    }
  }
  notices.unshift(
    `补入 ${added.length} 段静音画面，保留原声和字幕。${points.length > added.length ? `另有 ${points.length - added.length} 处未补齐。` : ''}`,
  )
  return {
    points,
    notices,
    ...(added.length && { cut: { ...cut, overlays: [...(cut.overlays ?? []), ...added].sort((a, b) => a.lane - b.lane) } }),
  }
}

/** Keep the source clocks of every retained sound, overlay and caption, including material beyond the main picture. */
function tighten(cut: Cut, length: number, removed: Range[], newId: () => string) {
  const kept: Range[] = []
  let start = 0
  for (const gap of removed) {
    if (start < gap.start) kept.push({ start, end: gap.start })
    start = gap.end
  }
  if (start < length) kept.push({ start, end: length })
  return arrangeRanges(cut, kept, newId)
}

function pacing(cut: Cut, episode: Episode, op: CreateOf<'pacing'>, newId: () => string): Creation {
  if (op.optimize && cut.locked.includes('picture')) throw new Error(lockText('picture'))
  const played = playedCut(cut)
  const length = filmLength(played)
  const range = op.range ?? { start: 0, end: length }
  const selected = op.ids && new Set(op.ids)
  const plot = plotOf(episode)
  const { clips, fps, captions, sounds, overlays = [] } = played
  const voices = sounds.filter((s) => s.track === 'dialogue' || s.transcript || s.group)
  const covered = onPictures(clips, [...voices, ...overlays, ...captions])
  const adjusted = (clip: PlayedClip) =>
    played.adjustments?.some(
      (layer) => !layer.disabled && layer.start < endOf(clip) && endOf(layer) > clip.start && layer.effects.some((e) => !e.disabled),
    )
  const timed = speech(played)
  const lines = onPictures(clips, timed)
  const after = new Map(timed.map((cue, i) => [cue.id, timed[i + 1]?.start ?? length]))
  const captionIds = new Set(captions.map((cue) => cue.id))
  const durations = clips.map((clip) => clip.frames).sort((a, b) => a - b)
  const typical = durations[Math.floor(durations.length / 2)] ?? 0
  const seen = new Map<string, PlayedClip>()
  const previousLine = new Map<string, Timed>()
  const points: CreationPoint[] = []
  const removed: Range[] = []
  const longer = new Map<string, number>()
  const hold = new Map<string, number>()
  let barrier = 0
  let lastTimed = 0
  for (const item of [...clips, ...overlays]) if (item.protected) barrier = Math.max(barrier, endOf(item))
  for (const item of [...sounds, ...captions, ...overlays]) {
    lastTimed = Math.max(lastTimed, endOf(item))
    if ('text' in item ? cut.locked.includes('captions') : 'track' in item && cut.locked.includes(item.track))
      barrier = Math.max(barrier, endOf(item))
  }
  let count = 0
  for (const [index, clip] of clips.entries()) {
    const { source, start, frames, id } = clip
    const end = endOf(clip)
    const key = source?.asset ?? clip.shotId
    const previous = key && seen.get(key)
    if (key) seen.set(key, clip)
    if (!intersects(clip, range) || (selected && !selected.has(id))) continue
    count++
    const note = (label: string, item: Timed = clip) =>
      points.push({ item: id, frame: Math.max(range.start, item.start), end: Math.min(range.end, endOf(item)), label })
    const repeated =
      previous &&
      (source?.kind !== 'video' ||
        Math.min(sourceEnd(previous), sourceEnd(clip)) - Math.max(previous.inFrame, clip.inFrame) >= frames * clip.speed * 0.8)
    const duplicate =
      previous &&
      repeated &&
      previous.inFrame === clip.inFrame &&
      previous.frames >= frames &&
      previous.speed === clip.speed &&
      previous.fit === clip.fit &&
      previous.zoom === clip.zoom &&
      previous.panX === clip.panX &&
      previous.panY === clip.panY &&
      previous.blend === clip.blend &&
      equal(previous.retime, clip.retime) &&
      equal(previous.effects, clip.effects) &&
      equal(previous.grade, clip.grade) &&
      equal(previous.transform, clip.transform) &&
      !previous.keyframes?.length &&
      !adjusted(previous) &&
      !adjusted(clip)
    const frozen = source ? shortBy(clip, fps) : 0
    const slow = frames >= Math.min(8 * fps, Math.max(4 * fps, typical * 2)) || frozen >= fps
    const rapid =
      frames < fps * 0.4 || (frames < fps * 0.75 && [clips[index - 1], clips[index + 1]].some((c) => c && c.frames < fps * 0.75))
    const cues = lines.get(id) ?? []
    const untouched =
      !clip.protected &&
      !clip.group &&
      !clip.keyframes?.length &&
      !clip.master?.duck?.length &&
      clip.transition === 'cut' &&
      !clips[index + 1]?.transitionFrames
    const editable = op.optimize && untouched && start >= barrier && end <= range.end && !!source && source.kind !== 'audio'
    const scripted = plot(clip).words.length > 0
    let keep = start
    for (const item of covered.get(id) ?? []) keep = Math.max(keep, endOf(item))
    for (const cue of cues) {
      if (cue.start < start || !intersects(cue, range)) continue
      const text = cue.text.replace(/[\s\p{P}]/gu, '')
      const before = previousLine.get(text)
      if (text.length >= 4 && before && endOf(before) < cue.start) note(`对白重复 · 与第 ${before.start} 帧相同，已保留原话`, cue)
      previousLine.set(text, cue)
      const units = text.length - ((text.match(/\p{Script=Latin}/gu)?.length ?? 0) * 2) / 3
      if (units * fps <= cue.frames * 8) continue
      const spare = Math.min(after.get(cue.id)!, end, range.end) - endOf(cue)
      const extra = Math.min(spare, Math.ceil((units * fps) / 6) - cue.frames)
      const extend =
        op.optimize &&
        cue.start >= range.start &&
        extra > 0 &&
        captionIds.has(cue.id) &&
        !cut.locked.includes('captions') &&
        !cue.group &&
        !clip.protected
      if (extend) {
        hold.set(cue.id, extra)
        keep = Math.max(keep, endOf(cue) + extra)
      }
      note(`信息过载 · ${cue.frames} 帧内 ${text.length} 字${extend ? `，字幕多留 ${extra} 帧` : '，建议拆句或留出阅读时间'}`, cue)
    }
    const canTrim = editable && (!scripted || cues.length > 0)
    const floor = keep === start ? start : keep + Math.ceil(fps / 4)
    const target =
      duplicate && !scripted && keep === start ? start : start + Math.max(1, Math.min(frames - frozen, Math.ceil(frames * 0.7)))
    const from = Math.max(floor, target, range.start)
    const trim = canTrim && (slow || duplicate) && from < end ? end - from : 0
    if (trim) removed.push({ start: from, end })
    const change = trim ? `，剪去尾部 ${trim} 帧` : '，建议核对保留意图'
    if (repeated && previous) note(`画面重复 · 与第 ${previous.start} 帧的镜头使用相同素材区间${change}`)
    if (slow) note(`拖沓风险 · 持续 ${frames} 帧${frozen ? `，其中定格 ${frozen} 帧` : `，全片中位 ${typical} 帧`}${change}`)
    if (rapid) {
      const room = source?.kind === 'video' && source.duration === undefined ? 0 : framesLeft(clip, fps) - frames
      const extra = editable && !trim && !scripted && start >= Math.max(lastTimed, range.start) ? Math.min(room, fps - frames) : 0
      if (extra > 0) longer.set(id, frames + extra)
      note(`信息过载 · 镜头仅 ${frames} 帧${extra > 0 ? `，延长 ${extra} 帧` : '，建议减慢切换'}`)
    }
  }
  if (!count || (selected && selected.size !== count)) throw new Error('请选择范围内播放的主画面镜头')
  const notices = [`分析 ${count} 个镜头，发现 ${points.length} 处节奏风险。依据镜头时长、源区间和已标注对白，未分析画面或声音内容。`]
  if (!op.optimize) return { notices, points }
  if (!removed.length && !longer.size && !hold.size) return { notices: [...notices, '没有可安全调整的片段，未改动剪辑。'], points }
  let next = removed.length ? tighten(cut, length, removed, newId) : cut
  if (longer.size) {
    const extended = next.clips.slice()
    let at = 0
    for (const [i, clip] of extended.entries()) {
      if (clip.excluded) continue
      const frames = longer.get(clip.id)
      if (frames) {
        next = rippleChapters(next, at + clip.frames, 0, frames - clip.frames)
        extended[i] = { ...clip, frames }
      }
      at += frames ?? clip.frames
    }
    next = { ...next, clips: extended }
  }
  if (hold.size)
    next = {
      ...next,
      captions: next.captions.map((cue) => (hold.has(cue.id) ? { ...cue, trail: (cue.trail ?? 0) + hold.get(cue.id)! } : cue)),
    }
  const locked = changedLock(cut, next)
  if (locked) throw new Error(lockText(locked))
  notices.push(`收紧 ${removed.length} 处，延长 ${longer.size} 个短镜头和 ${hold.size} 条字幕，保留已标注的对白。`)
  if (removed.length && clips.some((clip) => clip.source?.kind === 'video' && clip.volume > 0))
    notices.push('未转写的视频可能包含对白，应用前请试听剪点两侧的原声。')
  return { cut: next, notices, points }
}

export function storyCut(
  cut: Cut,
  episode: Episode,
  media: readonly MediaEntry[],
  op: CreateOf<'trailer' | 'broll' | 'pacing'>,
  newId: () => string,
): Creation {
  switch (op.type) {
    case 'trailer':
      return trailer(cut, episode, op, newId)
    case 'broll':
      return broll(cut, episode, media, op, newId)
    case 'pacing':
      return pacing(cut, episode, op, newId)
  }
}
