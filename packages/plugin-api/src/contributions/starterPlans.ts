import { z } from 'zod'
import { byId, defineKind, uniqueIds } from './kind'
import { familyId } from './modelFamilies'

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
        /** A model family id, which another plugin may declare. */
        family: familyId.optional(),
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
        /**
         * The model's licence: its SPDX id, which the first run links to its text on spdx.org, or `LicenseRef-…` for one
         * SPDX does not list, whose text is on the model's page; the name its page gives it; whether it allows
         * commercial use. No link is declared: a host the plugin does not connect to has no place in its manifest.
         */
        licence: z.strictObject({
          id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/, 'a licence id is an SPDX id such as Apache-2.0, or LicenseRef-…'),
          name: z.string().min(1),
          commercial: z.boolean(),
        }),
        /** The site gives the files only to a person signed in there who accepted the model's terms. */
        signIn: z.literal(true).optional(),
      }),
    )
    .refine(uniqueIds, 'each starter plan needs an id of its own'),
  entries: byId,
})
