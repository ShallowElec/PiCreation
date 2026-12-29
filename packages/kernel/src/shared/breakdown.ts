import { z } from 'zod'
import { itemId, rangeSchema } from './productionFields'

export const breakdownSchema = z.discriminatedUnion('action', [
  z.strictObject({
    type: z.literal('breakdown'),
    action: z.literal('shots').describe('Detect scene cuts and append editable shots and source trims. Keep the script and existing edit.'),
    ref: itemId.describe('Project video media ref. Analyze the complete video, not an existing timeline trim.'),
    threshold: z.number().min(0.01).max(0.99).optional().describe('Scene change threshold, 0.30 by default. Lower finds more cuts.'),
    minFrames: z.int().min(1).max(600).optional().describe('Minimum shot length in timeline frames. Defaults to about 0.3 seconds.'),
  }),
  z.strictObject({
    type: z.literal('breakdown'),
    action: z
      .literal('shorts')
      .describe('Split the current edit into new, independent versions at chapters, markers, cuts or dialogue boundaries.'),
    seconds: z.number().min(1).max(600).describe('Target duration per version. Whole dialogue cues and protected shots take precedence.'),
    range: rangeSchema.optional().describe('Original cut frames [start, end); omit for the complete edit.'),
  }),
])
export type BreakdownOp = z.infer<typeof breakdownSchema>
