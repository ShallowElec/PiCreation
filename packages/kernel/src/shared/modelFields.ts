/**
 * A model's own fields (`ModelChoice.fields`), as a recipe holds them: their values in `plugins[<plugin>]` by field id,
 * where the model's backend's plugin reads them as it reads its recipe fields', and in `modelFields` the model and the
 * field's title each value was set for, so a value whose field the model has since dropped is still named (readiness.ts).
 * Values are checked from one schema, in the app's words for people and in English for the agent.
 */
import type { ModelChoice, ModelField } from '@picreation/plugin-api'
import { explainIssues, IN_ENGLISH } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import type { BackendInfo, BackendModel } from './api'
import type { Recipe } from './image'

/** The value `field` takes. */
function valueSchema(field: ModelField['field']): z.ZodType {
  switch (field.type) {
    case 'text':
      return z.string()
    case 'number': {
      let n = field.integer ? z.int() : z.number()
      if (field.min !== undefined) n = n.min(field.min)
      if (field.max !== undefined) n = n.max(field.max)
      return n
    }
    case 'boolean':
      return z.boolean()
    case 'choice':
      return z.literal(field.options.map((o) => o.value))
  }
}

/**
 * The values `fields` take: each left out, which its plugin fills with its default, or one its field takes. Other keys
 * are left alone: they are the values of other models' fields, or of the plugin's recipe fields.
 */
const schemaOf = (fields: readonly ModelField[]) => z.object(Object.fromEntries(fields.map((f) => [f.id, valueSchema(f.field).optional()])))

type Values = Record<string, unknown> | undefined
/** A value a recipe holds for a field. */
export type FieldValue = NonNullable<Recipe['plugins']>[string][string]

/** Why `values` do not fit the fields of `model`, as people read it, each field by its title: 「时长」不能大于 10; null when they do. */
export function fieldsProblem(model: Pick<ModelChoice, 'fields'> | undefined, values: Values): string | null {
  if (!model?.fields?.length) return null
  const parsed = schemaOf(model.fields).safeParse(values ?? {})
  return parsed.success ? null : explainIssues(parsed.error, Object.fromEntries(model.fields.map((f) => [f.id, f.title])))
}

/** Why `values` do not fit the fields of `model`, in English for the agent; null when they do. */
export function fieldsProblemInEnglish(model: Pick<ModelChoice, 'fields'>, values: Values): string | null {
  const parsed = schemaOf(model.fields ?? []).safeParse(values ?? {}, IN_ENGLISH)
  return parsed.success ? null : z.prettifyError(parsed.error)
}

/**
 * `recipe`'s values by plugin (`plugins`) without those set for another model's fields (`modelFields`): two workflows of
 * one plugin often share a field id, such as ComfyUI's `6.text`, that means another thing in each, so a value set on one
 * model is unset on the other, which takes its default. Values set for no model's field, such as a plugin's recipe
 * fields' or an import's, are kept.
 */
export function currentValues(recipe: Pick<Recipe, 'model' | 'plugins' | 'modelFields'>): Recipe['plugins'] {
  const { plugins, modelFields } = recipe
  if (!plugins || !modelFields) return plugins
  return Object.fromEntries(
    Object.entries(plugins).map(([plugin, values]) => [
      plugin,
      Object.fromEntries(Object.entries(values).filter(([id]) => (modelFields[plugin]?.[id]?.model ?? recipe.model) === recipe.model)),
    ]),
  )
}

/**
 * Model `model` as `info` lists it first, as a run takes it (`offersFor`), with the plugin of the backend that lists
 * it, under whose id a recipe keeps the values of its fields; undefined while none lists it.
 */
export function listedModel(
  info: Pick<BackendInfo, 'models' | 'backends'>,
  model: string,
): { model: BackendModel; plugin: string } | undefined {
  const listed = info.models.find((m) => m.id === model)
  const plugin = listed && info.backends.find((b) => b.id === listed.backend)?.plugin
  return listed && plugin !== undefined ? { model: listed, plugin } : undefined
}

/**
 * The patch to `recipe` that sets field `field` of model `model`, of plugin `plugin`, to `value`, remembering whose field
 * it is and its title: one change of the recipe, so one step to undo.
 */
export function fieldPatch(recipe: Recipe, plugin: string, model: string, field: Pick<ModelField, 'id' | 'title'>, value: FieldValue) {
  return {
    plugins: { ...recipe.plugins, [plugin]: { ...recipe.plugins?.[plugin], [field.id]: value } },
    modelFields: { ...recipe.modelFields, [plugin]: { ...recipe.modelFields?.[plugin], [field.id]: { model, title: field.title } } },
  } satisfies Partial<Recipe>
}

/** A value of `recipe` set for a field of its model that the model, listed still, no longer has (`droppedFields`). */
export interface DroppedField {
  plugin: string
  id: string
  /** The field's title when the value was set. */
  title: string
}

/**
 * The values `recipe` holds for fields of its model that the model, as `models` lists it first, no longer has, as when a
 * workflow's input was taken away; none while no backend lists the model, which is lacking itself then. Values of other
 * models' fields are kept for when the recipe goes back to them, and are no model's of this one's.
 */
export function droppedFields(recipe: Recipe, models: readonly Pick<ModelChoice, 'id' | 'fields'>[]): DroppedField[] {
  const model = models.find((m) => m.id === recipe.model)
  if (!model) return []
  return Object.entries(recipe.modelFields ?? {}).flatMap(([plugin, set]) =>
    Object.entries(set).flatMap(([id, origin]) =>
      origin.model === recipe.model && recipe.plugins?.[plugin]?.[id] !== undefined && !model.fields?.some((f) => f.id === id)
        ? [{ plugin, id, title: origin.title }]
        : [],
    ),
  )
}

/** `recipe`'s fields that hold field `field` of plugin `plugin`, without it: the patch that removes its value. */
export function withoutField(recipe: Recipe, { plugin, id }: Pick<DroppedField, 'plugin' | 'id'>): Pick<Recipe, 'plugins' | 'modelFields'> {
  const { [id]: _value, ...values } = recipe.plugins?.[plugin] ?? {}
  const { [id]: _origin, ...origins } = recipe.modelFields?.[plugin] ?? {}
  return { plugins: { ...recipe.plugins, [plugin]: values }, modelFields: { ...recipe.modelFields, [plugin]: origins } }
}

/** What a dropped field's value is, as its 缺 N 项 row and a refused run say it. */
export const droppedWords = (title: string): string => `工作流已没有输入「${title}」`
