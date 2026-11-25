import { z } from 'zod'

/** The key a field is stored under. */
export const fieldKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/)

const common = { title: z.string().min(1), description: z.string().optional() }

/**
 * Each plain field type on its own, so a kind can take some of them (settings, credentials) and another can add its
 * own types beside them, without a second definition of the shared ones.
 */
export const fieldTypes = {
  text: z.strictObject({ type: z.literal('text'), ...common, default: z.string().optional() }),
  /** An API key or token. It has no default: one written in a manifest would be published with the plugin. */
  secret: z.strictObject({ type: z.literal('secret'), ...common }),
  number: z.strictObject({
    type: z.literal('number'),
    ...common,
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    integer: z.boolean().optional(),
    default: z.number().optional(),
  }),
  boolean: z.strictObject({ type: z.literal('boolean'), ...common, default: z.boolean().optional() }),
  choice: z.strictObject({
    type: z.literal('choice'),
    ...common,
    options: z.array(z.strictObject({ value: z.string().min(1), title: z.string().min(1) })).min(1),
    default: z.string().optional(),
  }),
  /** One file, by its full path. */
  file: z.strictObject({ type: z.literal('file'), ...common, default: z.string().optional() }),
  /** A list of folders, by their full paths. */
  folders: z.strictObject({ type: z.literal('folders'), ...common, default: z.array(z.string()).optional() }),
}

/** The one plain field schema: what a plugin asks the user for, whether in settings, credentials, a step or a question. */
export const fieldSchema = z.discriminatedUnion('type', [
  fieldTypes.text,
  fieldTypes.secret,
  fieldTypes.number,
  fieldTypes.boolean,
  fieldTypes.choice,
  fieldTypes.file,
  fieldTypes.folders,
])

export type Field = z.infer<typeof fieldSchema>
