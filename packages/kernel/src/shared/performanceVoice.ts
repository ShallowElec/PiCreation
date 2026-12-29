import type { ModelChoice } from '@picreation/plugin-api'
import { z } from 'zod'
import { fieldsProblem } from './modelFields'
import { frame, itemId, title, voiceRoleSchema, type VoiceRole } from './productionFields'

const type = z.literal('performanceVoice')
export const performanceVoiceSchema = z.union([
  z.strictObject({
    type,
    action: z.literal('cast'),
    roles: z
      .array(voiceRoleSchema)
      .min(1)
      .max(128)
      .refine((rows) => new Set(rows.map((r) => r.speaker)).size === rows.length, '角色名不能重复')
      .describe('Save or replace speaker defaults on this cut. Use a ready speech model and its preset voice or auto. No generation.'),
  }),
  z.strictObject({
    type,
    action: z.literal('inherit'),
    episodeId: itemId.describe('Copy the cast from this other episode, without changing the source.'),
    cutId: itemId.optional().describe('Source cut, otherwise its active cut.'),
    overwrite: z.boolean().optional().describe('Replace conflicting speakers only when explicitly requested.'),
  }),
  z.strictObject({ type, action: z.literal('remove'), speaker: title }),
  z.strictObject({
    type,
    action: z.literal('phrase'),
    id: itemId.describe('Placed dialogue sound with its own source. Speech is compressed to keep the cut duration.'),
    at: frame.describe('Split at this absolute cut frame of the current recording, before compression.'),
    pauseMs: z.int().positive().max(10_000).describe('Insert up to half the recording duration as a pause.'),
    breath: voiceRoleSchema.shape.breath.describe('Optional synthetic inhalation within the pause, 0 (silent) to 1.'),
  }),
])
export type PerformanceVoiceOp = z.infer<typeof performanceVoiceSchema>

/** Only fields with the advertised meaning and type are safe to write to a speech recipe. */
export function voiceValues(role: VoiceRole, model: ModelChoice) {
  const text = (id: string) => model.fields?.some((f) => f.id === id && (f.field.type === 'choice' || f.field.type === 'text'))
  const number = (id: string) => model.fields?.some((f) => f.id === id && f.field.type === 'number')
  const { voice, emotion, speed, pauseMs, breath } = role
  // If a breath must be added in post, leave its pause for the same operation instead of inserting it twice.
  const postBreath = !!breath && !number('breath')
  return {
    ...(voice !== 'auto' && text('voice') && { voice }),
    ...(emotion && text('emotion') && { emotion }),
    ...(speed !== undefined && number('speed') && { speed }),
    ...(pauseMs !== undefined && !postBreath && number('pauseMs') && { pauseMs }),
    ...(breath !== undefined && number('breath') && { breath }),
  }
}

export function voiceRoleProblem(role: VoiceRole, model: ModelChoice, values = voiceValues(role, model)): string | null {
  if (role.model !== model.id) return '请选择角色指定的配音模型'
  if ([role.speaker, role.model, role.voice, role.emotion].some((s) => s?.includes('\0'))) return '配音参数不能含空字符'
  if (role.voice !== 'auto' && !values.voice) return '此模型不能指定音色，请使用自动或换一个配音模型'
  if (
    values.voice &&
    /[\\/\r\n:]/u.test(values.voice) &&
    model.fields?.some((field) => field.id === 'voice' && field.field.type === 'text')
  )
    return '请填写音色名，不要使用路径、网址或参考录音'
  if (role.breath && !role.pauseMs && !values.breath) return '请为后期气声设置停顿时长'
  return fieldsProblem(model, values)
}
