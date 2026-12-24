/**
 * Whether a recipe can run here, and if not, what it lacks: model files no backend offers yet, the plugin whose
 * backend made it when that plugin is not installed, turned off or not running, what its model's backend says the
 * model still needs, and the fields of its model it holds values for that the model no longer has. Each need says what gets it, so a picture brought in from elsewhere says
 * what it takes instead of failing when it runs.
 */
import type { ModelRef } from '@picreation/plugin-api'
import type { PluginInfo } from './api'
import { droppedFields, type DroppedField } from './modelFields'
import { pathsOf, refHash, type LibraryEntry } from './models'
import { applyRefs, libraryFile, resolveRefs } from './refs'
import type { Offering, Provenance, Recipe, RecipeRef } from './image'

export type Need = FileNeed | PluginNeed | EngineNeed | FieldNeed

/**
 * A file the recipe names that it does not use yet. `here` is `offered` when a backend here offers it, for the recipe
 * to take; `remote` when only backends of remote machines offer the model, `model` by its id there, which the recipe
 * takes as it is sent to run on one of `machines`; `library` when this machine has the file but no running backend
 * offers it, so it is not fetched again; `none` when only a site or a remote machine may have it, found by its hashes.
 */
type FileNeed = { kind: ModelRef['kind']; ref: RecipeRef } & (
  { here: 'offered' | 'library' | 'none' } | { here: 'remote'; model: string; machines: { machine: string; backend: string }[] }
)
/** The plugin whose backend made the picture, as it is on this machine: `missing` when it is not installed. */
type PluginNeed = {
  kind: 'plugin'
  id: string
  name: string
  state: Exclude<PluginInfo['state'], 'starting' | 'active' | 'idle'> | 'missing'
}

/**
 * One thing the model's backend lists the model as still needing (`ModelChoice.lacking`), such as a node pack: set up
 * in that backend's engine in the 引擎与平台, never fetched from the card. For a model that is a file, `file`, it is
 * another file, such as its VAE, which the 模型库 gets. `backend` is the one listing it, when known;
 * `note` is the model's note, where the plugin says how to get what it lacks, as on an engine the user runs themselves,
 * which the 引擎与平台 cannot set up.
 */
type EngineNeed = { kind: 'engine'; what: string; backend?: string; note?: string; file?: true }

/** Whether model `m` is a file of the model library, a worker's being known here by its hash alone. */
export const isFile = (m: { file?: string; sha256?: string }) => m.file !== undefined || m.sha256 !== undefined

/** A value the recipe holds for a field its model no longer has (`droppedFields`), which only removing it meets. */
type FieldNeed = { kind: 'field' } & DroppedField

/** The recipe's fields that take the files a backend here offers, and the models its field values were set for. */
type Fill = Pick<Recipe, 'model' | 'loras' | 'vae' | 'refs' | 'modelFields'>

/**
 * `checking` while a plugin starts, as its backend may be about to offer what the recipe names; `fill` is the recipe
 * with the `offered` needs put in place. Null when the recipe names no model, as when no backend offers any.
 */
export type Readiness = { ready: true } | { checking: true } | { needs: Need[]; fill?: Fill } | null

type PluginState = Pick<PluginInfo, 'id' | 'name' | 'enabled' | 'state'>

/** What a need is, as the page and the kernel's messages say before its name. */
export const NEED_KIND: Record<Need['kind'], string> = {
  model: '模型',
  lora: 'LoRA',
  vae: 'VAE',
  plugin: '插件',
  engine: '引擎',
  field: '参数',
}

const offered = (info: Offering, model: string) => info.models.some((m) => m.id === model)

/** The remote machines whose backends offer `model`, each with that backend; none when a backend of this machine does. */
function machinesOnly(info: Offering, model: string): { machine: string; backend: string }[] {
  if (!('backends' in info)) return []
  const places = info.models
    .filter((m) => m.id === model)
    .map((m) => ({ backend: m.backend, machine: info.backends.find((b) => b.id === m.backend)?.machine }))
  return places.every((p) => p.machine !== undefined) ? (places as { machine: string; backend: string }[]) : []
}

/** Plugin `id` when it is not there to run its backend; `starting` while it may yet. */
function pluginNeed(id: string, plugins: readonly PluginState[]): PluginNeed | 'starting' | undefined {
  const plugin = plugins.find((p) => p.id === id)
  const state = !plugin ? 'missing' : !plugin.enabled ? 'off' : plugin.state
  if (state === 'starting') return state
  if (state === 'active' || state === 'idle') return undefined
  return { kind: 'plugin', id, name: plugin?.name ?? id, state }
}

/**
 * What `recipe` lacks to run with the backends of `info`, the library's `models` and the `plugins` on this machine.
 * `made` is how the picture was made, when it was made here: a model no backend offers stands for the file it used,
 * or for its backend's plugin while that plugin cannot run, since getting it running brings the model back.
 */
export function readiness(
  recipe: Recipe,
  info: Offering,
  models: LibraryEntry[],
  plugins: readonly PluginState[],
  made?: Provenance,
): Readiness {
  const lacking = recipe.model !== '' && !offered(info, recipe.model)
  // A model ref counts only while no backend offers the recipe's model: a model picked since replaces the one it named.
  const refs = recipe.refs.filter((r) => r.kind !== 'model' || lacking)
  const used =
    lacking && !refs.some((r) => r.kind === 'model') ? made?.models.find((m) => m.kind === 'model' && m.id === recipe.model) : undefined
  const owner = used && made ? pluginNeed(made.backend.plugin, plugins) : undefined
  if (owner === 'starting') return { checking: true }
  if (lacking && !owner && !refs.some((r) => r.kind === 'model')) {
    // A model named by its file's hash is found by it on another machine, made here or not.
    const sha256 = used?.sha256 ?? refHash(recipe.model)
    const known = sha256 ? libraryFile({ kind: 'model', name: recipe.model, sha256 }, models)?.card.name : undefined
    refs.unshift({ kind: 'model', name: used?.name ?? known ?? recipe.model, ...(sha256 ? { sha256 } : {}) })
  }
  const { unresolved, model } = resolveRefs(refs, info, models, recipe.model)
  // A copy only a remote machine holds is not one here: the file is still to be fetched to this machine.
  const local = models.filter((m) => pathsOf(m).length > 0)
  const files = refs.map((ref): FileNeed => {
    if (unresolved.includes(ref)) return { kind: ref.kind, ref, here: libraryFile(ref, local) ? 'library' : 'none' }
    const machines = ref.kind === 'model' && model !== undefined ? machinesOnly(info, model) : []
    return machines.length && model !== undefined
      ? { kind: ref.kind, ref, here: 'remote', model, machines }
      : { kind: ref.kind, ref, here: 'offered' }
  })
  const taken = (f: FileNeed) => f.here === 'offered' || f.here === 'remote'
  // Until every plugin has started, a file no backend offers yet may be one a backend is about to.
  if (plugins.some((p) => p.state === 'starting') && files.some((f) => !taken(f))) return { checking: true }
  // The model as the backend it runs on lists it, which comes first among those listing it.
  const listed = lacking ? undefined : info.models.find((m) => m.id === recipe.model)
  const engine = (listed?.lacking ?? []).map((what): EngineNeed => ({
    kind: 'engine',
    what,
    ...(listed?.backend !== undefined ? { backend: listed.backend } : {}),
    ...(listed?.note ? { note: listed.note } : {}),
    ...(listed && isFile(listed) ? { file: true } : {}),
  }))
  const fields = droppedFields(recipe, info.models).map((f): FieldNeed => ({ kind: 'field', ...f }))
  const needs: Need[] = [...(owner ? [owner] : []), ...files, ...engine, ...fields]
  if (!needs.length) return recipe.model ? { ready: true } : null
  if (!files.some(taken)) return { needs }
  const filled = applyRefs({ ...recipe, refs }, info, models)
  // The recipe keeps the refs it had that are still not in place; the file a picture made here used never was one.
  const kept = recipe.refs.filter((r) => !refs.includes(r) || filled.refs.includes(r))
  const fill = {
    model: filled.model,
    loras: filled.loras,
    vae: filled.vae,
    refs: kept,
    ...(filled.modelFields ? { modelFields: filled.modelFields } : {}),
  }
  return { needs, fill }
}
