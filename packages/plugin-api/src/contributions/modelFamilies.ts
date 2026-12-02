import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/** What the library calls the family in `ModelEntry.architecture`, e.g. `hunyuan-video-1.5`. */
const familyId = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, 'a family id is lower case words, e.g. hunyuan-video-1.5')

/** Parts of tensor names that a file of the family has, each in one of its names. */
const signature = z.array(z.string().min(1)).min(1)

/**
 * Families of models the library tells apart, tried in the order the contributions index lists them. A diffusers
 * folder is of a family when the `_class_name` in its model_index.json starts with `diffusersClass`; a safetensors file
 * when its metadata's `modelspec.architecture` or `ss_base_model_version` starts with one of `metadata`, else when, for
 * `signature` or for one of several signatures, each part is in one of its tensor names. A family whose test the
 * models of a family already known would also pass, such as LTX-2 beside LTX-Video, names that one as `before`, and is
 * tried just before it. A family with no test is only named, for the models its plugin says are of it. `usualParts`:
 * its files keep their VAE and text encoders under the names Stable Diffusion's checkpoints use, and its diffusers
 * folders in vae/ and text_encoder/, so the library can tell which parts a model of it lacks.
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
        signature: z.union([signature, z.array(signature).min(1)]).optional(),
        metadata: z
          .array(z.string().regex(/^[^A-Z]+$/, 'a metadata prefix is lower case, as the value is compared in lower case'))
          .min(1)
          .optional(),
        usualParts: z.literal(true).optional(),
      }),
    )
    .refine(uniqueIds, 'each family needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

export type ModelFamily = z.infer<typeof modelFamilies.schema>[number]
