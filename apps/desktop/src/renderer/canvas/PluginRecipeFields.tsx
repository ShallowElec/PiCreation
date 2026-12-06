/**
 * The fields plugins add to a picture's recipe (their `recipeFields`), as the inspector shows them after the app's own:
 * a section for each plugin, under its name, its fields by `order`. The values live in the recipe by plugin
 * (`recipe.plugins`), so they are copied, exported and run with it. A plugin that is off or missing keeps its values,
 * and its section shows them, unchangeable, with why.
 */
import type { Contribution, PluginInfo } from '@picreation/kernel/shared/api'
import type { Recipe } from '@picreation/kernel/shared/image'
import type { ReactNode } from 'react'
import { visible } from '../registry'
import { Field } from './controls'
import { PlainField } from './StepForm'

type RecipeField = Contribution<'recipeFields'>
type Values = NonNullable<Recipe['plugins']>
type Value = Values[string][string]

/** One plugin's recipe fields, with what the recipe holds for them; `missing` says why they cannot be changed. */
export interface PluginFields {
  plugin: string
  name: string
  fields: RecipeField[]
  values: Values[string]
  missing?: string
}

/**
 * The sections of the plugins' recipe fields for a recipe holding `values`: each plugin turned on that declares some,
 * in the order of its first field, then each plugin off or missing whose values the recipe keeps.
 */
export function pluginFields(entries: readonly Contribution[], values: Values = {}, plugins: readonly PluginInfo[]): PluginFields[] {
  const declared = entries.filter((e): e is RecipeField => e.kind === 'recipeFields')
  const nameOf = (plugin: string) => plugins.find((p) => p.id === plugin)?.name ?? plugin
  const on = new Map<string, RecipeField[]>()
  // No recipe field has a `when`, so an empty context leaves those of plugins turned on, by `order`.
  for (const field of visible(declared, {})) on.set(field.plugin, [...(on.get(field.plugin) ?? []), field])
  const live = [...on].map(([plugin, fields]) => ({ plugin, name: nameOf(plugin), fields, values: values[plugin] ?? {} }))
  const kept = Object.keys(values)
    .filter((plugin) => !on.has(plugin))
    .map((plugin) => {
      const off = declared.filter((e) => e.plugin === plugin)
      const missing = off.length ? `插件「${nameOf(plugin)}」已关闭，这些值留在配方里` : `缺少插件 ${plugin}，这些值留在配方里`
      return { plugin, name: nameOf(plugin), fields: off, values: values[plugin] ?? {}, missing }
    })
  return [...live, ...kept]
}

/** What a kept value reads as where its field cannot change it. */
const shown = (value: unknown): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value))

/**
 * The fields of one plugin's section. `set` changes one field's value; a field of a kind a recipe cannot hold (a secret,
 * a file, folders) is left out, as is a section's every field while its plugin is off or missing.
 */
export function PluginFieldRows({ group, set }: { group: PluginFields; set(field: string, value: Value): void }): ReactNode {
  if (group.missing) {
    const title = (key: string) => group.fields.find((f) => f.id === key)?.data.field.title ?? key
    return (
      <>
        <p className="quiet bad">{group.missing}</p>
        {Object.entries(group.values).map(([key, value]) => (
          <Field key={key} label={title(key)}>
            <span className="quiet">{shown(value)}</span>
          </Field>
        ))}
      </>
    )
  }
  return group.fields.map(({ id, data: { field } }) => {
    if (field.type !== 'text' && field.type !== 'number' && field.type !== 'boolean' && field.type !== 'choice') return null
    const value = group.values[id] ?? field.default
    // A plain field gives words, a number or on and off: values a recipe holds as they are.
    return <PlainField key={id} field={field} value={value} onChange={(v) => set(id, v as Value)} />
  })
}
