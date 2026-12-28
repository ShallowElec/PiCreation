import type { CreateOf, Creation } from './filmCreation'
import { privateText } from './creationMedia'
import { changedLock, localKeys, lockText, splitPicture } from './editCut'
import { sliceEffects } from './effects'
import { arrangeChapters, sliceCaption } from './filmClocks'
import { protectedChange } from './finish'
import { selectionOf } from './montage'
import { sliceRetime } from './retime'
import {
  clipAt,
  detached,
  endOf,
  filmLength,
  playedCut,
  settled,
  silentClip,
  tied,
  type Caption,
  type Cut,
  type FilmClip,
  type PlayedCut,
  type SoundClip,
} from './timeline'

interface Range {
  start: number
  end: number
}
interface Timed {
  start: number
  frames: number
}
interface Anchor extends Timed {
  id: string
  sameOrigin: boolean
}
interface Span extends Timed {
  index: number
  at: number
  parents: Map<string, Anchor>
}
interface Part extends Timed {
  span: Span
  skip: number
}
const earlier = (a: { start: number }, b: { start: number }) => a.start - b.start
const label = (cue: { start: number; text: string }) =>
  privateText.test(cue.text) ? `第 ${cue.start} 帧` : `「${cue.text.trim().replace(/\s+/gu, ' ').slice(0, 48)}」`

/** Assign destinations in edit order; look up intersections in source order. Contiguous source needs no seam. */
function plan(ranges: Range[], length: number): Span[] {
  const spans: Span[] = []
  let at = 0
  for (const { start, end } of ranges) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > length)
      throw new Error('剪辑范围必须在时间线内，且至少保留一帧')
    const last = spans.at(-1)
    if (last && endOf(last) === start) last.frames += end - start
    else spans.push({ start, frames: end - start, at, index: 0, parents: new Map() })
    at += end - start
  }
  spans.sort(earlier)
  for (const [i, span] of spans.entries()) {
    if (i && endOf(spans[i - 1]!) > span.start) throw new Error('剪辑范围重叠，不能重复使用同一段时间')
    span.index = i
  }
  return spans
}

function partsOf(spans: Span[], item: Timed): Part[] {
  const parts: Part[] = []
  const end = endOf(item)
  for (let i = clipAt(spans, item.start)?.index ?? spans.length; i < spans.length; i++) {
    const span = spans[i]!
    if (span.start >= end) break
    const from = Math.max(item.start, span.start)
    parts.push({ span, skip: from - item.start, start: span.at + from - span.start, frames: Math.min(endOf(span), end) - from })
  }
  return parts
}

/** Split from the original each time, not from an already rounded source point. Audio and words are sliced separately. */
function picture(cut: Cut, item: FilmClip, part: Part, id: string): FilmClip {
  const { skip, frames, span, start } = part
  let clip = skip ? splitPicture({ ...cut, clips: [item], sounds: [], captions: [] }, 0, skip, id).clips[1]! : item
  if (clip.frames !== frames) {
    clip = clip.retime?.reverse
      ? splitPicture({ ...cut, clips: [clip], sounds: [], captions: [] }, 0, frames, id).clips[0]!
      : { ...clip, ...localKeys(clip, 0, frames), ...sliceRetime(clip, 0, frames), frames }
  }
  // A dissolve across a new join would play unrequested handles from a different shot.
  if (clip.transition !== 'cut' && start === span.at && (span.start || start) && !('lane' in item))
    clip = { ...clip, transition: 'cut', transitionFrames: 0 }
  return clip
}

function arrange(cut: Cut, played: PlayedCut, ranges: Range[], newId: () => string): Cut {
  const length = filmLength(played)
  const spans = plan(ranges, length)
  if (spans.length === 1 && spans[0]!.frames === length) return cut
  const used = new Set(
    [...cut.clips, ...(cut.overlays ?? []), ...cut.sounds, ...cut.captions, ...(cut.adjustments ?? []), ...(cut.chapters ?? [])].map(
      (item) => item.id,
    ),
  )
  const fresh = () => {
    const id = newId()
    if (!id || id.length > 256 || used.has(id)) throw new Error('片段 ID 无效或已存在')
    used.add(id)
    return id
  }

  const pictures: { start: number; clip: FilmClip }[] = []
  const omitted: FilmClip[] = []
  const own = detached(cut)
  const silent = new Set<string>()
  let start = 0
  for (const clip of cut.clips) {
    if (clip.excluded) {
      omitted.push(clip)
      continue
    }
    for (const [i, part] of partsOf(spans, { start, frames: clip.frames }).entries()) {
      const id = i ? fresh() : clip.id
      // Excluded pictures occupy no frames. Keep them and their dormant links beside the next surviving picture.
      for (const hidden of omitted) pictures.push({ start: part.start, clip: hidden })
      omitted.length = 0
      pictures.push({ start: part.start, clip: picture(cut, clip, part, id) })
      part.span.parents.set(clip.id, { id, start: part.start, frames: part.frames, sameOrigin: !part.skip && part.start === start })
      if (own.has(clip.id)) silent.add(id)
    }
    start += clip.frames
  }
  let end = 0
  pictures.sort(earlier)
  for (const { start, clip } of pictures) {
    if (start !== end) throw new Error('主画面不能留空档，请勿将片尾黑场移到画面之间')
    if (!clip.excluded) end += clip.frames
  }
  const overlays = cut.overlays?.flatMap((layer) => {
    if (layer.excluded) return layer
    return partsOf(spans, layer).map((part, i) => ({
      ...picture(cut, layer, part, i ? fresh() : layer.id),
      source: layer.source,
      lane: layer.lane,
      start: part.start,
    }))
  })

  const adjustments = cut.adjustments?.flatMap((layer) =>
    partsOf(spans, layer).map(({ start, skip, frames }, i) => ({
      ...layer,
      id: i ? fresh() : layer.id,
      start,
      frames,
      effects: sliceEffects(layer.effects, skip, frames),
    })),
  )
  const hidden = new Set<string>()
  const active = new Map(played.sounds.map((s) => [s.id, s]))
  const words = Map.groupBy(played.captions.filter((c) => !c.lane && c.soundId).sort(earlier), (c) => c.soundId!)
  const transcribed = new Map<string, { start: number; text: string }[]>()
  const sounds = cut.sounds.flatMap((item): SoundClip | SoundClip[] => {
    const sound = active.get(item.id)
    if (!sound) {
      hidden.add(item.id)
      return item
    }
    const { source, inFrame: _, speed, retime: _retime, transcript, ...base } = sound
    const link = tied(item.start)
    const parts = partsOf(spans, sound)
    // Only timed words can be divided reliably. Keep an unrelated handwritten transcript once, not on every slice.
    const rewrite =
      transcript &&
      parts[0]?.frames !== sound.frames &&
      words
        .get(item.id)
        ?.map((c) => c.text)
        .join('')
        .replace(/\s/gu, '') === transcript.replace(/\s/gu, '')
    return parts.map((part, i) => {
      const { skip, start, frames, span } = part
      const id = i ? fresh() : item.id
      const parent = typeof item.start === 'number' ? undefined : span.parents.get(item.start[0])
      // Playback clips a J-cut at frame zero. Rebuilding an intact recording from that window would discard its lead.
      const sameOrigin = frames === sound.frames && (typeof item.start === 'number' ? start === sound.start : !!parent?.sameOrigin)
      span.parents.set(item.id, { id, start, frames, sameOrigin })
      if (sameOrigin) return item
      const last = skip + frames === sound.frames
      const next: SoundClip = {
        ...base,
        ...localKeys(sound, skip, frames),
        id,
        start,
        frames,
        fadeIn: skip ? 0 : sound.fadeIn,
        fadeOut: last ? sound.fadeOut : 0,
      }
      if (rewrite) transcribed.set(id, [])
      else if (!i && transcript !== undefined) next.transcript = transcript
      if (link && parent) {
        const n = start - parent.start
        const apart = n >= parent.frames || n + frames <= 0
        const after = n >= parent.frames ? n - parent.frames : n
        const keeps = apart ? 'apart' : n <= 0 ? 'cut' : link[2]
        next.start = link[3] ? [parent.id, after, keeps, 'own'] : [parent.id, after, keeps]
        if (!apart && (last ? item.cutEnd : endOf(part) === endOf(parent))) next.cutEnd = true
      }
      // A J/L-cut may retain audio beyond its picture. Materialise that source rather than losing it or reviving camera audio.
      if (!link?.[3] || !parent) {
        next.source = source
        next.speed = speed
        Object.assign(next, sliceRetime(sound, skip, frames))
      }
      return next
    })
  })
  for (const id of detached({ sounds })) silent.delete(id)
  const clips = pictures.map(({ clip }) => (silent.has(clip.id) ? silentClip(clip) : clip)).concat(omitted)
  const shown = new Map(played.captions.map((c) => [c.id, c]))
  const captions = cut.captions.flatMap((item): Caption | Caption[] => {
    const cue = shown.get(item.id)
    if (!cue) {
      hidden.add(item.id)
      return item
    }
    const parts = partsOf(spans, cue).sort(earlier)
    if (!parts.length) return []
    // A discontinuous edit can jump across motion or reverse the order of timed words. Each piece needs its own local clock.
    const groups = parts.length > 1 && (cue.positions?.length || cue.timings?.length) ? parts.map((part) => [part]) : [parts]
    return groups.map((group, i): Caption => {
      const first = group[0]!
      let frames = 0
      let longest = -1
      let owner: Anchor | undefined
      for (const part of group) {
        if (part.start !== first.start + frames)
          throw new Error(`剪辑会把${cue.lane ? '标题' : '字幕'}${label(cue)}拆到多处，请先调整重叠的时间`)
        frames += part.frames
        const sound = cue.soundId && part.span.parents.get(cue.soundId)
        if (!sound) continue
        const overlap = Math.max(0, Math.min(endOf(part), endOf(sound)) - Math.max(part.start, sound.start))
        if (overlap > longest) {
          owner = sound
          longest = overlap
        }
      }
      if (cue.soundId && !owner) throw new Error(`字幕${label(cue)}与关联声音分处不同区间，请先调整时间`)
      const partial = frames !== cue.frames || parts.length > 1
      if (!partial && owner?.sameOrigin && typeof item.start !== 'number' && item.start[0] === owner.id) return item
      const next: Caption = {
        ...cue,
        ...(partial && sliceCaption(cue, first.skip, frames)),
        id: i ? fresh() : cue.id,
        start: first.start,
        frames,
        ...(partial && !cue.lane && { review: true }),
      }
      if (owner) {
        next.soundId = owner.id
        if (!cue.lane) {
          const text = partial && next.timings ? cue.text.slice(next.timings[0]?.from ?? 0, next.timings.at(-1)?.to ?? 0) : cue.text
          if (text) transcribed.get(owner.id)?.push({ start: first.start, text })
        }
        if (!partial && (item.lead || item.trail) && item.frames + (item.lead ?? 0) + (item.trail ?? 0) === frames) {
          return { ...item, soundId: owner.id, start: [owner.id, first.start + (item.lead ?? 0) - owner.start] }
        }
      }
      return next
    })
  })
  for (const sound of sounds) {
    const lines = transcribed.get(sound.id)
    if (lines?.length)
      sound.transcript = lines
        .sort(earlier)
        .map((c) => c.text)
        .join('\n')
  }

  if (hidden.size) {
    const anchors = new Set([...clips, ...sounds].map((item) => item.id))
    const orphan = (item: SoundClip | Caption) => typeof item.start !== 'number' && !anchors.has(item.start[0])
    if (sounds.some(orphan) || captions.some((c) => orphan(c) || (c.soundId && !anchors.has(c.soundId))))
      throw new Error('剪辑会使隐藏的声音或字幕失去关联，请先恢复或解除关联')
  }
  // Positions above already include the group displacement. finishEdit would move grouped layers a second time.
  const chapters = cut.chapters && arrangeChapters(cut.chapters, (chapter) => partsOf(spans, chapter), fresh)
  const next = settled({
    ...cut,
    clips,
    ...(overlays && { overlays }),
    ...(adjustments && { adjustments }),
    sounds,
    captions,
    ...(chapters && { chapters }),
  })
  if (hidden.size) {
    const visible = playedCut(next)
    if (visible.sounds.some((s) => hidden.has(s.id)) || visible.captions.some((c) => hidden.has(c.id)))
      throw new Error('剪辑会让隐藏的声音或字幕重新出现，请先检查关联片段')
  }
  return next
}

/** Build a separate edit from disjoint source ranges. Live callers check locks against the complete result. */
export function arrangeRanges(cut: Cut, ranges: Range[], newId: () => string): Cut {
  return arrange(cut, playedCut(cut), ranges, newId)
}

export function editTranscript(cut: Cut, op: CreateOf<'transcript'>, newId: () => string): Creation {
  const played = playedCut(cut)
  const length = filmLength(played)
  const cues = played.captions.filter((c) => !c.lane && c.frames > 0 && c.text.trim()).sort(earlier)
  const ids = new Set(op.ids)
  const selected = cues.filter((c) => ids.has(c.id))
  if (!ids.size || selected.length !== op.ids.length) throw new Error('找不到所选的有效对白字幕，请重新选择')
  const move = op.action === 'move'
  const before = move && op.before ? cues.find((c) => c.id === op.before) : undefined
  if (move && op.before && !before) throw new Error('找不到目标字幕，请重新选择')
  if (before && ids.has(before.id)) throw new Error('移动目标不能是选中的字幕')
  const at = before?.start ?? length
  const spans: Timed[] = []
  for (const cue of selected) {
    const last = spans.at(-1)
    if (last && cue.start <= endOf(last)) last.frames = Math.max(endOf(last), endOf(cue)) - last.start
    else spans.push({ start: cue.start, frames: cue.frames })
  }
  for (const cue of cues) {
    if (ids.has(cue.id)) continue
    const over = clipAt(spans, cue.start)
    if ((over && over.start < endOf(cue)) || (cue.start < at && at < endOf(cue)))
      throw new Error(`剪辑位置与未选中的字幕${label(cue)}重叠，请一并选择或先调整时间`)
  }

  const left: Range[] = []
  const right: Range[] = []
  const keep = (start: number, end: number) => {
    if (start >= end) return
    if (start < at) left.push({ start, end: Math.min(at, end) })
    if (end > at) right.push({ start: Math.max(at, start), end })
  }
  let cursor = 0
  for (const span of spans) {
    keep(cursor, span.start)
    cursor = endOf(span)
  }
  keep(cursor, length)
  const moving = move ? spans.map((s) => ({ start: s.start, end: endOf(s) })) : []
  const next = arrange(cut, played, [...left, ...moving, ...right], newId)
  if (next === cut) return { notices: ['所选字幕已在目标位置'], points: [] }
  const lock = changedLock(cut, next)
  if (lock) {
    const name = protectedChange(cut, next)
    throw new Error(name ? '不能移动、拆分或删除受保护的镜头，请先解除保护' : lockText(lock))
  }
  const frames = spans.reduce((total, span) => total + span.frames, 0)
  const verb = move ? '移动' : '删除'
  const target = move ? (before ? `到${label(before)}之前` : '到片尾') : ''
  const notices = [`${verb} ${ids.size} 句${target}，共 ${frames} 帧。区间内所有轨道同步${verb}，含音乐、叠加画面和标题。`]
  if (selected.some((cue) => cue.group) && selectionOf(cut, op.ids).length > ids.size)
    notices.push('保留编组关系，只剪辑所选时间内的内容。')
  return {
    cut: next,
    notices,
    points: selected.map((cue) => ({ frame: cue.start, end: endOf(cue), item: cue.id, label: `${verb}${label(cue)}` })),
  }
}
