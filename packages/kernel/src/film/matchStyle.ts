import { matchingFact, type DirectionFact } from '../shared/directionEvidence'
import type { MatchStyleOp } from '../shared/matchStyle'
import type { Keyframe } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import type { Chapter } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { audible, filmLength, playedCut, type Cut } from '../shared/timeline'
import { directorBeats } from './director'
import type { ProductionInput } from './productionInput'
import { referenceRate, referenceTargets, studyReference, transferReference } from './reference'

type Study = Awaited<ReturnType<typeof studyReference>>
type Shot = Study['shots'][number]
type Beat = DirectionFact['beat']
const beatName = { setup: '铺垫', conflict: '冲突', climax: '高潮', resolution: '收束' }
const sizeName = { wide: '远景', medium: '中景', close: '近景', detail: '特写' }
const roleName = { establish: '交代', action: '动作', reaction: '反应', insert: '插入' }
const clamp = (n: number) => Math.min(1, Math.max(0, n))
const seconds = (n: number) => (n / referenceRate).toFixed(1)

/** Retain only short-window power, never PCM. Use the picture clock even when the soundtrack ends earlier. */
async function soundLevels({ audio, runtime, path, total }: Study, signal: AbortSignal) {
  if (!audio) return
  const levels = new Float32Array(total)
  const key = 'lavfi.astats.Overall.RMS_level'
  const filters = [
    'aresample=24000:async=1:first_pts=0',
    `asetnsamples=n=${24000 / referenceRate}:p=0`,
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level',
    `ametadata=mode=print:key=${key}:file=-`,
  ]
  let i = 0
  const run = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    timeoutMs: 600_000,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-threads',
      '1',
      '-t',
      seconds(total),
      '-i',
      path,
      '-map',
      '0:a:0',
      '-af',
      filters.join(','),
      '-frames:a',
      String(total),
      '-f',
      'null',
      '-',
    ],
    onLine(stream, line) {
      if (stream !== 'stdout' || !line.startsWith(key + '=') || i >= total) return
      const db = Number(line.slice(key.length + 1))
      levels[i++] = Number.isFinite(db) ? 10 ** (db / 10) : 0
    },
  })
  signal.throwIfAborted()
  if (run.code !== 0 || !i) throw new KernelError('unavailable', '无法读取参考片声音强弱，请检查音轨和 FFmpeg')
  return levels
}

function level(levels: Float32Array, start: number, end: number) {
  const from = Math.min(levels.length - 1, Math.floor(start)),
    to = Math.min(levels.length, Math.ceil(end))
  let power = 0
  for (let i = from; i < to; i++) power += levels[i]!
  return 10 * Math.log10(Math.max(1e-6, power / (to - from)))
}

/** An observed lens instruction can disambiguate a changing contrast region from an intentional push or pull. */
function directed(shot: Shot, fact: DirectionFact): Shot {
  const area = { wide: 0.04, medium: 0.1, close: 0.22, detail: 0.35 }[fact.size]
  const focus = { ...(fact.focus ?? shot.focus ?? { x: 0.5, y: 0.5 }), area }
  const lens = fact.lens
  const move = { ...(shot.move ?? { x: 0, y: 0, zoom: 1 }) }
  if (/推近|推进|推镜|zoom in|push in|dolly in/iu.test(lens)) move.zoom = 1.14
  else if (/拉远|拉镜|后拉|zoom out|pull back|dolly out/iu.test(lens)) move.zoom = 0.86
  else if (/固定|静止|locked|static/iu.test(lens)) return { ...shot, focus, move: { x: 0, y: 0, zoom: 1 } }
  return { ...shot, focus, move }
}

function structure(study: Study, op: MatchStyleOp, levels: Float32Array | undefined) {
  const { total, shots } = study
  const observations = (op.evidence ?? [])
    .flatMap((fact) => {
      if (fact.item || fact.ref !== op.ref || fact.second === undefined) return []
      const at = fact.second * referenceRate
      return at < total ? [{ at, fact }] : []
    })
    .sort((a, b) => a.at - b.at)
  // A long unbroken take can carry several beats. Keep its original shot index so these never imply new transitions.
  const sections: { source: Shot; fact?: DirectionFact }[] = []
  let seen = 0
  for (const source of shots) {
    if (seen >= observations.length || observations[seen]!.at >= source.end) {
      sections.push({ source })
      continue
    }
    let start = source.start
    while (seen < observations.length && observations[seen]!.at < source.end) {
      const { at, fact } = observations[seen++]!
      const next = observations[seen]
      const end = next && next.at < source.end ? (at + next.at) / 2 : source.end
      sections.push({ source: { ...source, start, end }, fact })
      start = end
    }
  }
  const average = total / sections.length
  const profile = sections.map(({ source, fact }) => {
    const { start, end } = source
    const shot = fact ? directed(source, fact) : source
    const db = levels && level(levels, start, end)
    const pace = average / (average + end - start)
    const pressure = fact ? fact.energy / 100 : 0.45 * pace + 0.3 * clamp(shot.motion / 0.04) + 0.25 * clamp(((db ?? -60) + 52) / 34)
    return { shot, fact, db, pressure, beat: fact?.beat }
  })
  const peak = profile.reduce((a, b) => (a.pressure >= b.pressure ? a : b))
  const hasPeak = profile.length >= 3 && profile.some((p) => peak.pressure - p.pressure > 0.13)
  // A loud close-up is only a structural clue. Do not invent a second climax beside an observed one.
  const climax = profile.find((p) => p.beat === 'climax') ?? (hasPeak && !peak.beat ? peak : undefined)
  for (const p of profile) {
    if (p.beat || shots.length < 2) continue
    if (p === climax) p.beat = 'climax'
    else if (!p.shot.index) p.beat = 'setup'
    else if (climax && p.shot.index < climax.shot.index) p.beat = 'conflict'
    else if (p.pressure < (climax ?? peak).pressure - 0.1) p.beat = 'resolution'
  }
  return profile
}

type Profile = ReturnType<typeof structure>

function summary({ shot, beat, fact, db }: Profile[number]) {
  const { start, end, focus, move } = shot
  const story = beat ? `${fact ? '画面判断' : '节奏推测'}：${beatName[beat]}` : '情节待确认'
  const lens = fact
    ? `${roleName[fact.role]} · ${sizeName[fact.size]} · ${fact.lens} · ${fact.framing}`
    : focus
      ? `重心${focus.x < 0.4 ? '靠左' : focus.x > 0.6 ? '靠右' : '居中'}，约占 ${Math.round(focus.area * 100)}%`
      : '重心不明'
  const shift = move && Math.hypot(move.x, move.y) > 0.08 ? ' · 重心移动' : ''
  const sound = db === undefined ? '无音轨' : db < -55 ? '近静音' : `均方根 ${Math.round(db)} dBFS`
  return `参考 ${seconds(start)}–${seconds(end)} 秒 · ${story} · ${lens}${shift} · ${sound}`
}

/** Match story anchors in order, then interpolate in shot space. Sum partial shot times instead of looping a short reference. */
function align(profile: Profile, beats: (Beat | undefined)[], notices: string[]) {
  const anchors = [{ target: 0, source: 0 }]
  const aligned: string[] = []
  const seen = new Set<Beat>()
  for (const [i, p] of profile.entries()) {
    if (!p.beat || seen.has(p.beat)) continue
    const j = beats.findIndex((b, j) => b === p.beat && j + 0.5 > anchors.at(-1)!.target)
    if (j < 0) continue
    seen.add(p.beat)
    aligned.push(beatName[p.beat])
    anchors.push({ target: j + 0.5, source: i + 0.5 })
  }
  anchors.push({ target: beats.length, source: profile.length })
  notices.push(
    aligned.length
      ? `按现有剧情锚点对齐${aligned.join('、')}；其间按参考镜长分配，不改变剧情顺序。`
      : '没有匹配到明确剧情锚点，按参考段落顺序映射，不改写剧情。',
  )
  const source = (x: number) => {
    const i = anchors.findIndex((a) => a.target >= x)
    if (!i) return 0
    const a = anchors[i - 1]!,
      b = anchors[i]!
    return a.source + (b.source - a.source) * ((x - a.target) / (b.target - a.target))
  }
  const clock = (x: number) => {
    const position = source(x)
    const i = Math.min(profile.length - 1, Math.floor(position))
    const { start, end } = profile[i]!.shot
    return start + (end - start) * (position - i)
  }
  return beats.map((_, i) => ({ observation: profile[Math.floor(source(i + 0.5))]!, from: clock(i), to: clock(i + 1) }))
}

interface Span {
  start: number
  end: number
  from: number
  to: number
}

/** Coarse dynamics only: control the editor's own music and ambience, never the words or the reference soundtrack. */
function underscore(cut: Cut, spans: Span[], levels: Float32Array, notices: string[]) {
  const curve = spans.flatMap(({ start, end, from, to }) => {
    const count = Math.max(1, Math.min(3, Math.floor((to - from) / (referenceRate / 2)), end - start))
    const at = (i: number) => from + ((to - from) * i) / count
    const frame = (i: number) => start + Math.floor(((end - start) * i) / count)
    return Array.from({ length: count }, (_, i) => ({
      start: frame(i),
      end: frame(i + 1),
      db: level(levels, at(i), at(i + 1)),
    }))
  })
  const max = Math.max(...curve.map((p) => p.db))
  if (max < -55 || !curve.some((p) => max - p.db >= 3)) {
    notices.push('参考声音接近静音或起伏不足 3 dB，保留原混音。')
    return cut
  }
  let changed = 0
  const sounds = cut.sounds.map((sound) => {
    if (
      !['music', 'ambience'].includes(sound.track) ||
      cut.locked.includes(sound.track) ||
      !audible(cut, sound.track) ||
      typeof sound.start !== 'number' ||
      sound.group ||
      sound.template ||
      !sound.volume ||
      sound.master?.gain === 0 ||
      sound.keyframes?.length
    )
      return sound
    const start = sound.start,
      end = start + sound.frames
    const keys: Keyframe[] = []
    const key = (frame: number, gain: number) => {
      if (keys.at(-1)?.frame !== frame - start) keys.push({ frame: frame - start, volume: sound.volume * gain })
    }
    let previous = -1
    for (const span of curve) {
      if (span.start >= end) break
      const from = Math.max(start, span.start),
        to = Math.min(end, span.end)
      if (to <= from) continue
      if (from > start && previous !== from) {
        if (previous !== -1) key(previous, 1)
        key(from - 1, 1)
      }
      key(Math.floor((from + to) / 2), 10 ** (-Math.min(7, (max - span.db) / 2) / 20))
      previous = to
    }
    if (previous !== -1 && previous < end) key(previous, 1)
    if (keys.every((k) => k.volume === sound.volume)) return sound
    changed++
    return { ...sound, keyframes: keys }
  })
  notices.push(
    changed
      ? `随参考强弱为 ${changed} 段原有配乐或环境声添加音量关键帧，最多衰减 7 dB；不替换声音。`
      : '没有可独立调整的配乐或环境声，保留静音、锁定、关联和已有自动化。',
  )
  return changed ? { ...cut, sounds } : cut
}

export async function matchStyle(input: ProductionInput, op: MatchStyleOp): Promise<ProductionResult> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const playing = playedCut(cut)
  const length = filmLength(playing)
  const range = op.range ?? { start: 0, end: length }
  if (range.end > length) throw new KernelError('invalid', '选段超出当前剪辑')
  const job = { ...input, media: input.media() }
  const study = await studyReference(job, op.ref, true)
  const { total, notices, runtime } = study
  input.progress(0.3)
  const levels = await soundLevels(study, signal)
  const profile = structure(study, op, levels)
  input.progress(0.5)
  notices.push(
    `参考画面证据覆盖 ${profile.filter((p) => p.fact).length}/${profile.length} 段。其余仅根据镜长、帧差和声音起伏推测结构，不代表实际剧情或焦距。`,
  )
  if (!levels) notices.push('参考片没有音轨，不调整声音。')
  if (op.action === 'analyze') {
    if (!length) {
      notices.push(...profile.map(summary))
      return { notices, points: [] }
    }
    const at = (t: number) => range.start + Math.round(((range.end - range.start) * t) / total)
    notices.push('定位按参考片时间比例映射到当前选段，未修改剪辑。')
    const points = profile.map((p) => {
      const frame = Math.min(range.end - 1, at(p.shot.start))
      return { frame, end: Math.max(frame + 1, at(p.shot.end)), label: summary(p) }
    })
    return { notices, points }
  }
  if (cut.locked.includes('picture')) return { points: [], notices: [...notices, '画面轨已锁定，未修改'] }
  const targets = referenceTargets(cut, range)
  if (!targets.length) return { points: [], notices: [...notices, '选段内没有可独立修改的完整主画面镜头'] }
  const selected = new Map(targets.map(({ clip }) => [clip.id, clip]))
  const facts = op.evidence?.filter((fact) => {
    const clip = fact.item && selected.get(fact.item)
    return clip && matchingFact(fact, clip, cut.fps)
  })
  const narrative = new Map(
    directorBeats(cut, input.episode, { evidence: facts, entities: input.entities }).map((p) => [p.clip.id, p.beat]),
  )
  const mapping = align(
    profile,
    targets.map(({ clip }) => narrative.get(clip.id)),
    notices,
  )
  const fitted = targets.map((target, i) => {
    const {
      observation: { shot },
      from,
      to,
    } = mapping[i]!
    return { ...target, shot, weight: to - from }
  })
  const result = await transferReference({ ...job, runtime: async () => runtime }, fitted, 'both', profile.length, notices)
  signal.throwIfAborted()
  const next = result.cut ?? cut
  const clips = new Map(playedCut(next).clips.map((clip) => [clip.id, clip]))
  const edits = new Map(result.points.map((p) => [p.item, p.label.split(' · ', 1)[0]]))
  const markers: Chapter[] = []
  const occupied = new Set(next.chapters?.filter((p) => p.kind === 'marker').map((p) => p.start))
  const spans: Span[] = []
  const points = targets.map((target, i) => {
    const { id, start, frames } = clips.get(target.clip.id)!
    const { observation, from, to } = mapping[i]!
    const { beat, fact } = observation
    const end = start + frames
    spans.push({ start, end, from, to })
    if (beat && beat !== mapping[i - 1]?.observation.beat && !occupied.has(start)) {
      const name = `${fact ? '参考结构' : '节奏线索'} · ${beatName[beat]}`
      markers.push({ kind: 'marker', id: input.newId(), start, frames: 1, name })
    }
    const edit = edits.get(id)
    return { frame: start, item: id, end, label: `${edit ? `${edit} · ` : ''}${summary(observation)}` }
  })
  const updated = levels ? underscore(next, spans, levels, result.notices) : next
  if (markers.length + (updated.chapters?.length ?? 0) > 10_000) throw new KernelError('invalid', '结构标记超出上限，请缩小选段')
  if (markers.length) result.notices.push(`新增 ${markers.length} 个可编辑结构标记；脚本、镜头顺序和素材不变。`)
  const proposed = markers.length ? { ...updated, chapters: [...(updated.chapters ?? []), ...markers] } : updated
  return { points, notices: result.notices, ...(proposed !== cut && { cut: proposed }) }
}
