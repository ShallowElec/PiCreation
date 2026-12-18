import { z } from 'zod'
import { explainIssues } from '../issues'
import { fieldTypes } from './fields'
import { byId, defineKind, localId, uniqueIds } from './kind'

const kinds = ['text', 'number', 'boolean', 'choice'] as const

/**
 * The fields a recipe can hold: words, a number, on or off, one of some options. A recipe is copied, exported and shared,
 * so a secret would leave with it, and a file or folder path would point nowhere on another computer.
 */
const recipeField = z.discriminatedUnion('type', [fieldTypes.text, fieldTypes.number, fieldTypes.boolean, fieldTypes.choice], {
  // Only an unknown type is worded here; a field of a known type that is wrong otherwise keeps the locale's own issue.
  error: (issue) => {
    if (issue.code !== 'invalid_union') return undefined
    const { title, type } = (issue.input ?? {}) as { title?: unknown; type?: unknown }
    const named = typeof title === 'string' ? `「${title}」` : '这个字段'
    return `${named}的类型 ${String(type)} 不能作为参数字段，只能是 ${kinds.join('、')}`
  },
})

export type RecipeField = z.infer<typeof recipeField>

/**
 * Why `field` cannot be a recipe's, in the app's words (`explainIssues`); undefined when it can. For a field that comes
 * from outside a manifest, as a model's own fields come in its backend's catalog.
 */
export function recipeFieldProblem(field: unknown): string | undefined {
  const parsed = recipeField.safeParse(field)
  return parsed.success ? undefined : explainIssues(parsed.error)
}

/** More fields on the recipe bar, after the app's own, in `order`. */
export const recipeFields = defineKind({
  schema: z
    .array(z.strictObject({ id: localId, title: z.string().min(1), field: recipeField, order: z.number().optional() }))
    .refine(uniqueIds, 'each recipe field needs an id of its own'),
  entries: byId,
})
