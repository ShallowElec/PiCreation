import { z } from 'zod'
import { fieldKey, fieldTypes } from './fields'
import { byKey, defineKind } from './kind'

/** One not marked `optional` must be filled in before a run. */
const optional = { optional: z.boolean().optional() }

/**
 * What the plugin needs to reach a provider: `secret` is an API key or token, which the app keeps encrypted and never
 * shows again; `text` is something like a region or a base URL. The app asks for them in its settings and hands them
 * to the backend with every call. A `text` takes no `default`, since the backend gets only what the user filled in.
 */
export const credentials = defineKind({
  schema: z.record(
    fieldKey,
    z.discriminatedUnion('type', [fieldTypes.secret.extend(optional), fieldTypes.text.omit({ default: true }).extend(optional)]),
  ),
  entries: (value) => byKey(value),
})
