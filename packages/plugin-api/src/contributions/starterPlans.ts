import { z } from 'zod'
import { byId, defineKind, uniqueIds } from './kind'

/**
 * What the first run offers to make pictures on this machine with one click: one of the plugin's backends, the
 * plugin's Python environment it runs in, and a model page on a model site whose diffusers folder is downloaded whole.
 * The plans of a plugin are listed in the order it recommends them; the first that fits the machine is recommended.
 */
export const starterPlans = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/, 'a plan id is lower case letters, digits and dashes'),
        /** The model's name, shown until its page has been read. */
        name: z.string().min(1),
        /** One of the plugin's own `backends`. */
        backend: z.string().min(1),
        /** One of the plugin's own `pythonEnvs`, built before the model runs. */
        env: z.string().min(1),
        /** The model's page on a site a plugin's `sites` rule reads. */
        page: z.url({ protocol: /^https$/ }),
        /** The NVIDIA video memory it runs well in, in GB. */
        vramGb: z.number().positive(),
        /** The system memory it needs besides, in GB, where it offloads part of the model. */
        ramGb: z.number().positive().optional(),
        /** The model's licence, as its page names it, and whether that allows commercial use. */
        licence: z.strictObject({ name: z.string().min(1), url: z.url({ protocol: /^https$/ }), commercial: z.boolean() }),
        /** The site gives the files only to a person signed in there who accepted the model's terms. */
        signIn: z.literal(true).optional(),
      }),
    )
    .refine(uniqueIds, 'each starter plan needs an id of its own'),
  entries: byId,
})
