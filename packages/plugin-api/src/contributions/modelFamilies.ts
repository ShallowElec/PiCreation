import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/** What the library calls the family in `ModelEntry.architecture`, e.g. `hunyuan-video-1.5`. */
const familyId = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, 'a family id is lower case words, e.g. hunyuan-video-1.5')

/**
 * Families of models the library tells apart, tried after the app's own in the order given. A diffusers folder is of a
 * family when the `_class_name` in its model_index.json starts with `diffusersClass`; a safetensors file when, for each
 * part of `signature`, one of its tensor names contains it. A family whose test the models of a family already known
 * would also pass, such as LTX-2 beside LTX-Video, names that one as `before`, and is tried just before it. A family
 * with neither test is only named, for the models its plugin says are of it.
 */
export const modelFamilies = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: familyId,
        name: z.string().min(1),
        kind: z.enum(['image', 'video']),
        diffusersClass: z
          .string()
          .regex(/^[A-Z][A-Za-z0-9]*$/, 'diffusersClass is the start of a pipeline class name')
          .optional(),
        before: familyId.optional(),
        signature: z.array(z.string().min(1)).min(1).optional(),
      }),
    )
    .refine(uniqueIds, 'each family needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

export type ModelFamily = z.infer<typeof modelFamilies.schema>[number]
