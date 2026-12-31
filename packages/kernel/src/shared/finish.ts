import { equal } from '@picreation/core'
import { z } from 'zod'
import { keyframesSchema } from './motion'
import type { WorkedOn } from './takes'
import type { Cut, FilmClip } from './timeline'

const id = z.string().min(1).max(256)
const frame = z.int().min(0).max(10_000_000)
const position = z.number().min(0).max(1)
const ids = z
  .array(id)
  .min(1)
  .max(1000)
  .refine((items) => new Set(items).size === items.length, '片段重复')
const side = z.int().min(16).max(7680).multipleOf(2)

/** Normalized programme coordinates, not the dimensions of the monitor or the original asset. */
export const boxSchema = z.tuple([position, position, position, position]).refine(([l, t, r, b]) => l < r && t < b, '选框没有面积')
export type Box = z.infer<typeof boxSchema>

export const gradeSchema = z.strictObject({
  exposure: z.number().min(-2).max(2),
  temperature: z.number().min(-1).max(1),
  contrast: z.number().min(0).max(2),
  saturation: z.number().min(0).max(2),
})
export type Grade = z.infer<typeof gradeSchema>
export const neutralGrade: Grade = { exposure: 0, temperature: 0, contrast: 1, saturation: 1 }

export const voiceEQ = { low: 85, high: 9000, presence: 3000, boost: 3 } as const
export const masterSchema = z.strictObject({
  gain: z.number().min(0).max(8),
  denoise: z.boolean(),
  enhance: z.boolean(),
  // Generated attenuation stays separate from the editor's fader automation. Mixing twice must not lower it twice.
  duck: keyframesSchema
    .refine(
      (keys) => keys.every((key) => key.volume !== undefined && key.volume <= 1 && Object.keys(key).length === 2),
      '自动避让只接受线性衰减',
    )
    .optional(),
})
export type Master = z.infer<typeof masterSchema>

export const preferenceSchema = z.strictObject({
  kind: z.enum(['character', 'look', 'titles', 'sound', 'other']),
  text: z.string().trim().min(1).max(1000),
})
export type CreativePreference = { id: string } & z.infer<typeof preferenceSchema>

/** Only the finding's evidence is additional to a review. Its position, status and text have a single owner. */
export const findingSchema = z.strictObject({
  code: z.enum([
    'character',
    'wardrobe',
    'prop',
    'location',
    'light',
    'colour',
    'caption',
    'audio',
    'gap',
    'frozen',
    'missing',
    'sync',
    'space',
    'anatomy',
    'motion',
    'flicker',
    'story',
    'direction',
    'gaze',
  ]),
  item: id.optional(),
  reference: id.optional(),
  ignored: z.boolean().optional(),
})
export type Finding = z.infer<typeof findingSchema> & { frame: number; text: string }

export const variantSchema = z.strictObject({ name: z.string().trim().min(1).max(128), pace: z.enum(['calm', 'brisk', 'commercial']) })
export type Variant = z.infer<typeof variantSchema>

export const localFinishSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('grade'), ids: ids.optional(), reference: id.optional() }),
  z.strictObject({
    type: z.literal('reframe'),
    ids: ids.optional(),
    width: side,
    height: side,
    box: boxSchema.optional(),
    frame: frame.optional(),
  }),
  z.strictObject({ type: z.literal('mix') }),
  z.strictObject({
    type: z.literal('audit'),
    range: z
      .strictObject({ start: frame, end: frame })
      .refine(({ start, end }) => end > start, '出点必须晚于入点')
      .optional(),
  }),
])
export const finishSchema = z.union([localFinishSchema, z.strictObject({ type: z.literal('repair'), ids })])
export type FinishOp = z.infer<typeof finishSchema>
export interface FinishResult {
  cut: Cut
  findings: Finding[]
  notices: string[]
  repaired: string[]
  workedOn?: WorkedOn
}

/** A ripple before a protected picture can move it without ever writing that picture. Compare actual starts as well. */
export function protectedChange(before: Cut, after: Cut): string | undefined {
  const any = (cut: Cut) => cut.clips.some((c) => c.protected) || cut.overlays?.some((c) => c.protected)
  if (!any(before) && !any(after)) return
  const resized = before.fps !== after.fps || before.width !== after.width || before.height !== after.height
  const adjusted = (clip: FilmClip, start: number) => {
    if (!clip.protected || clip.excluded || before.adjustments === after.adjustments) return false
    const over = (cut: Cut) =>
      cut.adjustments?.filter((layer) => !layer.disabled && layer.start < start + clip.frames && layer.start + layer.frames > start) ?? []
    return !equal(over(before), over(after))
  }
  const own = (cut: Cut) => new Set(cut.sounds.flatMap(({ source, start }) => (source || typeof start === 'number' ? [] : [start[0]])))
  const was = own(before)
  const now = own(after)
  const same = (clip: FilmClip, next: FilmClip) => {
    if (resized || was.has(clip.id) !== now.has(clip.id)) return false
    if (clip.protected === next.protected) return equal(clip, next)
    if (next.protected) {
      const { follows: _follow, ...pinned } = clip
      return equal({ ...pinned, protected: true }, next)
    }
    const { protected: _pin, ...unlocked } = clip
    return equal(unlocked, next)
  }
  const starts = new Map<string, { clip: FilmClip; start: number }>()
  let start = 0
  for (const clip of after.clips) {
    starts.set(clip.id, { clip, start })
    if (!clip.excluded) start += clip.frames
  }
  start = 0
  for (const clip of before.clips) {
    const next = starts.get(clip.id)
    if ((clip.protected || next?.clip.protected) && (!next || next.start !== start || !same(clip, next.clip) || adjusted(clip, start)))
      return clip.name || clip.id
    if (!clip.excluded) start += clip.frames
  }
  if (before.overlays?.length) {
    const layers = new Map(after.overlays?.map((c) => [c.id, c]))
    for (const clip of before.overlays) {
      const next = layers.get(clip.id)
      if ((clip.protected || next?.protected) && (!next || !same(clip, next) || adjusted(clip, clip.start))) return clip.name || clip.id
    }
  }
}
