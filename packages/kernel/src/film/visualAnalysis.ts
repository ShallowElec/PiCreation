import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Sharp } from 'sharp'
import { loadSharp } from '../loadSharp'
import { neutralGrade, protectedChange, type Box, type Finding, type FinishOp, type Grade } from '../shared/finish'
import { gradeMatrix, luma, warmth } from '../shared/grade'
import { identity, motionAt, setKey, withoutChannels } from '../shared/motion'
import { KernelError } from '../shared/rpc'
import { endOf, playedCut, type Cut, type FilmClip, type PlayedClip } from '../shared/timeline'
import { inputOf, reverseFrames, videoFrames, type ClipInput } from './composite'
import type { FinishInput } from './finish'
import { probe, type FilmRuntime, type RenderFilm } from './render'

/** Only decode media containers stored by the project. Do not follow a playlist or a network URL during local analysis. */
export function analysisRuntime(runtime: FilmRuntime): FilmRuntime {
  return {
    ...runtime,
    process: {
      async run(spec) {
        try {
          return await runtime.process.run({
            ...spec,
            args: ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,mp3', ...spec.args],
          })
        } catch (error) {
          if (spec.signal?.aborted || error instanceof KernelError) throw error
          throw new KernelError('unavailable', '无法启动媒体分析，请检查 FFmpeg', { cause: error })
        }
      },
    },
  }
}

// The grid is in source fractions. Keep the original aspect separately, not one rounded to the nearest sample.
const W = 160
const H = 96
export const sampleGrid = { width: W, height: H } as const
const BYTES = W * H * 4
const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))
type Frame = { frame: number; pixels: Buffer }
type Samples = { aspect: number; frames: Frame[]; file?: NonNullable<Awaited<ReturnType<typeof probe>>> }
type Edit = (original: FilmClip) => Partial<FilmClip>

function edited(cut: Cut, edits: Map<string, Edit>): Cut {
  if (!edits.size) return cut
  // Played clips with detached sound have lost their gain keys. Only edit the stored channels of the original.
  const apply = <T extends FilmClip>(clip: T): T => {
    const edit = edits.get(clip.id)
    return edit ? { ...clip, ...edit(clip) } : clip
  }
  return { ...cut, clips: cut.clips.map(apply), ...(cut.overlays && { overlays: cut.overlays.map(apply) }) }
}

function selected(cut: Cut, ids: string[] | undefined, notices: string[], reference?: string) {
  if (cut.locked.includes('picture')) {
    notices.push('画面轨已锁定')
    return []
  }
  const playing = playedCut(cut)
  const wanted = ids && new Set(ids)
  const clips = wanted || reference ? playing.clips.concat(playing.overlays ?? []) : playing.clips
  const result = clips.filter((clip) => {
    if (clip.id === reference) return true
    if (wanted ? !wanted.has(clip.id) : 'lane' in clip) return false
    if (clip.protected) notices.push(`「${clip.name}」已保护，未修改`)
    return !clip.protected
  })
  if (wanted && clips.filter((clip) => wanted.has(clip.id)).length < wanted.size) notices.push('已跳过不在播放中的画面片段')
  if (!result.length && !notices.length) notices.push('没有可处理的画面片段')
  return result
}

/** Seek over long gaps. Within a shot use the exporter's clock and decode the selected frames in one pass. */
export async function sampleVideo(
  { cut, runtime, dir, signal }: Pick<RenderFilm, 'cut' | 'runtime' | 'dir' | 'signal'>,
  media: Pick<ClipInput, 'clip' | 'path' | 'pictureEnd' | 'hd' | 'alpha'>,
  at: number[],
  maxSpan = Infinity,
): Promise<Frame[] | undefined> {
  const { clip } = media
  const target = join(dir, 'sample.rgba')
  const frames: Frame[] = []
  const hd = media.hd ? ':in_color_matrix=bt709' : ''
  try {
    for (let i = 0; i < at.length;) {
      if (signal?.aborted) throw signal.reason
      const from = at[i]!
      let j = i + 1
      const limit = from + Math.min(maxSpan, clip.retime?.reverse ? reverseFrames(clip) : Infinity)
      while (j < at.length && at[j]! < limit && (at[j]! - at[j - 1]!) * clip.speed < 4 * cut.fps) j++
      const window = { ...media, from, frames: at[j - 1]! - from + 1 }
      const select = at
        .slice(i, j)
        .map((n) => `eq(n,${n - from})`)
        .join('+')
      const filters = [...videoFrames(window, cut.fps), `select='${select}'`, `scale=${W}:${H}:flags=area${hd}`, 'format=rgba']
      const result = await runtime.process.run({
        name: 'FFmpeg',
        command: runtime.ffmpeg,
        args: [
          '-v',
          'error',
          '-y',
          ...inputOf(window, cut),
          '-map',
          '0:v:0',
          '-vf',
          filters.join(','),
          '-fps_mode',
          'passthrough',
          '-frames:v',
          String(j - i),
          '-threads',
          '1',
          '-f',
          'rawvideo',
          target,
        ],
        ...(signal && { signal }),
      })
      if (result.code !== 0) return
      const bytes = await readFile(target)
      if (bytes.length !== BYTES * (j - i)) return
      for (let n = i; n < j; n++) frames.push({ frame: at[n]!, pixels: bytes.subarray((n - i) * BYTES, (n - i + 1) * BYTES) })
      i = j
    }
  } finally {
    await rm(target, { force: true })
  }
  return frames
}

async function video(input: FinishInput, clip: PlayedClip, path: string, at: number[]): Promise<Samples | undefined> {
  const runtime = await input.runtime()
  const file = await probe(runtime, path, input.signal)
  if (!file?.width || !file.height) return
  const media = { clip, path, pictureEnd: file.pictureEnd, hd: !file.tagged && file.height >= 720, alpha: file.alpha }
  const frames = await sampleVideo({ ...input, runtime }, media, at)
  if (!frames) return
  // FFmpeg has already turned a phone recording upright; ffprobe gave the dimensions before that turn.
  const turned = Math.abs((file.rotation ?? 0) % 180) === 90
  return { aspect: turned ? file.height / file.width : file.width / file.height, frames, file }
}

export const samplePixels = (image: Sharp) => image.resize(W, H, { fit: 'fill' }).toColourspace('srgb').ensureAlpha().raw().toBuffer()

export async function sample(input: FinishInput, clip: PlayedClip, at: number[], notices: string[]): Promise<Samples | undefined> {
  const { source } = clip
  const skip = (why: string) => {
    notices.push(`「${clip.name}」${why}，未取样`)
    return undefined
  }
  input.signal.throwIfAborted()
  if (!source || (source.kind !== 'image' && source.kind !== 'video')) return skip('没有图片或视频')
  const path = await input.resolve(source.asset)
  if (!path) return skip('找不到素材文件')
  if (source.kind === 'video') await input.room(BYTES * at.length)
  try {
    if (source.kind === 'video') {
      const samples = await video(input, clip, path, at)
      input.signal.throwIfAborted()
      return samples ?? skip('无法解码视频画面')
    }
    const image = (await loadSharp())(path).autoOrient()
    const { width, height } = (await image.metadata()).autoOrient
    const pixels = await samplePixels(image)
    input.signal.throwIfAborted()
    return { aspect: width / height, frames: at.map((frame) => ({ frame, pixels })) }
  } catch {
    input.signal.throwIfAborted()
    return skip(source.kind === 'video' ? '视频解码失败，请检查 FFmpeg 和素材' : '无法读取图片')
  }
}

export function times(clip: PlayedClip, count: number, anchor?: number) {
  const last = clip.frames - 1
  const points = new Set<number>()
  if (anchor !== undefined) points.add(anchor)
  for (let i = 0; i < count; i++) points.add(Math.round((last * i) / Math.max(1, count - 1)))
  return [...points].sort((a, b) => a - b)
}

// Fit and pan crop the picture BEFORE its rotation and motion.
export function fittedImage(cut: Pick<Cut, 'width' | 'height'>, clip: FilmClip, aspect: number) {
  const canvas = cut.width / cut.height
  const fit = clip.fit === 'cover' ? Math.max : Math.min
  const zoom = clip.fit === 'cover' ? (clip.zoom ?? 1) : 1
  const w = fit(1, aspect / canvas) * zoom
  const h = fit(1, canvas / aspect) * zoom
  const left = ((1 - w) * (1 + (clip.fit === 'cover' ? (clip.panX ?? 0) : 0))) / 2
  const top = ((1 - h) * (1 + (clip.fit === 'cover' ? (clip.panY ?? 0) : 0))) / 2
  return { left, top, w, h, canvas }
}

// Invert both stages for a monitor box or a colour reading.
export function view(cut: Pick<Cut, 'width' | 'height'>, clip: FilmClip, aspect: number, frame: number) {
  const pose = motionAt(clip, frame)
  const { left, top, w, h, canvas } = fittedImage(cut, clip, aspect)
  const angle = (pose.rotation * Math.PI) / 180
  const cos = Math.cos(angle) / pose.scale
  const sin = Math.sin(angle) / pose.scale
  return {
    opacity: pose.opacity,
    u: (x: number, y: number) => (0.5 + (x - 0.5 - pose.x) * cos + ((y - 0.5 - pose.y) * sin) / canvas - left) / w,
    v: (x: number, y: number) => (0.5 + (y - 0.5 - pose.y) * cos - (x - 0.5 - pose.x) * sin * canvas - top) / h,
    x0: Math.max(0, -left / w),
    x1: Math.min(1, (1 - left) / w),
    y0: Math.max(0, -top / h),
    y1: Math.min(1, (1 - top) / h),
  }
}

export function measure(cut: Cut, clip: PlayedClip, { aspect, frames }: Samples, grade?: Grade) {
  return measureGrid(frames, W, H, (frame) => view(cut, clip, aspect, frame), grade)
}

/** Mean light, its spread, red/blue bias, and colour energy independent of that bias. Ignore transparent pixels and bars. */
export function measureGrid(
  frames: Frame[],
  width: number,
  height: number,
  project?: (frame: number) => ReturnType<typeof view>,
  grade?: Grade,
) {
  const m = grade && gradeMatrix(grade)
  let count = 0,
    red = 0,
    green = 0,
    blue = 0,
    light2 = 0,
    cast2 = 0,
    castLight = 0
  for (const { frame, pixels } of frames) {
    const image = project?.(frame)
    if (image && !image.opacity) continue
    for (let j = 0; j < height; j++)
      for (let i = 0; i < width; i++) {
        let offset = 4 * (j * width + i)
        if (image) {
          const x = (i + 0.5) / width,
            y = (j + 0.5) / height
          const sx = image.u(x, y),
            sy = image.v(x, y)
          if (sx < image.x0 || sx >= image.x1 || sy < image.y0 || sy >= image.y1) continue
          offset = 4 * (Math.floor(sy * height) * width + Math.floor(sx * width))
        }
        const weight = pixels[offset + 3]! / 255
        const a = pixels[offset]! / 255,
          b = pixels[offset + 1]! / 255,
          c = pixels[offset + 2]! / 255
        const r = m ? clamp(a * m[0]! + b * m[1]! + c * m[2]! + m[4]!) : a
        const g = m ? clamp(a * m[5]! + b * m[6]! + c * m[7]! + m[9]!) : b
        const z = m ? clamp(a * m[10]! + b * m[11]! + c * m[12]! + m[14]!) : c
        const light = r * luma[0] + g * luma[1] + z * luma[2]
        count += weight
        red += weight * r
        green += weight * g
        blue += weight * z
        light2 += weight * light ** 2
        cast2 += weight * ((r - z) ** 2 + (r + z - 2 * light) ** 2)
        castLight += weight * (r - z) * light
      }
  }
  if (!count) return
  const light = (red * luma[0] + green * luma[1] + blue * luma[2]) / count
  const cast = (red - blue) / count
  const variance = Math.max(0, light2 / count - light ** 2)
  // Remove the part of red-minus-blue explained by a tint and by luminance, even with a non-zero contrast offset.
  const tinted = variance > 1e-8 ? (castLight / count - cast * light) ** 2 / variance : 0
  const colour = Math.sqrt(Math.max(0, cast2 / count - cast ** 2 - tinted))
  const spread = Math.sqrt(variance)
  return { light, cast, spread, colour, red: red / count, green: green / count, blue: blue / count }
}

type Look = Pick<NonNullable<ReturnType<typeof measure>>, 'light' | 'cast' | 'spread' | 'colour'>

function common(looks: Look[]): Look {
  if (looks.length === 1) return { light: 0.46, cast: 0, spread: 0.2, colour: 0.12 }
  const middle = (key: keyof Look) => {
    const values = looks.map((look) => look[key]).sort((a, b) => a - b)
    return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2
  }
  return { light: middle('light'), cast: middle('cast'), spread: middle('spread'), colour: middle('colour') }
}

/** Solve the same affine transform as the preview. Bound contrast and saturation so one atypical shot cannot flatten the others. */
export function match(raw: Look, target: Look): Grade {
  const slope = raw.spread > 0.015 && target.spread > 0.015 ? target.spread / raw.spread : target.light / raw.light
  const contrast = clamp(1 + 2 * (slope * raw.light - target.light), 0.72, 1.28)
  const exposure = Math.log2(clamp((target.light + (contrast - 1) / 2) / (raw.light * contrast), 0.25, 4))
  const gain = contrast * 2 ** exposure
  const saturation = raw.colour > 0.01 ? clamp(target.colour / (raw.colour * gain), 0.6, 1.5) : 1
  const temperature = clamp((target.cast / gain - saturation * raw.cast) / (warmth * raw.light), -1, 1)
  return { exposure, temperature, contrast, saturation }
}

export async function gradeCut(input: FinishInput, op: Extract<FinishOp, { type: 'grade' }>): Promise<{ cut: Cut; notices: string[] }> {
  const { cut } = input
  const notices: string[] = []
  const clips = selected(cut, op.ids, notices, op.reference)
  const measured = new Map<string, { raw: Look; shown: Look }>()
  for (const clip of clips) {
    const at = clip.source?.kind === 'image' && !clip.keyframes?.length ? [0] : times(clip, 5)
    const samples = await sample(input, clip, at, notices)
    if (!samples) continue
    const raw = measure(cut, clip, samples)
    const shown = clip.grade ? measure(cut, clip, samples, clip.grade) : raw
    if (raw && shown && raw.light > 0.005) measured.set(clip.id, { raw, shown })
    else notices.push(`「${clip.name}」没有足够的可见亮度，未调色`)
  }
  const reference = op.reference ? measured.get(op.reference)?.shown : undefined
  if (op.reference && !reference) notices.push('参考镜头无法取样，未调色')
  if (!measured.size || (op.reference && !reference)) return { cut, notices }
  if (measured.size === 1 && (clips.length > 1 || reference)) return { cut, notices: [...notices, '没有其他可匹配的镜头，未调色'] }
  const target = reference ?? common([...measured.values()].map((item) => item.shown))
  const edits = new Map<string, Edit>()
  for (const clip of clips) {
    const result = measured.get(clip.id)
    if (!result || clip.id === op.reference) continue
    const grade = match(result.raw, target)
    const before = clip.grade ?? neutralGrade
    if (Math.abs(grade.exposure) === 2 || Math.abs(grade.temperature) === 1)
      notices.push(`「${clip.name}」曝光或色温已达可调范围边界，可能无法完全匹配`)
    if (
      Math.abs(before.exposure - grade.exposure) +
        Math.abs(before.temperature - grade.temperature) +
        Math.abs(before.contrast - grade.contrast) +
        Math.abs(before.saturation - grade.saturation) <
      0.001
    )
      continue
    edits.set(clip.id, () => ({ grade }))
  }
  if (!edits.size) notices.push('取样已接近当前可匹配的效果，未更改调色参数')
  return { cut: edited(cut, edits), notices }
}

/** Share cut thresholds between source samples and decoded programme frames. A black frame has no useful chromaticity. */
export function compareLight(
  previous: NonNullable<ReturnType<typeof measure>>,
  next: NonNullable<ReturnType<typeof measure>>,
  point: { frame: number; item: string; reference: string },
  findings: Finding[],
) {
  const percent = (n: number) => `${Math.round(100 * n)}%`
  if (Math.abs(previous.light - next.light) >= 0.18)
    findings.push({
      ...point,
      code: 'light',
      text: `切点取样平均亮度 ${percent(previous.light)} → ${percent(next.light)}，请确认明暗变化`,
    })
  const a = previous.red + previous.green + previous.blue
  const b = next.red + next.green + next.blue
  if (a <= 0.12 || b <= 0.12) return false
  const gap = Math.max(...(['red', 'green', 'blue'] as const).map((key) => Math.abs(previous[key] / a - next[key] / b)))
  if (gap >= 0.1)
    findings.push({
      ...point,
      code: 'colour',
      text: `切点取样 RGB 通道占比最大相差 ${Math.round(gap * 100)} 个百分点，请确认色彩变化`,
    })
  return true
}

/** Only compare a hard cut when both of its adjacent frames are in scope and neither is covered by another layer. */
export async function inspectLight(
  input: FinishInput,
  range: { start: number; end: number },
): Promise<{ findings: Finding[]; notices: string[] }> {
  const { clips, overlays } = playedCut(input.cut)
  const findings: Finding[] = []
  const notices: string[] = []
  const boundaries = new Set<number>()
  for (const clip of clips) {
    if (clip.start <= range.start || clip.start >= range.end || (clip.transition !== 'cut' && clip.transitionFrames)) continue
    if (overlays?.some((item) => item.start <= clip.start && endOf(item) >= clip.start)) {
      notices.push(`「${clip.name}」切点有叠加画面，未比较明暗和色彩`)
    } else boundaries.add(clip.start)
  }
  let previous: ReturnType<typeof measure>
  for (const [i, clip] of clips.entries()) {
    const first = boundaries.has(clip.start),
      last = boundaries.has(endOf(clip))
    if (!first && !last) continue
    const at = first && last && clip.frames > 1 ? [0, clip.frames - 1] : [first ? 0 : clip.frames - 1]
    const samples = await sample(input, clip, at, notices)
    const read = (frame: Frame) => measure(input.cut, clip, { aspect: samples!.aspect, frames: [frame] }, clip.grade)
    const next = first && samples ? read(samples.frames[0]!) : undefined
    if (previous && next) {
      compareLight(previous, next, { frame: clip.start, item: clip.id, reference: clips[i - 1]!.id }, findings)
    }
    previous = last && samples ? read(samples.frames.at(-1)!) : undefined
    if (samples && ((first && !next) || (last && !previous))) notices.push(`「${clip.name}」切点没有可见的画面像素`)
  }
  return { findings, notices }
}

type Point = { x: number; y: number; frame: number }
type Region = Point & { r: number; g: number; b: number; area: number; strength: number; bounds: Box }

export function inSource(box: Box, image: ReturnType<typeof view>): Box | undefined {
  const [left, top, right, bottom] = box
  const corners = (at: typeof image.u) => [at(left, top), at(right, top), at(left, bottom), at(right, bottom)]
  const x = corners(image.u),
    y = corners(image.v)
  const l = Math.max(image.x0, Math.min(...x)),
    r = Math.min(image.x1, Math.max(...x))
  const t = Math.max(image.y0, Math.min(...y)),
    b = Math.min(image.y1, Math.max(...y))
  if (image.opacity && l < r && t < b) return [l, t, r, b]
}

/** Connected islands of above-average colour contrast. Motion distinguishes a subject from bright scenery. */
export function regions({ pixels, frame }: Frame, other?: Frame, width = W, height = H): Region[] {
  const size = width * height
  let red = 0,
    green = 0,
    blue = 0,
    alpha = 0
  for (let i = 0; i < size * 4; i += 4) {
    red += pixels[i]!
    green += pixels[i + 1]!
    blue += pixels[i + 2]!
    alpha += pixels[i + 3]!
  }
  const energy = new Float32Array(size)
  let total = 0
  for (let i = 0; i < size; i++) {
    const p = i * 4
    if (pixels[p + 3]! < 64) continue
    const d =
      (pixels[p]! - red / size) ** 2 +
      (pixels[p + 1]! - green / size) ** 2 +
      (pixels[p + 2]! - blue / size) ** 2 +
      (pixels[p + 3]! - alpha / size) ** 2
    energy[i] = d
    total += d
  }
  const threshold = Math.max(3 * 18 ** 2, (1.5 * total) / size)
  const stack = new Int32Array(size)
  const found: Region[] = []
  for (let i = 0; i < size; i++) {
    if (energy[i]! < threshold) continue
    let top = 0,
      left = width,
      right = 0,
      first = height,
      last = 0,
      x = 0,
      y = 0,
      r = 0,
      g = 0,
      b = 0,
      area = 0,
      strength = 0
    const add = (n: number) => {
      if (energy[n]! < threshold) return
      const p = n * 4
      const moved =
        other &&
        Math.abs(other.pixels[p]! - pixels[p]!) +
          Math.abs(other.pixels[p + 1]! - pixels[p + 1]!) +
          Math.abs(other.pixels[p + 2]! - pixels[p + 2]!) >
          90
      strength += energy[n]! * (moved ? 6 : 1)
      energy[n] = 0
      stack[top++] = n
    }
    add(i)
    while (top) {
      const n = stack[--top]!
      const col = n % width
      const row = Math.floor(n / width)
      left = Math.min(left, col)
      right = Math.max(right, col)
      first = Math.min(first, row)
      last = Math.max(last, row)
      x += col + 0.5
      y += row + 0.5
      r += pixels[n * 4]!
      g += pixels[n * 4 + 1]!
      b += pixels[n * 4 + 2]!
      area++
      if (col) add(n - 1)
      if (col < width - 1) add(n + 1)
      if (n >= width) add(n - width)
      if (n < size - width) add(n + width)
    }
    if (area >= 8 && area < size * 0.45)
      found.push({
        frame,
        x: x / area / width,
        y: y / area / height,
        r: r / area,
        g: g / area,
        b: b / area,
        area,
        strength,
        bounds: [left / width, first / height, (right + 1) / width, (last + 1) / height],
      })
  }
  return found
}

export function focalRegion(frame: Frame, width = W, height = H) {
  let best: Region | undefined
  for (const region of regions(frame, undefined, width, height)) {
    if (!best || region.strength > best.strength) best = region
  }
  if (best) return { x: best.x, y: best.y, area: best.area / (width * height) }
}

/** Follow the same appearance and velocity both ways from the selected frame, not a fresh centre of mass at each frame. */
function track(frames: Frame[], anchor: number, box?: Box): Point[] {
  // A shot can start in darkness. Without a user anchor, begin at the clearest observation anywhere in the shot.
  const candidates = frames.map((frame, i) => regions(frame, frames[i + 1] ?? frames[i - 1]))
  let seed: Region | undefined
  let at = 0
  for (const [i, visible] of candidates.entries()) {
    if (box && frames[i]!.frame !== anchor) continue
    for (const region of visible) {
      if (box && (region.x < box[0] || region.y < box[1] || region.x > box[2] || region.y > box[3])) continue
      if (!seed || region.strength > seed.strength) {
        seed = region
        at = i
      }
    }
  }
  if (!seed) return []
  const path: Point[] = [seed]
  for (const direction of [-1, 1]) {
    let previous: Region | undefined
    let last = seed
    for (let i = at + direction; frames[i]; i += direction) {
      const sample = frames[i]!
      const ahead = previous ? (sample.frame - last.frame) / (last.frame - previous.frame) : 0
      const x = last.x + (last.x - (previous?.x ?? last.x)) * ahead
      const y = last.y + (last.y - (previous?.y ?? last.y)) * ahead
      let best: Region | undefined
      let cost = 1
      for (const region of candidates[i]!) {
        const colour = Math.hypot(region.r - seed.r, region.g - seed.g, region.b - seed.b)
        const score = colour / 150 + Math.abs(Math.log(region.area / last.area)) / 3 + Math.hypot(x - region.x, y - region.y)
        if (score < cost) {
          cost = score
          best = region
        }
      }
      if (!best) continue
      previous = last
      last = best
      path.push(best)
    }
  }
  path.sort((a, b) => a.frame - b.frame)
  return path.map((point, i) => {
    const a = path[i - 1],
      b = path[i + 1]
    if (!a || !b || (box && point.frame === anchor)) return point
    const t = (point.frame - a.frame) / (b.frame - a.frame)
    const smooth = (axis: 'x' | 'y') => 0.5 * (point[axis] + a[axis] * (1 - t) + b[axis] * t)
    return { frame: point.frame, x: smooth('x'), y: smooth('y') }
  })
}

type Reframe = Extract<FinishOp, { type: 'reframe' }>

function crop(
  clip: FilmClip,
  op: Reframe,
  aspect: number,
  path: Point[],
  anchor: number | undefined,
  notices: string[],
): Partial<FilmClip> {
  const canvas = op.width / op.height
  const ratio = aspect / canvas
  const zoom = clip.fit === 'cover' ? (clip.zoom ?? 1) : 1
  const transform = { ...(clip.transform ?? identity), x: 0, y: 0, scale: 1 }
  let keyframes = clip.keyframes?.flatMap((key) => withoutChannels(key, ['x', 'y', 'scale']) ?? []) ?? []
  // A moving crop must start from the whole picture. A translated, pre-cropped cover can never reveal what it discarded.
  const w = Math.min(1, ratio),
    h = Math.min(1, 1 / ratio)
  const camera = (magnification: number) =>
    path.map(({ x, y, frame }) => {
      const radians = (motionAt(clip, frame).rotation * Math.PI) / 180
      const cos = Math.cos(radians),
        sin = Math.sin(radians)
      const width = Math.abs(cos) + Math.abs(sin) / canvas
      const height = Math.abs(cos) + Math.abs(sin) * canvas
      const scale = Math.max(width / w, height / h) * magnification
      const offset = (centre: number, span: number, visible: number) => {
        const limit = Math.max(0, (span - visible) / 2)
        return clamp((0.5 - centre) * span, -limit, limit)
      }
      const dx = offset(x, w * scale, width),
        dy = offset(y, h * scale, height)
      return { frame, scale, x: dx * cos - (dy * sin) / canvas, y: dy * cos + dx * sin * canvas }
    })
  let keys = camera(zoom)
  const dynamic = keys.some(({ x, y, scale }) => Math.hypot(x - keys[0]!.x, y - keys[0]!.y, scale - keys[0]!.scale) > 0.01)
  const fits = () => keys.every(({ scale, x, y }) => scale <= 8 && Math.abs(x) <= 2 && Math.abs(y) <= 2)
  if (dynamic && !fits() && zoom > 1) {
    keys = camera(1)
    if (fits()) notices.push(`「${clip.name}」已减小原有裁切缩放以保留主体运动`)
  }
  if (dynamic && fits()) {
    // The path is smoothed in source coordinates. Easing each short segment to a stop would stutter at every sample.
    for (const { frame, ...values } of keys) keyframes = setKey(keyframes, frame, values, 'linear')
    return { fit: 'contain', zoom: 1, panX: 0, panY: 0, transform, keyframes }
  }
  if (dynamic) notices.push(`「${clip.name}」运动范围超出可编辑的缩放或位移上限，改用固定裁切，可能无法全程保留主体`)
  const centre = anchor === undefined ? path[Math.floor(path.length / 2)]! : path.find((item) => item.frame === anchor)!
  const fixed = dynamic ? 1 : zoom
  const pan = (point: number, span: number) => (span <= 1 ? 0 : clamp(((point - 0.5) * 2 * span) / (span - 1), -1, 1))
  return {
    fit: 'cover',
    zoom: fixed,
    panX: pan(centre.x, Math.max(1, ratio) * fixed),
    panY: pan(centre.y, Math.max(1, 1 / ratio) * fixed),
    transform,
    keyframes,
  }
}

export async function reframeCut(input: FinishInput, op: Reframe): Promise<{ cut: Cut; notices: string[] }> {
  const { cut } = input
  const notices: string[] = []
  const resized = { ...cut, width: op.width, height: op.height }
  const protectedName = protectedChange(cut, resized)
  if (protectedName) return { cut, notices: [`「${protectedName}」已保护，不能改变整个剪辑的画幅`] }
  const clips = selected(cut, op.ids, notices)
  const target = op.frame ?? clips[0]?.start
  const covers = (clip: PlayedClip) => target !== undefined && target >= clip.start && target < endOf(clip)
  if (op.box && !clips.some(covers)) return { cut, notices: [...notices, '选框所在帧不在可处理的片段内'] }
  const edits = new Map<string, Edit>()
  for (const clip of clips) {
    const anchored = !!op.box && covers(clip)
    const anchor = anchored ? target! - clip.start : 0
    if (anchored && clip.transition !== 'cut' && anchor < clip.transitionFrames) {
      notices.push(`「${clip.name}」选框位于转场中，未重新构图，请在转场后框选`)
      continue
    }
    const still = clip.source?.kind === 'image'
    const count = Math.min(40, Math.ceil((clip.frames * 4) / cut.fps) + 1)
    const samples = await sample(input, clip, still ? [anchor] : times(clip, count, anchor), notices)
    if (!samples) continue
    const { aspect, frames } = samples
    const box = anchored ? inSource(op.box!, view(cut, clip, aspect, anchor)) : undefined
    if (anchored && !box) {
      notices.push(`「${clip.name}」选框没有覆盖素材，未重新构图`)
      continue
    }
    let path = track(frames, anchor, box)
    if (path.length < Math.ceil(frames.length / 2)) {
      if (!box) {
        notices.push(`「${clip.name}」主体对比度不足或跟踪不稳定，未重新构图，请框选主体`)
        continue
      }
      if (!still) notices.push(`「${clip.name}」无法可靠跟踪，按选框固定裁切`)
      path = [{ x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2, frame: anchor }]
    } else if (path.length < frames.length) notices.push(`「${clip.name}」部分取样未找到主体，使用相邻关键帧的位置`)
    edits.set(clip.id, (original) => crop(original, op, aspect, path, box ? anchor : undefined, notices))
  }
  return { cut: edits.size ? edited(resized, edits) : cut, notices }
}
