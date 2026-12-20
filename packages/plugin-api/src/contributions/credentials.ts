import { z } from 'zod'
import { fieldKey, fieldTypes } from './fields'
import { byKey, defineKind, httpsUrl } from './kind'

const extra = {
  /** One not marked `optional` must be filled in before a run. */
  optional: z.boolean().optional(),
  /** The provider's page where a person gets the key, which the app links to beside the field as 获取密钥. */
  getKeyUrl: httpsUrl.optional(),
  /**
   * How a person who has no account gets the key, in order, each a short sentence with the page it happens on: what
   * to sign up for, where the key is made, which model to enable. The first run shows them as numbered steps under the
   * field.
   */
  steps: z
    .array(z.strictObject({ text: z.string().min(1), url: httpsUrl.optional() }))
    .min(1)
    .max(5)
    .optional(),
}

/**
 * What the plugin needs to reach a provider: `secret` is an API key or token, which the app keeps encrypted and never
 * shows again; `text` is something like a base URL, and `choice` one of a few, such as a region. The app asks for them
 * in its settings and hands them to the backend with every call. A `text` or `choice` takes no `default`, since the
 * backend gets only what the user filled in; a `choice` left alone shows its first option, which the backend is to
 * take as its default.
 */
export const credentials = defineKind({
  schema: z.record(
    fieldKey,
    z.discriminatedUnion('type', [
      fieldTypes.secret.extend(extra),
      fieldTypes.text.omit({ default: true }).extend(extra),
      fieldTypes.choice.omit({ default: true }).extend(extra),
    ]),
  ),
  entries: (value) => byKey(value),
})
