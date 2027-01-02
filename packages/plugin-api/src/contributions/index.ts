import { z } from 'zod'
import { agentProviders } from './agentProviders'
import { agentTools } from './agentTools'
import { backends } from './backends'
import { commands } from './commands'
import { components } from './components'
import { credentials } from './credentials'
import { depthCards } from './depthCards'
import { detailSections } from './detailSections'
import { editSteps } from './editSteps'
import { exporters } from './exporters'
import { importers } from './importers'
import { keybindings } from './keybindings'
import { menus } from './menus'
import { mirrors } from './mirrors'
import { modelFamilies } from './modelFamilies'
import { modelSheets } from './modelSheets'
import { nodeTypes } from './nodeTypes'
import { pythonEnvs } from './pythonEnvs'
import { recipeFields } from './recipeFields'
import { settings } from './settings'
import { settingsSections } from './settingsSections'
import { sites } from './sites'
import { starterPlans } from './starterPlans'
import { toolFolders } from './toolFolders'

/** Every kind a manifest may declare under `contributes`. A new kind is a file of its own and a line here. */
export const KINDS = {
  agentProviders,
  agentTools,
  backends,
  commands,
  components,
  credentials,
  depthCards,
  detailSections,
  editSteps,
  exporters,
  importers,
  keybindings,
  menus,
  mirrors,
  modelFamilies,
  modelSheets,
  nodeTypes,
  pythonEnvs,
  recipeFields,
  settings,
  settingsSections,
  sites,
  starterPlans,
  toolFolders,
} as const

export type Kind = keyof typeof KINDS
/** What an index entry of each kind carries besides its id. */
export type ContributionData = { [K in Kind]: ReturnType<(typeof KINDS)[K]['entries']>[number]['data'] }
export type Contributes = { [K in Kind]?: z.infer<(typeof KINDS)[K]['schema']> }

// Object.fromEntries forgets which schema goes with which kind; the mapped type puts that back.
const shape = Object.fromEntries(Object.entries(KINDS).map(([kind, def]) => [kind, def.schema.optional()])) as {
  [K in Kind]: z.ZodOptional<(typeof KINDS)[K]['schema']>
}

/**
 * Strict, so a kind this app does not know is refused rather than ignored. Keys and menu entries name commands,
 * settings sections fields, Python environments a backend, and starter plans a backend and an environment, all of the
 * same plugin. A starter plan cannot install another backend's environment.
 */
export const contributesSchema: z.ZodType<Contributes> = z.strictObject(shape).superRefine((c, ctx) => {
  const declared = new Set(c.commands?.map((command) => command.id))
  for (const kind of ['keybindings', 'menus'] as const) {
    for (const [i, { command }] of (c[kind] ?? []).entries()) {
      if (!declared.has(command))
        ctx.addIssue({ code: 'custom', path: [kind, i, 'command'], message: `${command} is not one of its commands` })
    }
  }
  const own = { backend: new Set(c.backends?.map((b) => b.id)), env: new Map(c.pythonEnvs?.map((e) => [e.id, e.backend])) }
  for (const [i, { backend }] of (c.pythonEnvs ?? []).entries()) {
    if (backend !== undefined && !own.backend.has(backend))
      ctx.addIssue({ code: 'custom', path: ['pythonEnvs', i, 'backend'], message: `${backend} is not one of its backends` })
  }
  for (const [i, plan] of (c.starterPlans ?? []).entries()) {
    for (const key of ['backend', 'env'] as const) {
      if (!own[key].has(plan[key]))
        ctx.addIssue({
          code: 'custom',
          path: ['starterPlans', i, key],
          message: `${plan[key]} is not one of its ${key === 'env' ? 'pythonEnvs' : 'backends'}`,
        })
    }
    const backend = own.env.get(plan.env)
    if (backend !== undefined && backend !== plan.backend)
      ctx.addIssue({ code: 'custom', path: ['starterPlans', i, 'env'], message: `${plan.env} belongs to ${backend}, not ${plan.backend}` })
  }
  const fields = new Set([...Object.keys(c.settings ?? {}), ...Object.keys(c.credentials ?? {})])
  for (const [i, section] of (c.settingsSections ?? []).entries()) {
    for (const [j, field] of (section.fields ?? []).entries()) {
      if (!fields.has(field))
        ctx.addIssue({
          code: 'custom',
          path: ['settingsSections', i, 'fields', j],
          message: `${field} is not one of its settings or credentials`,
        })
    }
  }
})
