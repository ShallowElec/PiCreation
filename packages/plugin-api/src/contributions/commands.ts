import { z } from 'zod'
import { whenSchema } from '../when'
import { byId, defineKind, localId, uniqueIds } from './kind'

/**
 * Commands a menu entry or a key can run. A plugin's command runs the handler its host code registers under the same
 * id, as the plugin; its global id is `<plugin id>.<id>`. The app's own commands are handled by the page, by bare id.
 */
export const commands = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: localId,
        /** Chinese, shown in menus, tooltips and the shortcuts page. */
        title: z.string().min(1),
        /** What running it does to the project, which decides what a page's token needs to run it. */
        effect: z.enum(['read', 'edit', 'destructive', 'run']),
        /** Chinese, its group on the shortcuts page; the plugin's name when absent. */
        category: z.string().min(1).optional(),
        /** When the command applies at all: its keys and menu entries apply only then. */
        when: whenSchema.optional(),
      }),
    )
    .refine(uniqueIds, 'each command needs an id of its own'),
  entries: byId,
})
