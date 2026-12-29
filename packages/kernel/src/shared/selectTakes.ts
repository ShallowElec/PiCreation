import { z } from 'zod'
import { directionEvidenceSchema, directionRef } from './directionEvidence'
import { itemId } from './productionFields'

export const selectTakesSchema = z.strictObject({
  type: z.literal('selectTakes'),
  action: z.enum(['rank', 'select']).describe('Rank only, or propose the strongest playable take without moving the cut.'),
  id: itemId.describe('One playing main-picture clip; its current take is included automatically.'),
  refs: z
    .array(directionRef)
    .min(1)
    .max(12)
    .refine((refs) => new Set(refs).size === refs.length, '请勿重复选择素材')
    .optional()
    .describe('Project picture or video refs. Omit to compare the other versions of this storyboard shot.'),
  intent: z.string().trim().min(1).max(1000).optional().describe('Performance, action or plot beat to favour.'),
  evidence: directionEvidenceSchema.optional().describe('Optional approved visual observations of these takes and adjacent clips.'),
})
export type SelectTakesOp = z.infer<typeof selectTakesSchema>
