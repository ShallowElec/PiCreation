/** Local mix decisions are made from decoded, audible source windows, never a previous mix. */
import type { Master } from '../shared/finish'
import { motionAt, sliceKeys, type Keyframe } from '../shared/motion'
import { KernelError } from '../shared/rpc'
import { audible, laidOut, type FilmClip, type PlayedClip, type PlayedSound, type SoundClip } from '../shared/timeline'
import type { Interval } from './composite'
import type { FinishInput } from './finish'
import { hasGain, prepareSound, probe, soundWindow, type FilmRuntime } from './render'

type Audio = PlayedClip | PlayedSound
const trackOf = (item: Audio) => ('track' in item ? item.track : 'dialogue')
// Gated RMS in dBFS, before the person's fader and fades. Leave space above the bed for the voice.
const target = { dialogue: -20, music: -24, effects: -23, ambience: -29 }
const windowsPerSecond = 20

function fader(item: Audio, local: number) {
  let volume = item.keyframes ? motionAt(item, local).volume : item.volume
  if ('track' in item) {
    if (item.fadeIn) volume *= Math.min(1, local / Math.min(item.frames, item.fadeIn))
    if (item.fadeOut) volume *= Math.min(1, (item.frames - local) / Math.min(item.frames, item.fadeOut))
  }
  return volume
}

/** FFmpeg sends only two measurements per 50 ms, not the recording or a temporary PCM file. */
async function measure(
  runtime: FilmRuntime,
  signal: AbortSignal,
  path: string,
  item: Audio,
  fps: number,
  locked: boolean,
  voice?: Interval[],
): Promise<Master | undefined> {
  const speech = trackOf(item) === 'dialogue'
  const fx = locked ? item.master : { denoise: speech, enhance: speech }
  const filters = [
    ...soundWindow(item, fps, fx),
    'aresample=48000',
    `atrim=end_sample=${Math.round((item.frames * 48_000) / fps)}`,
    `asetnsamples=n=${48_000 / windowsPerSecond}:p=0`,
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level+RMS_level',
    'ametadata=mode=print:file=-',
  ]
  const levels: number[] = []
  const step = fps / windowsPerSecond
  const volumeAt = (i: number) => fader(item, Math.min(item.frames - 0.5, (i + 0.5) * step))
  let peak = 0
  let volume = 0
  let energy = 0
  let count = 0
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    args: ['-nostdin', '-v', 'error', '-i', path, '-map', '0:a:0', '-af', filters.join(','), '-f', 'null', '-'],
    onLine(stream, line) {
      if (stream !== 'stdout') return
      if (line.startsWith('frame:')) {
        volume = volumeAt(levels.length)
        return
      }
      const value = /^lavfi\.astats\.Overall\.(Peak|RMS)_level=(.+)$/.exec(line)
      if (!value) return
      // Silence is reported as -inf. Exclude muted windows without normalizing deliberate fader changes away.
      const level = volume && (10 ** (Number(value[2]) / 20) || 0)
      if (value[1] === 'Peak') peak = Math.max(peak, level * Math.max(1, volume))
      else {
        levels.push(level)
        if (level >= 0.0005) {
          energy += level * level
          count++
        }
      }
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0) throw new KernelError('unavailable', '无法测量响度，请检查声音素材和 FFmpeg')
  if (!count) return
  // A relative gate 10 dB below the first pass keeps quiet room tone and pauses out of the target level.
  const threshold = Math.max(0.0005, Math.sqrt(energy / count / 10))
  energy = count = 0
  for (const level of levels) {
    if (level < threshold) continue
    energy += level * level
    count++
  }
  const rms = Math.sqrt(energy / count)
  const gain = locked ? (item.master?.gain ?? 1) : Math.min(8, 10 ** (target[trackOf(item)] / 20) / rms, 0.55 / peak)
  if (speech && voice) {
    let last: Interval | undefined
    for (const [i, level] of levels.entries()) {
      if (level < rms / 10 || level * gain * volumeAt(i) < 0.006) continue
      const start = item.start + Math.floor(i * step)
      const end = item.start + Math.min(item.frames, Math.ceil((i + 1) * step))
      if (last && last.end >= start) last.end = end
      else {
        last = { start, end }
        voice.push(last)
      }
    }
  }
  if (!locked) return { gain, denoise: speech, enhance: speech }
}

/** A single envelope for all speakers: overlapping words and short breaths must not pump the music. */
function duckCurve(spans: Interval[], fps: number): Keyframe[] {
  const attack = Math.max(1, Math.round(0.12 * fps))
  const release = Math.max(1, Math.round(0.32 * fps))
  const keys: Keyframe[] = []
  spans.sort((a, b) => a.start - b.start)
  for (let i = 0; i < spans.length; i++) {
    const { start } = spans[i]!
    let { end } = spans[i]!
    while (i + 1 < spans.length && spans[i + 1]!.start <= end + release + attack) end = Math.max(end, spans[++i]!.end)
    if (start) keys.push({ frame: Math.max(0, start - attack), volume: 1 })
    keys.push({ frame: start, volume: 0.3 }, { frame: end, volume: 0.3 }, { frame: end + release, volume: 1 })
  }
  return keys
}

export async function mixCut(input: FinishInput) {
  const { cut, resolve, runtime, signal } = input
  const { clips, sounds } = laidOut(cut)
  const channels: { item: Audio; locked: boolean }[] = []
  const add = (item: Audio, locked: boolean) => {
    const track = trackOf(item)
    if (audible(cut, track) && hasGain(item)) channels.push({ item, locked: locked || cut.locked.includes(track) })
  }
  for (const items of [clips.values(), cut.overlays ?? []]) {
    for (const clip of items) {
      if (!clip.excluded && clip.source?.kind === 'video') add(clip, !!clip.protected || cut.locked.includes('picture'))
    }
  }
  for (const { item, played } of sounds.values()) {
    if (!played) continue
    const own = !item.source && typeof item.start !== 'number' && clips.get(item.start[0])
    add(played, !!own && !!own.protected)
  }

  const notices = new Set<string>()
  const updates = new Map<string, Master>()
  const files = new Map<string, { path: string; mono: boolean } | null>()
  const voice: Interval[] = []
  const ducking = channels.some(({ item, locked }) => !locked && trackOf(item) === 'music')
  let tools: FilmRuntime | undefined
  for (const { item, locked } of channels) {
    signal.throwIfAborted()
    if (locked) {
      notices.add('锁定或受保护的片段保留原混音')
      if (!ducking || trackOf(item) !== 'dialogue') continue
    }
    const { asset, name } = item.source!
    const known = files.get(asset)
    if (known === null) continue
    const path = known?.path ?? (await resolve(asset))
    if (!path) {
      notices.add(`找不到「${name}」的素材，已跳过`)
      files.set(asset, null)
      continue
    }
    tools ??= await runtime()
    if (!known) {
      const file = await probe(tools, path, signal)
      if (!file?.audio) {
        notices.add(file ? `「${name}」没有音轨，已跳过` : `无法读取「${name}」，已跳过`)
        files.set(asset, null)
        continue
      }
      files.set(asset, { path, mono: file.mono })
    }
    const audio =
      item.retime?.reverse || item.retime?.curve
        ? await prepareSound({ ...input, runtime: tools }, item, path, files.get(asset)!.mono, cut.fps)
        : { path, item }
    const master = await measure(tools, signal, audio.path, audio.item, cut.fps, locked, ducking ? voice : undefined)
    if (master) updates.set(item.id, master)
    else if (!locked) notices.add(`「${name}」所用区间没有可测量的声音，已跳过`)
  }
  signal.throwIfAborted()
  if (!channels.length) notices.add('剪辑中没有可听的声音')
  if (!updates.size) return { cut, notices: [...notices] }
  if (voice.length) {
    const keys = duckCurve(voice, cut.fps)
    for (const { item, start } of sounds.values()) {
      const master = updates.get(item.id)
      if (!master || item.track !== 'music') continue
      // The stored local origin may precede frame zero or the beginning of the source file.
      const duck = sliceKeys(keys, start, item.frames)
      if (duck.some((key) => key.volume !== 1)) master.duck = duck
    }
  }
  const apply = <T extends FilmClip | SoundClip>(item: T): T => {
    const master = updates.get(item.id)
    return master ? { ...item, master } : item
  }
  return {
    cut: { ...cut, clips: cut.clips.map(apply), sounds: cut.sounds.map(apply), ...(cut.overlays && { overlays: cut.overlays.map(apply) }) },
    notices: [...notices],
  }
}
