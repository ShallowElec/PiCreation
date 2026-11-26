import { z } from 'zod'
import { jsonFiles } from './kind'

/** The pattern compiled to match a whole model id, or undefined when it is not a regular expression. */
export function modelPattern(pattern: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${pattern})$`)
  } catch {
    return undefined
  }
}

/** How many capture groups a compiled pattern has: an alternative that matches nothing leaves each group unset. */
const groups = (regex: RegExp) => (new RegExp(`${regex.source}|`).exec('')?.length ?? 1) - 1

/**
 * One way to log the built-in agent in, as a data file: which of the app's pi providers it uses, which login methods
 * it offers and how the newest default model is found in that provider's list.
 */
export const loginProviderSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9-]+$/, 'an id is lower case letters, digits and dashes'),
    name: z.string().min(1),
    /** A provider the app ships; a plugin has no node_modules, so it cannot bring its own. */
    piProvider: z.enum(['anthropic', 'openai', 'openrouter']),
    auth: z
      .array(z.enum(['api_key', 'oauth']))
      .min(1)
      .refine((methods) => new Set(methods).size === methods.length, 'each login method is listed once'),
    /** The name the app introduces itself with during an OAuth login; the app's own name when absent. */
    agentName: z.string().min(1).optional(),
    /** `plan`: paid by the person's subscription, so a request never adds to a budget. */
    billing: z.enum(['metered', 'plan']),
    defaultModel: z.strictObject({
      /** Matches a whole model id; its capture groups are the version, compared as numbers from the first. */
      pattern: z.string().min(1),
      /** The id used while the provider's list is empty; it must match the pattern. */
      fallback: z.string().min(1),
    }),
  })
  .superRefine(({ piProvider, auth, defaultModel }, ctx) => {
    if (piProvider === 'anthropic' && auth.includes('oauth')) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth'],
        message: "anthropic offers API-key login only: Anthropic's terms forbid other apps from offering Claude.ai login",
      })
    }
    const regex = modelPattern(defaultModel.pattern)
    if (!regex || groups(regex) === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultModel', 'pattern'],
        message: `${defaultModel.pattern} is not a regular expression with a capture group for the version`,
      })
    } else if (!regex.test(defaultModel.fallback)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultModel', 'fallback'],
        message: `${defaultModel.fallback} does not match ${defaultModel.pattern}`,
      })
    }
  })

export type LoginProvider = z.infer<typeof loginProviderSchema>

/** Login providers for the built-in agent, one JSON file each (read with `loginProviderSchema`), so each is removable. */
export const agentProviders = jsonFiles('agent provider')
