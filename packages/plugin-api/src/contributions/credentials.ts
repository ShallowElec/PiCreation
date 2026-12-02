import { z } from 'zod'
import { fieldKey, fieldTypes } from './fields'
import { byKey, defineKind, httpsUrl } from './kind'

const extra = {
  /** One not marked `optional` must be filled in before a run. */
  optional: z.boolean().optional(),
  /** The provider's page where a person gets the key, which the app links to beside the field as 获取密钥. */
  getKeyUrl: httpsUrl.optional(),
}

/**
 * What the plugin needs to reach a provider: `secret` is an API key or token, which the app keeps encrypted and never
 * shows again; `text` is something like a region or a base URL. The app asks for them in its settings and hands them
 * to the backend with every call. A `text` takes no `default`, since the backend gets only what the user filled in.
 */
export const credentials = defineKind({
  schema: z.record(
    fieldKey,
    z.discriminatedUnion('type', [fieldTypes.secret.extend(extra), fieldTypes.text.omit({ default: true }).extend(extra)]),
  ),
  entries: (value) => byKey(value),
})
