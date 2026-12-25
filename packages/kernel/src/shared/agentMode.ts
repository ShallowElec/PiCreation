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
  /** What it was set to for good before 限时 or 全部放行, never 全部放行 itself; left out where it was set to nothing. */
  then: z.enum(AGENT_MODES).optional(),
})
export type ModeSet = z.infer<typeof modeSetSchema>

let latest = 0
/** The time by the clock, or the latest it has said, as one set back would make 限时 last longer. */
const timeNow = () => (latest = Math.max(latest, Date.now()))

/** The mode `set` says now; undefined where none is set, or none was before one whose time is over. */
export const modeNow = (set: ModeSet | undefined, now = timeNow()): AgentMode | undefined =>
  set && (set.until === undefined || now < set.until ? set.is : set.then)

/** `mode` as it takes the place of `was`: one for a time, and 全部放行, keep what was set for good before, to go back to. */
export function inPlaceOf({ is, until }: ModeSet, was: ModeSet | undefined): ModeSet {
  if (until === undefined && is !== 'bypass') return { is }
  const then = was?.until === undefined && was?.is !== 'bypass' ? was?.is : was?.then
  return { is, ...(until === undefined ? {} : { until }), ...(then ? { then } : {}) }
}

/** The mode an agent goes by now, as a page shows it. */
export interface ModeShown {
  is: AgentMode
  /** When its 限时 is over, in ms since the epoch. */
  until?: number
  /** Set for the open project alone. */
  here?: true
  /** What one press goes back to from 限时 or 全部放行, as `setAgentMode` takes it. */
  back?: AgentMode | null
}

/** What an agent goes by of `here`, its mode in the open project, and `own`, that as a whole. */
export function modeShown(here: ModeSet | undefined, own: ModeSet | undefined, now = Date.now()): ModeShown {
  const isHere = modeNow(here, now)
  const set = isHere ? here : own
  const is = isHere ?? modeNow(own, now) ?? 'auto'
  const timed = set?.until !== undefined && now < set.until
  return {
    is,
    ...(timed ? { until: set.until } : {}),
    ...(isHere ? { here: true as const } : {}),
    ...(timed || is === 'bypass' ? { back: set?.then ?? (isHere ? null : 'auto') } : {}),
  }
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
