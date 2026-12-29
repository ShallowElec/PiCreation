import { z } from 'zod'
import { itemId } from './productionFields'

const target = {
  type: z.literal('alignWords'),
  captions: z
    .array(itemId)
    .min(1)
    .max(256)
    .refine((ids) => new Set(ids).size === ids.length, '字幕重复')
    .describe('Existing caption ids. Keep their words, placement and links; replace the animation with timed highlights.'),
}
const sound = itemId.describe('Cut sound or video id whose dialogue is heard under these captions, not a file path.')

export const alignWordsSchema = z.union([
  z
    .strictObject({
      ...target,
      action: z.literal('timestamps'),
      text: z
        .string()
        .min(1)
        .max(500_000)
        .describe(
          'Provided word times only: JSON [{word,start,end}] in seconds, Whisper words/segments with words, or one word per SRT/VTT cue. Never invent timings.',
        ),
      clock: z.enum(['cut', 'source']).describe('Absolute timeline or original untrimmed source clock. Only source requires sound.'),
      sound: sound.optional(),
    })
    .refine(({ clock, sound }) => (clock === 'source') === (sound !== undefined), '只有原素材时间需要指定声音片段'),
  z.strictObject({
    ...target,
    action: z
      .literal('whisper')
      .describe('Align the written cues to local whisper-cli recognition. Requires the installed base model; review the estimates.'),
    sound,
    language: z.enum(['auto', 'zh', 'en']).optional(),
  }),
  z.strictObject({
    ...target,
    action: z
      .literal('speech')
      .describe('Estimate accents from local audio pauses and onsets, not speech recognition. Review before accepting.'),
    sound,
  }),
  z.strictObject({ ...target, action: z.literal('clear').describe('Remove word timings and highlighting only.') }),
])
export type AlignWordsOp = z.infer<typeof alignWordsSchema>
