/** Spot in cut frames, audition real project recordings, and leave every placed sound editable. */
import { join } from 'node:path'
import type { CreationPoint, MediaEntry } from '../shared/filmCreation'
import { searchMedia } from '../shared/creationMedia'
import { finishEdit } from '../shared/editCut'
import { validFoleyName, type FoleyOp } from '../shared/foley'
import { capabilitiesOf } from '../shared/image'
import type { ProductionResult } from '../shared/production'
import type { FilmRange } from '../shared/productionFields'
import { sourceStart, untravel } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import { readSeconds } from '../shared/shotLength'
import type { StoryShot } from '../shared/story'
import {
  audible,
  endOf,
  filmLength,
  playedCut,
  sourceEnd,
  type FilmSource,
  type PlayedClip,
  type PlayedCut,
  type PlayedSound,
  type SoundClip,
} from '../shared/timeline'
import { attacks, movement, rmsWindows } from './beatCut'
import { decimal, intersects } from './composite'
import type { ProductionInput } from './productionInput'
import { hasGain, probe } from './render'
import { analysisRuntime } from './visualAnalysis'
import { playingSound, soundFile } from './workingSound'

type Ambience = Extract<FoleyOp, { action: 'ambience' }>
type Spot = Exclude<FoleyOp, Ambience>
type Cue = { name: string; match?: RegExp }
type Event = { frame: number; why: string; cue?: Cue }
const movementCue: Cue = { name: '动作音', match: /动作(?:音|拟音)|\b(?:motion|action)[ _-]?(?:sfx|foley)\b/iu }
const bed = /底噪|环境(?:声|音)|房间声|\b(?:room[ _-]?tone|ambience|ambiance|atmosphere)\b/iu
const actions: [string, RegExp][] = [
  ['脚步', /脚步|走路|行走|走进|走出|跑步|奔跑|踩踏|\b(?:footsteps?|steps?|walk(?:s|ing)?|run(?:s|ning)?)\b/iu],
  ['敲击', /敲门|敲击|叩门|\b(?:knock|tap)(?:s|ing)?\b/iu],
  ['门响', /开门|关门|推门|摔门|门响|门声|\bdoor\b/iu],
  ['碰撞', /碰撞|撞击|摔落|砸落|重击|落地|\b(?:impact|crash|hit|thud|punch|slam)s?\b/iu],
  ['碎裂', /碎裂|破碎|打碎|\b(?:shatter|break|smash)(?:s|ing)?\b/iu],
  ['水花', /水花|溅水|落水|入水|泼水|\bsplash(?:es|ing)?\b/iu],
  ['衣料摩擦', /衣料|衣物摩擦|衣袖|\b(?:cloth|fabric|rustle)\b/iu],
  ['破空', /挥动|掠过|挥拳|破空|\b(?:whoosh|swish|swoosh)\b/iu],
  ['鼓掌', /鼓掌|掌声|拍手|\b(?:applause|clap(?:s|ping)?)\b/iu],
  ['铃声', /铃声|响铃|门铃|\b(?:chime|bell|ringtone)s?\b/iu],
]

function hints(text: string, explicit: boolean): Cue[] {
  if (!validFoleyName(text)) return []
  // Overlapping hints such as 敲门 and 门声 in a single 敲门声 are one impact, not two separate takes.
  const hits = actions
    .flatMap(([name, match]) => {
      const hit = match.exec(text)
      return hit ? [{ name, match, start: hit.index, end: hit.index + hit[0].length }] : []
    })
    .sort((a, b) => a.start - b.start)
  const found = hits.filter((hit, i) => i === 0 || hit.start >= hits[i - 1]!.end)
  if (explicit && found.length <= 1) return [{ name: text.slice(0, 128), ...(found[0] && { match: found[0].match }) }]
  return found.map(({ name, match }) => ({ name, match }))
}

/** A storyboard clock is relative to the shot, not to its position after a trim or reversal. Never parse a speaker's words as effects. */
export function boardFoley(shot: Pick<StoryShot, 'sound' | 'action'> | undefined, clip: PlayedClip, fps: number) {
  const timed: Event[] = []
  const cues: Cue[] = []
  for (const raw of shot?.sound.split('\n') ?? []) {
    const text = raw.trim().replace(/^(?:音效|拟音|环境音效|sfx|fx|sound effects?)\s*[:：]\s*/iu, '')
    const clock = /^(\d{1,3}:\d\d(?:\.\d+)?|\d+(?:\.\d+)?(?:s|秒))\s+/iu.exec(text)
    const words = text.slice(clock?.[0].length ?? 0).replace(/^(?:音效|拟音|sfx|fx)\s*[:：]\s*/iu, '')
    if (/[:：]/u.test(words)) continue
    const found = hints(words, text !== raw.trim() || !!clock)
    if (!clock || clip.retime?.freeze) cues.push(...found)
    else {
      const source = (readSeconds(clock[1]!) ?? 0) * fps
      const local = clip.retime?.reverse ? untravel(clip, sourceEnd(clip) - source) - 1 : untravel(clip, source - sourceStart(clip))
      for (const cue of found) timed.push({ frame: clip.start + Math.round(local), why: '分镜时码', cue })
    }
  }
  if (!cues.length && !timed.length) cues.push(...hints(shot?.action || clip.name, false))
  return { timed, cues }
}

async function openFile(input: ProductionInput, source: FilmSource) {
  input.signal.throwIfAborted()
  const path = await input.resolve(source.asset)
  input.signal.throwIfAborted()
  if (!path) return
  const runtime = analysisRuntime(await input.runtime())
  const info = await probe(runtime, path, input.signal)
  input.signal.throwIfAborted()
  if (info) return { runtime, path, info }
}

async function events(input: ProductionInput, clip: PlayedClip, op: Spot, range: FilmRange, notices: string[]): Promise<Event[]> {
  if (op.cue && !validFoleyName(op.cue)) throw new KernelError('invalid', '请填写非音乐的音效名称，不要填写路径或网址')
  const { timed, cues } = op.cue
    ? { timed: [], cues: hints(op.cue, true) }
    : boardFoley(
        input.episode.story.shots.find((s) => s.id === clip.shotId),
        clip,
        input.cut.fps,
      )
  const inside = (frame: number) => frame >= range.start && frame < range.end
  if (op.frame !== undefined) {
    if (!inside(op.frame)) throw new KernelError('invalid', '指定的音效落点不在选段内')
    const cue = cues[0] ?? timed.find((event) => event.frame === op.frame)?.cue
    return [{ frame: op.frame, why: '指定落点', ...(cue && { cue }) }]
  }
  const result = timed.filter(({ frame }) => inside(frame))
  if (timed.length && !cues.length) return result.sort((a, b) => a.frame - b.frame)
  const { fps } = input.cut
  const motion: CreationPoint[] = []
  if (clip.source?.kind === 'video' && !clip.retime?.freeze) {
    if (range.end - range.start > 300 * fps) throw new KernelError('invalid', '逐帧拟音请选取不超过 5 分钟的片段，或指定落点')
    const file = await openFile(input, clip.source)
    if (file?.info.width && file.info.height) {
      // Carry one predecessor across the in-point, never across a picture edit.
      const window = { ...range, start: Math.max(clip.start, range.start - 1) }
      const { values } = await movement(file, input.signal, clip, fps, window, 1)
      attacks(motion, clip, window, fps, values, 1)
    } else notices.push('无法读取当前视频画面，未分析动作')
  }
  let hinted = 0
  for (const { frame, label } of motion) {
    if (result.some((event) => Math.abs(event.frame - frame) < fps * 0.12)) continue
    const cue = cues[hinted++] ?? cues.at(-1) ?? movementCue
    result.push({ frame, why: label, cue })
  }
  if (!result.length && (cues.length || op.ref)) {
    result.push({ frame: range.start, why: '选段起点（推定）', ...(cues[0] && { cue: cues[0] }) })
    notices.push('未检测到明确动作，起点为建议落点，请试听或指定帧。')
  }
  if (cues.length > result.length) notices.push('部分分镜音效没有独立落点，请逐项指定帧。')
  return result.sort((a, b) => a.frame - b.frame)
}

function selected(input: ProductionInput, ref: string) {
  const entry = input.media().find((m) => m.ref === ref)
  if (
    !entry ||
    entry.source.kind === 'image' ||
    !validFoleyName(entry.source.name) ||
    input.cut.sounds.some((s) => s.track === 'music' && s.source?.asset === entry.source.asset)
  )
    throw new KernelError('invalid', '请选择项目中非音乐的音频或带音轨的视频')
  return entry
}

function candidates(entries: MediaEntry[], cue: Cue) {
  const matches = cue.match ? entries.filter((m) => cue.match!.test(`${m.source.name} ${m.description}`.replaceAll('_', ' '))) : entries
  const ranking = new Map(searchMedia(matches, cue.name, { focused: true }).map(({ ref }, i) => [ref, i]))
  return matches
    .filter((m) => cue.match || ranking.has(m.ref))
    .sort((a, b) => (ranking.get(a.ref) ?? Infinity) - (ranking.get(b.ref) ?? Infinity))
}

/** The first foreground attack, not the loudest peak, is what has to meet the action. Keep the fractional frame of lead-in. */
async function effect(input: ProductionInput, source: FilmSource) {
  const file = await openFile(input, source)
  if (!file?.info.audio) return
  const duration = Math.min(source.duration ?? Infinity, file.info.soundEnd || file.info.duration, 30)
  const levels = await rmsWindows(file, input.signal, 0, duration, 48_000, 240)
  const threshold = Math.max(-72, Math.max(...levels) - 18)
  const attack = levels.findIndex((db) => db >= threshold)
  if (attack < 0) return
  const { fps } = input.cut
  const from = Math.min((attack * fps) / 200, duration * fps - 1)
  if (from < 0) return
  const inFrame = Math.floor(from)
  const phase = from - inFrame
  const frames = Math.floor((duration + 1 / 48_000) * fps - from)
  return { source, frames, inFrame, ...(phase && { retime: { phase } }) }
}

async function sync(input: ProductionInput, playing: PlayedCut, op: Spot): Promise<ProductionResult> {
  const { cut, signal } = input
  const clip = playing.clips.find((clip) => clip.id === op.id)
  if (!clip) throw new KernelError('invalid', '请选择播放中的主画面片段')
  if (clip.protected && op.action === 'sync') throw new KernelError('invalid', '镜头已保护，请先解除保护')
  const range = op.range ?? { start: clip.start, end: endOf(clip) }
  if (range.start < clip.start || range.end > endOf(clip)) throw new KernelError('invalid', '拟音选段必须在当前镜头内')
  const forced = op.ref ? selected(input, op.ref) : undefined
  const notices: string[] = []
  const found = await events(input, clip, op, range, notices)
  if (!found.length) return { points: [], notices: [...notices, '未发现音效落点，请指定帧或补充分镜音效。'] }
  if (found.length > 128) throw new KernelError('invalid', '动作超过 128 处，请缩小拟音选段')
  const other = new Set(playing.sounds.filter((s) => s.track !== 'effects').map((s) => s.source.asset))
  const pool = forced
    ? []
    : input
        .media()
        .filter(
          ({ source, description }) =>
            source.kind === 'audio' &&
            !other.has(source.asset) &&
            validFoleyName(`${source.name} ${description}`) &&
            !bed.test(source.name),
        )
  const ranked = new Map<string, MediaEntry[]>()
  const measured = new Map<string, Awaited<ReturnType<typeof effect>>>()
  const added: SoundClip[] = []
  const points: CreationPoint[] = []
  let missing = 0
  for (const [i, event] of found.entries()) {
    signal.throwIfAborted()
    input.progress((i + 1) / (found.length + 1))
    const { cue, frame, why } = event
    const name = cue?.name ?? forced?.source.name ?? '动作音'
    const label = `${name} · ${why}`
    // A scored video is normally placed at the segment start, not at the first impact. Do not ask to generate it again.
    const covered =
      !forced &&
      !op.cue &&
      playing.sounds.find(
        (s) =>
          s.track === 'effects' && hasGain(s) && (s.start === frame || (s.source.kind === 'video' && s.start < frame && frame < endOf(s))),
      )
    if (covered) {
      points.push({ frame, item: covered.id, label: `${label} · 已放置音效，请试听` })
      continue
    }
    if (!forced && cue && !ranked.has(name)) ranked.set(name, candidates(pool, cue).slice(0, 4))
    const hits = forced ? [forced] : (ranked.get(name) ?? [])
    let match: Awaited<ReturnType<typeof effect>>
    for (const { source } of hits) {
      if (!measured.has(source.asset)) measured.set(source.asset, await effect(input, source))
      match = measured.get(source.asset)
      if (match) break
    }
    if (!match) {
      missing++
      points.push({ frame, item: clip.id, label: `${label} · 缺少可听音效` })
      continue
    }
    const prior = playing.sounds.find((s) => s.track === 'effects' && s.source.asset === match.source.asset && s.start === frame)
    if (prior || op.action === 'spot') {
      points.push({ frame, item: prior?.id ?? clip.id, label: `${label} · ${prior ? '已放置' : '可匹配'}「${match.source.name}」` })
      continue
    }
    const next = found[i + 1]?.frame ?? range.end
    const frames = Math.min(match.frames, (next > frame ? next : range.end) - frame)
    const id = input.newId()
    added.push({
      ...match,
      id,
      track: 'effects',
      start: [clip.id, frame - clip.start, 'picture'],
      frames,
      volume: op.volume ?? 0.8,
      fadeIn: 0,
      fadeOut: Math.min(Math.floor(frames / 3), Math.ceil(cut.fps * 0.04)),
    })
    points.push({ frame, end: frame + frames, item: id, label: `${label} · 已对齐「${match.source.name}」` })
  }
  if (missing) {
    const available = input.offering.models.some((m) => capabilitiesOf(input.offering, m.id).includes('video-to-audio'))
    notices.push(
      `缺少 ${missing} 处音效。${available ? '可先确认画面范围、模型与费用，再请小派用视频拟音补齐。' : '请指定项目音效，或启用视频拟音模型后确认生成。'}未发送素材或生成声音。`,
    )
  }
  if (added.length) notices.push(`已对齐 ${added.length} 处项目音效，落点跟随画面。`)
  return { notices, points, ...(added.length && { cut: finishEdit(cut, { ...cut, sounds: cut.sounds.concat(added) }) }) }
}

export function ambienceGaps(playing: PlayedCut, range: FilmRange) {
  const occupied = [...playing.sounds.filter((s) => s.track === 'ambience'), ...playing.clips.filter((clip) => clip.protected)]
  const gaps: FilmRange[] = []
  let start = range.start
  for (const item of occupied.sort((a, b) => a.start - b.start)) {
    if (!intersects(item, range)) continue
    if (start < item.start) gaps.push({ start, end: item.start })
    start = Math.max(start, endOf(item))
  }
  if (start < range.end) gaps.push({ start, end: range.end })
  return gaps
}

const rate = 48_000
const block = rate / 20

/** Longest stable, non-silent run near the noise floor. Dialogue and camera tracks need extra evidence of a quiet pause. */
async function roomTone(input: ProductionInput, playing: PlayedCut, range: FilmRange, source: FilmSource, item?: PlayedSound | PlayedClip) {
  if (!validFoleyName(source.name)) return
  const file = await openFile(input, source)
  if (!file?.info.audio) return
  const { fps } = playing
  const quiet = item ? !('track' in item) || item.track !== 'ambience' : source.kind === 'video'
  const start = item?.start ?? 0
  const seconds = item ? item.frames / fps : file.info.soundEnd || file.info.duration
  const offset = item ? Math.max(0, Math.min((range.start - start) / fps - 30, seconds - 60)) : 0
  const duration = Math.min(seconds - offset, 60)
  const render = item && (item.retime || item.speed !== 1)
  const fromFrame = start + Math.round(offset * fps)
  const path = render
    ? (await soundFile(input, item.id, { start: fromFrame, end: fromFrame + Math.round(duration * fps) })).path
    : file.path
  const seek = render ? 0 : offset + (item?.inFrame ?? 0) / fps
  const values = await rmsWindows({ path, runtime: file.runtime }, input.signal, seek, duration, rate, block)
  if (quiet && item) {
    for (const cue of playing.captions) {
      if (cue.lane) continue
      const from = Math.floor(((cue.start - start) / fps - offset) * 20)
      const to = Math.ceil(((endOf(cue) - start) / fps - offset) * 20)
      if (to > 0) values.fill(-Infinity, Math.max(0, from), to)
    }
  }
  const audible = values.filter((v) => v > -80 && v <= (quiet ? -30 : 0)).sort((a, b) => a - b)
  if (!audible.length) return
  const floor = audible[Math.floor(audible.length / 5)]!
  let first = 0,
    best = 0,
    run = 0
  // The decoder's final 50 ms block may be incomplete.
  for (let i = 0; i < values.length - 1; i++) {
    const db = values[i]!
    run = db > -80 && db <= (quiet ? -30 : 0) && Math.abs(db - floor) <= 5 ? run + 1 : 0
    if (run > best) {
      best = run
      first = i + 1 - run
    }
  }
  if (best < 6) return
  return { runtime: file.runtime, path, seek, source, from: first * block, samples: Math.min(15 * rate, best * block) }
}

async function sampleRoom(input: ProductionInput, playing: PlayedCut, op: Ambience) {
  if (op.ref) return roomTone(input, playing, op.range, selected(input, op.ref).source)
  if (op.id) {
    const item = playingSound(playing, op.id)
    if ('track' in item && item.track === 'music') throw new KernelError('invalid', '请勿使用配乐作为环境声来源')
    return roomTone(input, playing, op.range, item.source!, item)
  }
  const distance = (item: PlayedClip | PlayedSound) => Math.max(0, item.start - op.range.end, op.range.start - endOf(item))
  const nearby = [...playing.sounds, ...playing.clips].filter((item) => {
    const track = 'track' in item ? item.track : 'dialogue'
    return (
      item.source &&
      item.source.kind !== 'image' &&
      !item.retime?.freeze &&
      (track === 'ambience' || track === 'dialogue') &&
      audible(playing, track) &&
      hasGain(item) &&
      distance(item) < 30 * playing.fps
    )
  })
  for (const item of nearby.sort((a, b) => distance(a) - distance(b)).slice(0, 8)) {
    const tone = await roomTone(input, playing, op.range, item.source!, item)
    if (tone) return tone
  }
  for (const entry of input
    .media()
    .filter((m) => m.source.kind === 'audio' && bed.test(m.description) && validFoleyName(m.description))
    .slice(0, 4)) {
    const tone = await roomTone(input, playing, op.range, entry.source)
    if (tone) return tone
  }
}

/** Rotate the selected room tone through a tail-to-head crossfade. Loop that seam, not hundreds of timeline items. */
async function renderRoom(
  input: ProductionInput,
  tone: NonNullable<Awaited<ReturnType<typeof sampleRoom>>>,
  frames: number,
): Promise<FilmSource> {
  const { runtime, path, samples, from, seek } = tone
  const length = Math.ceil((frames * rate) / input.cut.fps)
  await input.room(length * 4 + 4096)
  const file = join(input.dir, 'room-tone.wav')
  let graph = `[0:a:0]aresample=${rate}:async=1:first_pts=0,atrim=start_sample=${from}:end_sample=${from + samples},asetpts=N/SR/TB`
  if (length > samples) {
    const overlap = Math.min(Math.floor(samples / 4), rate / 10)
    graph += `,asplit=2[a][b];[a]atrim=start_sample=${overlap},asetpts=N/SR/TB[body];[b]atrim=end_sample=${overlap}[head];[body][head]acrossfade=ns=${overlap}:c1=qsin:c2=qsin,aloop=loop=-1:size=${samples - overlap}`
  }
  graph += `,atrim=end_sample=${length},asetpts=N/SR/TB[bed]`
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal: input.signal,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-threads',
      '1',
      '-ss',
      decimal(seek),
      '-i',
      path,
      '-filter_complex_threads',
      '1',
      '-filter_complex',
      graph,
      '-map',
      '[bed]',
      '-map_metadata',
      '-1',
      '-ac',
      '2',
      '-c:a',
      'pcm_s16le',
      '-rf64',
      'auto',
      file,
    ],
  })
  input.signal.throwIfAborted()
  const info = result.code === 0 && (await probe(runtime, file, input.signal))
  input.signal.throwIfAborted()
  if (!info || !info.audio || Math.abs(info.duration * rate - length) > 1)
    throw new KernelError('unavailable', '无法生成完整环境声，请检查素材或 FFmpeg')
  const asset = await input.put(file, [tone.source.asset])
  return { kind: 'audio', asset, name: '环境底声', duration: info.duration }
}

async function ambience(input: ProductionInput, playing: PlayedCut, op: Ambience): Promise<ProductionResult> {
  const { range } = op
  if (range.end > filmLength(playing)) throw new KernelError('invalid', '环境声选段超出剪辑')
  const holes = ambienceGaps(playing, range)
  if (!holes.length) return { points: [], notices: ['选段中没有未覆盖且可编辑的环境声空隙。'] }
  const tone = await sampleRoom(input, playing, op)
  if (!tone) throw new KernelError('invalid', '未找到稳定、非静音的房间底声，请选择含有安静片段的录音或环境声素材')
  input.progress(0.5)
  const longest = holes.reduce((n, gap) => Math.max(n, gap.end - gap.start), 0)
  const source = await renderRoom(input, tone, longest)
  const points: CreationPoint[] = []
  const sounds = holes.map(({ start, end }): SoundClip => {
    const frames = end - start
    const fade = Math.min(Math.max(1, Math.floor(frames / 2)), op.fade ?? Math.max(1, Math.round(playing.fps * 0.12)))
    const id = input.newId()
    points.push({ frame: start, end, item: id, label: `补环境声 · 两端淡化 ${fade} 帧` })
    return { id, start, frames, source, inFrame: 0, track: 'ambience', volume: op.volume ?? 0.35, fadeIn: fade, fadeOut: fade }
  })
  const loop = (longest * rate) / playing.fps > tone.samples ? '，循环处已交叉淡化' : ''
  const notices = [
    `取用 ${(tone.samples / rate).toFixed(2)} 秒平稳底声，补齐 ${holes.length} 处空隙${loop}。保留原环境声和受保护镜头，请试听是否夹有人声。`,
  ]
  return { cut: finishEdit(input.cut, { ...input.cut, sounds: input.cut.sounds.concat(sounds) }), points, notices }
}

export async function foley(input: ProductionInput, op: FoleyOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  const track = op.action === 'ambience' ? 'ambience' : 'effects'
  if (op.action !== 'spot') {
    if (input.cut.locked.includes(track)) throw new KernelError('invalid', '声音轨已锁定')
    if (!audible(input.cut, track)) throw new KernelError('invalid', '目标声音轨不可听，请先取消静音或独听')
  }
  const playing = playedCut(input.cut)
  const result = op.action === 'ambience' ? await ambience(input, playing, op) : await sync(input, playing, op)
  input.signal.throwIfAborted()
  return result
}
