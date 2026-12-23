/** An episode's script and shot list are one record of its film (`film.ts`), independent of any cards made from them. */
import { z } from 'zod'

const shotSchema = z.strictObject({
  id: z.string().min(1),
  number: z.string(),
  action: z.string(),
  source: z.string(),
  people: z.string(),
  scene: z.string(),
  sound: z.string(),
  duration: z.string(),
  /** Somebody set `duration`, so the shot stays that long whatever is said in it (`shotLength.ts`). */
  held: z.literal(true).optional(),
  references: z.string(),
  imageIds: z.array(z.string().min(1)),
  size: z.string().optional(),
  camera: z.string().optional(),
  anchor: z
    .strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() })
    .refine(({ start, end }) => end > start)
    .optional(),
})

const distinct = (shots: readonly { id: string }[]) => new Set(shots.map((s) => s.id)).size === shots.length

export const storySchema = z.strictObject({
  title: z.string(),
  script: z.string(),
  shots: z.array(shotSchema).refine(distinct, '镜头 ID 重复'),
})

/**
 * Shots as an agent proposes them. Its lengths are guesses, which nobody holds a shot to; what `read_story` says of the
 * shots it has read beside what they hold may come back with them.
 */
export const proposedShots = z
  .array(
    shotSchema
      .extend({
        duration: z
          .string()
          .describe('What the shot lasts at least, such as 4s: its lines may make it longer. Empty when they alone decide.'),
        held: z.literal(true).optional().describe('As read; ignored. A shot whose duration is left as it is stays held.'),
        length_s: z.number().optional().describe('As read; ignored.'),
      })
      .transform(({ held: _held, length_s: _length, ...shot }): StoryShot => shot),
  )
  .refine(distinct, '镜头 ID 重复')

export type StoryShot = z.infer<typeof shotSchema>
export type StoryDraft = z.infer<typeof storySchema>
