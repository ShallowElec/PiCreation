import { setImmediate as turn } from 'node:timers/promises'
import { editCut, lockText } from '../shared/editCut'
import { sliceSpatial } from '../shared/filmClocks'
import { motionAt } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import type { Spatial } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { spatialAt, type SoundSyncOp } from '../shared/soundSync'
import { positionAt } from '../shared/textAnimation'
import {
  detached,
  endOf,
  filmLength,
  laidOut,
  playedCut,
  type Cut,
  type FilmClip,
  type FilmSource,
  type PlayedClip,
  type PlayedCut,
  type PlayedSound,
  type SoundClip,
} from '../shared/timeline'
import { fittedBox, followBox, monitorPoint } from './followMotion'
import type { ProductionInput } from './productionInput'
import { playingSound, syncRate, syncWave } from './workingSound'

type Item = PlayedSound | PlayedClip
type Align = Extract<SoundSyncOp, { action: 'align' }>

function editable(cut: Cut, item: Item) {
  const track = 'track' in item ? item.track : 'dialogue'
  if (cut.locked.includes(track)) throw new KernelError('refused', lockText(track))
  let picture: FilmClip | undefined
  if ('track' in item) {
    const { start } = cut.sounds.find((s) => s.id === item.id)!
    if (typeof start !== 'number') picture = cut.clips.find((c) => c.id === start[0])
  } else {
    if (cut.locked.includes('picture')) throw new KernelError('refused', lockText('picture'))
    if (detached(cut).has(item.id)) throw new KernelError('invalid', '镜头原声已分离，请选择分离后的声音片段')
    picture = item
  }
  if (picture?.protected) throw new KernelError('refused', '请先解除对应镜头的保护')
}

function envelope(samples: Int16Array, hop: number) {
  const levels = new Float32Array(Math.floor(samples.length / hop))
  for (let i = 0; i < levels.length; i++) {
    let energy = 0
    for (let n = i * hop; n < (i + 1) * hop; n++) energy += samples[n]! ** 2
    levels[i] = Math.sqrt(energy / hop)
  }
  return levels
}

/** Normalized cross-correlation over the overlap only. A positive lag means the recorder started later. */
function correlation(a: Float32Array | Int16Array, b: Float32Array | Int16Array, lag: number, stride = 1) {
  const start = Math.max(0, lag)
  const end = Math.min(a.length, b.length + lag)
  const count = Math.ceil((end - start) / stride)
  let x = 0,
    y = 0,
    xx = 0,
    yy = 0,
    xy = 0
  for (let i = start; i < end; i += stride) {
    const left = a[i]!,
      right = b[i - lag]!
    x += left
    y += right
    xx += left * left
    yy += right * right
    xy += left * right
  }
  const vx = xx - (x * x) / count,
    vy = yy - (y * y) / count
  // Ignore silence, constant tones and fluctuations below a couple of PCM quantization steps.
  return vx > count * 4 && vy > count * 4 ? (xy - (x * y) / count) / Math.sqrt(vx * vy) : 0
}

/** Search RMS contours first (robust to room colour and mic polarity), then refine distinct peaks on the actual waveform. */
async function match(a: Int16Array, b: Int16Array, seconds: number, signal: AbortSignal) {
  const shorter = Math.min(a.length, b.length)
  if (shorter < syncRate / 4) return
  // Bound the total number of coarse products even for a five-minute search in both directions.
  const hop = Math.max(syncRate / 100, Math.ceil(Math.sqrt(a.length * b.length) / 8000))
  const left = envelope(a, hop),
    right = envelope(b, hop)
  const minimum = Math.floor(Math.min(syncRate, Math.max(syncRate / 4, shorter / 5)) / hop)
  const limit = Math.floor(seconds * syncRate)
  const first = Math.max(minimum - right.length, -Math.ceil(limit / hop))
  const last = Math.min(left.length - minimum, Math.ceil(limit / hop))
  const scores = new Float32Array(last - first + 1)
  for (let lag = first; lag <= last; lag++) {
    if ((lag - first) % 512 === 0) {
      await turn()
      signal.throwIfAborted()
    }
    scores[lag - first] = correlation(left, right, lag)
  }
  const peaks: { lag: number; score: number }[] = []
  const radius = Math.max(2, Math.ceil((0.08 * syncRate) / hop))
  for (let peak = 0; peak < 4; peak++) {
    let best = 0
    for (let i = 1; i < scores.length; i++) if (scores[i]! > scores[best]!) best = i
    const contour = scores[best]!
    if (contour <= 0) break
    scores.fill(0, Math.max(0, best - radius), best + radius + 1)
    const centre = (best + first) * hop
    let lag = centre,
      waveform = 0
    const stride = Math.max(1, Math.ceil(shorter / 12_000))
    for (let i = Math.max(-limit, centre - hop); i <= Math.min(limit, centre + hop); i++) {
      const strength = Math.abs(correlation(a, b, i, stride))
      if (strength > waveform) {
        waveform = strength
        lag = i
      }
    }
    // Two microphones can have little phase coherence, even with a very clear shared speech envelope.
    if (waveform < 0.25) lag = Math.min(limit, Math.max(-limit, centre))
    peaks.push({ lag, score: 0.85 * Math.max(contour, waveform) + 0.15 * Math.min(contour, waveform) })
    await turn()
    signal.throwIfAborted()
  }
  peaks.sort((a, b) => b.score - a.score)
  const winner = peaks[0]
  if (!winner) return
  const margin = winner.score - (peaks[1]?.score ?? 0)
  return { lag: winner.lag, confidence: Math.min(1, winner.score) * Math.min(1, margin / 0.15) }
}

function recordingFor(input: ProductionInput, playing: PlayedCut, { recording, reference }: Align): PlayedSound | FilmSource {
  const { cut } = input
  if ('ref' in recording) {
    if (cut.locked.includes('dialogue')) throw new KernelError('refused', lockText('dialogue'))
    const source = input.media().find((entry) => entry.ref === recording.ref)?.source
    if (source?.kind !== 'audio') throw new KernelError('invalid', '请从本项目选择外录音频')
    return source
  }
  const sound = playing.sounds.find((s) => s.id === recording.id)
  const original = cut.sounds.find((s) => s.id === recording.id)
  if (reference === recording.id || !sound || original?.source?.kind !== 'audio')
    throw new KernelError('invalid', '请选择另一段正在播放的外录音频')
  if (sound.group) throw new KernelError('refused', '请先解除录音编组，避免改变组内同步')
  editable(cut, sound)
  return sound
}

async function align(input: ProductionInput, op: Align, playing: PlayedCut): Promise<ProductionResult> {
  const { cut, signal } = input
  const guide = playingSound(playing, op.reference)
  const recording = recordingFor(input, playing, op)
  const limit = op.maxOffsetSeconds ?? 30
  const head = limit + 20
  const a = await syncWave(input, guide, head)
  input.progress(0.35)
  const b = await syncWave(input, recording, head)
  input.progress(0.7)
  const offset = await match(a.samples, b.samples, limit, signal)
  const item = b.item
  if (!('track' in item)) throw new KernelError('invalid', '请选择外录音频')
  const notices: string[] = []
  if (Math.max(guide.frames, item.frames) > head * cut.fps) notices.push(`使用两段素材各自开头最多 ${head} 秒匹配。`)
  if (!offset) return { notices: [...notices, '未找到共同波形（置信度 0%），请选取至少 0.25 秒且有明显声音变化的片段。'], points: [] }
  const frames = Math.sign(offset.lag) * Math.round((Math.abs(offset.lag) * cut.fps) / syncRate)
  const target = guide.start + frames
  const start = Math.max(0, target),
    skip = start - target
  const label = `录音相对参考起点偏移 ${frames > 0 ? '+' : ''}${frames} 帧（实测 ${Math.round((offset.lag * 1000) / syncRate)} 毫秒），匹配置信度 ${Math.round(offset.confidence * 100)}%`
  notices.push(label)
  const frame = Math.max(start, guide.start)
  const end = Math.min(endOf(guide), target + item.frames)
  if (offset.confidence < 0.6 || frame >= end)
    return { notices: [...notices, '匹配不够明确，未改动剪辑。请缩小搜索范围或改选含独特瞬态的片段。'], points: [] }
  let next = cut
  if ('asset' in recording) {
    next = editCut(cut, { type: 'addSound', sound: { ...item, start, inFrame: skip, frames: item.frames - skip } })
    if (cut.sync.includes('dialogue') && cut.clips.some((c) => c.id === guide.id))
      next = editCut(next, { type: 'linkSound', sound: item.id, clip: guide.id })
  } else {
    if (skip) next = editCut(next, { type: 'trimSound', sound: item.id, start: item.start + skip })
    next = editCut(next, { type: 'moveSound', sound: item.id, start })
  }
  if (skip) notices.push(`录音前 ${skip} 帧早于时间线起点，已无损裁去。`)
  if (target + item.frames > filmLength(playing)) notices.push('录音尾部超出原剪辑时长，已保留，请复核结尾。')
  return { cut: next, notices, points: [{ frame, end, item: item.id, label }] }
}

async function follow(
  input: ProductionInput,
  op: Extract<SoundSyncOp, { action: 'follow' }>,
  item: Item,
  playing: PlayedCut,
): Promise<Spatial> {
  const { cut } = input
  const picture = playing.clips.find((c) => c.id === op.picture) ?? playing.overlays?.find((c) => c.id === op.picture)
  if (!picture?.source) throw new KernelError('invalid', '请选择正在播放的画面')
  const start = Math.max(item.start, picture.start),
    end = Math.min(endOf(item), endOf(picture))
  if (start >= end) throw new KernelError('invalid', '声音与画面没有重叠时间')
  const box = op.box && op.frame !== undefined ? fittedBox(cut, picture, op.box, op.frame) : op.box
  const path = box ? await followBox(input, picture.id, box, op.frame) : []
  input.signal.throwIfAborted()
  const first = start - picture.start,
    last = end - picture.start - 1
  const times = new Set([first, last])
  const add = (frame: number) => {
    if (frame > first && frame < last) times.add(frame)
  }
  for (const point of path) add(point.frame)
  if (['push', 'pull', 'zoom'].includes(picture.transition)) add(picture.transitionFrames)
  for (const key of picture.keyframes ?? []) {
    if (key.x !== undefined || key.scale !== undefined || key.rotation !== undefined) add(key.frame)
    if (times.size > 128) throw new KernelError('invalid', '画面运动关键帧过密，请先拆分片段')
  }
  const before = item.spatial ?? { pan: 0, distance: 0 }
  const from = start - item.start,
    to = end - item.start
  const keys = before.keys?.filter((key) => key.frame < from - 1) ?? []
  if (from) keys.push({ frame: from - 1, ...spatialAt(before, from - 1) })
  const tail = before.keys?.filter((key) => key.frame > to) ?? []
  if (to < item.frames) tail.unshift({ frame: to, ...spatialAt(before, to) })
  if (op.distance === undefined) for (const key of before.keys ?? []) add(key.frame + item.start - picture.start)
  // Sample eased camera moves between their authored endpoints, but never discard a tracked point.
  const steps = Math.min(last - first, 64, 128 - times.size - keys.length - tail.length)
  if (picture.keyframes?.length) for (let i = 1; i < steps; i++) add(first + Math.round(((last - first) * i) / steps))
  for (const local of [...times].sort((a, b) => a - b)) {
    const frame = local + picture.start - item.start
    const point = path.length ? positionAt(path, local) : { frame: local, x: 0.5, y: 0.5 }
    const pan = 2 * monitorPoint(cut, picture, point).x - 1
    const distance = op.distance ?? spatialAt(before, frame).distance
    // Doubling the apparent subject size brings it about 6 dB closer.
    const near = Math.log2(motionAt(picture, local).scale) / 3
    keys.push({ frame, pan: Math.max(-1, Math.min(1, pan)), distance: Math.max(0, Math.min(1, distance - near)) })
  }
  keys.push(...tail)
  if (keys.length > 128) throw new KernelError('invalid', '保留原有声像后超过 128 个关键帧，请先拆分声音片段')
  const { pan, distance } = from ? before : keys[0]!
  return { pan, distance, keys }
}

export async function soundSync(input: ProductionInput, op: SoundSyncOp): Promise<ProductionResult> {
  const { cut } = input
  input.signal.throwIfAborted()
  const playing = playedCut(cut)
  if (op.action === 'align') return align(input, op, playing)
  const item = playingSound(playing, op.id)
  editable(cut, item)
  const spatial = op.action === 'follow' ? await follow(input, op, item, playing) : op.spatial
  if (spatial.keys?.some((key) => key.frame >= item.frames)) throw new KernelError('invalid', '声像关键帧超出片段时长')
  const apply = <T extends FilmClip | SoundClip>(original: T): T => {
    if (original.id !== item.id) return original
    const placed = { ...original }
    if (!spatial.pan && !spatial.distance && !spatial.keys?.length) delete placed.spatial
    else {
      // A J-cut may have a hidden head. Its stored automation must stay on that earlier clock.
      const offset = 'track' in item ? item.start - laidOut(cut).sounds.get(item.id)!.start : 0
      placed.spatial = offset ? sliceSpatial(spatial, -offset, offset + item.frames) : spatial
    }
    return placed
  }
  const next =
    'track' in item
      ? { ...cut, sounds: cut.sounds.map(apply) }
      : 'lane' in item
        ? { ...cut, overlays: cut.overlays!.map(apply) }
        : { ...cut, clips: cut.clips.map(apply) }
  const label = op.action === 'follow' ? '声像跟随画面' : '调整声像与距离'
  return {
    cut: next,
    notices: [`${label} · ${spatial.keys?.length ?? 0} 个声像关键帧`],
    points: [{ frame: item.start, end: endOf(item), item: item.id, label }],
  }
}
