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
  minimap: z.enum(['auto', 'shown', 'hidden']),
  motion: z.enum(['system', 'off', 'slow', 'normal', 'fast']),
  depthView: z.boolean(),
  still: z.array(z.enum(['glide', 'coast', 'flight', 'develop', 'unfold', 'place', 'sparkle'])),
  updateChannel: z.enum(['stable', 'nightly']),
  autoUpdate: z.boolean(),
  budget: z.object({ amount: z.number().positive(), currency: z.string().min(1) }).nullable(),
  agent: z.object({
    provider: z.string().min(1).nullable(),
    model: z.string().min(1).nullable(),
    effort: z.enum(['low', 'medium', 'high']),
    // Models are priced in USD; a cap in another currency could never be reached, and a turn's model calls would have none.
    turnCap: z.object({ amount: z.number().positive(), currency: z.literal('USD', '每轮的模型花费上限以美元计') }),
  }),
})

/**
 * Node sends requests through an http or https proxy only. Electron's sessions take the same proxy but not a user name
 * and password in it, so those are refused rather than let site windows and updates go straight out.
 */
export const netSchema = z.object({
  proxy: z.union([
    z.literal(''),
    z.url({ protocol: /^https?$/ }).refine((proxy) => {
      const url = new URL(proxy)
      return !url.username && !url.password
    }, '代理地址不能包含用户名和密码'),
  ]),
  bandwidth: z.int().min(0),
  parallel: z.int().min(1).max(8),
  // Defaults, so settings saved before these existed still load.
  mirrors: z.enum(['auto', 'off']).default('auto'),
  picks: z.record(z.string(), z.string()).default({}),
})
