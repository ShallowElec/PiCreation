import { z } from 'zod'
import { directionEvidenceSchema, directionRef } from './directionEvidence'
import { rangeSchema } from './productionFields'

export const matchStyleSchema = z.strictObject({
  type: z.literal('matchStyle'),
  action: z
    .enum(['analyze', 'apply'])
    .describe('Study story beats, framing, movement and sound dynamics or adapt them to existing material.'),
  ref: directionRef.describe('One reference video in the project, up to 20 minutes. No footage or soundtrack is copied.'),
  range: rangeSchema.optional().describe('Target range in the current cut, not the reference.'),
  evidence: directionEvidenceSchema.optional().describe('Optional approved visual observations of reference moments and target clips.'),
})
export type MatchStyleOp = z.infer<typeof matchStyleSchema>
