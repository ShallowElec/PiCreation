/**
 * What leaves a project for someone else (a recipe file, the clipboard, a picture's file, a project file's manifest)
 * names each model, LoRA, VAE and ControlNet by its file's hash when the picture knows it, else by the file's name,
 * never by a path: a recipe passed on from one machine tells nothing of its folders or its user's name. The project
 * keeps its own ids. A path id is no file the library has hashed, as the kernel renames an id to the hash once the
 * library has one (`Session.renameModels`), so the picture's refs and provenance are all there is to know of its hash.
 * The importer finds each by hash, then by name (`applyRefs`); a step's model and a ControlNet, which no ref stands for,
 * by name (`choicesNamed`).
 */
import { assetFields, type Choice, type EditStepContribution } from '@picreation/plugin-api'
import { needsProjectMedia } from './delivery'
import {
  capabilitiesOf,
  offersFor,
  type GridAxis,
  type ImageParams,
  type Offering,
  type Provenance,
  type Recipe,
  type Result,
} from './image'
import { ASSET_ID } from './mediaId'
import { pathFree, pathFreeRecipe, pathIn, type ChoiceKind, type FileFacts } from './models'
import { sentRecipe } from './promptLanguage'
import { namesOf } from './refs'
import { mapCalls, withoutFiles, type Step, type StepCallRecord } from './steps'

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

/** A standalone file cannot supply a project asset, even when the step's plugin is missing when it is read or written. */
export function withoutProjectFiles(step: Step): Step {
  const keys = Object.keys(step.settings).filter((key) => {
    const value = step.settings[key]
    return typeof value === 'string' && ASSET_ID.test(value)
  })
  return withoutFiles(step, keys)
}

/** A studio recipe without its inputs would run a different task. Only project copies carry those inputs. */
export function standaloneRecipe(recipe: Recipe, facts: FileFacts, result?: Result): Recipe | null {
  if (needsProjectMedia(result, recipe)) return null
  const written = pathFreeRecipe(sentRecipe(recipe), facts)
  if (!written.source) return written
  const { source: _source, ...rest } = written
  return rest
}

/** Step `step` of picture `p` as a recipe or a picture's file keeps it: no project file its settings name, and no path. */
export function exportedStep(step: Step, fields: StepFields, p: FileFacts): Step {
  const declared = fields(step.kind)
  return freeCall(declared ? withoutFiles(step, assetFields(declared)) : withoutProjectFiles(step), fields, p)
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
    recipe: recipe && standaloneRecipe(recipe, facts),
    ...(provenance ? { provenance: { ...provenance, models: freeModels(provenance.models, facts) } } : {}),
  }
}

/** How a picture's models are named anew, kind by kind; each leaves what it does not change as it is. */
interface Renaming {
  recipe(r: Recipe): Recipe
  /** A step's settings, as a step of `kind` declares them. */
  settings(kind: string, settings: StepCallRecord['settings']): StepCallRecord['settings']
  provenance?(models: Provenance['models']): Provenance['models']
  axis?(a: GridAxis): GridAxis
}

/**
 * The fields of picture `p` that `renaming` changes: its recipe, its results' recipes and provenance, its edit steps'
 * settings and those each of their results was made with, and its grid axes. Each is renamed alike, so a result current
 * before stays current.
 */
function renamedFields(p: ImageParams, renaming: Renaming): Partial<ImageParams> {
  const recipe = p.recipe && renaming.recipe(p.recipe)
  const results = p.results.map((r) => {
    if (!r.made) return r
    const made = renaming.recipe(r.made.recipe)
    const models = r.made.provenance && (renaming.provenance?.(r.made.provenance.models) ?? r.made.provenance.models)
    if (made === r.made.recipe && models === r.made.provenance?.models) return r
    const provenance = r.made.provenance && models ? { ...r.made.provenance, models } : undefined
    return { ...r, made: { ...r.made, recipe: made, ...(provenance ? { provenance } : {}) } }
  })
  const call = <C extends StepCallRecord>(c: C): C => {
    const settings = renaming.settings(c.kind, c.settings)
    return settings === c.settings ? c : { ...c, settings }
  }
  const steps = p.steps.map(call)
  const outputs = Object.fromEntries(Object.entries(p.outputs).map(([step, o]) => [step, mapCalls(o, call)]))
  const gridAxes = renaming.axis && p.gridAxes?.map(renaming.axis)
  return {
    ...(recipe !== p.recipe ? { recipe } : {}),
    ...(results.some((r, i) => r !== p.results[i]) ? { results } : {}),
    ...(steps.some((s, i) => s !== p.steps[i]) ? { steps } : {}),
    ...(Object.entries(outputs).some(([step, o]) => o !== p.outputs[step]) ? { outputs } : {}),
    ...(gridAxes?.some((a, i) => a !== p.gridAxes?.[i]) ? { gridAxes } : {}),
  }
}

/**
 * The fields of picture `p` that hold a path, path-free (`renamedFields`). A painted mask stays: the clipboard brings a
 * picture's files along when pasted into another project.
 */
export function pathFreeChanges(p: ImageParams, fields: StepFields): Partial<ImageParams> {
  return renamedFields(p, {
    recipe: (r) => pathFreeRecipe(r, p),
    settings: (kind, settings) => freeSettings(settings, fields(kind), p),
    provenance: (models) => freeModels(models, p),
    axis: (a) => {
      if (a.kind !== 'lora') return a
      const id = pathFree('lora', a.id, p)
      return id === a.id ? a : { ...a, id }
    },
  })
}

/** A picture that knows no file's hash: what `pathFree` names a choice's own id by. */
const UNKNOWN: FileFacts = { recipe: null, results: [] }

/**
 * The fields of picture `p` whose edit step models and ControlNets name a file by its name alone, as what leaves a
 * project names one it knows no hash of (`pathFree`), named as the choice of `info` that goes by that name: no ref
 * stands for either, so they are found as the picture comes in, pasted, imported or opened. A step model is looked for
 * among the models that do its field's task, a ControlNet among what the backend of its recipe's model offers, or every
 * backend while that model is none here. One no choice answers to keeps its name, so the picture shows what it lacks.
 */
export function choicesNamed(p: ImageParams, info: Offering, fields: StepFields): Partial<ImageParams> {
  const named = (kind: ChoiceKind, id: string, choices: readonly Choice[]) => {
    if (!id || pathIn(id) || choices.some((c) => c.id === id)) return id
    return choices.find((c) => namesOf(c).includes(id) || pathFree(kind, c.id, UNKNOWN) === id)?.id ?? id
  }
  // A model named by its name alone is no choice here until its ref is put in place, so it has no backend yet.
  const controlsFor = (model: string) =>
    'backends' in info && !info.models.some((m) => m.id === model)
      ? info.backends.flatMap((b) => b.offers.controls)
      : offersFor(info, model).controls
  return renamedFields(p, {
    recipe: (r) => {
      const adapter = named('control', r.control.adapter, controlsFor(r.model))
      return adapter === r.control.adapter ? r : { ...r, control: { ...r.control, adapter } }
    },
    settings: (kind, settings) => {
      let now = settings
      for (const [key, field] of Object.entries(fields(kind)?.settings ?? {})) {
        const id = settings[key]
        if (field.type !== 'model' || typeof id !== 'string' || info.models.some((m) => m.id === id)) continue
        const able = info.models.filter((m) => capabilitiesOf(info, m.id).includes(field.task))
        const found = named('model', id, able)
        if (found !== id) now = { ...now, [key]: found }
      }
      return now
    },
  })
}
