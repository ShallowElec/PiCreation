import { z } from 'zod'
import { boxSchema } from './finish'
import { frame, itemId } from './productionFields'

const target = {
  type: z.literal('matte'),
  id: itemId.describe('Picture or overlay clip, not a media ref.'),
  frame: frame.optional().describe('Absolute cut frame of the selection. Defaults to the first frame of the clip.'),
  box: boxSchema.describe(
    'Normalized monitor box [left, top, right, bottom]. Enclose one subject with a little margin or just the defect.',
  ),
  track: z.boolean().optional().describe('Follow this patch both ways through the clip. Set false to keep it fixed on the source.'),
  feather: z.number().min(0).max(32).optional().describe('Edge softness in source pixels (default 2, zero for a hard edge).'),
}
const coordinate = z.number().min(0).max(1)

export const matteSchema = z.discriminatedUnion('action', [
  z
    .strictObject({
      ...target,
      action: z
        .enum(['foreground', 'background'])
        .describe('Keep the selected subject or its surroundings, with transparency for compositing.'),
      seed: z
        .strictObject({ x: coordinate, y: coordinate })
        .optional()
        .describe('Point on the subject inside the box in normalized monitor coordinates. Defaults to the center.'),
    })
    .refine(({ seed, box: [l, t, r, b] }) => !seed || (seed.x >= l && seed.x <= r && seed.y >= t && seed.y <= b), '请在选框内指定主体'),
  z.strictObject({ ...target, action: z.literal('remove').describe('Inpaint a small defect from the surrounding pixels of each frame.') }),
  z.strictObject({
    ...target,
    action: z.literal('repaint'),
    ref: itemId.describe('Project still media ref. Its visible pixels are fitted over the selected patch, not the whole frame.'),
  }),
])
export type MatteOp = z.infer<typeof matteSchema>
