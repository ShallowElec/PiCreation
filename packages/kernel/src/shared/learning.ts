import { z } from 'zod'

const line = z
  .string()
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, '请只写一行')
  .trim()
  .min(1)
const memory = z.strictObject({ kind: z.literal('memory'), text: line.max(160) })
const skill = z.strictObject({
  kind: z.literal('skill'),
  name: line.max(40).regex(/^[\p{Script=Han}a-zA-Z0-9_-]+$/u, '技能名只用汉字、字母、数字、下划线和连字符'),
  description: line.max(120),
  text: z
    .string()
    .trim()
    .min(1)
    .max(3000)
    .regex(/^(?:[^\p{Cc}\p{Cf}]|[\r\n\t])+$/u, '技能正文不能包含控制字符'),
})
export const learningItemSchema = z.discriminatedUnion('kind', [memory, skill])
export type LearningItem = z.infer<typeof learningItemSchema>

const metadata = { id: z.uuid(), updatedAt: z.int().nonnegative(), source: z.enum(['user', 'agent']) }
const entry = z.discriminatedUnion('kind', [memory.extend(metadata), skill.extend(metadata)])
export type LearningEntry = z.infer<typeof entry>
export const LEARNING_LIMIT = 12
export const learningStateSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.int().nonnegative(),
  entries: z.array(entry).max(LEARNING_LIMIT * 2),
})
/** A read-only migration warning belongs to this read, never to the saved notebook. */
export type LearningState = z.infer<typeof learningStateSchema> & { warning?: string }

export const learningChangeSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('enable'), enabled: z.boolean() }),
  z.strictObject({ op: z.literal('save'), id: metadata.id.optional(), item: learningItemSchema }),
  z.strictObject({ op: z.literal('forget'), id: metadata.id }),
])
export type LearningChange = z.infer<typeof learningChangeSchema>
