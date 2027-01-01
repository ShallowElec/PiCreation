/**
 * What the app remembers of the user's choices, as pages save it: defaults for new pictures, preferences and the network,
 * and the values each starts from, which the settings page also reads to mark a setting changed and to reset it.
 */
import { z } from 'zod'
import { modeSetSchema } from './agentMode'
import { risks, risksBy } from './actions'
import type { AgentPreferences, AnimationId, Preferences, Settings, UpdatePolicy } from './api'
import { modelQuerySchema, pathIn, type CurrentIds } from './models'
import { keptSchema } from './steps'

export const settingsSchema = z.object({
  model: z.string(),
  tier: z.string(),
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
  count: z.int().min(1).max(4),
})
export const preferencesSchema = z.object({
  wheel: z.enum(['zoom', 'pan']).meta(risks()),
  sky: z.boolean().describe('Show a starry canvas on next open only on devices without a saved background.').meta(risks()),
  minimap: z.enum(['auto', 'shown', 'hidden']).meta(risks()),
  motion: z.enum(['system', 'off', 'slow', 'normal', 'fast']).meta(risks()),
  depthView: z.boolean().meta(risks()),
  still: z.array(z.enum(['glide', 'coast', 'flight', 'develop', 'unfold', 'place', 'sparkle'])).meta(risks()),
  updateChannel: z.enum(['stable', 'nightly']).meta(risksBy({ stable: ['rights'], nightly: ['code', 'rights'] })),
  autoUpdate: z.boolean().meta(risksBy({ true: ['code', 'rights'], false: ['rights'] })),
  budget: z
    .object({ amount: z.number().positive(), currency: z.string().min(1) })
    .nullable()
    .meta(risks('rights')),
  agent: z.object({
    // Who the conversation, and the canvas it looks at, is sent to.
    provider: z.string().min(1).nullable().meta(risks('send')),
    model: z.string().min(1).nullable().meta(risks('send')),
    effort: z.enum(['low', 'medium', 'high']).meta(risks()),
    // Models are priced in USD; a cap in another currency could never be reached, and a turn's model calls would have none.
    turnCap: z.object({ amount: z.number().positive(), currency: z.literal('USD', '每轮的模型花费上限以美元计') }).meta(risks('rights')),
  }),
  // The built-in agent's; separate so a page saving the whole `agent` group cannot put an old mode back.
  agentMode: modeSetSchema.meta(risks('rights')),
  agentSpeaks: z.boolean().meta(risks()),
  // Not 全部放行, which is one agent's, given with how long and where.
  newAgentMode: z.enum(['review', 'auto']).meta(risks('rights')),
  // An empty list is a command the user took every chord from.
  keys: z.record(z.string().min(1), z.array(z.string().min(1))).meta(risks()),
  // The person has read what a third-party plugin may do, which nobody else can say for them.
  pluginsNoticed: z.boolean().meta(risks('rights')),
  navNoticed: z.boolean().meta(risks()),
  // Turned on, every machine is connected, a billed one at its rate.
  remoteMachines: z.boolean().meta(risksBy({ true: ['money'], false: ['interrupt'] })),
  modelsView: z.enum(['grid', 'list']).meta(risks()),
  modelsSort: modelQuerySchema.shape.sort.unwrap().meta(risks()),
  // Any section id: one a later version no longer has opens the place's first.
  modelsTab: z.string().min(1).meta(risks()),
  recentAdds: z.array(z.string().min(1)).meta(risks()),
  // Each is a yes to a place that may cost something, for every later call of the task.
  taskModels: z.record(z.string(), keptSchema).meta(risks('money', 'rights')),
  advanced: z.boolean().meta(risks()),
  exportFolder: z.string().meta(risks()),
  aiMark: z.boolean().meta(risks('rights')),
  formerProjects: z.string().meta(risks()),
})

/** An array replaces the list as on the page. A single switch must not rewrite other animations. */
const stillPatch = z.partialRecord(
  preferencesSchema.shape.still.element,
  z.boolean().describe('true turns this animation off').meta(risks()),
)

/** A change to the fields named, including within `agent` and `taskModels` (null takes back the yes to one task). */
export const preferencesPatchSchema = preferencesSchema.partial().extend({
  agent: preferencesSchema.shape.agent.partial().optional(),
  still: z.union([preferencesSchema.shape.still, stillPatch]).meta(risks()).optional(),
  taskModels: z.record(z.string(), keptSchema.nullable()).meta(risks('money', 'rights')).optional(),
})
export type PreferencesPatch = z.infer<typeof preferencesPatchSchema>

const defaultAgent = (): AgentPreferences => ({ provider: null, model: null, effort: 'medium', turnCap: { amount: 1, currency: 'USD' } })

/** Merge at write time: a change on one page must never undo a change made on another since it last heard from the kernel. */
export function withPreferences<P extends Partial<Preferences>>(kept: P, { taskModels, agent, still, ...patch }: PreferencesPatch): P {
  const next = { ...kept, ...patch }
  if (agent) {
    const previous = kept.agent ?? defaultAgent()
    const changed = { ...previous, ...agent }
    if (changed.provider !== previous.provider && agent.model === undefined) changed.model = null
    next.agent = changed
  }
  if (Array.isArray(still)) next.still = still
  else if (still) {
    const off = new Set(kept.still)
    for (const id of Object.keys(still) as AnimationId[]) {
      if (still[id]) off.add(id)
      else off.delete(id)
    }
    next.still = [...off]
  }
  if (!taskModels) return next
  const places = Object.entries({ ...kept.taskModels, ...taskModels }).filter(([, place]) => place !== null)
  return { ...next, taskModels: Object.fromEntries(places) }
}

/**
 * Node sends requests through an http or https proxy only. Electron's sessions take the same proxy but not a user name
 * and password in it, so those are refused rather than let site windows and updates go straight out.
 */
export const netSchema = z.object({
  proxy: z
    .union([
      z.literal(''),
      z.url({ protocol: /^https?$/ }).refine((proxy) => {
        const url = new URL(proxy)
        return !url.username && !url.password
      }, '代理地址不能包含用户名和密码'),
    ])
    // Everything the app sends and fetches goes through it.
    .meta(risks('send')),
  bandwidth: z.int().min(0).meta(risks()),
  parallel: z.int().min(1).max(8).meta(risks()),
  // Defaults, so settings saved before these existed still load.
  // Where downloads come from, and who sees what is fetched.
  mirrors: z.enum(['auto', 'off']).meta(risks('send')).default('auto'),
  picks: z.record(z.string(), z.string()).meta(risks('send')).default({}),
})

export const DEFAULT_NET: z.infer<typeof netSchema> = { proxy: '', bandwidth: 0, parallel: 2, mirrors: 'auto', picks: {} }

/** Defaults; a nightly build keeps following nightly builds until the user says otherwise. */
export function defaultPreferences(version: string): z.infer<typeof preferencesSchema> {
  return {
    wheel: 'zoom',
    sky: false,
    minimap: 'auto',
    motion: 'system',
    depthView: true,
    still: [],
    updateChannel: version.includes('-nightly') ? 'nightly' : 'stable',
    autoUpdate: true,
    budget: null,
    agent: defaultAgent(),
    agentMode: { is: 'auto' },
    agentSpeaks: true,
    newAgentMode: 'auto',
    keys: {},
    pluginsNoticed: false,
    navNoticed: false,
    remoteMachines: true,
    modelsView: 'grid',
    modelsSort: 'name',
    modelsTab: 'models',
    recentAdds: [],
    taskModels: {},
    advanced: false,
    exportFolder: '',
    aiMark: false,
    formerProjects: '',
  }
}

/** Defaults for new pictures when the user has not chosen any, from the first of `models`, those that can run now. */
export function defaultSettings(models: { id: string; tiers: string[] }[]): Settings {
  const model = models[0]
  return {
    model: model?.id ?? '',
    tier: model?.tiers.includes('high') ? 'high' : (model?.tiers[0] ?? ''),
    width: 1024,
    height: 768,
    count: 1,
  }
}

/**
 * The default model `model` by its id now (`current`), as a project's recipes name theirs once a backend names a file its
 * own way no more or the library hashes it; as it is when no backend knows it. On a `server`, whose pages are sent no
 * path, one no backend knows whose id holds one is dropped instead, so new pictures take the first model.
 */
export function renamedDefault(model: string, current: CurrentIds, server = false): string {
  const now = model && current('model', model)
  return now || (server && pathIn(model) ? '' : model)
}

export const updatePolicySchema = z
  .enum(['notify', 'auto', 'pinned'] as const satisfies readonly UpdatePolicy[])
  .meta(risksBy({ notify: [], auto: ['code'], pinned: [] }))
