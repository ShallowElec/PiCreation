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
import { nodeTypes } from './nodeTypes'
import { pythonEnvs } from './pythonEnvs'
import { recipeFields } from './recipeFields'
import { settings } from './settings'
import { settingsSections } from './settingsSections'
import { sites } from './sites'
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
  nodeTypes,
  pythonEnvs,
  recipeFields,
  settings,
  settingsSections,
  sites,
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
 * Strict, so a kind this app does not know is refused rather than ignored. Keys and menu entries name commands, and
 * settings sections fields, of the same plugin, so one naming something the plugin does not declare is refused here.
 */
export const contributesSchema: z.ZodType<Contributes> = z.strictObject(shape).superRefine((c, ctx) => {
  const declared = new Set(c.commands?.map((command) => command.id))
  for (const kind of ['keybindings', 'menus'] as const) {
    for (const [i, { command }] of (c[kind] ?? []).entries()) {
      if (!declared.has(command))
        ctx.addIssue({ code: 'custom', path: [kind, i, 'command'], message: `${command} is not one of its commands` })
    }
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
