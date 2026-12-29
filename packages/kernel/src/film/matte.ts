import { open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { inBands, type Bitmap } from '../edits'
import { loadSharp } from '../loadSharp'
import type { MatteOp } from '../shared/matte'
import { PICTURE_ID } from '../shared/mediaId'
import type { ProductionResult } from '../shared/production'
import { KernelError } from '../shared/rpc'
import type { Box } from '../shared/steps'
import { positionAt } from '../shared/textAnimation'
import { endOf } from '../shared/timeline'
import { fittedBox, followBox, sourceBox } from './followMotion'
import type { ProductionInput } from './productionInput'
import { clipFile, replacedVideo, videoEncoding, videoRun } from './workingMedia'

type Point = { x: number; y: number }
type Video = Awaited<ReturnType<typeof clipFile>>
const labels = { foreground: '提取前景', background: '分离背景', remove: '局部消除', repaint: '贴图重绘' }
const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v))

/** A constant-size window in source pixels. Only its translation varies: each pixel retains its history in the moving window. */
async function selection(input: ProductionInput, op: MatteOp, video: Video) {
  const { cut } = input
  const { clip, width: w, height: h } = video
  const frame = op.frame ?? clip.start
  if (frame < clip.start || frame >= endOf(clip)) throw new KernelError('invalid', '请在所选片段内框选画面')
  const fitted = fittedBox(cut, clip, op.box, frame)
  const [l, t, r, b] = sourceBox(cut, clip, fitted, w / h)
  const left = Math.ceil(l * w - 0.5),
    top = Math.ceil(t * h - 0.5)
  const width = Math.ceil(r * w - 0.5) - left,
    height = Math.ceil(b * h - 0.5) - top
  if (width < 2 || height < 2) throw new KernelError('invalid', '请至少框选 2 × 2 个原片像素')
  if (op.action === 'remove' && width === w && height === h) throw new KernelError('invalid', '请在缺陷周围留出可采样的画面')
  const point = (x: number, y: number): Point => {
    const [u, v] = sourceBox(cut, clip, fittedBox(cut, clip, [x, y, x, y], frame), w / h)
    return { x: u * w - left, y: v * h - top }
  }
  const anchor = frame - clip.start
  const track = op.track !== false && clip.source?.kind === 'video' && clip.frames > 1 && !clip.retime?.freeze
  const keys = track ? await followBox(input, clip.id, fitted, frame) : []
  const path = keys.map(({ frame, x, y }) => {
    const [u, v] = sourceBox(cut, clip, [x, y, x, y], w / h)
    return { frame, x: u * w, y: v * h }
  })
  const origin = path.length ? positionAt(path, anchor) : undefined
  function at(frame: number): Box {
    if (!origin) return { x: left, y: top, width, height }
    const p = positionAt(path, frame)
    return { x: clamp(left + Math.round(p.x - origin.x), w - width), y: clamp(top + Math.round(p.y - origin.y), h - height), width, height }
  }
  // Decode only the union of the track and the sampling band, not a full-resolution copy of the entire shot.
  const rim = Math.max(1, Math.ceil(Math.min(width, height) / 12))
  const bounds = [at(anchor), ...path.map((key) => at(key.frame))]
  const x = Math.max(0, Math.min(...bounds.map((p) => p.x)) - rim),
    y = Math.max(0, Math.min(...bounds.map((p) => p.y)) - rim)
  const crop = {
    x,
    y,
    width: Math.min(w, Math.max(...bounds.map((p) => p.x)) + width + rim) - x,
    height: Math.min(h, Math.max(...bounds.map((p) => p.y)) + height + rim) - y,
  }
  const local = (frame: number) => {
    const box = at(frame)
    return { ...box, x: box.x - x, y: box.y - y }
  }
  return { width, height, anchor, local, crop, rim, point, track }
}
type Selection = Awaited<ReturnType<typeof selection>>

// Compare local colour frequencies, not a single key colour: hair, clothing and skin need not resemble the seed.
const bin = (data: Uint8Array, i: number) => (data[i]! >> 4) * 256 + (data[i + 1]! >> 4) * 16 + (data[i + 2]! >> 4)
function segmenter(region: Selection, seed: Point, signal: AbortSignal) {
  const { width: w, height: h, rim } = region
  const inside = new Float32Array(4096),
    outside = new Float32Array(4096),
    odds = new Float32Array(4096)
  const queue = new Uint32Array(w * h)
  const mask = new Uint8Array(w * h)
  return async (picture: Bitmap, box: Box, prior?: Uint8Array) => {
    const { data, width, height } = picture
    const { x, y } = box
    inside.fill(0)
    outside.fill(0)
    let samples = 0,
      surround = 0
    const full = w === width && h === height
    const start = Math.max(0, x - rim),
      end = Math.min(width, x + w + rim)
    const first = Math.max(0, y - rim),
      last = Math.min(height, y + h + rim)
    await inBands(last - first, end - start, (from, to) => {
      signal.throwIfAborted()
      for (let row = first + from; row < first + to; row++)
        for (let col = start; col < end; col++) {
          const i = (row * width + col) * 4
          if (data[i + 3]! < 16) continue
          const k = bin(data, i)
          if (col >= x && col < x + w && row >= y && row < y + h) {
            inside[k]!++
            samples++
          }
          if (col < x || col >= x + w || row < y || row >= y + h || (full && (!row || !col || row === height - 1 || col === width - 1))) {
            outside[k]!++
            surround++
          }
        }
    })
    // Neighbouring bins share evidence, so compression noise crossing a quantization boundary does not open a hole.
    const scale = (3 * samples) / Math.max(1, surround)
    for (let i = 0; i < inside.length; i++) {
      if (!inside[i]) continue
      let f = inside[i]! * 4,
        b = outside[i]! * 4
      for (const step of [1, 16, 256]) {
        const level = Math.floor(i / step) % 16
        if (level > 0) {
          f += inside[i - step]!
          b += outside[i - step]!
        }
        if (level < 15) {
          f += inside[i + step]!
          b += outside[i + step]!
        }
      }
      odds[i] = f / (f + b * scale)
    }
    let nearest = Infinity,
      root = -1
    await inBands(h, w, (from, to) => {
      signal.throwIfAborted()
      for (let v = from; v < to; v++)
        for (let u = 0; u < w; u++) {
          const n = v * w + u,
            i = ((y + v) * width + x + u) * 4
          const now = odds[bin(data, i)]!
          // Hysteresis only for ambiguous colours. A newly exposed background must never inherit an opaque trail.
          const confidence = prior ? 0.7 * now + (prior[n] === 255 ? 0.3 : 0) : now
          mask[n] = data[i + 3]! >= 16 && confidence > 0.5 ? 1 : 0
          if (!mask[n]) continue
          const distance = ((u + 0.5 - seed.x) / w) ** 2 + ((v + 0.5 - seed.y) / h) ** 2
          if (distance < nearest) {
            nearest = distance
            root = n
          }
        }
    })
    if (nearest > 0.25 ** 2) return
    // Only the seeded component survives, even if another object has exactly the same colour.
    let count = 0
    const take = (n: number) => {
      if (mask[n] !== 1) return
      mask[n] = 255
      queue[count++] = n
    }
    take(root)
    for (let q = 0; q < count; q++) {
      if (q && q % 131072 === 0) {
        await turn()
        signal.throwIfAborted()
      }
      const n = queue[q]!,
        col = n % w
      if (col) take(n - 1)
      if (col < w - 1) take(n + 1)
      if (n >= w) take(n - w)
      if (n < mask.length - w) take(n + w)
    }
    if (count < Math.max(2, mask.length / 2000)) return
    return mask
  }
}

/** Map back through the two axes of the monitor box. Its source bounding rectangle can include unselected corners. */
async function patcher(input: ProductionInput, op: MatteOp, region: Selection) {
  const [l, t, r, b] = op.box
  const origin = region.point(l, t),
    right = region.point(r, t),
    bottom = region.point(l, b)
  region.point(r, b)
  const a = right.x - origin.x,
    b1 = right.y - origin.y,
    c = bottom.x - origin.x,
    d = bottom.y - origin.y
  const det = a * d - b1 * c
  const width = Math.max(1, Math.round(Math.hypot(a, b1))),
    height = Math.max(1, Math.round(Math.hypot(c, d)))
  const origins: string[] = []
  let paint: Buffer | undefined
  if (op.action === 'repaint') {
    const source = input.media().find((entry) => entry.ref === op.ref)?.source
    if (source?.kind !== 'image' || !PICTURE_ID.test(source.asset)) throw new KernelError('invalid', '请选择项目素材库中的图片')
    const file = await input.resolve(source.asset)
    input.signal.throwIfAborted()
    if (!file) throw new KernelError('not-found', '找不到重绘图片，请重新关联素材')
    paint = await (
      await loadSharp()
    )(file)
      .autoOrient()
      .resize(width, height, { fit: 'fill' })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer()
    origins.push(source.asset)
  }
  const feather = op.feather ?? 2
  async function patch(frame: Bitmap, box: Box) {
    const { data, width: stride } = frame
    await inBands(box.height, box.width, (from, to) => {
      input.signal.throwIfAborted()
      for (let y = from; y < to; y++)
        for (let x = 0; x < box.width; x++) {
          const i = ((box.y + y) * stride + box.x + x) * 4
          const dx = x + 0.5 - origin.x,
            dy = y + 0.5 - origin.y
          const u = (d * dx - c * dy) / det,
            v = (a * dy - b1 * dx) / det
          const edge = Math.min(u * width, (1 - u) * width, v * height, (1 - v) * height)
          if (edge <= 0) {
            data[i + 3] = 0
            continue
          }
          if (paint) {
            const j = (Math.floor(v * height) * width + Math.floor(u * width)) * 4
            for (let ch = 0; ch < 4; ch++) data[i + ch] = paint[j + ch]!
          } else fill(frame, box, i, x, y)
          if (feather) data[i + 3] = Math.round(data[i + 3]! * Math.min(1, edge / feather))
        }
    })
  }
  return { patch, origins }
}

/** Interpolate opposite edges across the hole. Inverse distance preserves linear gradients; trust a pair less across a strong edge. */
function fill({ data, width, height }: Bitmap, box: Box, i: number, x: number, y: number) {
  const left = x + 1,
    right = box.width - x,
    top = y + 1,
    bottom = box.height - y
  const l = i - 4 * left,
    r = i + 4 * right,
    t = i - 4 * width * top,
    b = i + 4 * width * bottom
  const across = box.x > 0 && box.x + box.width < width ? agreement(data, l, r) : 1
  const down = box.y > 0 && box.y + box.height < height ? agreement(data, t, b) : 1
  const wl = box.x ? across / left : 0,
    wr = box.x + box.width < width ? across / right : 0
  const wt = box.y ? down / top : 0,
    wb = box.y + box.height < height ? down / bottom : 0
  const total = wl + wr + wt + wb
  for (let ch = 0; ch < 4; ch++) {
    const sum = (wl && data[l + ch]! * wl) + (wr && data[r + ch]! * wr) + (wt && data[t + ch]! * wt) + (wb && data[b + ch]! * wb)
    data[i + ch] = Math.round(sum / total)
  }
}
function agreement(data: Uint8Array, a: number, b: number) {
  const difference = Math.abs(data[a]! - data[b]!) + Math.abs(data[a + 1]! - data[b + 1]!) + Math.abs(data[a + 2]! - data[b + 2]!)
  return 1 / (1 + difference / 48)
}

async function processFrames(input: ProductionInput, op: MatteOp, video: Video, region: Selection, raw: string) {
  const { crop, anchor, width, height } = region
  const split = op.action === 'foreground' || op.action === 'background'
  const seed = split && op.seed ? region.point(op.seed.x, op.seed.y) : { x: width / 2, y: height / 2 }
  const segment = split ? segmenter(region, seed, input.signal) : undefined
  const repair = split ? undefined : await patcher(input, op, region)
  const { frames, start } = video.clip
  const bytes = crop.width * crop.height * 4
  await input.room(bytes * frames)
  await videoRun(
    input,
    [
      '-i',
      video.path,
      '-map',
      '0:v:0',
      '-vf',
      `format=rgba,crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`,
      '-fps_mode',
      'passthrough',
      '-frames:v',
      String(frames),
      '-threads',
      '1',
      '-f',
      'rawvideo',
      raw,
    ],
    '无法解码选区画面',
  )
  const file = await open(raw, 'r+')
  try {
    const data = Buffer.allocUnsafe(bytes)
    const image = { ...crop, data }
    let previous: Uint8Array | undefined, initial: Uint8Array | undefined
    // Work outwards from the frame the person marked; a bad end frame must not contaminate the other direction.
    for (let n = 0; n < frames; n++) {
      input.signal.throwIfAborted()
      const frame = n < frames - anchor ? anchor + n : frames - 1 - n
      const box = region.local(frame)
      const offset = frame * bytes
      if ((await file.read(data, 0, bytes, offset)).bytesRead !== bytes) throw new KernelError('invalid', '片段解码帧数不足，请检查原片')
      if (segment) {
        const mask = await segment(image, box, frame === anchor - 1 ? initial : previous)
        if (!mask) throw new KernelError('invalid', `第 ${start + frame} 帧无法分辨主体，请在轮廓周围留出背景并将取样点放在主体内`)
        previous = mask
        if (frame === anchor && anchor > 0) initial = mask.slice()
        data.fill(0)
        await inBands(height, width, (from, to) => {
          input.signal.throwIfAborted()
          for (let y = from; y < to; y++)
            for (let x = 0; x < width; x++) if (mask[y * width + x] === 255) data[((box.y + y) * crop.width + box.x + x) * 4 + 3] = 255
        })
      } else if (repair) {
        await repair.patch(image, box)
        for (let y = 0; y < crop.height; y++) {
          const row = y * crop.width * 4
          if (y < box.y || y >= box.y + height) data.fill(0, row, row + crop.width * 4)
          else {
            data.fill(0, row, row + box.x * 4)
            data.fill(0, row + (box.x + width) * 4, row + crop.width * 4)
          }
        }
      }
      input.signal.throwIfAborted()
      if ((await file.write(data, 0, bytes, offset)).bytesWritten !== bytes)
        throw new KernelError('unavailable', '无法写入选区，请检查磁盘空间')
      input.progress(0.2 + (0.6 * (n + 1)) / frames)
    }
  } finally {
    await file.close()
  }
  return repair?.origins ?? []
}

function composite(op: MatteOp, video: Video, crop: Box, fps: number) {
  const { x, y } = crop
  const base = `[0:v]settb=1/${fps},setpts=N,format=rgba`
  if (op.action === 'remove' || op.action === 'repaint') return `${base}[base];[base][1:v]overlay=${x}:${y}:format=rgb[result]`
  const feather = op.feather ?? 2
  const soften = feather ? `,gblur=sigma=${feather / 2}:steps=3` : ''
  const invert = op.action === 'background' ? ',negate' : ''
  const mask = `[1:v]pad=${video.width}:${video.height}:${x}:${y}:color=black@0,alphaextract${soften}${invert}`
  const alpha = video.alpha
    ? `${base},split[base][original];[original]alphaextract[opacity];${mask}[mask];[opacity][mask]blend=all_mode=multiply`
    : `${base}[base];${mask}`
  return `${alpha}[alpha];[base][alpha]alphamerge[result]`
}

export async function matte(input: ProductionInput, op: MatteOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  const video = await clipFile(input, op.id)
  const region = await selection(input, op, video)
  const { crop } = region
  const split = op.action === 'foreground' || op.action === 'background'
  const alpha = split || video.alpha
  const dir = dirname(video.path)
  const raw = join(dir, 'matte.rgba')
  const output = join(dir, alpha ? 'matte.webm' : 'matte.mp4')
  const fps = input.cut.fps
  const { clip } = video
  let origins: string[]
  try {
    origins = await processFrames(input, op, video, region, raw)
    const audio = video.wav ? ['-i', video.wav, '-map', '2:a:0'] : []
    await videoRun(
      input,
      [
        '-i',
        video.path,
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${crop.width}x${crop.height}`,
        '-framerate',
        String(fps),
        '-i',
        raw,
        ...audio,
        '-filter_complex',
        composite(op, video, crop, fps),
        '-map',
        '[result]',
        '-r',
        String(fps),
        ...videoEncoding(alpha),
        output,
      ],
      alpha ? '无法生成透明视频，请检查 FFmpeg 是否支持 VP9 透明通道和 Opus 音频' : '无法合成修补画面，请检查 FFmpeg',
    )
  } finally {
    await rm(raw, { force: true })
  }
  input.signal.throwIfAborted()
  const cut = await replacedVideo(input, clip, output, origins, { width: video.width, height: video.height, audio: video.audio, alpha })
  const after = (cut.clips.find((c) => c.id === clip.id) ?? cut.overlays?.find((c) => c.id === clip.id))!.source!
  const label = labels[op.action]
  const detail = split
    ? '按选区色彩和轮廓逐帧分离，输出透明 WebM。请复核相近色、发丝和遮挡处。'
    : op.action === 'remove'
      ? '从每帧选区四周插值修补，适合小面积缺陷。'
      : '已将项目图片贴合到选区，透明区域保留原片。'
  return {
    cut,
    materials: [{ ...after, name: `${clip.name} · ${label}` }],
    comparisons: [{ frame: clip.start + region.anchor, before: clip.source!, after }],
    points: [{ item: clip.id, frame: clip.start, end: endOf(clip), label }],
    notices: [`${label} · ${region.track ? '跟踪' : '固定'}选区，共 ${clip.frames} 帧。${detail}`],
  }
}
