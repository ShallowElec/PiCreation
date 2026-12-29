import { z } from 'zod'
import { beatSchema, directionEvidenceSchema, directionObservation, directionRef, roleSchema, sizeSchema } from './directionEvidence'
import { frame, itemId, memorySchema, title } from './productionFields'

const unit = z.number().min(0).max(1)
const style = z.enum(['balanced', 'suspense', 'lyrical', 'kinetic'])
export type DirectorStyle = z.infer<typeof style>
const cue = z.strictObject({
  id: itemId.describe('Playing main picture item, not storyboard id.'),
  beat: beatSchema.optional(),
  emotion: title.optional(),
  intensity: unit.optional().describe('Emotional energy, 0 (still) to 1 (peak).'),
  role: roleSchema.optional(),
  size: sizeSchema.optional(),
  focus: directionObservation.shape.focus.describe('Subject centre on the fitted picture, before camera moves.'),
  insert: z
    .strictObject({ ref: directionRef, inFrame: frame.optional(), frames: frame.positive().optional() })
    .optional()
    .describe('Optional silent cutaway from project media, centred within this shot. Requires camera.'),
})
export type DirectorCue = z.infer<typeof cue>

const type = z.literal('director')
const unique = (keys: string[]) => keys.length === new Set(keys).size
const evidence = {
  evidence: directionEvidenceSchema.optional(),
  cues: z
    .array(cue)
    .min(1)
    .max(500)
    .refine((items) => unique(items.map((c) => c.id)), '每个镜头只能给一组导演提示')
    .optional()
    .describe('Explicit overrides for individual shots. Other shots use matching visual evidence, then local story and dialogue.'),
}
const edits = {
  ...evidence,
  timing: z.boolean().describe('Adapt shot durations to emotional energy without moving protected or linked beats.'),
  music: z.boolean().describe('Shape editable gain on existing music, not a request to generate audio.'),
  camera: z.boolean().describe('Apply shot-size, reaction and detail framing, including requested cutaways.'),
}
const note = z.string().trim().min(1).max(2000).optional().describe('Direction to retain with this edit. Use cues for exact shot choices.')
const replace = z.boolean().optional().describe('Explicit permission to replace conflicting memory keys only.')

export const directorSchema = z.discriminatedUnion('action', [
  z.strictObject({
    type,
    action: z.literal('analyze'),
    ...evidence,
    review: z.boolean().optional().describe('Also propose review markers for story gaps.'),
  }),
  z.strictObject({ type, action: z.literal('direct'), ...edits, style, note }),
  z.strictObject({
    type,
    action: z.literal('alternatives'),
    ...edits,
    variants: z
      .array(z.strictObject({ name: title, style, note }))
      .min(1)
      .max(4)
      .refine((rows) => unique(rows.map((row) => row.style)) && unique(rows.map((row) => row.name)), '版本名称与导演风格不能重复'),
  }),
  z.strictObject({
    type,
    action: z.literal('remember'),
    replace,
    entries: z
      .array(memorySchema)
      .min(1)
      .max(128)
      .refine((rows) => unique(rows.map((row) => row.key)), '记忆名称重复'),
  }),
  z.strictObject({ type, action: z.literal('forget'), key: title }),
  z.strictObject({ type, action: z.literal('recall'), episodeId: itemId.optional(), cutId: itemId.optional() }),
  z.strictObject({
    type,
    action: z.literal('inherit'),
    episodeId: itemId,
    cutId: itemId,
    replace,
    keys: z
      .array(title)
      .min(1)
      .max(128)
      .refine(unique, '记忆名称重复')
      .optional()
      .describe('Only these memory keys, or all from the specified cut.'),
  }),
])
export type DirectorOp = z.infer<typeof directorSchema>
