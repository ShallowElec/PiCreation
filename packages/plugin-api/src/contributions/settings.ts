import { z } from 'zod'
import { fieldKey, fieldTypes } from './fields'
import { byKey, defineKind } from './kind'

/**
 * Settings the user can change, shown by the app: `file` is one file, `folders` a list of folders, `choice` one of
 * its `options`. The host code reads them through its context. They take no `default`, since the app starts a choice
 * at its first option and the others empty, and would ignore one.
 */
export const settings = defineKind({
  schema: z.record(
    fieldKey,
    z.discriminatedUnion('type', [
      fieldTypes.file.omit({ default: true }),
      fieldTypes.folders.omit({ default: true }),
      fieldTypes.choice.omit({ default: true }),
    ]),
  ),
  entries: (value) => byKey(value),
})
