import { z } from 'zod'

const unit = z.number().min(0).max(1)
const signed = z.number().min(-1).max(1)
const frame = z.int().min(0).max(10_000_000)
const color = z.string().regex(/^#[0-9a-f]{6}$/i)
const name = z.string().trim().min(1).max(128)
const point = z.strictObject({ x: unit, y: unit })
const extent = z.number().min(0.001).max(2)
const ordered = (keys: { frame: number }[]) => keys.every(({ frame }, i) => !i || frame > keys[i - 1]!.frame)

/** The box is centred on the fitted picture. Polygon vertices travel with it, in box coordinates. */
export const maskSchema = z
  .strictObject({
    shape: z.enum(['rectangle', 'ellipse', 'polygon']),
    ...point.shape,
    width: extent,
    height: extent,
    points: z.array(point).min(3).max(32).optional(),
    invert: z.boolean().optional(),
    feather: unit.optional(),
    keys: z.array(point.extend({ frame })).max(64).refine(ordered, '遮罩关键帧须按时间排列且不能重复').optional(),
  })
  .refine(({ shape, points }) => shape !== 'polygon' || points !== undefined, '自由遮罩至少需要三个顶点')
export type Mask = z.infer<typeof maskSchema>

const base = z.strictObject({ disabled: z.boolean().optional(), mask: maskSchema.optional() })
const intensity = base.extend({ amount: unit })
export const effectSchema = z.discriminatedUnion('type', [
  intensity.extend({ type: z.enum(['blur', 'sharpen', 'mosaic', 'vignette', 'grain']) }),
  base.extend({ type: z.enum(['flipX', 'flipY']) }),
  base.extend({ type: z.literal('mask'), mask: maskSchema }),
  base.extend({ type: z.literal('tones'), highlights: signed, shadows: signed }),
  intensity.extend({ type: z.literal('lut'), look: z.enum(['cinema', 'amber', 'cyan', 'mono']) }),
  base.extend({ type: z.literal('key'), color, similarity: unit.min(0.01), softness: unit }),
])
export type Effect = z.infer<typeof effectSchema>
export const effectsSchema = z.array(effectSchema).max(16)
export const blendSchema = z.enum(['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'difference'])
export type Blend = z.infer<typeof blendSchema>
export const transitionSchema = z.enum(['cut', 'fade', 'dissolve', 'push', 'pull', 'wipe', 'zoom', 'blur', 'flash', 'match'])
export const animationSchema = z.strictObject({
  type: z.enum(['highlight', 'fade', 'rise', 'pop', 'credits']),
  color: color.optional(),
  frames: frame.positive().optional(),
})
export type Animation = z.infer<typeof animationSchema>
export const retimeSchema = z
  .strictObject({
    /** Fractional source offset left by splitting a ramp between whole source frames. */
    phase: unit.lt(1).optional(),
    reverse: z.boolean().optional(),
    freeze: z.boolean().optional(),
    preservePitch: z.boolean().optional(),
    curve: z
      .array(z.strictObject({ frame, speed: z.number().min(0.1).max(8) }))
      .min(1)
      .max(16)
      .refine((keys) => keys[0]?.frame === 0 && ordered(keys), '变速曲线须从第 0 帧开始且按时间排列')
      .optional(),
  })
  .refine(({ freeze, reverse, curve }) => !freeze || (!reverse && !curve), '定格不能同时倒放或曲线变速')
export type Retime = z.infer<typeof retimeSchema>
export const adjustmentSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name,
  start: frame,
  frames: frame.positive(),
  disabled: z.boolean().optional(),
  effects: effectsSchema.refine((effects) => !effects.some(({ type }) => type === 'key' || type === 'mask'), '调整图层不能抠像或裁切'),
})
export type Adjustment = z.infer<typeof adjustmentSchema>
export const presetSchema = z.strictObject({ name, effects: effectsSchema.min(1) })
export type EffectPreset = z.infer<typeof presetSchema>

export function maskAt(mask: Mask, frame: number): Mask {
  if (!mask.keys?.length) return mask
  let x = mask.x,
    y = mask.y,
    from = 0
  for (const key of mask.keys) {
    if (key.frame > frame) {
      const t = key.frame === from ? 1 : Math.max(0, (frame - from) / (key.frame - from))
      return { ...mask, x: x + (key.x - x) * t, y: y + (key.y - y) * t }
    }
    ;({ x, y, frame: from } = key)
  }
  return { ...mask, x, y }
}

/** A split through a move keeps both interpolated end points, not a fresh motion from the old start. */
export function sliceMask(mask: Mask, from: number, frames: number): Mask {
  if (!mask.keys?.length) return mask
  const { keys: _, ...start } = maskAt(mask, from)
  const last = frames - 1
  const keys = mask.keys.filter((k) => k.frame > from && k.frame < from + last).map((k) => ({ ...k, frame: k.frame - from }))
  if (last > 0 && mask.keys.at(-1)!.frame >= from + last) {
    const { x, y } = maskAt(mask, from + last)
    keys.push({ frame: last, x, y })
  }
  return keys.length ? { ...start, keys } : start
}
export function sliceEffects(effects: Effect[], from: number, frames: number): Effect[] {
  return effects.map((effect) => (effect.mask?.keys?.length ? { ...effect, mask: sliceMask(effect.mask, from, frames) } : effect))
}
