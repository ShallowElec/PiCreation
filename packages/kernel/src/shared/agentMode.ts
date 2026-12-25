/** How far an agent goes by itself, as a person set it: for everything it does, or for one project. */
import { z } from 'zod'

export const AGENT_MODES = ['review', 'auto', 'bypass'] as const
export type AgentMode = (typeof AGENT_MODES)[number]
export const MODE_NAMES: Record<AgentMode, string> = { review: '全部审核', auto: '自动', bypass: '全部放行' }

/** What the calls that name an agent take for the built-in one, which has no token. */
export const BUILTIN = 'builtin'

export const modeSetSchema = z.strictObject({
  is: z.enum(AGENT_MODES),
  /** 限时: in ms since the epoch, past which it goes by `then` again. */
  until: z.number().optional(),
  /** What it was set to before 限时, for good; left out where it was set to nothing. */
  then: z.enum(AGENT_MODES).optional(),
})
export type ModeSet = z.infer<typeof modeSetSchema>

/** The mode `set` says now; undefined where none is set, or none was before one whose time is over. */
export const modeNow = (set: ModeSet | undefined, now = Date.now()): AgentMode | undefined =>
  set && (set.until === undefined || now < set.until ? set.is : set.then)

/** `mode` as it takes the place of `was`: one for a time goes back to what was set for good before. */
export function inPlaceOf({ is, until }: ModeSet, was: ModeSet | undefined): ModeSet {
  if (until === undefined) return { is }
  const then = was?.until === undefined ? was?.is : was.then
  return { is, until, ...(then ? { then } : {}) }
}

export const modeRequestSchema = z
  .strictObject({
    /** The id of an agent's token, or `BUILTIN`. */
    agent: z.string().min(1),
    /** null, for the open project alone: it goes by the agent's own again. */
    mode: z.enum(AGENT_MODES).nullable(),
    /** For the open project alone, where it wins over the agent's own. */
    here: z.boolean(),
    /** 限时, in ms from now. */
    forMs: z.int().positive().optional(),
  })
  .refine(({ mode, here }) => mode !== null || here, { message: '先选一个模式', path: ['mode'] })
