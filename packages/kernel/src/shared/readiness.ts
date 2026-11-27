/**
 * Whether a recipe can run here, and if not, what it lacks: model files the library does not have yet, and the plugin
 * whose backend made it when that plugin is not installed or turned off. Each need is something the user can fetch,
 * install or turn on, so a picture brought in from elsewhere says what it takes instead of failing when it runs.
 */
import type { ModelEntry, ModelRef } from '@picreation/plugin-api'
import type { PluginInfo } from './api'
import { applyRefs, resolveRefs } from './refs'
import type { Offering, Provenance, Recipe } from './image'

export type Need =
  /** A file the recipe names that no backend here offers; its hashes, when known, find it on a site. */
  | { kind: ModelRef['kind']; ref: ModelRef }
  /** The plugin whose backend made the picture; `installed` tells turning it on from installing it. */
  | { kind: 'plugin'; id: string; name: string; installed: boolean }

export type Readiness = { ready: true } | { needs: Need[] }

const offered = (info: Offering, model: string) => info.models.some((m) => m.id === model)

/**
 * The refs that still stand for something the recipe lacks. A model ref counts only while no backend offers the
 * recipe's model: a model picked since the picture came in replaces the one its file named.
 */
const pending = (recipe: Recipe, info: Offering) => recipe.refs.filter((r) => r.kind !== 'model' || !offered(info, recipe.model))

/**
 * What `recipe` lacks to run with the backends of `info`, the library's `models` and the `plugins` on this machine.
 * `made` is how the picture was made, when it was made here or carries PiCreation's own record: its backend's plugin
 * missing or turned off is the one need for its model, since installing or turning it on brings the model back.
 */
export function readiness(
  recipe: Recipe,
  info: Offering,
  models: ModelEntry[],
  plugins: readonly Pick<PluginInfo, 'id' | 'name' | 'enabled'>[],
  made?: Provenance,
): Readiness {
  const refs = pending(recipe, info)
  const needs: Need[] = resolveRefs(refs, info, models).unresolved.map((ref) => ({ kind: ref.kind, ref }))
  if (!offered(info, recipe.model) && !refs.some((r) => r.kind === 'model')) {
    const used = made?.models.find((m) => m.kind === 'model' && m.id === recipe.model)
    const owner = used ? made?.backend.plugin : undefined
    const plugin = plugins.find((p) => p.id === owner)
    if (owner && !plugin?.enabled) {
      needs.unshift({ kind: 'plugin', id: owner, name: plugin?.name ?? owner, installed: !!plugin })
    } else {
      needs.unshift({
        kind: 'model',
        ref: { kind: 'model', name: used?.name ?? recipe.model, ...(used?.sha256 ? { sha256: used.sha256 } : {}) },
      })
    }
  }
  return needs.length ? { needs } : { ready: true }
}

/**
 * `recipe` with the refs a choice here now answers to put in place, as when the picture came in; null when none does.
 * For a recipe whose missing files have since landed in the library.
 */
export function filledRecipe(recipe: Recipe, info: Offering, models: ModelEntry[]): Recipe | null {
  const refs = pending(recipe, info)
  const filled = applyRefs({ ...recipe, refs }, info, models)
  return filled.refs.length < refs.length ? filled : null
}
