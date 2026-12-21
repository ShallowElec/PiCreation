/** A project's script and shot list are one editable document, independent of any cards made from it. */
import { z } from 'zod'

/** A single, stable record lets the command bus detect two pages starting a script at the same time. */
export const STORY = 'story'

const shotSchema = z.strictObject({
  id: z.string().min(1),
  number: z.string(),
  action: z.string(),
  source: z.string(),
  people: z.string(),
  scene: z.string(),
  sound: z.string(),
  duration: z.string(),
  references: z.string(),
  imageIds: z.array(z.string().min(1)),
  size: z.string().optional(),
  camera: z.string().optional(),
  anchor: z
    .strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() })
    .refine(({ start, end }) => end > start)
    .optional(),
})

export const storySchema = z.strictObject({
  title: z.string(),
  script: z.string(),
  shots: z.array(shotSchema).refine((shots) => new Set(shots.map((s) => s.id)).size === shots.length, '镜头 ID 重复'),
})

export type StoryShot = z.infer<typeof shotSchema>
export type StoryDraft = z.infer<typeof storySchema>
