/**
 * What leaves a project for someone else (a recipe file, the clipboard, a picture's file, a project file's manifest)
 * names each model, LoRA, VAE and ControlNet by its file's hash when the picture knows it, else by the file's name,
 * never by a path: a recipe passed on from one machine tells nothing of its folders or its user's name. The project
 * keeps its own ids. A path id is no file the library has hashed, as the kernel renames an id to the hash once the
 * library has one (`Session.renameModels`), so the picture's refs and provenance are all there is to know of its hash.
 * The importer finds each by hash, then by name (`applyRefs`).
 */
import { assetFields, type EditStepContribution } from '@picreation/plugin-api'
import type { ImageParams, Provenance, Recipe } from './image'
import { pathFree, pathFreeRecipe, type FileFacts } from './models'
import { withoutFiles, type Step, type StepCallRecord } from './steps'

/** What an edit step of `kind` declares of its settings; none for a kind no plugin found declares. */
export type StepFields = (kind: string) => Pick<EditStepContribution, 'settings'> | null | undefined

/** `settings`, each model a model field of `declared` names without the path it holds; `settings` itself when none holds one. */
function freeSettings(
  settings: StepCallRecord['settings'],
  declared: Pick<EditStepContribution, 'settings'> | null | undefined,
  p: FileFacts,
): StepCallRecord['settings'] {
  let free = settings
  for (const [key, field] of Object.entries(declared?.settings ?? {})) {
    const id = settings[key]
    if (field.type !== 'model' || typeof id !== 'string') continue
    const now = pathFree('model', id, p)
    if (now !== id) free = { ...free, [key]: now }
  }
  return free
}

/** `call`, of picture `p`, with no path in its settings; `call` itself when there is none. */
function freeCall<C extends StepCallRecord>(call: C, fields: StepFields, p: FileFacts): C {
  const settings = freeSettings(call.settings, fields(call.kind), p)
  return settings === call.settings ? call : { ...call, settings }
}

/** Step `step` of picture `p` as a recipe or a picture's file keeps it: no project file its settings name, and no path. */
export function exportedStep(step: Step, fields: StepFields, p: FileFacts): Step {
  const declared = fields(step.kind)
  return freeCall(withoutFiles(step, declared ? assetFields(declared) : []), fields, p)
}

/** `models` of a result's provenance, of picture `p`, path-free; `models` itself when none holds a path. */
function freeModels(models: Provenance['models'], p: FileFacts): Provenance['models'] {
  const free = models.map((m) => {
    const id = pathFree(m.kind, m.id, p)
    return id === m.id ? m : { ...m, id }
  })
  return free.every((m, i) => m === models[i]) ? models : free
}

/**
 * The recipe and provenance a picture's file is given, path-free, told by what `facts` says of the files: by default
 * what the two say themselves, as for a result not stored yet.
 */
export function exportedMade<P extends Pick<Provenance, 'models'>>(
  recipe: Recipe | null,
  provenance: P | undefined,
  facts: FileFacts = { recipe, results: recipe && provenance ? [{ made: { recipe, provenance } }] : [] },
): { recipe: Recipe | null; provenance?: P } {
  return {
    recipe: recipe && pathFreeRecipe(recipe, facts),
    ...(provenance ? { provenance: { ...provenance, models: freeModels(provenance.models, facts) } } : {}),
  }
}

/**
 * The fields of picture `p` that hold a path, path-free: its recipe, its results' recipes and provenance, its edit
 * steps' settings and their outputs', and its grid axes. Each is freed alike, so a result or an output current before
 * stays current. A painted mask stays: the clipboard brings a picture's files along when pasted into another project.
 */
export function pathFreeChanges(p: ImageParams, fields: StepFields): Partial<ImageParams> {
  const recipe = p.recipe && pathFreeRecipe(p.recipe, p)
  const results = p.results.map((r) => {
    if (!r.made) return r
    const made = pathFreeRecipe(r.made.recipe, p)
    const models = r.made.provenance && freeModels(r.made.provenance.models, p)
    if (made === r.made.recipe && models === r.made.provenance?.models) return r
    const provenance = r.made.provenance && models ? { ...r.made.provenance, models } : undefined
    return { ...r, made: { ...r.made, recipe: made, ...(provenance ? { provenance } : {}) } }
  })
  const steps = p.steps.map((step) => freeCall(step, fields, p))
  const outputs = Object.fromEntries(
    Object.entries(p.outputs).map(([step, o]) => {
      const call = freeCall(o.made.step, fields, p)
      return [step, call === o.made.step ? o : { ...o, made: { ...o.made, step: call } }]
    }),
  )
  const gridAxes = p.gridAxes?.map((a) => {
    if (a.kind !== 'lora') return a
    const id = pathFree('lora', a.id, p)
    return id === a.id ? a : { ...a, id }
  })
  return {
    ...(recipe !== p.recipe ? { recipe } : {}),
    ...(results.some((r, i) => r !== p.results[i]) ? { results } : {}),
    ...(steps.some((s, i) => s !== p.steps[i]) ? { steps } : {}),
    ...(Object.entries(outputs).some(([step, o]) => o !== p.outputs[step]) ? { outputs } : {}),
    ...(gridAxes?.some((a, i) => a !== p.gridAxes?.[i]) ? { gridAxes } : {}),
  }
}
