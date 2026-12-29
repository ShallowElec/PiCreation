import { setImmediate as turn } from 'node:timers/promises'
import type { Creation } from '../shared/filmCreation'
import { styleCut } from '../shared/editEffects'
import { maskAt, type Mask } from '../shared/effects'
import type { FilmRange, PositionKey } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { endOf, laidOut, type Cut, type PlayedClip } from '../shared/timeline'
import type { FinishInput } from './finish'
import { analysisRuntime, sample, sampleGrid, times, view } from './visualAnalysis'

/** Track the enclosed subject, even when the effect is applied outside it. */
function inside(mask: Mask, x: number, y: number) {
  if (mask.shape === 'rectangle') return true
  if (mask.shape === 'ellipse') return (x - 0.5) ** 2 + (y - 0.5) ** 2 <= 0.25
  let included = false
  let a = mask.points!.at(-1)!
  for (const b of mask.points!) {
    if (a.y > y !== b.y > y && x < a.x + ((b.x - a.x) * (y - a.y)) / (b.y - a.y)) included = !included
    a = b
  }
  return included
}

/** Only search inside the visible crop. Include a one-pixel rim so a solid object has a measurable edge. */
function axis(from: number, to: number, size: number, position: number, extent: number) {
  const scale = (to - from) * size
  const centre = from * size + position * scale
  const span = extent * scale + 2
  const low = Math.max(0, Math.ceil(from * size - 0.5))
  const high = Math.min(size - 1, Math.floor(to * size - 0.5))
  if (span < 5 || centre < low || centre > high + 1) return
  const start = Math.max(low, Math.ceil(centre - span / 2 - 0.5))
  const end = Math.min(high, Math.floor(centre + span / 2 - 0.5))
  return {
    start,
    end,
    radius: Math.ceil((high - low + 1) / 5),
    min: low - start,
    max: high - end,
    local: (i: number) => (i + 0.5 - centre) / span + 0.5,
    at: (offset: number) => Math.max(0, Math.min(1, position + offset / scale)),
  }
}

/** Match translations of the original patch, not an ever-changing patch that can drift onto the background. */
function tracker(mask: Mask, map: ReturnType<typeof view>, first: Buffer) {
  const { width, height } = sampleGrid
  const x = axis(map.u(0, 0), map.u(1, 0), width, mask.x, mask.width)
  const y = axis(map.v(0, 0), map.v(0, 1), height, mask.y, mask.height)
  if (!x || !y) return
  const step = Math.ceil(Math.sqrt(((x.end - x.start + 1) * (y.end - y.start + 1)) / 384))
  const offsets: number[] = []
  let red = 0,
    green = 0,
    blue = 0,
    squares = 0
  for (let row = y.start; row <= y.end; row += step) {
    for (let col = x.start; col <= x.end; col += step) {
      const i = (row * width + col) * 4
      if (first[i + 3]! < 128 || !inside(mask, x.local(col), y.local(row))) continue
      offsets.push(i)
      const r = first[i]!,
        g = first[i + 1]!,
        b = first[i + 2]!
      red += r
      green += g
      blue += b
      squares += r * r + g * g + b * b
    }
  }
  const count = offsets.length
  if (count < 12) return
  const contrast = squares - (red * red + green * green + blue * blue) / count
  if (contrast < count * 3 * 10 ** 2) return
  const scores = new Float64Array((2 * x.radius + 1) * (2 * y.radius + 1))
  const margin = contrast * 0.04
  let dx = 0,
    dy = 0
  return (pixels: Buffer, restart: boolean) => {
    if (restart) dx = dy = 0
    const left = Math.max(x.min, dx - x.radius),
      right = Math.min(x.max, dx + x.radius)
    const top = Math.max(y.min, dy - y.radius),
      bottom = Math.min(y.max, dy + y.radius)
    let best = Infinity,
      n = 0
    for (let v = top; v <= bottom; v++) {
      for (let u = left; u <= right; u++) {
        const shift = (v * width + u) * 4
        let error = 0
        for (const i of offsets) {
          const j = i + shift
          if (pixels[j + 3]! < 128) {
            error = Infinity
            break
          }
          error += (pixels[j]! - first[i]!) ** 2 + (pixels[j + 1]! - first[i + 1]!) ** 2 + (pixels[j + 2]! - first[i + 2]!) ** 2
          if (error > best + margin) break
        }
        scores[n++] = error
        if (error < best) {
          best = error
          dx = u
          dy = v
        }
      }
    }
    // A flat patch costs at least its template variance. Also reject spatially distinct near-ties.
    if (best > contrast * 0.65) return
    for (let i = 0; i < n; i++) {
      if (scores[i]! > best + margin) continue
      const u = left + (i % (right - left + 1)),
        v = top + Math.floor(i / (right - left + 1))
      if (Math.abs(u - dx) > (x.end - x.start + 1) / 3 || Math.abs(v - dy) > (y.end - y.start + 1) / 3) return
    }
    return { x: x.at(dx), y: y.at(dy) }
  }
}

export function trackingClip(cut: Cut, id: string, layout = laidOut(cut)): PlayedClip {
  const clip = layout.clips.get(id) ?? cut.overlays?.find((item) => item.id === id)
  if (!clip || clip.excluded || clip.source?.kind !== 'video' || clip.frames < 2 || clip.retime?.freeze)
    throw new KernelError('invalid', '请选择至少两帧的非定格视频片段')
  return clip
}

// Effect masks move with the fitted picture, before the clip's own transform and motion.
export const fittedView = (cut: Cut, clip: PlayedClip, aspect: number) =>
  view(cut, { ...clip, transform: undefined, keyframes: undefined }, aspect, 0)

/** Track from the selected cut frame, returning fitted centres on the clip clock. Never publish a partial path. */
export async function trackSubject(
  input: FinishInput,
  clip: PlayedClip,
  seed: Mask,
  frame = clip.start,
  range: FilmRange = { start: clip.start, end: endOf(clip) },
  progress?: (fraction: number) => void,
): Promise<{ keys: PositionKey[] } | Pick<Creation, 'points' | 'notices'>> {
  const { cut, signal } = input
  signal.throwIfAborted()
  if (!Number.isInteger(frame) || frame < clip.start || frame >= endOf(clip)) throw new KernelError('invalid', '请在所选视频片段内框选主体')
  const first = Math.min(frame, range.start)
  const frames = Math.max(frame + 1, range.end) - first
  const count = frames > 64 && frame > first && frame < first + frames - 1 ? 63 : Math.min(64, frames)
  const at = times({ ...clip, frames }, count, frame - first).map((t) => t + first - clip.start)
  const anchor = at.indexOf(frame - clip.start)
  const notices: string[] = []
  const local = { ...input, runtime: async () => analysisRuntime(await input.runtime()) }
  const samples = await sample(local, clip, at, notices)
  signal.throwIfAborted()
  if (!samples) return { points: [], notices }
  const follow = tracker(seed, fittedView(cut, clip, samples.aspect), samples.frames[anchor]!.pixels)
  if (!follow)
    return {
      points: [{ frame, item: clip.id, label: '跟踪选区' }],
      notices: ['选区内的可见细节或对比度不足，请框住有明显轮廓的主体再跟踪。'],
    }
  const keys = new Array<PositionKey>(at.length)
  keys[anchor] = { frame: at[anchor]!, x: seed.x, y: seed.y }
  let found = 1
  for (const direction of [-1, 1]) {
    for (let i = anchor + direction; samples.frames[i]; i += direction) {
      await turn()
      signal.throwIfAborted()
      const sample = samples.frames[i]!
      const point = follow(sample.pixels, i === anchor + direction)
      if (!point)
        return {
          points: [{ frame: clip.start + sample.frame, item: clip.id, label: '跟踪丢失' }],
          notices: ['无法可靠跟踪同一主体，已保留原设置。请缩短片段或重新框选。'],
        }
      keys[i] = { frame: sample.frame, ...point }
      progress?.(++found / at.length)
    }
  }
  return { keys }
}

export async function trackMask(input: FinishInput, id: string, index: number): Promise<Creation> {
  const { cut, signal } = input
  signal.throwIfAborted()
  const clip = trackingClip(cut, id)
  if (clip.protected || cut.locked.includes('picture')) throw new KernelError('refused', '请先解锁画面轨或解除镜头保护')
  const effects = clip.effects
  const effect = effects?.[index]
  if (!effects || !effect?.mask) throw new KernelError('invalid', '请先给要跟踪的效果设置遮罩')
  const seed = maskAt(effect.mask, 0)
  const result = await trackSubject(input, clip, seed)
  if (!('keys' in result)) return result
  const { keys } = result
  if (keys.every((key) => key.x === seed.x && key.y === seed.y)) return { points: [], notices: ['未检测到明显位移，已保留原遮罩。'] }
  const next = effects.with(index, { ...effect, mask: { ...seed, keys } })
  return {
    cut: styleCut(cut, { action: 'set', ids: [id], effects: next }),
    points: [{ frame: clip.start, end: endOf(clip), item: id, label: `${clip.name} · 遮罩跟踪` }],
    notices: [`在本机跟踪了 ${keys.length} 个取样位置，将替换该遮罩的位置关键帧。请复核遮挡和快速运动处。`],
  }
}
