/**
 * What the app remembers of the user's choices, as pages save it: defaults for new pictures, preferences and the network,
 * and the values each starts from, which the settings page also reads to mark a setting changed and to reset it.
 */
import { z } from 'zod'
import type { Preferences, Settings, UpdatePolicy } from './api'
import { modelQuerySchema, pathIn, type CurrentIds } from './models'

export const settingsSchema = z.object({
  model: z.string(),
  tier: z.string(),
  width: z.int().min(64).max(4096),
  height: z.int().min(64).max(4096),
  count: z.int().min(1).max(4),
})
export const taskPlaceSchema = z.strictObject({ on: z.string().min(1), model: z.string().min(1) })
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
  // An empty list is a command the user took every chord from.
  keys: z.record(z.string().min(1), z.array(z.string().min(1))),
  pluginsNoticed: z.boolean(),
  navNoticed: z.boolean(),
  remoteMachines: z.boolean(),
  modelsView: z.enum(['grid', 'list']),
  modelsSort: modelQuerySchema.shape.sort.unwrap(),
  // Any section id: one a later version no longer has opens the place's first.
  modelsTab: z.string().min(1),
  recentAdds: z.array(z.string().min(1)),
  taskModels: z.record(z.string(), taskPlaceSchema),
  advanced: z.boolean(),
  exportFolder: z.string(),
  aiMark: z.boolean(),
  formerProjects: z.string(),
})

/** A change of the preferences named, and of `taskModels` of the tasks named alone: null takes back the yes to one. */
export const preferencesPatchSchema = preferencesSchema.partial().extend({
  taskModels: z.record(z.string(), taskPlaceSchema.nullable()).optional(),
})
export type PreferencesPatch = z.infer<typeof preferencesPatchSchema>

/**
 * `kept` with what `patch` names. Each task of `taskModels` is changed alone: with all of them in every change, a yes to
 * paying taken back on one page would come back with the next change of another that had not heard of it.
 */
export function withPreferences<P extends Partial<Preferences>>(kept: P, { taskModels, ...patch }: PreferencesPatch): P {
  if (!taskModels) return { ...kept, ...patch }
  const places = Object.entries({ ...kept.taskModels, ...taskModels }).filter(([, place]) => place !== null)
  return { ...kept, ...patch, taskModels: Object.fromEntries(places) }
}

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
    agent: { provider: null, model: null, effort: 'medium', turnCap: { amount: 1, currency: 'USD' } },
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
 * `settings` with the default model named by its id now (`current`), as a project's recipes are once a backend names a
 * file its own way no more or the library hashes it; `settings` itself when it already is, or no backend knows it. On a
 * `server`, whose pages are sent no path, a default model no backend knows whose id holds one is dropped instead, so new
 * pictures take the first model.
 */
export function renamedSettings(settings: Settings, current: CurrentIds, server = false): Settings {
  const model = settings.model && current('model', settings.model)
  if (model && model !== settings.model) return { ...settings, model }
  return server && !model && pathIn(settings.model) ? { ...settings, model: '' } : settings
}

export const updatePolicySchema = z.enum(['notify', 'auto', 'pinned'] as const satisfies readonly UpdatePolicy[])
