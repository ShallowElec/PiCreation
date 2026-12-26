import { z } from 'zod'
import { byId, defineKind, httpsUrl, uniqueIds } from './kind'

const word = z.string().trim().min(1)
const size = z.int().positive()

/** Only full requests are estimates. A step, a load and a timed denoising pass remain evidence in the details. */
const benchmark = z.strictObject({
  source: z.enum(['upstream', 'standard']),
  url: httpsUrl,
  date: z.iso.date().optional(),
  version: word.optional(),
  gpu: word.optional(),
  vramGiB: z.number().positive().optional(),
  ramGiB: z.number().positive().optional(),
  os: word.optional(),
  output: z.enum(['image', 'video']),
  width: size.optional(),
  height: size.optional(),
  steps: size.optional(),
  frames: size.optional(),
  fps: size.optional(),
  inputs: z.int().nonnegative().optional(),
  tier: word.optional(),
  phase: z.enum(['total', 'warm', 'cold', 'step', 'dit', 'load']),
  seconds: z.number().positive(),
  peakBytes: size.optional(),
  ramBytes: size.optional(),
  note: word.optional(),
})

/** Revision relates different downloads; it is never a model id or a reason to substitute one file for another. */
const variant = z
  .strictObject({
    revision: word,
    name: word,
    precision: word,
    format: word,
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    model: word.optional(),
    offer: word.optional(),
    note: word.optional(),
    benchmarks: z.array(benchmark).optional(),
  })
  .refine((v) => v.sha256 || v.model || v.offer, 'a variant needs its weights, model or download')

export type EngineVariant = z.infer<typeof variant>
export type EngineBenchmark = z.infer<typeof benchmark>

/**
 * Backends the host code registers, with the name the user picks them by and the shared runtimes each may use, by the
 * ids of `components` (the app's or a plugin's), which 引擎与平台 lists under the backend. Backend ids are global, as
 * runs store them.
 */
export const backends = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().min(1),
        // Local card presentation only: omitting the keys shows all the plugin's credentials, [] shows none.
        description: word.optional(),
        credentialKeys: z.array(word).optional(),
        components: z.array(z.string().regex(/^[a-z0-9-]+$/, 'a component id is lower case letters, digits and dashes')).optional(),
        variants: z.array(variant).optional(),
      }),
    )
    .refine(uniqueIds, 'each backend needs an id of its own'),
  entries: byId,
})
