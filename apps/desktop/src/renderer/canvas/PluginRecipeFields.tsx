/**
 * The fields plugins add to a picture's recipe (their `recipeFields`), as the inspector shows them after the app's own:
 * a section for each plugin, under its name, its fields by `order`. The values live in the recipe by plugin
 * (`recipe.plugins`), so they are copied, exported and run with it. A plugin that is off or missing keeps its values,
 * and its section shows them, unchangeable, with why. A model's own fields (`ModelChoice.fields`) keep their values
 * there too, under their backend's plugin, and show the same way in a section of their own.
 */
import type { ModelField } from '@picreation/plugin-api'
import type { Contribution, PluginInfo } from '@picreation/kernel/shared/api'
import type { Recipe } from '@picreation/kernel/shared/image'
import { Fragment, type ReactNode } from 'react'
import { visible } from '../registry'
import { Field } from './controls'
import { PlainField } from './StepForm'

type RecipeField = Contribution<'recipeFields'>
type Values = NonNullable<Recipe['plugins']>
type Value = Values[string][string]

/** A field of a section, under the heading of its `group`, when it has one. */
interface SectionField {
  id: string
  field: ModelField['field']
  group?: string
}

/**
 * One plugin's recipe fields, or one model's own, with what the recipe holds for them; `missing` says why they cannot be
 * changed, and `problem` why their values do not fit them.
 */
export interface PluginFields {
  plugin: string
  name: string
  fields: SectionField[]
  values: Values[string]
  missing?: string
  problem?: string
}

/**
 * The sections of the plugins' recipe fields for a recipe holding `values`: each plugin turned on that declares some,
 * in the order of its first field, then each plugin off or missing whose values the recipe keeps. Values a plugin
 * turned on keeps under no recipe field of its own are its models' fields', which their own section shows.
 */
export function pluginFields(entries: readonly Contribution[], values: Values = {}, plugins: readonly PluginInfo[]): PluginFields[] {
  const declared = entries.filter((e): e is RecipeField => e.kind === 'recipeFields')
  const nameOf = (plugin: string) => plugins.find((p) => p.id === plugin)?.name ?? plugin
  const on = new Map<string, RecipeField[]>()
  // No recipe field has a `when`, so an empty context leaves those of plugins turned on, by `order`.
  for (const field of visible(declared, {})) on.set(field.plugin, [...(on.get(field.plugin) ?? []), field])
  const section = (field: RecipeField): SectionField => ({ id: field.id, field: field.data.field })
  const live = [...on].map(([plugin, fields]) => ({
    plugin,
    name: nameOf(plugin),
    fields: fields.map(section),
    values: values[plugin] ?? {},
  }))
  const enabled = (plugin: string) => plugins.some((p) => p.id === plugin && p.enabled)
  const kept = Object.keys(values)
    .filter((plugin) => !on.has(plugin) && !enabled(plugin))
    .map((plugin) => {
      const off = declared.filter((e) => e.plugin === plugin)
      const installed = off.length > 0 || plugins.some((p) => p.id === plugin)
      const missing = installed ? `插件「${nameOf(plugin)}」已停用，参数已保留` : `插件「${plugin}」未安装，参数已保留`
      return { plugin, name: nameOf(plugin), fields: off.map(section), values: values[plugin] ?? {}, missing }
    })
  return [...live, ...kept]
}

/** What a kept value reads as where its field cannot change it. */
const shown = (value: unknown): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value))

/**
 * The fields of one plugin's section, each under its group's heading where the group changes, after why their values do
 * not fit them. `set` changes one field's value, `was` being what a field of words had as the person began. While the plugin is off or missing its kept values are shown instead,
 * unchangeable.
 */
export function PluginFieldRows({ group, set }: { group: PluginFields; set(field: string, value: Value, was?: Value): void }): ReactNode {
  if (group.missing) {
    const title = (key: string) => group.fields.find((f) => f.id === key)?.field.title ?? key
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
  return (
    <>
      {group.problem && <p className="quiet bad">{group.problem}</p>}
      {group.fields.map(({ id, field, group: heading }, i) => {
        const value = group.values[id] ?? field.default
        const headed = heading !== undefined && heading !== group.fields[i - 1]?.group
        return (
          <Fragment key={id}>
            {headed && <h4 className="inspector-subhead">{heading}</h4>}
            {/* A plain field gives words, a number or on and off: values a recipe holds as they are. */}
            <PlainField field={field} value={value} onChange={(v, was) => set(id, v as Value, was as Value | undefined)} />
          </Fragment>
        )
      })}
    </>
  )
}
