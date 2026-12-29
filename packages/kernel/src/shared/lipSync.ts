import { z } from 'zod'
import { boxSchema } from './finish'
import { itemId } from './productionFields'

export const lipSyncSchema = z.strictObject({
  type: z.literal('lipSync'),
  id: itemId.describe('Video clip with a clear, resting mouth. Use only footage authorized for lip animation.'),
  audio: itemId.describe('Overlapping timeline dialogue clip or video whose audio drives the mouth. Does not replace or move sound.'),
  box: boxSchema.describe(
    'First-frame mouth box [left, top, right, bottom], centered on the lip seam with room above and below. Tracks motion.',
  ),
  strength: z
    .number()
    .min(0.1)
    .max(1)
    .optional()
    .describe('Amount of local lip deformation from speech energy and frequency bands; default 0.8.'),
})
export type LipSyncOp = z.infer<typeof lipSyncSchema>
