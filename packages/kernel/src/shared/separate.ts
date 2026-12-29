import { z } from 'zod'
import { itemId } from './productionFields'

export const separateSchema = z.union([
  z.strictObject({
    type: z.literal('separate'),
    action: z.literal('inspect').describe('Check local separation tools and model readiness without reading the recording.'),
  }),
  z.strictObject({
    type: z.literal('separate'),
    action: z.literal('split').describe('Mute the original and place editable dialogue, music and background/FX on the same cut.'),
    id: itemId.describe('An audible sound, video or overlay (up to 10 minutes). Select the sound itself if detached.'),
    mode: z
      .enum(['cpu', 'model'])
      .describe('cpu: approximate local signal separation. model: require the installed offline model; never download or fall back.'),
  }),
])
export type SeparateOp = z.infer<typeof separateSchema>
