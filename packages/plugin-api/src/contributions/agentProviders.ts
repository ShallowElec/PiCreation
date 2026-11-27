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

const CHAR = String.raw`[A-Za-z0-9_/:@-]|\\[.\-/]`
/** Text after a version, which must not start with a digit, or the version's digits could end in two places. */
const LEAD = String.raw`[A-Za-z_/:@-]|\\[.\-/]`
const VERSION = String.raw`\(\\d(?:\+|\{\d(?:,\d)?\})\)`
/** One piece of a model pattern: text, a version such as `(\d+)`, or one that may be missing, such as `(?:\.(\d+))?`. */
const PIECE = new RegExp(
  String.raw`(?<text>(?:${CHAR})+)|(?<version>${VERSION})|(?<optional>\(\?:(?:${LEAD})(?:${CHAR})*${VERSION}\)\?)`,
  'y',
)
const MAX_VERSIONS = 4

/**
 * Whether `pattern` is text and one to four version groups, as `^claude-opus-(\d+)(?:-(\d{1,2}))?$`. A plugin's
 * pattern runs on the kernel's thread (ruling 48), so it is held to a shape that matches any model id in time linear
 * in its length: quantifiers only on digits, nothing after a version that could take its digits, and few versions.
 */
function isModelPattern(pattern: string): boolean {
  const body = pattern.replace(/^\^/, '').replace(/\$$/, '')
  let versions = 0
  let afterVersion = false
  PIECE.lastIndex = 0
  while (PIECE.lastIndex < body.length) {
    const piece = PIECE.exec(body)?.groups
    if (!piece) return false
    if (piece.text !== undefined) {
      if (afterVersion && /^\d/.test(piece.text)) return false
      afterVersion = false
    } else {
      if (afterVersion && piece.version !== undefined) return false
      versions++
      afterVersion = true
    }
  }
  return versions > 0 && versions <= MAX_VERSIONS
}

/**
 * One way to log the built-in agent in, as a data file: which pi provider it uses, which login methods it offers and
 * how the newest default model is found in that provider's list.
 */
export const loginProviderSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: z.string().regex(/^[a-z0-9-]+$/, 'an id is lower case letters, digits and dashes'),
    name: z.string().min(1),
    /**
     * The id of a provider pi ships; a plugin has no node_modules, so it cannot bring its own. The agent checks it
     * against pi's providers when it reads the file, which this contract cannot know.
     */
    piProvider: z.string().regex(/^[a-z0-9-]+$/, 'a pi provider id is lower case letters, digits and dashes'),
    auth: z
      .array(z.enum(['api_key', 'oauth']))
      .min(1)
      .refine((methods) => new Set(methods).size === methods.length, 'each login method is listed once'),
    /** The name the app introduces itself with during an OAuth login; the app's own name when absent. */
    agentName: z.string().min(1).optional(),
    /**
     * `plan`: paid by the person's subscription, so a request never adds to a budget. Absent, pi tells it per login:
     * an account login pi marks as a subscription is `plan`, any other `metered` at the prices in pi's model data.
     */
    billing: z.enum(['metered', 'plan']).optional(),
    /** Absent, the default is the newest model by pi's data, as `latestModel` in the agent finds it. */
    defaultModel: z
      .strictObject({
        /**
         * Matches a whole model id; its capture groups are the version, compared as numbers from the first. Text and
         * version groups only, as `isModelPattern` says.
         */
        pattern: z.string().min(1),
        /** The id used while the provider's list is empty; it must match the pattern. */
        fallback: z.string().min(1),
      })
      .optional(),
  })
  .superRefine(({ piProvider, auth, defaultModel }, ctx) => {
    if (piProvider === 'anthropic' && auth.includes('oauth')) {
      ctx.addIssue({
        code: 'custom',
        path: ['auth'],
        message: "anthropic offers API-key login only: Anthropic's terms forbid other apps from offering Claude.ai login",
      })
    }
    if (!defaultModel) return
    const regex = isModelPattern(defaultModel.pattern) ? modelPattern(defaultModel.pattern) : undefined
    if (!regex) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultModel', 'pattern'],
        message: `${defaultModel.pattern} is not model id text with one to ${MAX_VERSIONS} capture groups for the version, such as (\\d+) or (?:\\.(\\d+))?`,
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
