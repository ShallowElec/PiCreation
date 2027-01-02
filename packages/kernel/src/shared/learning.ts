import { z } from 'zod'

const line = z
  .string()
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u, '请只写一行')
  .trim()
  .min(1)
/** A standalone request from the person's own input, not a quote, a tool result or a model reply. */
export const directMemory = (text: string): string | undefined => /^(?:请)?(?:帮我)?记住[，,：: \t]+(.+)$/u.exec(text.trim())?.[1]

const scope = z.enum(['project', 'personal'])
// A note without a scope was saved for this project, never for every project.
const memory = z.strictObject({ kind: z.literal('memory'), text: line.max(160), scope: scope.optional() })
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

const metadata = {
  id: z.uuid(),
  updatedAt: z.int().nonnegative(),
  source: z.enum(['user', 'agent']),
  via: z.enum(['chat', 'suggestion']).optional(),
}
const entry = z.discriminatedUnion('kind', [memory.extend(metadata), skill.extend(metadata)])
export type LearningEntry = z.infer<typeof entry>
export const LEARNING_LIMIT = 12
const suggestionId = line.max(80)
export const learningStateSchema = z.strictObject({
  enabled: z.boolean(),
  /** Permission granted before personal memories existed covers only this project's notes and skills. */
  projectOnly: z.literal(true).optional(),
  revision: z.int().nonnegative(),
  /** Model context excludes suggestions. Equal to revision when omitted. */
  contextRevision: z.int().nonnegative().optional(),
  entries: z.array(entry).max(LEARNING_LIMIT * 3),
  suggestions: z.array(z.strictObject({ id: suggestionId, text: line.max(160), count: z.int().min(5) })).optional(),
})
/** A read-only migration warning belongs to this read, never to the saved notebook. */
export type LearningState = z.infer<typeof learningStateSchema> & { warning?: string }

export const learningChangeSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('enable'), enabled: z.boolean() }),
  z.strictObject({ op: z.literal('save'), id: metadata.id.optional(), item: learningItemSchema }),
  z.strictObject({ op: z.literal('forget'), id: metadata.id }),
  z.strictObject({ op: z.literal('accept'), id: suggestionId, scope }),
  z.strictObject({ op: z.literal('dismiss'), id: suggestionId }),
])
export type LearningChange = z.infer<typeof learningChangeSchema>
