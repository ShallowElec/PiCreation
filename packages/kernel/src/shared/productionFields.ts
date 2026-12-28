import { z } from 'zod'

export const itemId = z.string().trim().min(1).max(256)
export const frame = z.int().min(0).max(10_000_000)
export const rangeSchema = z
  .strictObject({ start: frame, end: frame.positive() })
  .refine(({ start, end }) => start < end, '出点必须晚于入点')
export type FilmRange = z.infer<typeof rangeSchema>
export const title = z.string().trim().min(1).max(128)
const unit = z.number().min(0).max(1)
const pan = z.number().min(-1).max(1)
const ordered = (keys: { frame: number }[]) => keys.every((key, i) => i === 0 || key.frame > keys[i - 1]!.frame)

export const chapterSchema = z.strictObject({
  id: itemId,
  name: title,
  start: frame,
  frames: frame.positive(),
  kind: z.enum(['chapter', 'marker']),
})
export type Chapter = z.infer<typeof chapterSchema>
export const voiceRoleSchema = z.strictObject({
  speaker: title,
  model: z.string().trim().min(1).max(512),
  voice: z.string().trim().min(1).max(512),
  emotion: z.string().max(512).optional(),
  speed: z.number().min(0.5).max(2).optional(),
  pauseMs: z.int().min(0).max(10000).optional(),
  breath: unit.optional(),
})
export type VoiceRole = z.infer<typeof voiceRoleSchema>
export const memorySchema = z.strictObject({ key: title, value: z.string().trim().min(1).max(2000) })
export const spatialSchema = z.strictObject({
  pan,
  distance: unit,
  keys: z
    .array(z.strictObject({ frame, pan, distance: unit }))
    .max(128)
    .refine(ordered, '声像关键帧须按时间排列且不能重复')
    .optional(),
})
export type Spatial = z.infer<typeof spatialSchema>
export const positionKeySchema = z.strictObject({ frame, x: unit, y: unit })
export type PositionKey = z.infer<typeof positionKeySchema>
export const positionsSchema = z.array(positionKeySchema).max(128).refine(ordered, '文字位置关键帧须按时间排列且不能重复')
/** Offsets are UTF-16 positions in the original cue, never indices into a normalized transcript. */
export const wordTimingSchema = z
  .strictObject({ from: frame, to: frame.positive(), start: frame, end: frame.positive() })
  .refine(({ from, to, start, end }) => from < to && start < end, '字词范围或时间无效')
export type WordTiming = z.infer<typeof wordTimingSchema>
export const timingsSchema = z
  .array(wordTimingSchema)
  .max(6000)
  .refine(
    (keys) => keys.every(({ from, start }, i) => i === 0 || (keys[i - 1]!.to <= from && keys[i - 1]!.start <= start)),
    '字词时间须按原文顺序排列',
  )
export const templateSchema = z.strictObject({ id: itemId, part: z.enum(['intro', 'outro', 'titles', 'sound']), source: itemId })
export type LinkTag = z.infer<typeof templateSchema>

/** The target keeps this receipt even when a local edit deletes every tagged item. */
export const templateLinkSchema = templateSchema.extend({
  part: z.enum([...templateSchema.shape.part.options, 'cast', 'subtitles'] as const),
  sourceCut: itemId,
  items: z.array(itemId).max(256),
  /** A title or sound stays after the opening even if the opening becomes an independent copy. */
  offset: frame.optional(),
  stamp: z.string().regex(/^[\w-]{43}$/u),
})
export type TemplateLink = z.infer<typeof templateLinkSchema>
