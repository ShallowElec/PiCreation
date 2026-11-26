import { z } from 'zod'
import { whenSchema } from '../when'
import { byId, defineKind, localId, uniqueIds } from './kind'

/** Sections of a picture's detail view, in `order`. */
export const detailSections = defineKind({
  schema: z
    .array(z.strictObject({ id: localId, title: z.string().min(1), order: z.number().optional(), when: whenSchema.optional() }))
    .refine(uniqueIds, 'each detail section needs an id of its own'),
  entries: byId,
})
