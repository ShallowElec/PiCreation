/** Only measurements cross from the reference to the edit. No reference frames become project assets. */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { CreateOf, Creation, CreationPoint } from '../shared/filmCreation'
import { neutralGrade } from '../shared/finish'
import { mediaKindOf } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import { endOf, filmLength, framesLeft, playedCut, settled, type Cut, type FilmClip, type PlayedClip } from '../shared/timeline'
import type { ComposeInput } from './compose'
import { hasGain, probe, type FilmRuntime } from './render'
import { analysisRuntime, focalRegion, match, measure, measureGrid, sample, times } from './visualAnalysis'

const width = 40
const height = 24
const bytes = width * height * 4
export const referenceRate = 10
const rate = referenceRate
const limit = rate * 60 * 20
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n))
const transitionName = { cut: '硬切', fade: '淡黑', dissolve: '叠化' }
type Boundary = { start: number; transition: keyof typeof transitionName; span: number }
type Shot = Boundary & {
  index: number
  end: number
  colour: ReturnType<typeof measure>
  focus: ReturnType<typeof focalRegion>
  motion: number
  move?: { x: number; y: number; zoom: number }
}
type Target = { clip: PlayedClip; shot: Shot; index: number; weight?: number }

async function decode(input: ComposeInput, path: string, runtime: FilmRuntime) {
  const { signal } = input
  const file = await probe(runtime, path, signal)
  signal.throwIfAborted()
  if (!file?.width || !file.height) throw new KernelError('invalid', '无法读取参考视频的画面，请检查视频文件')
  const duration = file.pictureEnd || file.duration
  const count = Math.min(limit + 1, Math.ceil(duration * rate) + 2)
  if (duration > limit / rate) throw new KernelError('invalid', '参考视频超过 20 分钟，请选择较短的片段')
  await input.room(count * bytes)
  const target = join(input.dir, 'reference.rgba')
  const hd = !file.tagged && file.height >= 720 ? ':in_color_matrix=bt709' : ''
  try {
    // Do not pad the tail: measure decoded picture time, not the duration of the soundtrack or the media card.
    const filters = `setpts=PTS-STARTPTS,fps=${rate}:start_time=0:round=up,scale=${width}:${height}:flags=area${hd},format=rgba`
    const result = await runtime.process.run({
      name: 'FFmpeg',
      command: runtime.ffmpeg,
      signal,
      timeoutMs: 600_000,
      args: [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-threads',
        '1',
        '-i',
        path,
        '-map',
        '0:V:0',
        '-vf',
        filters,
        '-frames:v',
        String(count),
        '-threads',
        '1',
        '-f',
        'rawvideo',
        target,
      ],
    })
    signal.throwIfAborted()
    if (result.code !== 0) throw new KernelError('unavailable', '提取参考画面失败，请检查 FFmpeg 和视频编码')
    const data = await readFile(target, { signal })
    if (!data.length || data.length % bytes || data.length >= count * bytes)
      throw new KernelError('invalid', '参考视频画面为空或时长异常，无法可靠分析')
    return { data, audio: file.audio }
  } finally {
    await rm(target, { force: true })
  }
}

/** A sharp peak suggests a cut; a sustained change with a black valley or a direct blend suggests a transition. */
function shotsOf(data: Buffer, movement: boolean): Shot[] {
  const count = data.length / bytes
  const gap = (a: number, b: number) => {
    let total = 0
    for (let p = a * bytes, q = b * bytes; p < (a + 1) * bytes; p += 4, q += 4)
      total += Math.abs(data[p]! - data[q]!) + Math.abs(data[p + 1]! - data[q + 1]!) + Math.abs(data[p + 2]! - data[q + 2]!)
    return total / (width * height * 3 * 255)
  }
  const change = new Float32Array(count + 1)
  const light = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    if (i) change[i] = gap(i - 1, i)
    let sum = 0
    for (let p = i * bytes; p < (i + 1) * bytes; p += 4) sum += data[p]! + data[p + 1]! + data[p + 2]!
    light[i] = sum / (width * height * 3 * 255)
  }
  const boundaries: Boundary[] = [{ start: 0, transition: 'cut', span: 0 }]
  const abrupt = (i: number) => change[i]! > 0.13 && change[i]! > 2 * Math.max(change[i - 1]!, change[i + 1]!)
  for (let i = 1; i < count;) {
    if (abrupt(i)) {
      boundaries.push({ start: i++, transition: 'cut', span: 0 })
      continue
    }
    if (change[i]! < 0.018) {
      i++
      continue
    }
    const from = i - 1
    let dark = from,
      total = 0
    while (i < count && change[i]! >= 0.018 && !abrupt(i)) {
      if (light[i]! < light[dark]!) dark = i
      total += change[i++]!
    }
    const to = i - 1
    const span = to - from
    if (span < 2 || span > rate * 2 || total < 0.14) continue
    if (light[dark]! < 0.055 && Math.min(light[from]!, light[to]!) > 0.14 && span >= 4)
      boundaries.push({ start: dark, transition: 'fade', span: Math.min(dark - from, to - dark) })
    else if (span >= 3 && light[dark]! >= 0.055 && gap(from, to) > 0.8 * total)
      boundaries.push({ start: Math.round((from + to) / 2), transition: 'dissolve', span })
  }
  return boundaries.map((boundary, i) => {
    const end = boundaries[i + 1]?.start ?? count
    const at = (frame: number) => ({ frame, pixels: data.subarray(frame * bytes, (frame + 1) * bytes) })
    const middle = at(Math.floor((boundary.start + end) / 2))
    const focus = focalRegion(middle, width, height)
    const span = end - boundary.start
    let motion = 0
    let move: Shot['move']
    if (movement && span > 1) {
      for (let t = boundary.start + 1; t < end; t++) motion += change[t]!
      motion /= span - 1
      if (focus && span >= 5) {
        const margin = Math.floor(span / 5)
        const a = focalRegion(at(boundary.start + margin), width, height)
        const b = focalRegion(at(end - margin - 1), width, height)
        // A persistent, approximately linear shift is a crop cue, not proof that the camera moved.
        if (a && b && Math.hypot(focus.x - (a.x + b.x) / 2, focus.y - (a.y + b.y) / 2) < 0.07)
          move = { x: b.x - a.x, y: b.y - a.y, zoom: Math.sqrt(b.area / a.area) }
      }
    }
    return { ...boundary, index: i, end, colour: measureGrid([middle], width, height), focus, motion, ...(move && { move }) }
  })
}

const seconds = (samples: number) => `${(samples / rate).toFixed(1)} 秒`
function evidence({ start, end, transition, span, colour, focus }: Shot, i: number) {
  const timing = `参考 ${i + 1} · 约 ${seconds(start)}–${seconds(end)}（${seconds(end - start)}）`
  const entry = i ? `疑似${transitionName[transition]}${span ? `约 ${seconds(transition === 'fade' ? span * 2 : span)}` : ''}` : '开场'
  const scene = focus
    ? `高反差区${focus.x < 0.4 ? '偏左' : focus.x > 0.6 ? '偏右' : '居中'}${focus.y < 0.4 ? '偏上' : focus.y > 0.6 ? '偏下' : ''}，约占 ${Math.round(focus.area * 100)}%`
    : '无突出色块'
  let tone = '无可见色彩'
  if (colour) {
    const green = colour.green > Math.max(colour.red, colour.blue) + 0.06
    const cast = green ? '偏绿' : colour.cast > 0.06 ? '偏暖' : colour.cast < -0.06 ? '偏冷' : '红蓝接近'
    tone = `亮度约 ${Math.round(colour.light * 100)}%，${cast}`
  }
  return `${timing} · ${entry} · 构图：${scene} · ${tone}`
}

/** Solve the cover crop for the position and area of a contrast region, without replacing camera animation. */
function framing(cut: Cut, clip: PlayedClip, samples: NonNullable<Awaited<ReturnType<typeof sample>>>, target: Shot['focus']) {
  if (
    !target ||
    clip.transform ||
    clip.keyframes?.some((k) => k.x !== undefined || k.y !== undefined || k.scale !== undefined || k.rotation !== undefined)
  )
    return
  const regions = samples.frames.map((frame) => focalRegion(frame))
  const focus = regions[Math.floor(regions.length / 2)]
  if (!focus || !regions.every((r) => r && Math.hypot(focus.x - r.x, focus.y - r.y) < 0.12)) return
  const ratio = (samples.aspect * cut.height) / cut.width
  const w = Math.max(1, ratio),
    h = Math.max(1, 1 / ratio)
  const room = (at: number, to: number) => Math.max(to / at, (1 - to) / (1 - at))
  const zoom = clamp(
    Math.max(Math.sqrt(target.area / (focus.area * w * h)), room(focus.x, target.x) / w, room(focus.y, target.y) / h),
    1,
    1.5,
  )
  const pan = (at: number, to: number, span: number) => (span <= 1 ? 0 : clamp((2 * (at * span - to)) / (span - 1) - 1, -1, 1))
  const panX = pan(focus.x, target.x, w * zoom),
    panY = pan(focus.y, target.y, h * zoom)
  if (
    clip.fit === 'cover' &&
    Math.abs((clip.zoom ?? 1) - zoom) + Math.abs((clip.panX ?? 0) - panX) + Math.abs((clip.panY ?? 0) - panY) < 0.01
  )
    return
  return { fit: 'cover' as const, zoom, panX, panY }
}

/** Keep the extra movement inside the cover crop. Both ends have room for the offset, so the interpolated path does too. */
function camera(clip: PlayedClip, move: Shot['move']): Partial<FilmClip> {
  if (!move || clip.frames < 2 || clip.fit !== 'cover' || clip.transform || clip.keyframes?.length || clip.effects?.some((fx) => fx.mask))
    return {}
  const shift = (v: number) => (Math.abs(v) < 0.06 ? 0 : clamp(v / 3, -0.045, 0.045))
  const x = shift(move.x),
    y = shift(move.y)
  const zoom = Math.abs(move.zoom - 1) < 0.12 ? 0 : clamp(move.zoom - 1, -0.14, 0.14)
  if (!x && !y && !zoom) return {}
  const cover = 1 + 2 * Math.max(Math.abs(x), Math.abs(y))
  return {
    keyframes: [
      { frame: 0, x: -x, y: -y, scale: cover - Math.min(0, zoom), ease: 'smooth' },
      { frame: clip.frames - 1, x, y, scale: cover + Math.max(0, zoom) },
    ],
  }
}

async function look(input: ComposeInput, clip: PlayedClip, shot: Shot, notices: string[]): Promise<Partial<FilmClip>> {
  const at = clip.source?.kind === 'image' && !clip.keyframes?.length ? [0] : times(clip, 3)
  const samples = await sample(input, clip, at, notices)
  if (!samples) return {}
  const framingEdit = framing(input.cut, clip, samples, shot.focus)
  const crop = { ...framingEdit, ...camera({ ...clip, ...framingEdit }, shot.move) }
  const raw = measure(input.cut, { ...clip, ...crop }, samples)
  if (!raw || raw.light < 0.005 || !shot.colour || shot.colour.light < 0.005) {
    notices.push(`「${clip.name}」或对应参考镜头过暗，未调色`)
    return crop
  }
  const grade = match(raw, shot.colour)
  const before = clip.grade ?? neutralGrade
  const changed = (['temperature', 'exposure', 'contrast', 'saturation'] as const).some((key) => Math.abs(grade[key] - before[key]) > 0.001)
  return { ...crop, ...(changed && { grade }) }
}

/** Scale relative shot lengths between anchors. Keep each source window, and end each run at exactly its old end. */
function redistribute(run: Target[], changes: Map<string, Partial<FilmClip>>) {
  if (run.length < 2) return
  const limits = run.map(({ clip }) => {
    const video = clip.source?.kind === 'video'
    const min = Math.ceil(clip.frames * (video ? Math.max(0.5, clip.speed / 8) : 0.5))
    const max = Math.min(10_000_000, Math.floor(clip.frames * (video ? Math.min(2, clip.speed / 0.1) : 2)))
    return { min, max }
  })
  let lower = 0,
    upper = 0,
    length = 0,
    weight = 0
  for (const [i, { clip, shot, weight: share }] of run.entries()) {
    lower += limits[i]!.min
    upper += limits[i]!.max
    length += clip.frames
    weight += share ?? shot.end - shot.start
  }
  let used = 0,
    wanted = 0
  for (const [i, { clip, shot, weight: share }] of run.entries()) {
    const { min, max } = limits[i]!
    lower -= min
    upper -= max
    wanted += share ?? shot.end - shot.start
    const frames = clamp(
      Math.round((length * wanted) / weight) - used,
      Math.max(min, length - used - upper),
      Math.min(max, length - used - lower),
    )
    used += frames
    if (frames === clip.frames) continue
    const speed = clip.source?.kind === 'video' ? clamp((clip.speed * clip.frames) / frames, 0.1, 8) : clip.speed
    changes.set(clip.id, { frames, speed })
  }
}

async function rhythm(input: ComposeInput, targets: Target[], changes: Map<string, Partial<FilmClip>>, notices: string[]) {
  const { cut, signal } = input
  const linked = new Set<string>()
  for (const value of [cut, settled(cut)])
    for (const track of [value.sounds, value.captions])
      for (const item of track) if (typeof item.start !== 'number') linked.add(item.start[0])
  const run: Target[] = []
  const silent = new Map<string, boolean>()
  const flush = () => {
    redistribute(run, changes)
    run.length = 0
  }
  for (const target of targets) {
    signal.throwIfAborted()
    const { clip, index } = target
    if (run.length && run.at(-1)!.index !== index - 1) flush()
    if (
      linked.has(clip.id) ||
      clip.group ||
      clip.keyframes?.length ||
      clip.retime ||
      clip.spatial?.keys?.length ||
      clip.effects?.some((effect) => effect.mask?.keys?.length) ||
      clip.master?.duck?.length ||
      framesLeft(clip, cut.fps) < clip.frames
    ) {
      flush()
      continue
    }
    // Never change the tempo of a voice embedded in an otherwise unlinked video.
    if (clip.source?.kind === 'video' && hasGain(clip)) {
      const { asset } = clip.source
      if (!silent.has(asset)) {
        const path = await input.resolve(asset)
        const info = path && (await probe(await input.runtime(), path, signal))
        silent.set(asset, !!info && !info.audio)
      }
      if (!silent.get(asset)) {
        flush()
        continue
      }
    }
    run.push(target)
  }
  flush()
  let short = false
  for (const [i, { clip, shot, index }] of targets.entries()) {
    const previous = targets[i - 1]
    if (!previous || previous.index !== index - 1 || !shot.start || previous.shot.index === shot.index) continue
    const left = { ...previous.clip, ...changes.get(previous.clip.id) }
    const right = { ...clip, ...changes.get(clip.id) }
    const spare = left.source?.kind === 'video' && !left.source.duration ? 0 : framesLeft(left, cut.fps) - left.frames
    const transition = shot.transition
    const frames = Math.min(
      Math.round((shot.span * cut.fps) / rate),
      Math.floor(Math.min(left.frames, right.frames) / 2),
      transition === 'dissolve' ? spare : Infinity,
    )
    if (transition !== 'cut' && frames < 2) {
      short = true
      continue
    }
    if (clip.transition !== transition || clip.transitionFrames !== frames)
      changes.set(clip.id, { ...changes.get(clip.id), transition, transitionFrames: frames })
  }
  if (short) notices.push('部分镜头或转场余量不足，保留原转场')
  notices.push('按参考镜头时长比例分配，保留各段总长；关联、编组、动画及带原声的镜头不变速')
}

export async function studyReference(input: ComposeInput, ref: string, movement: boolean) {
  input.signal.throwIfAborted()
  const source = input.media.find((entry) => entry.ref === ref)?.source
  if (source?.kind !== 'video' || mediaKindOf(source.asset) !== 'video') throw new KernelError('invalid', '请选择项目中的参考视频')
  const path = await input.resolve(source.asset)
  if (!path) throw new KernelError('not-found', '找不到参考视频文件，请重新关联素材')
  const runtime = analysisRuntime(await input.runtime())
  const { data, audio } = await decode(input, path, runtime)
  const shots = shotsOf(data, movement)
  const total = shots.at(-1)!.end
  const notices = [
    `参考视频约 ${seconds(total)} · ${shots.length} 个候选镜头 · 平均镜长 ${seconds(total / shots.length)}`,
    '本地每秒取样 10 次，按画面变化估计切点和转场；构图、色彩取自各段中帧，不能据此确定主体或景别。',
  ]
  return { shots, total, path, runtime, audio, notices }
}

export async function referenceCut(input: ComposeInput, op: CreateOf<'reference'>): Promise<Creation> {
  const { cut } = input
  const { shots, total, runtime, notices } = await studyReference(input, op.ref, false)
  const range = op.range ?? { start: 0, end: filmLength(playedCut(cut)) }
  const points: CreationPoint[] = []
  if (op.style === 'analyze') {
    if (range.end > range.start) {
      notices.push('标签为参考视频时间，定位点按比例映射到当前选段。')
      const at = (n: number) => range.start + Math.round(((range.end - range.start) * n) / total)
      for (const [i, shot] of shots.entries()) {
        const frame = Math.min(range.end - 1, at(shot.start))
        points.push({ frame, end: Math.max(frame + 1, at(shot.end)), label: evidence(shot, i) })
      }
    } else notices.push(...shots.map(evidence))
    return { notices, points }
  }
  if (cut.locked.includes('picture')) return { points, notices: [...notices, '画面轨已锁定，未修改'] }
  const targets = referenceTargets(cut, range).map((target, i) => ({ ...target, shot: shots[i % shots.length]! }))
  if (targets.length > shots.length) notices.push('按参考镜头顺序循环匹配，不复制画面或声音')
  return transferReference({ ...input, runtime: async () => runtime }, targets, op.style, shots.length, notices)
}

export function referenceTargets(cut: Cut, range: { start: number; end: number }) {
  const playing = playedCut(cut)
  const targets: Omit<Target, 'shot'>[] = []
  // An excluded protected shot still has a start in the stored sequence. Do not trade frames across it.
  const position = new Map(cut.clips.map((clip, index) => [clip.id, index]))
  const eligible = (clip: PlayedClip | undefined) =>
    clip &&
    clip.start >= range.start &&
    endOf(clip) <= range.end &&
    !clip.protected &&
    !clip.template &&
    clip.source &&
    clip.source.kind !== 'audio'
  for (const [index, clip] of playing.clips.entries()) {
    if (!eligible(clip)) continue
    const next = playing.clips[index + 1]
    // An overlap can reveal the outgoing picture even after the selection has ended.
    if (next && !eligible(next) && next.transition !== 'cut') continue
    if (clip.transition !== 'cut' && index && !eligible(playing.clips[index - 1])) continue
    targets.push({ clip, index: position.get(clip.id)! })
  }
  if (targets.length > 240) throw new KernelError('invalid', '一次最多匹配 240 个镜头，请缩小选段')
  return targets
}

export async function transferReference(
  job: ComposeInput,
  targets: Target[],
  mode: Exclude<CreateOf<'reference'>['style'], 'analyze'>,
  count: number,
  notices: string[],
): Promise<Creation> {
  const { cut, signal } = job
  const points: CreationPoint[] = []
  if (!targets.length) return { points, notices: [...notices, '选段内没有可独立修改的完整主画面镜头，请检查范围和镜头保护'] }
  const changes = new Map<string, Partial<FilmClip>>()
  if (mode !== 'look') {
    if (count > 1) await rhythm(job, targets, changes, notices)
    else notices.push('没有测到明显切点，未调整节奏和转场')
  }
  if (mode !== 'rhythm') notices.push('只对稳定的高反差区调整构图；曝光和色温在可调范围内近似匹配。')
  let shift = 0
  for (const { clip, shot } of targets) {
    signal.throwIfAborted()
    const timing = changes.get(clip.id)
    const frame = clip.start + shift
    const picture = { ...clip, ...timing, start: frame }
    const style = mode === 'rhythm' ? {} : await look(job, picture, shot, notices)
    const labels: string[] = []
    if (timing?.frames) labels.push(`${clip.frames} → ${timing.frames} 帧`)
    if (timing?.transition) labels.push(transitionName[shot.transition])
    if (style.grade) labels.push('调色')
    if (style.fit) labels.push('构图')
    if (style.keyframes) labels.push('运镜')
    if (!labels.length) continue
    changes.set(clip.id, { ...timing, ...style })
    shift += picture.frames - clip.frames
    points.push({ frame, end: endOf(picture), item: clip.id, label: `${labels.join('、')} · ${evidence(shot, shot.index)}` })
  }
  if (!changes.size) return { points, notices: [...notices, '未找到可安全调整的画面差异'] }
  const clips = cut.clips.map((clip) => (changes.has(clip.id) ? { ...clip, ...changes.get(clip.id) } : clip))
  return { cut: { ...cut, clips }, points, notices }
}
