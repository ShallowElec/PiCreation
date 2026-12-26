import { z } from 'zod'
import { studioSpecSchema, studioToolSchema } from './studio'

const drawing = z.enum(['pose', 'scribble', 'lineart', 'canny', 'depth'])
const mode = z.enum(['generate', 'reference', 'redraw'])
const distinct = (values: string[]) => new Set(values).size === values.length
const colors = z.int().positive().max(64)

/** A model opts into the editors it understands on the device that produced this catalog. */
export const creativeToolsSchema = z.strictObject({
  studio: studioToolSchema.optional(),
  layout: z
    .strictObject({
      modes: z.array(mode).min(1).max(3).refine(distinct),
      style: z.literal(true).optional(),
      palette: z.strictObject({ global: colors, region: colors }).optional(),
    })
    .optional(),
  background: z.strictObject({ matchFirst: z.literal(true) }).optional(),
  transparent: z.literal(true).optional(),
  drawing: z.strictObject({ kinds: z.array(drawing).min(1).max(5).refine(distinct), fullRange: z.boolean() }).optional(),
  // The host turns a timed path into directions before approval. This is not native point tracking.
  motion: z.strictObject({ mode: z.literal('prompt') }).optional(),
})
export type CreativeTools = z.infer<typeof creativeToolsSchema>

const position = z.number().min(0).max(1)
const palette = z.array(z.string().regex(/^#[0-9A-F]{6}$/)).max(64)
const region = z.strictObject({
  label: z.enum(['object', 'character', 'text']),
  caption: z.string(),
  text: z.string().optional(),
  bbox: z.tuple([position, position, position, position]),
  palette: palette.optional(),
})
const style = z.strictObject({
  palette: palette.optional(),
  background: z.string().optional(),
  lighting: z.string().optional(),
  aesthetics: z.string().optional(),
  medium: z.string().optional(),
  photo: z.string().optional(),
})

/** Execution data only. Boxes are fractions [left, top, right, bottom] from the top left, not model coordinates. */
export const creativeInputSchema = z.strictObject({
  studio: studioSpecSchema.optional(),
  regions: z.array(region).optional(),
  style: style.optional(),
  transparent: z.literal(true).optional(),
  snapback: z.enum(['on', 'off']).optional(),
})
export type CreativeInput = z.infer<typeof creativeInputSchema>
