/** What the app remembers of the user's choices, as pages save it: defaults for new pictures, preferences and the network. */
import { z } from 'zod'

export const settingsSchema = z.object({
  model: z.string(),
  tier: z.string(),
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
  count: z.int().min(1).max(4),
})
export const preferencesSchema = z.object({
  wheel: z.enum(['zoom', 'pan']),
  sky: z.boolean(),
  minimap: z.boolean(),
  motion: z.enum(['system', 'off', 'slow', 'normal', 'fast']),
  depthView: z.boolean(),
  still: z.array(z.enum(['glide', 'coast', 'flight', 'develop', 'unfold', 'sparkle'])),
  updateChannel: z.enum(['stable', 'nightly']),
  autoUpdate: z.boolean(),
  budget: z.object({ amount: z.number().positive(), currency: z.string().min(1) }).nullable(),
})

/** Node sends requests through an http or https proxy only. */
export const netSchema = z.object({
  proxy: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
  bandwidth: z.int().min(0),
  parallel: z.int().min(1).max(8),
})
