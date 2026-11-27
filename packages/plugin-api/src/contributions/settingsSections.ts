import { z } from 'zod'
import { fieldKey } from './fields'
import { byId, defineKind, localId, uniqueIds } from './kind'

/**
 * Sections of the plugin's own in the app's settings. `fields` names settings and credentials the plugin declares,
 * which the section shows in that order; `component` names a component its page module (`ui`) exports, which the
 * section draws below them. `group` names a group of the settings navigation; one the app does not have becomes a
 * group of its own after the app's.
 */
export const settingsSections = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: localId,
        name: z.string().min(1),
        group: z.string().min(1),
        /** One sentence under the section's title. */
        intro: z.string().min(1),
        fields: z.array(fieldKey).optional(),
        component: z.string().min(1).optional(),
      }),
    )
    .refine(uniqueIds, 'each settings section needs an id of its own'),
  entries: byId,
})
