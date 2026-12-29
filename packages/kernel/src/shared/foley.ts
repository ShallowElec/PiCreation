import { z } from 'zod'
import { privateText } from './creationMedia'
import { frame, itemId, rangeSchema, title } from './productionFields'

const music = /配乐|音乐|伴奏|歌曲|(?:^|[^a-z])(?:music|bgm|song|score)(?:$|[^a-z])/iu
export function validFoleyName(text: string): boolean {
  return !!text.trim() && !privateText.test(text) && !music.test(text)
}

const type = z.literal('foley')
const ref = itemId.optional().describe('Project audio or video media ref, never a path. No music.')
const volume = z.number().min(0.01).max(2).optional().describe('Linear playback gain.')

export const foleySchema = z.union([
  z.strictObject({
    type,
    action: z
      .enum(['spot', 'sync'])
      .describe(
        'Spot sound events without editing, or align project effects to them. No generation. For missing sounds get approval for scope, provider and cost before prepare_cut_segment and the video-to-audio soundtrack step with keep:false.',
      ),
    id: itemId.describe('Playing main picture clip. Automatic spotting scans up to 5 minutes and returns up to 128 events.'),
    range: rangeSchema.optional().describe('Absolute cut frames within this clip, end exclusive.'),
    cue: title.optional().describe('Effect to match instead of the shot sound and action, e.g. footsteps.'),
    frame: frame.optional().describe('Explicit impact frame in the cut instead of motion detection.'),
    ref,
    volume,
  }),
  z
    .strictObject({
      type,
      action: z.literal('ambience'),
      range: rangeSchema.describe('Fill uncovered ambience in this cut range only, end exclusive.'),
      id: itemId.optional().describe('Playing sound or video to sample for room tone. Omit both id and ref to find nearby room tone.'),
      ref,
      volume,
      fade: z.int().min(1).max(240).optional().describe('Fade length in frames.'),
    })
    .refine(({ id, ref }) => !id || !ref, '请选择时间线片段或素材库中的一个环境声来源'),
])

export type FoleyOp = z.infer<typeof foleySchema>
