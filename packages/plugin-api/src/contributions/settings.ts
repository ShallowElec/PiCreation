import { z } from 'zod'
import { fieldKey, fieldTypes } from './fields'
import { byKey, defineKind } from './kind'

const settingSchema = z.discriminatedUnion('type', [
  fieldTypes.file.omit({ default: true }),
  fieldTypes.folders.omit({ default: true }),
  fieldTypes.choice.omit({ default: true }),
])

/**
 * Settings the user can change, shown by the app: `file` is one file, `folders` a list of folders, `choice` one of
 * its `options`. The host code reads them through its context. They take no `default`, since the app starts a choice
 * at its first option and the others empty, and would ignore one.
 */
export const settings = defineKind({
  schema: z.record(fieldKey, settingSchema),
  entries: (value) => byKey(value),
})

/** The value `setting` holds: a path, a list of paths, or the value of one of its options. */
export function settingValueSchema(setting: z.infer<typeof settingSchema>): z.ZodType {
  switch (setting.type) {
    case 'file':
      return z.string()
    case 'folders':
      return z.array(z.string())
    case 'choice':
      return z.literal(setting.options.map((o) => o.value))
  }
}
