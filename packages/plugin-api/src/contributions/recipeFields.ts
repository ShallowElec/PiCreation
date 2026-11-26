import { z } from 'zod'
import { fieldSchema } from './fields'
import { byId, defineKind, localId, uniqueIds } from './kind'

/** More fields on the recipe bar, after the app's own, in `order`. */
export const recipeFields = defineKind({
  schema: z
    .array(z.strictObject({ id: localId, title: z.string().min(1), field: fieldSchema, order: z.number().optional() }))
    .refine(uniqueIds, 'each recipe field needs an id of its own'),
  entries: byId,
})
