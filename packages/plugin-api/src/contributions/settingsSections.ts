import { z } from 'zod'
import { fieldKey } from './fields'
import { byId, defineKind, localId, pluginImage, uniqueIds } from './kind'

/** The app's own icons a section may name; the app draws each in its own style. */
export const SECTION_ICONS = [
  'download',
  'engine',
  'eye',
  'folder',
  'globe',
  'layers',
  'log',
  'models',
  'people',
  'plugin',
  'queue',
  'recipe',
  'search',
  'settings',
  'share',
  'spark',
] as const

export type SectionIcon = (typeof SECTION_ICONS)[number]

/** Whether a section's `icon` names one of the app's icons rather than a file of the plugin. */
export const isSectionIcon = (icon: string): icon is SectionIcon => (SECTION_ICONS as readonly string[]).includes(icon)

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
        /** Before its name on the plugin's page: one of SECTION_ICONS, or an SVG or PNG file named from the plugin folder. */
        icon: z
          .string()
          .refine(
            (icon) => isSectionIcon(icon) || pluginImage.safeParse(icon).success,
            `an icon is one of ${SECTION_ICONS.join(', ')}, or a .svg or .png file inside the plugin folder`,
          )
          .optional(),
        fields: z.array(fieldKey).optional(),
        component: z.string().min(1).optional(),
      }),
    )
    .refine(uniqueIds, 'each settings section needs an id of its own'),
  entries: byId,
})
