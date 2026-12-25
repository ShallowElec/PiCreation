/** A reviewable storyboard proposal from a person or an external agent; it never changes the live script or shots itself. */
import { z } from 'zod'
import { storySchema, type StoryShot } from './story'

const anchor = z.strictObject({ start: z.int().nonnegative(), end: z.int().nonnegative() }).refine(({ start, end }) => end > start)

/** Suggestions stay deliberately free-form apart from their source identity and ordinary editable shot records. */
export const suggestionSchema = z.strictObject({
  id: z.string().min(1),
  requestId: z.string().min(1).max(256).optional(),
  created: z.number().finite().nonnegative(),
  by: z.string().min(1),
  title: z.string(),
  source: z.string(),
  anchor: anchor.optional(),
  shots: storySchema.shape.shots,
  notes: z.string(),
})

export type StorySuggestion = Omit<z.infer<typeof suggestionSchema>, 'shots'> & { shots: StoryShot[] }
