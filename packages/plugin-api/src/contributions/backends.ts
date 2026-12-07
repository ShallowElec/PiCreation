import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/**
 * Backends the host code registers, with the name the user picks them by and the shared runtimes each may use, by the
 * ids of `components` (the app's or a plugin's), which 引擎与平台 lists under the backend. Backend ids are global, as
 * runs store them.
 */
export const backends = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().min(1),
        components: z.array(z.string().regex(/^[a-z0-9-]+$/, 'a component id is lower case letters, digits and dashes')).optional(),
      }),
    )
    .refine(uniqueIds, 'each backend needs an id of its own'),
  entries: (list) => list.map(({ id, name, components }) => ({ id, data: { name, ...(components ? { components } : {}) } })),
})
