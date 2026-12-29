/** Find sync points in the playing trims, then roll picture edits without rippling the rest of the film. */
import { equal } from '@picreation/core'
import type { CreateOf, Creation, CreationPoint } from '../shared/filmCreation'
import { editCut } from '../shared/editCut'
import { motionAt } from '../shared/motion'
import { sourceStart, travel, untravel } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import { audible, endOf, filmLength, playedCut, type Cut, type PlayedClip, type PlayedCut, type PlayedSound } from '../shared/timeline'
import { decimal, inputOf, intersects, reverseFrames, videoFrames, type Interval } from './composite'
import type { ComposeInput } from './compose'
import { hasGain, probe, type FilmRuntime } from './render'
import { analysisRuntime } from './visualAnalysis'

type Item = PlayedClip | PlayedSound
type File = { path: string; runtime: FilmRuntime; info: NonNullable<Awaited<ReturnType<typeof probe>>> }
type Speech = Interval & { item: string; source: string }

/** Only scalar measurements leave the decoder. Limit both the decoder and the retained output. */
async function measure(file: Pick<File, 'runtime'>, signal: AbortSignal, args: string[], key: string, count: number) {
  const values: number[] = []
  const result = await file.runtime.process.run({
    name: 'FFmpeg',
    command: file.runtime.ffmpeg,
    signal,
    args: ['-nostdin', '-v', 'error', '-filter_threads', '1', ...args, '-f', 'null', '-'],
    onLine(stream, line) {
      if (stream !== 'stdout' || !line.startsWith(key) || values.length >= count) return
      const value = line.slice(key.length)
      values.push(value === '-inf' ? -Infinity : Number(value))
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', '节奏分析失败，请检查素材和 FFmpeg')
  return values
}

/** RMS windows in dBFS on the file's own clock, before editorial gain. */
export async function rmsWindows(
  file: Pick<File, 'runtime' | 'path'>,
  signal: AbortSignal,
  seek: number,
  seconds: number,
  rate: number,
  samples: number,
) {
  const count = Math.ceil((seconds * rate) / samples)
  const duration = decimal(seconds)
  const key = 'lavfi.astats.Overall.RMS_level'
  const filters = [
    `aresample=${rate}:async=1:first_pts=0`,
    `atrim=duration=${duration}`,
    `asetnsamples=n=${samples}:p=0`,
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level',
    `ametadata=mode=print:key=${key}:file=-`,
  ]
  const args = [
    '-threads',
    '1',
    '-ss',
    decimal(seek),
    '-t',
    duration,
    '-i',
    file.path,
    '-map',
    '0:a:0',
    '-af',
    filters.join(','),
    '-frames:a',
    String(count),
  ]
  return measure(file, signal, args, key + '=', count)
}

/** Measure the source at its own speed: stretching short attacks can smear or drop them. Map each window back to the edit. */
async function levels(file: File, signal: AbortSignal, item: Item, fps: number, { start, end }: Interval) {
  const rate = 24_000
  const speed = item.retime?.curve ? 1 : item.speed
  const samples = Math.max(120, Math.round((rate * speed) / Math.max(80, fps)))
  const step = (samples * fps) / (rate * speed)
  const from = travel(item, start - item.start)
  const to = travel(item, end - item.start)
  const seek = (sourceStart(item) + (item.retime?.reverse ? travel(item, item.frames) - to : from)) / fps
  const measured = await rmsWindows(file, signal, seek, (to - from) / fps, rate, samples)
  if (item.retime?.reverse) measured.reverse()
  let values = measured
  if (item.retime?.curve && measured.length) {
    // Attack detection expects a regular clock. Keep the peak of all source windows compressed into one edit window.
    values = new Array<number>(Math.ceil((end - start) / step)).fill(-Infinity)
    let last = 0
    for (const [i, value] of measured.entries()) {
      const frame = untravel(item, from + (i + 0.5) * step) - (start - item.start)
      const at = Math.min(values.length - 1, Math.max(0, Math.floor(frame / step)))
      for (; last < at; last++) values[last] = Math.max(values[last]!, measured[i - 1] ?? value)
      values[at] = Math.max(values[at]!, value)
    }
  }
  const duck = item.master?.duck && { volume: 1, keyframes: item.master.duck }
  for (const [i, db] of values.entries()) {
    const local = Math.min(end - start, (i + 0.5) * step) + start - item.start
    let gain = (item.keyframes ? motionAt(item, local).volume : item.volume) * (item.master?.gain ?? 1)
    if (duck) gain *= motionAt(duck, local).volume
    if ('track' in item) {
      if (item.fadeIn) gain *= Math.min(1, local / Math.min(item.frames, item.fadeIn))
      if (item.fadeOut) gain *= Math.min(1, (item.frames - local) / Math.min(item.frames, item.fadeOut))
    }
    values[i] = gain * 10 ** (db / 20)
  }
  return { values, step }
}

/** Frame differences are local to one shot. A hard cut between two static shots is not action in either. */
export async function movement(
  file: File,
  signal: AbortSignal,
  clip: PlayedClip,
  fps: number,
  { start, end }: Interval,
  step = Math.max(1, Math.floor(fps / 16)),
) {
  const count = Math.ceil((end - start) / step)
  const size = clip.retime?.reverse ? Math.max(2, Math.floor((reverseFrames(clip) - 1) / step) + 1) : count
  const key = 'lavfi.signalstats.YDIF'
  const values: number[] = []
  // Include the previous sample at every seam; the first YDIF in a fresh graph has no predecessor.
  for (let index = 0; index < count;) {
    const first = index ? index - 1 : 0
    const selected = Math.min(size, count - first)
    const window = {
      path: file.path,
      clip,
      pictureEnd: file.info.pictureEnd || file.info.duration,
      from: start - clip.start + first * step,
      frames: (selected - 1) * step + 1,
    }
    const filters = [
      ...videoFrames(window, fps),
      `select='not(mod(n,${step}))'`,
      'scale=96:54:flags=area',
      'format=yuv420p',
      'signalstats',
      `metadata=mode=print:key=${key}:file=-`,
    ]
    const args = [
      ...inputOf(window, { fps }),
      '-map',
      '0:v:0',
      '-vf',
      filters.join(','),
      '-fps_mode',
      'passthrough',
      '-frames:v',
      String(selected),
    ]
    const batch = await measure(file, signal, args, key + '=', selected)
    for (let i = index - first; i < batch.length; i++) values.push(batch[i]!)
    index = first + selected
  }
  return { values, step }
}

/** A sharp rise over recent activity, not a metronome grid. Group closely spaced attacks into one onset. */
export function attacks(points: CreationPoint[], item: Item, window: Interval, fps: number, values: number[], step: number) {
  const audio = 'track' in item
  const floor = audio ? 0.001 : 2
  const decay = Math.exp(-step / (fps * 0.08))
  let background = values[0] ?? 0
  let last = -Infinity
  for (let i = 1; i < values.length; i++) {
    const v = values[i]!
    const frame = window.start + Math.round(i * step)
    const rise = v - values[i - 1]!
    if (frame < window.end && frame - last >= fps * 0.12 && v > Math.max(floor, background * 1.45) && rise > v * 0.2) {
      const label = audio ? `配乐节拍 · 瞬态 ${Math.round(20 * Math.log10(v))} dBFS` : `动作变化 · 帧差 ${v.toFixed(1)}`
      points.push({ frame, label, item: item.id })
      last = frame
    }
    background = decay * background + (1 - decay) * v
  }
}

function speech(spans: Speech[], item: Item, { start, end }: Interval, values: number[], step: number) {
  let peak = 0
  for (const level of values) peak = Math.max(peak, level)
  const gate = Math.max(0.001, peak / 40)
  let last: Speech | undefined
  for (const [i, level] of values.entries()) {
    if (level < gate) continue
    const from = start + Math.floor(i * step)
    const to = Math.min(end, start + Math.ceil((i + 1) * step))
    if (last && last.end >= from) last.end = to
    else {
      last = { start: from, end: to, item: item.id, source: '对白' }
      spans.push(last)
    }
  }
}

/** A breath is only a pause if no other speaker or subtitle covers it. */
function phrases(spans: Speech[], fps: number) {
  const merged: Speech[] = []
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (!last || span.start - last.end >= fps * 0.12) merged.push(span)
    else if (span.end > last.end) merged[merged.length - 1] = { ...span, start: last.start }
  }
  return merged
}

function align(
  cut: Cut,
  playing: PlayedCut,
  range: Interval,
  tolerance: number,
  points: CreationPoint[],
  words: Speech[],
  files: Map<string, File | null>,
) {
  if (cut.locked.includes('picture')) return
  // A marker during a word remains reviewable, but is never an edit target.
  let word = 0
  const safe = points.filter(({ frame }) => {
    while (word < words.length && words[word]!.end <= frame) word++
    return word === words.length || frame < words[word]!.start
  })
  // Rolling a picture carrying its own audio could erase or introduce words outside a measured pause.
  // A clip with detached sound is silent here; the edited sound itself is checked below.
  const fixed = (clip: PlayedClip) =>
    clip.protected || clip.group || (clip.source?.kind === 'video' && hasGain(clip) && files.get(clip.source.asset)?.info.audio !== false)
  let next = cut
  let first = 0
  for (let i = 1; i < playing.clips.length; i++) {
    const left = playing.clips[i - 1]!
    const right = playing.clips[i]!
    const at = right.start
    if (at < range.start || at >= range.end || right.transition !== 'cut') continue
    if (fixed(left) || fixed(right)) continue
    while (first < safe.length && safe[first]!.frame < at - tolerance) first++
    // The nearest in each direction dominates more distant candidates needing even more source handles.
    let j = first
    while (j < safe.length && safe[j]!.frame < at) j++
    if (safe[j]?.frame === at) continue
    const candidates = safe.slice(Math.max(first, j - 1), j + 1).sort((a, b) => Math.abs(a.frame - at) - Math.abs(b.frame - at))
    for (const point of candidates) {
      const frames = point.frame - at
      if (frames > tolerance || frames >= right.frames) continue
      if (frames > 0 && left.source?.kind === 'video') {
        const info = files.get(left.source.asset)?.info
        const limit = info?.pictureEnd || info?.duration || left.source.duration
        if (!limit || (!left.retime?.reverse && sourceStart(left) + travel(left, left.frames + frames) > limit * cut.fps)) continue
      }
      let proposal: Cut
      try {
        proposal = editCut(next, { type: 'roll', left: left.id, frames })
      } catch (error) {
        // The editor may refuse one direction for a missing handle, a hidden neighbour or a locked link.
        if (error instanceof Error && error.constructor === Error) continue
        throw error
      }
      const after = playedCut(proposal)
      if (!equal(playing.sounds, after.sounds) || !equal(playing.captions, after.captions) || !equal(playing.overlays, after.overlays))
        continue
      point.label += ` · 剪点${frames > 0 ? '+' : ''}${frames} 帧`
      next = proposal
      break
    }
  }
  return next === cut ? undefined : next
}

export async function beatCut(input: ComposeInput, op: CreateOf<'beats'>): Promise<Creation> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const playing = playedCut(cut)
  const { fps } = playing
  const range = op.range ?? { start: 0, end: filmLength(playing) }
  const automatic = !op.music && op.dialogue === undefined && op.motion === undefined
  const dialogue = op.dialogue ?? automatic
  const motion = op.motion ?? automatic
  if (!op.music && !dialogue && !motion) throw new KernelError('invalid', '请选择配乐、对白或画面动作')
  if (op.music && !playing.sounds.some((s) => s.track === 'music' && s.id === op.music))
    throw new KernelError('invalid', '请选择剪辑中的配乐片段')
  const notices = new Set<string>()
  const points: CreationPoint[] = []
  const spans: Speech[] = []
  for (const cue of playing.captions) {
    if (!cue.lane && cue.text.trim() && intersects(cue, range))
      spans.push({ start: cue.start, end: endOf(cue), item: cue.id, source: '字幕' })
  }
  let available = dialogue && !!spans.length
  const files = new Map<string, File | null>()
  let runtime: FilmRuntime | undefined
  let seconds = 0
  let windows = 0
  const items = [...playing.sounds, ...playing.clips, ...(playing.overlays ?? [])]
  for (const item of items) {
    signal.throwIfAborted()
    if (!intersects(item, range)) continue
    const music = 'track' in item && item.track === 'music' && (automatic || item.id === op.music)
    const video = !('track' in item) && item.source?.kind === 'video'
    const voice = video || ('track' in item && item.track === 'dialogue')
    const heard = (music || voice) && audible(cut, music ? 'music' : 'dialogue') && hasGain(item)
    const picture = video && motion
    const audio = heard && (music || dialogue)
    if (music && !heard) notices.add('所选配乐已静音')
    const checkSound = video && !('lane' in item) && hasGain(item) && playing.clips.length > 1 && !cut.locked.includes('picture')
    if (!picture && !audio && !checkSound) {
      if (voice && heard && !video) spans.push({ start: item.start, end: endOf(item), item: item.id, source: '对白' })
      continue
    }
    const window = { start: Math.max(range.start, item.start), end: Math.min(range.end, endOf(item)) }
    // Account for long slow edits as well as fast edits reading many more seconds of the file.
    if (picture || audio)
      seconds += Math.max(window.end - window.start, travel(item, window.end - item.start) - travel(item, window.start - item.start)) / fps
    if (++windows > 240 || seconds > 1200) throw new KernelError('invalid', '分析素材超过 240 段或累计 20 分钟，请缩小选段')
    const { asset } = item.source!
    let file = files.get(asset)
    if (file === undefined) {
      const path = await input.resolve(asset)
      signal.throwIfAborted()
      file = null
      if (path) {
        runtime ??= analysisRuntime(await input.runtime())
        const info = await probe(runtime, path, signal)
        signal.throwIfAborted()
        if (info) file = { info, path, runtime }
      }
      files.set(asset, file)
    }
    if (!file) {
      notices.add('部分素材缺失或无法读取，已跳过')
      continue
    }
    if (picture && file.info.width && file.info.height) {
      const { values, step } = await movement(file, signal, item, fps, window)
      available ||= !!values.length
      attacks(points, item, window, fps, values, step)
    }
    if (audio && file.info.audio) {
      const { values, step } = await levels(file, signal, item, fps, window)
      available ||= !!values.length
      if (music) attacks(points, item, window, fps, values, step)
      else speech(spans, item, window, values, step)
    } else if (audio && !video) notices.add('部分声音素材没有音轨，已跳过')
  }
  if (!available) throw new KernelError('unavailable', '选段内没有可分析的素材，请检查配乐、对白字幕或视频')
  const words = phrases(spans, fps)
  if (dialogue) {
    for (const [i, phrase] of words.entries()) {
      const frame = phrase.end
      const end = Math.min(range.end, words[i + 1]?.start ?? range.end)
      if (end - frame >= fps * 0.12) points.push({ frame, end, item: phrase.item, label: `${phrase.source}停顿 · ${end - frame} 帧` })
    }
  }
  points.sort((a, b) => a.frame - b.frame)
  const tolerance = op.tolerance ?? Math.max(1, Math.round(fps / 4))
  const next = align(cut, playing, range, tolerance, points, words, files)
  if (!points.length) notices.add('选段内没有明显的节奏变化')
  else if (!next) notices.add(`未找到可在 ${tolerance} 帧内安全移动的剪点，已保留节奏标记`)
  return { ...(next && { cut: next }), points, notices: [...notices] }
}
