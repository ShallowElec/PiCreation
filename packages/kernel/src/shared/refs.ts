/**
 * Which of the backends' choices an imported recipe's models are. A ref names a model, LoRA or VAE as the tool that
 * made the picture named it, with a hash where the file gave one; the same file here may go by another name.
 */
import type { Choice, ModelRef } from '@picreation/plugin-api'
import { offersFor, type Offering, type Recipe, type RecipeRef } from './image'
import { autoV2, entryOf, familyOf, renamedOrigins, type LibraryEntry } from './models'

export interface Resolved {
  model?: string
  loras: { id: string; strength: number }[]
  vae?: string
  /** The refs no choice here answers to. */
  unresolved: ModelRef[]
}

/** The names a choice goes by: its id, its name, and its file's without folder or extension. */
export const namesOf = (c: Choice) => [c.id, c.name, ...(c.file ? [c.file.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')] : [])]
/** A name loosely: case, separators and a file extension do not count. */
const loose = (name: string) =>
  name
    .replace(/^.*[\\/]/, '')
    .replace(/\.(safetensors|sft|ckpt|pt|pth|gguf|bin)$/i, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')

/** The library's file or folder that `ref` names by its SHA-256 or AutoV2, else one of its alternates. */
export const libraryFile = (ref: RecipeRef, models: LibraryEntry[]): LibraryEntry | undefined =>
  models.find((m) => m.sha256 && (m.sha256 === ref.sha256 || (ref.autov2 !== undefined && autoV2(m.sha256) === ref.autov2))) ??
  models.find((m) => ref.alternates?.includes(m.id))

/**
 * The choice `ref` is: the one whose file the library knows by the ref's SHA-256 or AutoV2, else one of its exact name,
 * else one of the ref's family whose name matches loosely. InvokeAI's BLAKE3 and A1111's AutoV3 are hashes the
 * library does not work out, so those refs go by name.
 */
function pick(ref: ModelRef, choices: Choice[], models: LibraryEntry[]): Choice | undefined {
  const entry = libraryFile(ref, models)
  const byHash = entry && choices.find((c) => entryOf(c, models) === entry)
  if (byHash) return byHash
  const exact = choices.find((c) => namesOf(c).includes(ref.name))
  if (exact || ref.family === undefined) return exact
  const name = loose(ref.name)
  return choices.find((c) => familyOf(c, models) === ref.family && namesOf(c).some((n) => loose(n) === name))
}

/**
 * Each ref as the id of a choice the backends offer here: the model among every ready backend's models, the LoRAs and
 * VAE among what the backend of that model offers. Without a model ref that resolves, that model is `current`, the one
 * the recipe has, so its LoRAs are not looked for on another backend.
 */
export function resolveRefs(refs: ModelRef[], info: Offering, models: LibraryEntry[], current = ''): Resolved {
  const unresolved: ModelRef[] = []
  const found = (ref: ModelRef, choices: Choice[]) => {
    const choice = pick(ref, choices, models)
    if (!choice) unresolved.push(ref)
    return choice?.id
  }
  const modelRef = refs.find((r) => r.kind === 'model')
  const model = modelRef && found(modelRef, info.models)
  const offers = offersFor(info, model ?? current)
  const loras = refs.flatMap((r) => {
    const id = r.kind === 'lora' ? found(r, offers.loras) : undefined
    return id === undefined ? [] : [{ id, strength: r.strength ?? 1 }]
  })
  const vaeRef = refs.find((r) => r.kind === 'vae')
  const vae = vaeRef && found(vaeRef, offers.vaes)
  return { ...(model ? { model } : {}), loras, ...(vae ? { vae } : {}), unresolved }
}

/**
 * The recipe with each of its refs that a choice here answers to put in place, and only the others left in `refs`.
 * A model no choice answers to keeps its name, so the recipe shows it as unavailable. A LoRA the recipe already has
 * keeps its strength: it was picked since, as while the file downloaded. The field values set for the model the ref
 * stood for go with it to the choice, or they would count as another model's (`currentValues`).
 */
export function applyRefs(recipe: Recipe, info: Offering, models: LibraryEntry[]): Recipe {
  const r = resolveRefs(recipe.refs, info, models, recipe.model)
  const model = r.model ?? recipe.model
  const loras = [...recipe.loras, ...r.loras.filter((l) => !recipe.loras.some((had) => had.id === l.id))]
  const modelFields = renamedOrigins(recipe.modelFields, (id) => (id === recipe.model ? model : id))
  return { ...recipe, model, loras, vae: r.vae ?? recipe.vae, refs: r.unresolved, ...(modelFields ? { modelFields } : {}) }
}
