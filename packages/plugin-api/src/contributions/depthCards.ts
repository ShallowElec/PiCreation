import { z } from 'zod'
import { whenSchema } from '../when'
import { byId, defineKind, localId, uniqueIds } from './kind'

/** Cards the depth view of a picture can show, stacked by `order`. */
export const depthCards = defineKind({
  schema: z
    .array(z.strictObject({ id: localId, title: z.string().min(1), order: z.number().optional(), when: whenSchema.optional() }))
    .refine(uniqueIds, 'each depth card needs an id of its own'),
  entries: byId,
})
