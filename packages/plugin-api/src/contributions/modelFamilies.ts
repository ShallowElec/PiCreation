import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/** What the library calls the family in `ModelEntry.architecture`, e.g. `hunyuan-video-1.5`. */
export const familyId = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, 'a family id is lower case words, e.g. hunyuan-video-1.5')

/** Parts of tensor names that a file of the family has, each in one of its names. */
const signature = z.array(z.string().min(1)).min(1)

/**
 * Families of models the library tells apart. A diffusers folder is of a family when the `_class_name` in its
 * model_index.json starts with `diffusersClass`; a safetensors file when its metadata's `modelspec.architecture` or
 * `ss_base_model_version` starts with one of `metadata`, else when, for `signature` or for one of several signatures,
 * each part is in one of its tensor names; a textual-inversion embedding when its tensors are named exactly
 * `embeddingTensors`, such as SDXL's clip_l and clip_g. The order families are tried in is not one to rely on: plugins
 * are listed by folder name, and a plugin added later may come first. So a family whose test a model of another
 * family would also pass, in the same plugin or another, such as SDXL's `input_blocks` beside SD 1.5's or LTX-2 beside
 * LTX-Video, names that family as `before` and is always tried before it; the built-in plugins are checked for files
 * that two families claim without a `before` between them. A family with no test is only named, for the models its
 * plugin says are of it. `usualParts`: its files keep their VAE and text encoders under the names Stable Diffusion's
 * checkpoints use, and its diffusers folders in vae/ and text_encoder/, so the library can tell which parts a model of
 * it lacks. `promptLanguages`: the languages its models read prompts in, where that is known (`ModelChoice`). `samplingDefaults`: what is known to suit it best (`ModelStart`), which a new picture or video with a model of it
 * starts from on every engine, unless the model's card or its plugin says otherwise.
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
        embeddingTensors: z.array(z.string().min(1)).min(1).optional(),
        usualParts: z.literal(true).optional(),
        promptLanguages: z
          .array(z.string().regex(/^[a-z]{2}$/, 'a language is an ISO 639-1 code, e.g. en'))
          .min(1)
          .optional(),
        samplingDefaults: z
          .strictObject({
            steps: z.int().min(1).optional(),
            cfg: z.number().min(0).optional(),
            sampler: z.string().min(1).optional(),
            scheduler: z.string().min(1).optional(),
            negative: z.string().min(1).max(500).optional(),
            pixels: z.int().min(1).optional(),
          })
          .optional(),
      }),
    )
    .refine(uniqueIds, 'each family needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

export type ModelFamily = z.infer<typeof modelFamilies.schema>[number]
