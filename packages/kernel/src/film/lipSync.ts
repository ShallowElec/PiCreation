import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { workingPictureProblem } from '../shared/enhance'
import { luma } from '../shared/grade'
import type { LipSyncOp } from '../shared/lipSync'
import type { ProductionResult } from '../shared/production'
import type { PositionKey } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { endOf } from '../shared/timeline'
import { decimal } from './composite'
import { fittedBox, followBox, sourceBox } from './followMotion'
import type { ProductionInput } from './productionInput'
import { fittedView, trackingClip } from './trackMask'
import { clipFile, replacedVideo, videoEncoding, videoRun } from './workingMedia'
import { soundFile } from './workingSound'

interface Pose {
  open: number
  spread: number
}

const unit = (value: number) => Math.max(0, Math.min(1, value))

/** Compare simultaneous full-band, low vowel and fricative energy, not just loudness. One packet per edit frame, even at 29 fps. */
async function articulation(input: ProductionInput, file: string, frames: number, strength: number): Promise<Pose[]> {
  const {
    signal,
    cut: { fps },
  } = input
  const runtime = await input.runtime()
  const samples = Math.round(24_000 / fps)
  const filter = [
    `[0:a]aformat=channel_layouts=mono,aresample=${samples * fps},highpass=f=80,asplit=3[all][v][s]`,
    '[v]lowpass=f=750[low]',
    '[s]highpass=f=2800[high]',
    `[all][low][high]join=inputs=3:channel_layout=3.0:map=0.0-FL|1.0-FR|2.0-FC,asetnsamples=n=${samples},` +
      'astats=metadata=1:reset=1:measure_perchannel=RMS_level:measure_overall=none,ametadata=mode=print:file=-',
  ]
  const levels: number[] = [],
    low: number[] = [],
    high: number[] = []
  const bands = [levels, low, high]
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    args: [
      '-nostdin',
      '-v',
      'error',
      '-filter_complex_threads',
      '1',
      '-i',
      file,
      '-filter_complex',
      filter.join(';'),
      '-frames:a',
      String(frames),
      '-f',
      'null',
      '-',
    ],
    onLine(stream, line) {
      if (stream !== 'stdout') return
      const match = /^lavfi\.astats\.([123])\.RMS_level=(.+)$/.exec(line)
      if (!match) return
      const band = bands[Number(match[1]) - 1]!
      const level = match[2] === '-inf' ? 0 : 10 ** (Number(match[2]) / 20)
      if (band.length < frames && Number.isFinite(level)) band.push(level)
    },
  })
  signal.throwIfAborted()
  if (result.code !== 0 || bands.some((band) => band.length !== frames))
    throw new KernelError('unavailable', '无法分析台词频带，请检查音频时长和 FFmpeg')
  const peak = levels.reduce((a, b) => Math.max(a, b), 0)
  const gate = Math.max(0.001, peak * 0.05)
  if (peak <= gate) throw new KernelError('invalid', '画面与台词重叠的部分过于安静，无法驱动口型')
  // Smooth the vocal envelope over neighbouring frames, but keep a closed mouth during actual pauses.
  const mix = Math.min(0.3, fps / 150)
  return levels.map((level, i) => {
    if (level <= gate) return { open: 0, spread: 0 }
    const smooth = level + mix * ((levels[i - 1] ?? level) + (levels[i + 1] ?? level) - 2 * level)
    const power = strength * Math.sqrt(unit((smooth - gate) / (peak - gate)))
    return { open: power * (1 - 0.82 * unit(high[i]! / level)), spread: power * (1 - 2 * unit(low[i]! / level)) }
  })
}

/** Refine the tracked centre on the original lip line. Prefer dark rows near the centre over nearby shadows. */
function seam(raw: Buffer, w: number, h: number) {
  const mid = (h - 1) / 2
  const left = Math.floor(w / 4)
  let best = Infinity,
    line = mid
  for (let y = Math.ceil(mid - h * 0.14); y <= mid + h * 0.14; y++) {
    let light = 0
    for (let x = left; x < w - left; x++) {
      const p = 4 * (w * y + x)
      light += luma[0] * raw[p]! + luma[1] * raw[p + 1]! + luma[2] * raw[p + 2]!
    }
    const score = light / (w - 2 * left) + 1200 * ((y - mid) / h) ** 2
    if (score < best) {
      best = score
      line = y
    }
  }
  return line
}

/** Pull the two lips apart, rounding or spreading their corners. The inside samples the shaded seam, not a painted mouth. */
function warp(raw: Buffer, patch: Buffer, w: number, h: number, pose: Pose) {
  const cx = (w - 1) / 2,
    cy = seam(raw, w, h)
  for (let y = 1; y < h - 1; y++) {
    const dy = (y - cy) / (y < cy ? cy : h - 1 - cy)
    for (let x = 1; x < w - 1; x++) {
      const edge = 1 - ((x - cx) / cx) ** 2 - dy ** 2
      if (edge <= 0) continue
      const u = x - (x - cx) * 0.38 * pose.spread * edge
      const opening = h * 0.44 * pose.open * Math.max(0, 1 - ((u - cx) / (0.7 * cx)) ** 2)
      const top = cy - opening * 0.32,
        bottom = cy + opening * 0.68
      const v = y < top ? y + (cy - top) * (y / top) ** 2 : y > bottom ? y - (bottom - cy) * ((h - 1 - y) / (h - 1 - bottom)) ** 2 : cy
      const shade = 1 - 0.78 * unit(Math.min(y - top, bottom - y))
      const ix = Math.floor(u),
        iy = Math.floor(v)
      const tx = u - ix,
        ty = v - iy
      const p = 4 * (y * w + x)
      for (let c = 0; c < 3; c++) {
        const a = 4 * (iy * w + ix) + c,
          b = a + 4 * w
        patch[p + c] = Math.round(
          shade * ((raw[a]! * (1 - tx) + raw[a + 4]! * tx) * (1 - ty) + (raw[b]! * (1 - tx) + raw[b + 4]! * tx) * ty),
        )
      }
      patch[p + 3] = Math.round(255 * unit(edge * 4))
    }
  }
}

/** Reuse the crop file in place. Only one source and one output patch need to be resident. */
async function animate(input: ProductionInput, path: string, w: number, h: number, poses: Pose[]) {
  const file = await open(path, 'r+')
  try {
    const bytes = 4 * w * h
    if ((await file.stat()).size !== bytes * poses.length) throw new KernelError('invalid', '视频口型区域帧数不足')
    const raw = Buffer.allocUnsafe(bytes),
      patch = Buffer.alloc(bytes)
    for (const [i, pose] of poses.entries()) {
      input.signal.throwIfAborted()
      const offset = i * bytes
      patch.fill(0)
      if (pose.open) {
        if ((await file.read(raw, 0, bytes, offset)).bytesRead !== bytes) throw new KernelError('unavailable', '口型区域读取不完整')
        warp(raw, patch, w, h, pose)
      }
      if ((await file.write(patch, 0, bytes, offset)).bytesWritten !== bytes) throw new KernelError('unavailable', '口型区域写入不完整')
      if (i % 8 === 0) input.progress(0.45 + (0.35 * (i + 1)) / poses.length)
    }
  } finally {
    await file.close()
  }
}

/** Both crop and overlay use the same clock and even pixel origins. Balance the expression to bound FFmpeg's parse depth. */
function offset(path: PositionKey[], fps: number, axis: 'x' | 'y', limit: number) {
  const at = (lo: number, hi: number): string => {
    const a = path[lo]!,
      b = path[hi]!
    if (hi <= lo + 1)
      return a[axis] === b[axis]
        ? decimal(a[axis])
        : `lerp(${decimal(a[axis])},${decimal(b[axis])},(t*${fps}-${a.frame})/${b.frame - a.frame})`
    const mid = (lo + hi) >> 1
    return `if(lt(t*${fps},${path[mid]!.frame}),${at(lo, mid)},${at(mid, hi)})`
  }
  return `'2*clip(round((${at(0, path.length - 1)})/2),0,${Math.floor(limit / 2)})'`
}

export async function lipSync(input: ProductionInput, op: LipSyncOp): Promise<ProductionResult> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const target = trackingClip(cut, op.id)
  const problem = workingPictureProblem(cut, target)
  if (problem) throw new KernelError('refused', problem)
  const box = fittedBox(cut, target, op.box, target.start)
  const voice = await soundFile(input, op.audio, { start: target.start, end: endOf(target) })
  const poses = await articulation(input, voice.path, voice.frames, op.strength ?? 0.8)
  input.progress(0.15)
  const keys = await followBox(input, op.id, box)
  input.progress(0.3)
  const work = await clipFile(input, op.id)
  const { clip, path, width, height, alpha, wav } = work
  const aspect = width / height
  const [left, top, right, bottom] = sourceBox(cut, clip, box, aspect)
  const w = 2 * Math.floor(((right - left) * width) / 2 + 1e-6),
    h = 2 * Math.floor(((bottom - top) * height) / 2 + 1e-6)
  if (w < 12 || h < 8) throw new KernelError('invalid', '请在首帧框住清晰的嘴部，并在嘴唇上下留出活动空间')
  const view = fittedView(cut, clip, aspect)
  const pathKeys = keys.map(({ frame, x, y }) => ({ frame, x: view.u(x, y) * width - w / 2, y: view.v(x, y) * height - h / 2 }))
  const origin = `x=${offset(pathKeys, cut.fps, 'x', width - w)}:y=${offset(pathKeys, cut.fps, 'y', height - h)}`
  const scale = Math.min(1, Math.sqrt(1_048_576 / (w * h)))
  const pw = Math.round(w * scale),
    ph = Math.round(h * scale)
  const from = voice.start - target.start,
    clock = `settb=1/${cut.fps},setpts=N`
  const name = join(input.dir, `mouth-${input.newId()}`)
  const patch = `${name}.rgba`,
    output = `${name}.${alpha ? 'webm' : 'mp4'}`
  await input.room(4 * pw * ph * poses.length)
  try {
    const crop =
      `${clock},trim=start_frame=${from}:end_frame=${from + poses.length},crop=${w}:${h}:${origin}:exact=1,` +
      `scale=${pw}:${ph}:flags=area,format=rgba,setpts=PTS-STARTPTS`
    await videoRun(
      input,
      ['-i', path, '-map', '0:v:0', '-vf', crop, '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', patch],
      '无法提取跟踪中的口型区域',
    )
    await animate(input, patch, pw, ph, poses)
    const graph = [
      `[0:v]${clock}` + (alpha ? ',split[image][mask];[mask]alphaextract[a];[image]format=yuv420p' : '') + '[base]',
      `[1:v]settb=1/${cut.fps},setpts=N+${from},scale=${w}:${h}[lips]`,
      `[base][lips]overlay=${origin}:eof_action=pass:repeatlast=0` + (alpha ? '[edited];[edited][a]alphamerge' : '') + '[v]',
    ]
    await videoRun(
      input,
      [
        '-i',
        path,
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${pw}x${ph}`,
        '-framerate',
        String(cut.fps),
        '-i',
        patch,
        ...(wav ? ['-i', wav] : []),
        '-filter_complex',
        graph.join(';'),
        '-map',
        '[v]',
        ...(wav ? ['-map', '2:a:0'] : []),
        ...videoEncoding(alpha),
        output,
      ],
      '无法合成口型，请检查 FFmpeg 编码支持',
    )
  } finally {
    await rm(patch, { force: true })
  }
  signal.throwIfAborted()
  return {
    cut: await replacedVideo(input, clip, output, [voice.asset], work),
    points: [{ item: op.id, frame: voice.start, end: endOf(voice), label: `${clip.name} · 口型同步` }],
    notices: ['已按台词音量和频带在本机跟踪变形嘴部，未替换声音或改变时长。不是逐音素识别，请复核转头、遮挡和原嘴型较大的位置。'],
  }
}
