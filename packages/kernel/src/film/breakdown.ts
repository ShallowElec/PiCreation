import type { BreakdownOp } from '../shared/breakdown'
import type { CreationPoint } from '../shared/filmCreation'
import { lockText } from '../shared/editCut'
import { unedited } from '../shared/followCut'
import { mediaKindOf } from '../shared/mediaId'
import type { ProductionResult } from '../shared/production'
import type { FilmRange } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { wordsIn } from '../shared/shotLength'
import { emptyShot } from '../shared/shotTable'
import { unlinkTemplates } from '../shared/templates'
import {
  captionLines,
  clipAt,
  endOf,
  filmLength,
  pictureLength,
  playedCut,
  type Cut,
  type FilmClip,
  type PlayedCut,
  type SoundClip,
} from '../shared/timeline'
import { arrangeRanges } from '../shared/transcriptEdit'
import type { ProductionInput } from './productionInput'
import { probe } from './render'
import { analysisRuntime } from './visualAnalysis'

const maxShots = 4096
const maxVersions = 128

/** The same project clock as videoFrames, without padding the last frame. Count every decoded picture, but only stream cut points. */
async function detect(input: ProductionInput, path: string, threshold: number, minimum: number) {
  const { signal, cut } = input
  const runtime = analysisRuntime(await input.runtime())
  const file = await probe(runtime, path, signal)
  signal.throwIfAborted()
  if (!file?.width || !file.height) throw new KernelError('invalid', '无法读取原片画面，请检查视频文件')
  const expected = (file.pictureEnd || file.duration) * cut.fps
  const capacity = 10_000_000 - pictureLength(cut)
  const starts: number[] = []
  let frames = 0
  const graph = [
    `settb=AVTB,setpts=PTS-0.001/TB,fps=${cut.fps}:start_time=0:round=up,scale=160:90:flags=area,format=rgb24,split[all][detect]`,
    `[detect]select='eq(n,0)+gte(scene,${threshold})',metadata=mode=print:key=lavfi.scene_score:file=-,nullsink`,
    '[all]null',
  ].join(';')
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    timeoutMs: 3_600_000,
    log: { skip: true },
    args: [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-nostats',
      '-progress',
      'pipe:2',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-i',
      path,
      '-map',
      '0:V:0',
      '-vf',
      graph,
      '-fps_mode',
      'passthrough',
      '-frames:v',
      String(Math.max(1, capacity + 1)),
      '-f',
      'null',
      '-',
    ],
    onLine(stream, line) {
      if (stream === 'stderr') {
        const count = /^frame=\s*(\d+)$/.exec(line)
        if (count) {
          frames = Number(count[1])
          input.progress(Math.min(0.98, frames / expected))
        }
      } else if (starts.length <= maxShots + 1) {
        // pts_time rounds to six significant digits. At feature length that can be several project frames off.
        const match = /^frame:\s*\d+\s+pts:\s*(\d+)\s/.exec(line)
        if (match && Number(match[1]) - (starts.at(-1) ?? -minimum) >= minimum) starts.push(Number(match[1]))
      }
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0 || starts[0] !== 0 || !frames)
    throw new KernelError('unavailable', '无法完整检测镜头，请检查视频编码和 FFmpeg 的场景检测功能')
  if (frames > capacity) throw new KernelError('invalid', '添加后将超出时间线上限，请选用较短的视频')
  if (starts.length > 1 && frames - starts.at(-1)! < minimum) starts.pop()
  if (starts.length > maxShots) throw new KernelError('invalid', `一次最多拆出 ${maxShots} 个镜头，请提高阈值或最短镜长`)
  return { starts, frames, duration: file.pictureEnd || Math.min(file.duration, frames / cut.fps) }
}

async function shots(input: ProductionInput, op: Extract<BreakdownOp, { action: 'shots' }>): Promise<ProductionResult> {
  const { episode, cut } = input
  if (cut.locked.includes('picture')) throw new KernelError('invalid', lockText('picture'))
  const video = input.media().find(({ ref }) => ref === op.ref)?.source
  if (video?.kind !== 'video' || mediaKindOf(video.asset) !== 'video') throw new KernelError('invalid', '请从项目素材中选择原片视频')
  const path = await input.resolve(video.asset)
  if (!path) throw new KernelError('not-found', '找不到原片文件，请重新关联素材')
  const minimum = op.minFrames ?? Math.max(1, Math.round(cut.fps * 0.3))
  const { starts, frames, duration } = await detect(input, path, op.threshold ?? 0.3, minimum)
  const source = { ...video, duration }
  const { follows: _follows, ...base } = cut
  const at = pictureLength(cut)
  const board = [...(cut.board ?? [])]
  const clips = [...cut.clips]
  const shots = [...episode.story.shots]
  const used = new Set(shots.map((shot) => shot.number))
  const points: CreationPoint[] = []
  let number = shots.length
  for (const [index, inFrame] of starts.entries()) {
    const end = starts[index + 1] ?? frames
    const length = end - inFrame
    const id = input.newId()
    do number++
    while (used.has(String(number)))
    const action = `${video.name} · 镜头 ${number}`
    const location = `原片第 ${inFrame}–${end - 1} 帧 · ${cut.fps} fps`
    shots.push({
      ...emptyShot(String(number)),
      id,
      action,
      source: location,
      imageIds: [],
      held: true,
      duration: `${Number((length / cut.fps).toFixed(3))}s`,
    })
    board.push({ id, frames: length })
    clips.push({
      id,
      shotId: id,
      name: action,
      source,
      inFrame,
      frames: length,
      speed: 1,
      volume: 1,
      fit: 'contain',
      transition: 'cut',
      transitionFrames: 0,
    })
    points.push({ frame: at + inFrame, end: at + end, item: id, label: `镜头 ${number} · ${location}` })
  }
  const notices = [
    `按画面变化检测到 ${starts.length} 个镜头，共 ${frames} 帧。追加到分镜表和主画面片尾，保留剧本原文和已有分镜。`,
    '沿用原片和原声，不重编码。闪光或渐变可能产生误判，请在切点处预览。',
  ]
  if (filmLength(playedCut(cut)) > at) notices.push('现有声音、字幕或叠加画面超出主画面片尾，原位置不动，会与新增镜头重叠。')
  if (episode.cuts.some((other) => other.id !== cut.id && unedited(other)))
    notices.push('跟随分镜表的首版也会显示新增镜头；原片剪裁只写入当前剪辑。')
  return { cut: { ...base, clips, board }, story: { ...episode.story, shots }, points, notices }
}

type Timed = { start: number; frames: number }
type Landmark = { frame: number; weight: number; label: string }

/** Two abutting cues leave a legal cut between them. Overlapping cues must travel together, even on different tracks. */
function merged(items: Timed[]) {
  const blocks: Timed[] = []
  for (const item of items.sort((a, b) => a.start - b.start)) {
    const last = blocks.at(-1)
    if (last && item.start < endOf(last)) last.frames = Math.max(endOf(last), endOf(item)) - last.start
    else blocks.push({ start: item.start, frames: item.frames })
  }
  return blocks
}

function seams(input: ProductionInput, played: PlayedCut, range: FilmRange) {
  const guards: Timed[] = []
  const choices: Landmark[] = []
  const mark = (frame: number, weight: number, label: string) => {
    if (frame > range.start && frame < range.end) choices.push({ frame, weight, label })
  }
  for (const chapter of played.chapters ?? []) {
    mark(chapter.start, 0.35, chapter.kind === 'chapter' ? '章节起点' : '标记')
    if (chapter.kind === 'chapter') mark(endOf(chapter), 0.35, '章节终点')
  }
  const lines = captionLines(played)
  const voiced = new Set(played.captions.flatMap((cue) => (!cue.lane && cue.soundId && cue.text.trim() ? cue.soundId : [])))
  const subtitles = merged(lines.filter((line) => !line.soundId))
  let dialogue = false
  const speech = (item: Timed) => {
    if (item.start >= range.end || endOf(item) <= range.start) return
    dialogue = true
    guards.push(item)
    mark(item.start, 0.12, '对白前')
    mark(endOf(item), 0.2, '对白后')
  }
  for (const line of lines) speech(line)
  for (const sound of played.sounds) {
    if (sound.track !== 'dialogue' || voiced.has(sound.id)) continue
    // An imported subtitle track can time a continuous recording without being linked to the file.
    const cue = clipAt(subtitles, sound.start)
    if (cue && cue.start < endOf(sound)) continue
    if (sound.source.kind === 'audio' || sound.transcript?.trim()) speech(sound)
  }
  const spoken = new Set(input.episode.story.shots.flatMap((shot) => (wordsIn(shot.sound).length ? shot.id : [])))
  const timed = spoken.size ? merged(lines) : []
  for (const clip of played.clips) {
    mark(clip.start, 0.18, '镜头切点')
    if (clip.protected) guards.push(clip)
    else if (clip.shotId && spoken.has(clip.shotId)) {
      const cue = clipAt(timed, clip.start)
      if (!cue || cue.start >= endOf(clip)) speech(clip)
    }
    if (clip.transitionFrames && clip.transition !== 'cut' && clip.transition !== 'match') {
      const span = Math.min(clip.transitionFrames, clip.frames)
      guards.push({ start: Math.max(0, clip.start - span), frames: Math.min(span, clip.start) + span })
    }
  }
  for (const overlay of played.overlays ?? []) if (overlay.protected) guards.push(overlay)
  const blocks = merged(guards)
  const safe = (frame: number) => {
    const next = clipAt(blocks, frame)
    return !next || frame <= next.start
  }
  if (!safe(range.start) || !safe(range.end)) throw new KernelError('invalid', '选区截断了对白、转场或受保护的镜头，请重新选择起止帧')
  for (const block of blocks) {
    mark(block.start, 0, '完整片段前')
    mark(endOf(block), 0, '完整片段后')
  }
  return { safe, choices: choices.filter((item) => safe(item.frame)), dialogue }
}

/** A split at an odd frame of a 1.5× take needs the sub-frame phase normally used for a speed ramp. */
function exactClock<T extends FilmClip | SoundClip>(items: T[]): T[] {
  const fractional = (item: T) => !item.retime && !Number.isInteger(item.speed ?? 1) && !('protected' in item && item.protected)
  return items.some(fractional) ? items.map((item) => (fractional(item) ? { ...item, retime: {} } : item)) : items
}

function shorts(input: ProductionInput, op: Extract<BreakdownOp, { action: 'shorts' }>): ProductionResult {
  const { cut, episode } = input
  const played = playedCut(cut)
  const total = filmLength(played)
  const range = op.range ?? { start: 0, end: total }
  const target = Math.round(op.seconds * cut.fps)
  if (!total || range.end > total) throw new KernelError('invalid', '请在剪辑中选择有效范围')
  if (range.end - range.start <= target) throw new KernelError('invalid', '选段不长于单条目标时长，请选择更长的范围或缩短目标时长')
  const { safe, choices, dialogue } = seams(input, played, range)
  const parts: (FilmRange & { label: string })[] = []
  let start = range.start
  while (range.end - start > target * (parts.length ? 1.2 : 1)) {
    // Share a short tail between the last two versions instead of creating a fragment of just a few frames.
    const remaining = range.end - start
    const ideal = start + (remaining < 1.5 * target ? Math.round(remaining / 2) : target)
    let best = safe(ideal) ? { frame: ideal, label: '目标时长' } : undefined
    let score = best ? 0 : Infinity
    for (const point of choices) {
      if (point.frame <= start) continue
      const edge = Math.min(point.frame - start, range.end - point.frame)
      const cost = Math.abs(point.frame - ideal) - target * point.weight + Math.max(0, target / 3 - edge)
      if (cost < score) {
        score = cost
        best = point
      }
    }
    if (!best) break
    parts.push({ start, end: best.frame, label: best.label })
    if (parts.length >= maxVersions) throw new KernelError('invalid', `一次最多拆出 ${maxVersions} 条短片，请缩小范围或延长目标时长`)
    start = best.frame
  }
  if (!parts.length) throw new KernelError('invalid', '找不到不截断对白、转场或受保护镜头的切点，请先细分对白或调整选段')
  parts.push({ start, end: range.end, label: '选段结束' })
  const used = new Set(episode.cuts.map((version) => version.name))
  const source = {
    ...cut,
    clips: exactClock(cut.clips),
    sounds: exactClock(cut.sounds),
    ...(cut.overlays && { overlays: exactClock(cut.overlays) }),
  }
  const points: CreationPoint[] = []
  let number = 0
  const versions = parts.map(({ start, end, label }, i): Cut => {
    input.signal.throwIfAborted()
    const { follows: _follows, ...part } = unlinkTemplates(arrangeRanges(source, [{ start, end }], input.newId))
    if (filmLength(playedCut(part)) !== end - start) throw new KernelError('invalid', '短片边界落在空白处，请调整片尾或选段范围')
    let name: string
    do name = `${cut.name.slice(0, 110)} · 短片 ${String(++number).padStart(2, '0')}`
    while (used.has(name))
    const clips = part.clips.map((clip) => {
      if (!clip.follows || !clip.source) return clip
      const { follows: _follows, ...pinned } = clip
      return pinned
    })
    points.push({ frame: start, end, label: `${name} · ${end - start} 帧 · ${label}` })
    input.progress((i + 1) / parts.length)
    return { ...part, id: input.newId(), name, clips }
  })
  const notices = [`新增 ${versions.length} 条独立短片，保留原剪辑及各轨道相对时间。以 ${op.seconds} 秒为目标，优先章节、标记和完整对白。`]
  if (!dialogue) notices.push('未找到对白时间信息，未自动转写，请试听切点。')
  if (cut.templateLinks?.length) notices.push('短片保留模板内容，不再跟随原模板更新。')
  return { versions, points, notices }
}

export async function breakdown(input: ProductionInput, op: BreakdownOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  return op.action === 'shots' ? shots(input, op) : shorts(input, op)
}
