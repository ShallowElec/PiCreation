/** The same spoken lines drive translation, voice preparation and placement. All clocks are frames of the open cut. */
import { equal } from '@picreation/core'
import type { Creation, CreateOf, MediaEntry, VoiceCue } from './filmCreation'
import { finishEdit } from './editCut'
import type { Episode } from './film'
import { mergeKey, motionAt, sliceKeys, textStyle, withoutChannels, type Keyframe } from './motion'
import { linesOf } from './shotLength'
import {
  audible,
  clipAt,
  endOf,
  filmLength,
  laidOut,
  playedCut,
  type Caption,
  type Cut,
  type FilmClip,
  type PlayedCaption,
  type PlayedClip,
  type PlayedCut,
  type PlayedSound,
  type SoundClip,
} from './timeline'

type Localize = CreateOf<'localize'>
type Line = Localize['lines'][number]

/** Directions may follow either the speaker or the colon. Neither directions nor sound effects belong in a speech prompt. */
function speech(raw: string, storyboard: boolean) {
  const notes = new Set<string>()
  const plain = raw
    .replace(/[（(【[]([^）)】\]\n]*)[）)】\]]/gu, (_, note: string) => {
      if (note.trim()) notes.add(note.trim())
      return ''
    })
    .trim()
  const named = storyboard || /^\p{L}[\p{L}\p{M}\p{N}·.'’ -]{0,23}(?<!\d)[：:](?!\/\/)/u.test(plain)
  const [line] = named ? linesOf(plain.replace(/\r?\n/g, ' ')) : []
  if (named && (!line || /^(?:字幕|标题|特效|环境音效|拟音|音轨|fx|audio|sound effects)$/iu.test(line.speaker))) return
  const text = line?.words ?? plain
  if (!/[\p{L}\p{N}]/u.test(text) || /^[♪♫]/u.test(text)) return
  return { speaker: line?.speaker, text, emotion: [...notes].join('、') }
}

/** Caption links and line numbers refer to what is spoken, excluding effects and performance notes. */
export function storyboardLines(sound: string) {
  return sound.split(/\r?\n/).flatMap((raw) => speech(raw, true) ?? [])
}

/** Contiguous pieces of one shot share one set of lines. A read can skip a shot too short for even one frame per line. */
export function storyboardCues(clips: readonly PlayedClip[], episode: Episode, strict = true): VoiceCue[] {
  const shots = new Map(episode.story.shots.map((shot) => [shot.id, shot.sound]))
  const cues: VoiceCue[] = []
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i]!
    const sound = clip.shotId && shots.get(clip.shotId)
    if (!sound) continue
    const lines = storyboardLines(sound)
    if (!lines.length) continue
    let end = endOf(clip)
    while (clips[i + 1]?.shotId === clip.shotId && clips[i + 1]!.start === end) end = endOf(clips[++i]!)
    if (lines.length > end - clip.start) {
      if (strict) throw new Error('镜头帧数不足，无法放下全部对白')
      continue
    }
    const weight = lines.reduce((sum, line) => sum + line.text.length, 0)
    let total = 0
    let start = clip.start
    for (const [index, { speaker, text, emotion }] of lines.entries()) {
      total += text.length
      const until = Math.min(
        end - (lines.length - index - 1),
        Math.max(start + 1, clip.start + Math.round(((end - clip.start) * total) / weight)),
      )
      cues.push({ id: `board:${clip.start}:${index}`, speaker: speaker!, text, ...(emotion && { emotion }), start, frames: until - start })
      start = until
    }
  }
  return cues
}

type Row = { cue: VoiceCue; parts: PlayedCaption[]; next?: number }
const key = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}]/gu, '')

function rows(cut: Cut, played: PlayedCut, episode: Episode) {
  const board = storyboardCues(played.clips, episode, false)
  const byText = Map.groupBy(board, (cue) => key(cue.text))
  const original = new Map(cut.captions.map((caption) => [caption.id, caption]))
  const result: Row[] = []
  const spokenParts: PlayedCaption[] = []
  const split = new Map<string, Row>()
  let head: ReturnType<typeof laidOut>['captions'] | undefined
  const timed = played.captions.filter((part) => !part.lane && part.frames && part.text.trim()).sort((a, b) => a.start - b.start)
  for (const [i, part] of timed.entries()) {
    const next = timed[i + 1]?.start
    const line = speech(part.text, false)
    if (!line) continue
    spokenParts.push(part)
    const item = original.get(part.id)!
    // Only at frame zero can playback have clipped part of the lead. Count from the original display clock in that case.
    const lead = item.lead ?? 0
    const display = part.start === 0 && lead > 0 ? (head ??= laidOut(cut).captions).get(part.id)!.start : part.start
    const start = Math.max(0, display + lead)
    const end = endOf(part) - (item.trail ?? 0)
    const spoken = start < end ? { start, frames: end - start } : part
    // Splitting linked sound leaves all the words on each side. Do not merge deliberate adjacent repetitions.
    const half = item.frames > spoken.frames && item.soundId !== undefined
    const previous = half && split.get(`${spoken.start}:${part.text}`)
    if (previous && equal(previous.parts.at(-1)?.style, part.style)) {
      previous.parts.push(part)
      previous.cue.frames += spoken.frames
      previous.next = next
      split.set(`${endOf(spoken)}:${part.text}`, previous)
      continue
    }
    const over = clipAt(board, spoken.start)
    const matching = byText
      .get(key(line.text))
      ?.reduce((a, b) => (Math.abs(a.start - spoken.start) <= Math.abs(b.start - spoken.start) ? a : b))
    const hint = matching ?? (over && over.start <= spoken.start ? over : undefined)
    const speaker = line.speaker ?? hint?.speaker ?? '旁白'
    const emotion = line.emotion || (speaker === hint?.speaker && hint.emotion)
    const cue = { id: part.id, speaker, text: line.text, ...(emotion && { emotion }), start: spoken.start, frames: spoken.frames }
    const row = { cue, parts: [part], next }
    result.push(row)
    if (half) split.set(`${endOf(spoken)}:${part.text}`, row)
  }
  // Work can be done in batches. An authored or translated cue wins by time, not its (possibly new) language.
  let i = 0
  for (const cue of board) {
    while (i < spokenParts.length && endOf(spokenParts[i]!) <= cue.start) i++
    if (i === spokenParts.length || spokenParts[i]!.start >= endOf(cue)) result.push({ cue, parts: [] })
  }
  return { available: result.sort((a, b) => a.cue.start - b.cue.start), original }
}

export function voiceCues(cut: Cut, episode: Episode): VoiceCue[] {
  return rows(cut, playedCut(cut), episode).available.map(({ cue }) => cue)
}

const words = new Intl.Segmenter('zh', { granularity: 'word' })
function width(text: string) {
  let em = 0
  for (const ch of text) em += ch.codePointAt(0)! > 255 ? 1 : 0.6
  return em
}

/** Wrap at word boundaries; a long unbreakable word must fit whole, including on a portrait canvas. */
function lettering(cut: Cut, part: PlayedCaption, text: string) {
  const { size, x, y } = textStyle(cut, part)
  const limit = (88 * cut.width) / (cut.height * size)
  const lines: string[] = []
  for (const paragraph of text.split(/\r\n?|\n/)) {
    if (!paragraph.trim()) continue
    if (width(paragraph) <= limit) {
      lines.push(paragraph.trim())
      continue
    }
    let line = ''
    let used = 0
    for (const { segment } of words.segment(paragraph)) {
      const em = width(segment)
      if (used + em > limit && line.trim() && !/^[\s，。？！、…,.?!:;）)」”]/u.test(segment)) {
        lines.push(line.trim())
        line = ''
        used = 0
      }
      line += segment
      used += em
    }
    if (line.trim()) lines.push(line.trim())
  }
  const span = (Math.max(...lines.map(width)) * cut.height) / cut.width
  const fitted = Math.min(size, 88 / span, 90 / (1.2 * lines.length))
  if (fitted < Math.min(size, 2)) throw new Error('这句字幕太长，请缩短译文或拆分原句')
  const margin = 5 + (span * fitted) / 2
  const left = Math.min(100 - margin, Math.max(margin, x))
  const bottom = Math.min(95, Math.max(5 + lines.length * fitted * 1.2, y))
  const style = {
    ...part.style,
    ...(size !== fitted && { size: fitted }),
    ...(x !== left && { x: left }),
    ...(y !== bottom && { y: bottom }),
  }
  return { text: lines.join('\n'), ...(Object.keys(style).length && { style }) }
}

function take(
  cut: Cut,
  row: Row,
  line: Line,
  source: MediaEntry['source'] | undefined,
  room: number,
  fit: Localize['fit'],
  newId: () => string,
): PlayedSound {
  if (source?.kind !== 'audio' || !source.duration) throw new Error('请选择项目中有时长的音频素材')
  const { cue, parts } = row
  const length = source.duration * cut.fps
  // Quantize the duration, not the end of the file. Even a fractional final frame belongs to the voice.
  const natural = Math.max(1, Math.round(length / (line.speed ?? 1)))
  const frames = fit === 'natural' ? natural : Math.min(natural, cue.frames, room)
  if (frames > room || room <= 0) throw new Error('配音会盖住下一句，请选择适配时长或调整语速')
  const speed = length / frames
  if (speed < 0.1 || speed > 8 || frames > 10_000_000) throw new Error('配音与原句时长相差太大，请调整台词或语速')
  const group = parts[0]?.group
  return {
    id: newId(),
    track: 'dialogue',
    start: cue.start,
    frames,
    source,
    speed,
    inFrame: 0,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
    transcript: line.text?.trim() || cue.text,
    ...(group && { group }),
  }
}

type Span = Pick<VoiceCue, 'start' | 'frames'>

/** Edit the gain channel, not the automatic mix: a later mix must not bring the original dialogue back. */
function suppress(cut: Cut, intervals: Span[]): Cut {
  const { clips, sounds } = laidOut(cut)
  function silence<T extends FilmClip | SoundClip>(item: T, played: PlayedClip | PlayedSound, origin = played.start): T {
    const spans = intervals.filter((span) => span.start < endOf(played) && endOf(span) > played.start)
    if (!spans.length || played.master?.gain === 0) return item
    const gain = item.keyframes?.flatMap((k) => withoutChannels(k, ['x', 'y', 'scale', 'rotation', 'opacity']) ?? []) ?? []
    if (gain.length ? !gain.some((k) => k.volume) : !item.volume) return item
    const keys = new Map<number, Keyframe>()
    for (const k of item.keyframes ?? []) {
      const picture = withoutChannels(k, ['volume'])
      if (picture) keys.set(k.frame, picture)
    }
    const add = (key: Keyframe) => {
      const kept = keys.get(key.frame)
      keys.set(key.frame, kept ? mergeKey(kept, key) : key)
    }
    // Preserve the exact fraction of every easing curve on either side of each muted interval.
    const keep = (from: number, until: number) => {
      if (until <= from) return
      const part = sliceKeys(gain, from, until - from)
      if (part[0]?.frame !== 0) add({ frame: from, volume: motionAt(item, from).volume })
      for (const k of part) add({ ...k, frame: from + k.frame })
      if (until > from + 1 && part.at(-1)?.frame !== until - from - 1) add({ frame: until - 1, volume: motionAt(item, until - 1).volume })
    }
    let at = 0
    for (const dub of spans) {
      const from = Math.max(played.start, dub.start) - origin
      keep(at, from)
      add({ frame: from, volume: 0 })
      at = Math.min(endOf(played), endOf(dub)) - origin
      if (at > from + 1) add({ frame: at - 1, volume: 0 })
    }
    keep(at, Math.max(item.frames, (gain.at(-1)?.frame ?? -1) + 1))
    return { ...item, keyframes: [...keys.values()].sort((a, b) => a.frame - b.frame) }
  }
  const picture = <T extends FilmClip>(clip: T, shown: PlayedClip) =>
    !clip.excluded && clip.source?.kind === 'video' && (shown.volume || shown.keyframes?.some((k) => k.volume))
      ? silence(clip, shown)
      : clip
  return {
    ...cut,
    clips: cut.clips.map((clip) => picture(clip, clips.get(clip.id)!)),
    ...(cut.overlays && { overlays: cut.overlays.map((clip) => picture(clip, clip)) }),
    sounds: cut.sounds.map((sound) => {
      const laid = sounds.get(sound.id)
      if (sound.track !== 'dialogue' || !laid?.played) return sound
      const next = silence(sound, laid.played, laid.start)
      if (next !== sound && !sound.source && typeof sound.start !== 'number' && clips.get(sound.start[0])?.protected)
        throw new Error('原声所在的镜头已保护，请先解除保护')
      return next
    }),
  }
}

export function localizeCut(cut: Cut, episode: Episode, media: readonly MediaEntry[], op: Localize, newId: () => string): Creation {
  const played = playedCut(cut)
  const { available, original } = rows(cut, played, episode)
  const selected = new Map(op.lines.map((line) => [line.cue, line]))
  const sources = op.lines.some((line) => line.audio) ? new Map(media.map(({ ref, source }) => [ref, source])) : undefined
  const notices = new Set<string>()
  const points: Creation['points'] = []
  const dubs: PlayedSound[] = []
  const replaced: Span[] = []
  const edits = new Map<string, Caption>()
  const added: Caption[] = []
  const end = filmLength(played)
  for (const [i, row] of available.entries()) {
    const { cue, parts } = row
    const line = selected.get(cue.id)
    if (!line) continue
    const next = available[i + 1]
    const room = (next?.cue.start ?? Infinity) - cue.start
    const dub = line.audio && take(cut, row, line, sources?.get(line.audio), room, op.fit, newId)
    let item = cue.id
    let until = endOf(cue)
    if (dub) {
      if (!audible(cut, 'dialogue')) throw new Error('对白轨未启用，请先取消静音或独听')
      if (
        !op.replaceAudio &&
        played.sounds.some((s) => s.track === 'dialogue' && s.start === dub.start && s.source.asset === dub.source.asset)
      )
        throw new Error('这句录音已放在此处，请勿重复叠加')
      if (endOf(dub) > end) notices.add('自然时长的录音延长了剪辑，请核对片尾画面。')
      dubs.push(dub)
      // If the new reading is shorter the original last syllables must not leak back through.
      if (op.replaceAudio) replaced.push({ start: cue.start, frames: Math.max(dub.frames, Math.min(room, cue.frames)) })
      item = dub.id
      until = endOf(dub)
    } else if (op.mode === 'voice') throw new Error('请为每句配音选择录音')
    if (op.mode !== 'voice') {
      const translation = line.text?.trim()
      if (!translation) throw new Error('请填写所选台词的译文')
      const first = parts[0] ?? { id: newId(), start: cue.start, frames: cue.frames, text: cue.text, review: true }
      const last = parts.at(-1) ?? first
      const source = first.text.trim()
      const combined = source === translation || source.endsWith(`\n${translation}`) ? source : `${source}\n${translation}`
      const label = lettering(cut, first, op.mode === 'bilingual' ? combined : translation)
      const translated = (item: Caption) => {
        const next = { ...item, ...label }
        if (item.text !== next.text) delete next.timings
        return next
      }
      const read = Math.ceil(cut.fps * Math.max(1, width(label.text) / 9))
      const limit = Math.min(Math.max(end, until), row.next ?? Infinity, next?.parts[0]?.start ?? next?.cue.start ?? Infinity)
      const wanted = Math.max(until, first.start + read)
      until = Math.max(endOf(last), Math.min(limit, wanted))
      if (until < wanted) notices.add('部分字幕阅读时间不足，已保留完整文字；请缩短译文或调整相邻时码。')
      if (!parts.length || (dub && parts.length === 1)) {
        const changed = { ...translated(first), frames: until - first.start, ...(dub && { soundId: dub.id }) }
        if (parts.length) edits.set(first.id, changed)
        else added.push(changed)
      } else {
        // Keep both halves attached to their sounds. Extra display time must not change the span of the original words.
        for (const part of parts) {
          const old = original.get(part.id)!
          const extra = part === last ? until - endOf(last) : 0
          const linked = typeof old.start !== 'number' && old.start[0] === old.soundId
          const timing = linked ? { trail: (old.trail ?? 0) + extra } : { frames: old.frames + extra }
          edits.set(part.id, { ...translated(old), ...(extra && timing) })
        }
      }
      if (!dub) item = first.id
    }
    points.push({
      frame: cue.start,
      end: until,
      item,
      label: `${cue.speaker} · ${dub ? `配音 ${+dub.speed.toFixed(2)} 倍速` : op.mode === 'bilingual' ? '双语字幕' : '译文字幕'}`,
    })
  }
  if (points.length !== op.lines.length) throw new Error('台词已变化，请重新选择当前剪辑中的对白')
  if (
    !dubs.length &&
    !added.length &&
    (!op.language || op.language === cut.language) &&
    [...edits].every(([id, edit]) => equal(original.get(id), edit))
  )
    return { notices: ['字幕内容和时码没有变化。'], points: [] }
  const base = replaced.length ? suppress(cut, replaced) : cut
  const next = finishEdit(cut, {
    ...base,
    ...(op.language && { language: op.language }),
    ...(dubs.length && { sounds: [...base.sounds, ...dubs] }),
    ...(edits.size || added.length ? { captions: [...cut.captions.map((c) => edits.get(c.id) ?? c), ...added] } : {}),
  })
  if (added.length) notices.add('分镜台词的时码为估算值，请复核。')
  return { cut: next, notices: [...notices], points }
}
