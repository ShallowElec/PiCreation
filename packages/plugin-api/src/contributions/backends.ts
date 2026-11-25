import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/** Backends the host code registers, with the name the user picks them by. Backend ids are global, as runs store them. */
export const backends = defineKind({
  schema: z
    .array(z.strictObject({ id: z.string().regex(/^[a-z0-9-]+$/), name: z.string().min(1) }))
    .refine(uniqueIds, 'each backend needs an id of its own'),
  entries: (list) => list.map(({ id, name }) => ({ id, data: { name } })),
})
