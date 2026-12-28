import { z } from 'zod'

// A position is an offset of the picture's centre in canvas widths and heights, independent of the export size.
const position = z.number().min(-2).max(2)
export const transformSchema = z.strictObject({
  x: position,
  y: position,
  scale: z.number().min(0.01).max(8),
  rotation: z.number().min(-3600).max(3600),
  opacity: z.number().min(0).max(1),
})
export type Transform = z.infer<typeof transformSchema>
export const identity: Transform = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }

const channels = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'] as const
type Channel = (typeof channels)[number]
type Values = Transform & { volume: number }
const easeSchema = z.enum(['linear', 'in', 'out', 'smooth'])
type Ease = z.infer<typeof easeSchema>
// A trim can leave a different fraction of the outgoing ease on each channel of a single key.
const unit = z.number().min(0).max(1)
const curveSchema = z.tuple([easeSchema, unit, unit]).refine(([, from, to]) => from < to, '缓动区间无效')
const keyframeSchema = transformSchema
  .partial()
  .extend({
    frame: z.int().min(0).max(10_000_000),
    volume: z.number().min(0).max(4).optional(),
    ease: easeSchema.optional(),
    curves: z.partialRecord(z.enum(channels), curveSchema).optional(),
  })
  .refine((key) => channels.some((name) => key[name] !== undefined), '关键帧缺少参数')
  .refine((key) => channels.every((name) => !key.curves?.[name] || key[name] !== undefined), '缓动缺少对应参数')
export const keyframesSchema = z
  .array(keyframeSchema)
  .refine((keys) => keys.every(({ frame }, i) => !i || keys[i - 1]!.frame < frame), '关键帧必须按时间排列且不能重复')
export type Keyframe = z.infer<typeof keyframeSchema>

const color = z.string().regex(/^#[0-9a-f]{6}$/i)
const percent = z.number().min(0).max(100)
export const textStyleSchema = z
  .strictObject({
    font: z.enum(['sans', 'serif', 'mono']),
    size: z.number().min(1).max(30),
    color,
    outline: color,
    stroke: z.number().min(0).max(10),
    background: z.union([z.literal('none'), color]),
    x: percent,
    y: percent,
  })
  .partial()
export type TextStyle = z.infer<typeof textStyleSchema>

/** Text is anchored at the bottom centre of the block. The old height counts from the bottom of the frame. */
export function textStyle(
  cut: { captionStyle?: TextStyle; captionSize?: number; captionHeight?: number },
  caption: { style?: TextStyle; lane?: number },
) {
  const defaults = caption.lane ? {} : cut
  const style = { ...defaults.captionStyle, ...caption.style }
  return {
    font: style.font ?? ('sans' as const),
    size: style.size ?? defaults.captionSize ?? 4.4,
    color: style.color ?? '#FFFFFF',
    outline: style.outline ?? '#000000',
    stroke: style.stroke ?? 2,
    background: style.background ?? 'none',
    x: style.x ?? 50,
    y: style.y ?? 100 - (defaults.captionHeight ?? 8),
  }
}

// Gain and picture keys do not have to coincide. Index once per immutable key list, not once per playback frame.
const curves = new WeakMap<readonly Keyframe[], Map<Channel, Keyframe[]>>()
function indexed(keys: readonly Keyframe[]) {
  const known = curves.get(keys)
  if (known) return known
  const found = new Map<Channel, Keyframe[]>()
  for (const key of keys) {
    for (const name of channels) {
      if (key[name] === undefined) continue
      const curve = found.get(name)
      if (curve) curve.push(key)
      else found.set(name, [key])
    }
  }
  curves.set(keys, found)
  return found
}

function lowerBound(keys: readonly Keyframe[], frame: number) {
  let start = 0
  let end = keys.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (keys[mid]!.frame < frame) start = mid + 1
    else end = mid
  }
  return start
}

type Polynomial = readonly [number, number, number]
const shapes: Record<Ease, Polynomial> = { linear: [1, 0, 0], in: [0, 1, 0], out: [2, -1, 0], smooth: [0, 3, -2] }
const trimmed = new WeakMap<z.infer<typeof curveSchema>, Polynomial>()

/** Coefficients of t, t² and t³ shared by the player and FFmpeg. Normalize the retained part, not a fresh ease at the cut. */
export function easePolynomial(key: Keyframe, name: Channel): Polynomial {
  const curve = key.curves?.[name]
  if (!curve) return shapes[key.ease ?? 'linear']
  const [ease, from, to] = curve
  if (ease === 'linear' || (from === 0 && to === 1)) return shapes[ease]
  const known = trimmed.get(curve)
  if (known) return known
  const [a, b, c] = shapes[ease]
  const span = to - from
  // Expand f(from + span*t) - f(from), cancelling a common span before division to keep short tails accurate.
  const x = a + from * (2 * b + 3 * c * from)
  const y = span * (b + 3 * c * from)
  const z = span * span * c
  const total = x + y + z
  const result: Polynomial = [x / total, y / total, z / total]
  trimmed.set(curve, result)
  return result
}

function sample(keys: readonly Keyframe[], name: Channel, frame: number, tangent = 0) {
  let i = lowerBound(keys, frame)
  if (tangent > 0 && keys[i]?.frame === frame) i++
  const a = keys[i - 1]
  const b = keys[i]
  if (!b) return a![name]!
  if (!a || (!tangent && b.frame === frame)) return b[name]!
  const span = b.frame - a.frame
  const t = (frame - a.frame) / span
  const [x, y, z] = easePolynomial(a, name)
  let progress = t * (x + t * (y + t * z))
  if (tangent) progress += (tangent / span) * (x + t * (2 * y + t * 3 * z))
  if (progress <= 0) return a[name]!
  if (progress >= 1) return b[name]!
  return a[name]! + (b[name]! - a[name]!) * progress
}

/** A clip's local frame before fades. A signed distance along its tangent gives a Bézier control for bounding the viewport. */
export function motionAt(
  item: { transform?: Transform; keyframes?: readonly Keyframe[]; volume: number },
  frame: number,
  tangent = 0,
): Values {
  const result = { ...(item.transform ?? identity), volume: item.volume }
  if (item.keyframes) for (const [name, curve] of indexed(item.keyframes)) result[name] = sample(curve, name, frame, tangent)
  return result
}

/** Moving two channels onto one frame must not make one borrow the other's curve. */
export function mergeKey(previous: Keyframe, key: Keyframe, editing = false): Keyframe {
  const merged = { ...previous, ...key, frame: previous.frame }
  if (!previous.curves && !key.curves && previous.ease === key.ease) return merged
  delete merged.curves
  for (const name of channels) {
    if (merged[name] === undefined) continue
    const unchanged = editing && previous[name] !== undefined && !key.ease && !key.curves?.[name]
    const source = key[name] === undefined || unchanged ? previous : key
    const curve = source.curves?.[name]
    const ease = source.ease ?? 'linear'
    if (curve || ease !== (merged.ease ?? 'linear')) (merged.curves ??= {})[name] = curve ?? [ease, 0, 1]
  }
  return merged
}

export function setKey(keys: readonly Keyframe[] = [], frame: number, values: Omit<Keyframe, 'frame'>, ease?: Ease): Keyframe[] {
  const key = { ...values, frame, ...(ease && { ease }) }
  const i = lowerBound(keys, frame)
  if (keys[i]?.frame === frame) return keys.toSpliced(i, 1, mergeKey(keys[i], key, true))
  return keys.toSpliced(i, 0, key)
}

export function withoutChannels(key: Keyframe, names: readonly Channel[]): Keyframe | undefined {
  if (!names.some((name) => key[name] !== undefined)) return key
  const next = { ...key }
  for (const name of names) delete next[name]
  if (!channels.some((name) => next[name] !== undefined)) return
  if (key.curves) {
    delete next.curves
    for (const name of channels) {
      const curve = key.curves[name]
      if (next[name] !== undefined && curve) (next.curves ??= {})[name] = curve
    }
  }
  return next
}

/** Preserve the motion through a cut: each half needs an interpolated value where it lost its neighbour. */
export function sliceKeys(keys: readonly Keyframe[], from: number, frames: number): Keyframe[] {
  if (!keys.length || frames <= 0) return []
  const last = from + frames - 1
  const kept = keys.slice(lowerBound(keys, from), lowerBound(keys, last + 1)).map((key) => ({ ...key, frame: key.frame - from }))
  const at = (frame: number) => {
    const i = lowerBound(kept, frame)
    if (kept[i]?.frame !== frame) kept.splice(i, 0, { frame })
    return kept[i]!
  }
  for (const [name, curve] of indexed(keys)) {
    const cut = (edge: number) => {
      const i = lowerBound(curve, edge)
      const a = curve[i - 1]
      const b = curve[i]
      if (b?.frame === edge) return
      const key = at(edge - from)
      key[name] = sample(curve, name, edge)
      if (key.ease && key.ease !== 'linear') key.curves = { ...key.curves, [name]: ['linear', 0, 1] }
      if (!a || !b || frames === 1 || (edge === last && a.frame < from)) return
      const original = a.curves?.[name]
      const ease = original?.[0] ?? a.ease
      if (!ease || ease === 'linear') return
      const start = Math.max(from, a.frame)
      const end = Math.min(last, b.frame)
      const lo = original?.[1] ?? 0
      const hi = original?.[2] ?? 1
      const time = (n: number) => (n === b.frame ? hi : lo + ((n - a.frame) / (b.frame - a.frame)) * (hi - lo))
      const outgoing = at(start - from)
      outgoing.curves = { ...outgoing.curves, [name]: [ease, time(start), time(end)] }
    }
    if (curve[0]!.frame < from) cut(from)
    if (curve.at(-1)!.frame > last) cut(last)
  }
  return kept
}
