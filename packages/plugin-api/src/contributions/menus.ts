import { z } from 'zod'
import { whenSchema } from '../when'
import { byPlace, defineKind, localId } from './kind'

/**
 * The plugin's own commands placed in the app's menus. A menu is an open id: the app shows `star.row` (the ⋯ of the
 * canvas's tool rail), `node.bar`, `selection.bar`, `frame.bar` and `context`; an entry in a menu nothing shows stays unseen.
 */
export const menus = defineKind({
  schema: z.array(
    z.strictObject({
      menu: z.string().regex(/^[a-z][a-zA-Z0-9.-]*$/, 'a menu id is letters, digits, dots and dashes, starting with a lower case letter'),
      command: localId,
      /** Entries of one group stay together. */
      group: z.string().min(1).optional(),
      /** Lower comes first; entries without one follow, in the order they are declared. */
      order: z.number().optional(),
      when: whenSchema.optional(),
    }),
  ),
  entries: byPlace,
})
