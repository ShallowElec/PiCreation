import { z } from 'zod'
import { boxSchema } from './finish'
import { frame, itemId } from './productionFields'

const subject = {
  type: z.literal('followMotion'),
  id: itemId.describe('Playing video clip or overlay containing the subject.'),
  frame: frame.describe('Absolute cut frame at which the box was drawn. Tracking runs in both directions.'),
  box: boxSchema.describe('Subject on the monitor at that frame: normalized [left, top, right, bottom].'),
}
const offset = z.number().min(-1).max(1)

export const followMotionSchema = z.union([
  z.strictObject({
    ...subject,
    action: z.enum(['caption', 'sticker']),
    target: itemId.describe('Existing overlapping caption/title or sticker overlay id. Replaces position keys over the overlap.'),
    offsetX: offset.optional().describe('Shift the text bottom centre or sticker centre right in canvas widths.'),
    offsetY: offset.optional().describe('Shift the anchor down in canvas heights.'),
  }),
  z.strictObject({
    ...subject,
    action: z.literal('effect'),
    index: z.int().min(0).max(15).describe('Zero-based effect on the source clip. Moves its mask or adds a rectangular mask.'),
  }),
])
export type FollowMotionOp = z.infer<typeof followMotionSchema>
