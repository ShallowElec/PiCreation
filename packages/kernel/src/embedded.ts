/**
 * Recipes pictures carry from the tool that made them, read when a picture is imported so it can be made again, and
 * those files brought in without a picture carry, such as a workflow. The importers of the plugins turned on read the
 * file (`imageFormats.ts`; the built-in ones are `plugins/formats-basic`);
 * here what they found becomes a recipe. Another tool's settings replace those fields of a recipe the backend would
 * start from: a sampler or scheduler the backend does not offer keeps the backend's, and the models the picture names
 * go into `refs`, for `applyRefs` to put the ones this machine has in place, unless the settings name a model a
 * backend lists, such as a workflow the importer's own plugin keeps, or the file is that model's alone.
 */
import type { ImportedSettings } from '@picreation/plugin-api'
import { z } from 'zod'
import type { ImageFormats, ReadOptions } from './imageFormats'
import type { FoundRecipe } from './shared/api'
import type { Account } from './shared/calls/worker'
import { migrateCreation } from './shared/creationMigration'
import { modelRefSchema, offersFor, recipeSchema, type Offering, type Recipe, type RecipeRef } from './shared/image'

// An importer runs in a plugin's process, so what it answers is checked before the kernel builds on it.
const ownRecipe = z.preprocess(migrateCreation, recipeSchema)
// An explicit null or a project-only recipe ends the search. Falling through to stale A1111 text would offer a different job.
function pixelsOnly(recipe: unknown): boolean {
  if (recipe === null) return true
  if (typeof recipe !== 'object' || !('creation' in recipe)) return false
  const { creation } = recipe
  return typeof creation === 'object' && creation !== null && 'studio' in creation
}
const name = z.string().optional()
const settingsSchema = z.object({
  prompt: z.string(),
  negative: z.string().optional(),
  steps: z.number().optional(),
  cfg: z.number().optional(),
  shift: z.number().optional(),
  seed: z.number().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  sampler: z.string().optional(),
  scheduler: z.string().optional(),
  model: z.object({ backend: z.string(), id: z.string(), name: z.string().optional() }).optional(),
  plugins: z.record(z.string(), z.json()).optional(),
  unread: z.array(z.string()).optional(),
}) satisfies z.ZodType<ImportedSettings>
const importedSchema = z.union([
  z.object({ name, settings: settingsSchema, refs: z.array(modelRefSchema) }),
  z.object({ name, recipe: z.unknown(), seed: z.number().optional() }),
])

/**
 * The model an importer's answer names in its settings, as its plugin lists it; undefined for an answer that names none.
 * Throws for an answer that is not well formed.
 */
export function importedModel(answer: unknown): string | undefined {
  const found = importedSchema.parse(answer)
  return 'settings' in found ? found.settings.model?.id : undefined
}

const within = (v: number | undefined, min: number, max: number, whole = false) =>
  v === undefined ? undefined : Math.min(max, Math.max(min, whole ? Math.round(v) : v))

/**
 * Another tool's settings and the models it names as a whole recipe built on `base`, with what the backend `offers`.
 * The model keeps the name the tool gave it until `applyRefs` finds it here; LoRAs and a VAE only come in that way.
 */
export function recipeFromFields(
  f: ImportedSettings,
  refs: RecipeRef[],
  base: Recipe,
  offers: { samplers: string[]; schedulers: string[] },
): Recipe {
  const seed = f.seed !== undefined && Number.isInteger(f.seed) && f.seed >= 0 && f.seed <= 2 ** 32 - 1 ? f.seed : base.seed
  return recipeSchema.parse({
    ...base,
    prompt: f.prompt,
    negative: f.negative ?? '',
    model: refs.find((r) => r.kind === 'model')?.name.trim() || base.model,
    loras: [],
    vae: '',
    steps: within(f.steps, 1, 200, true) ?? base.steps,
    cfg: within(f.cfg, 0, 30) ?? base.cfg,
    shift: within(f.shift, 0, 20) ?? base.shift,
    seed,
    width: within(f.width, 64, 4096, true) ?? base.width,
    height: within(f.height, 64, 4096, true) ?? base.height,
    sampler: f.sampler && offers.samplers.includes(f.sampler) ? f.sampler : base.sampler,
    scheduler: f.scheduler && offers.schedulers.includes(f.scheduler) ? f.scheduler : base.scheduler,
    refs,
  })
}

/** The models the backends here list, which an imported recipe is fitted to. */
export interface Listed {
  /**
   * Every backend's models, each with the backend it is listed for, and what each offers (`offersFor`), as they are
   * once the importer answered, which may have had a backend list the model it read.
   */
  readonly info: Offering
  /** The id recipes name model `id` by now, for any id it may have gone by; undefined when no backend has it. */
  current(id: string): string | undefined
}

/**
 * The recipe an importer's answer gives, read by plugin `plugin` from the file the project keeps as `asset`, built on
 * `base` with what the backends `here` list; null for PiCreation's own recipe that this version cannot read, so the next
 * importer can read the same picture's `parameters` instead. A model the settings name stays the recipe's where its
 * backend lists it once the importer answered. A picture whose model no backend lists goes by its `refs`, as another
 * tool's picture does, so its description lands on a model this machine has; a file `alone`, with no picture, named so
 * without its type, keeps the model all the same, as it is nothing but that model: what it lacks shows, under the name
 * the importer gives it, else the file's. A recipe that keeps the model names the file as its `source`, which that model
 * can be read from again. What the file sets that the recipe does not take is `unread`.
 */
function fromAnswer(base: Recipe, here: Listed, asset: string, alone?: string) {
  return (answer: unknown, plugin: string): Omit<FoundRecipe, 'importer'> | 'project-only' | null => {
    const found = importedSchema.parse(answer)
    const named = found.name === undefined ? {} : { name: found.name }
    if ('settings' in found) {
      const { model, plugins, sampler, scheduler } = found.settings
      const now = model && here.current(model.id)
      const listed = now !== undefined && here.info.models.some((m) => m.id === now && m.backend === model?.backend) ? now : undefined
      const keeps = model !== undefined && (listed !== undefined || alone !== undefined)
      const title = model?.name ?? found.name ?? alone
      const kept: RecipeRef | undefined = keeps
        ? { kind: 'model', name: model.id, backend: model.backend, ...(title ? { title } : {}) }
        : undefined
      // A model kept is the one it was made with, and brings its own checkpoint and LoRAs, so what the refs name stands
      // for nothing more: the card would offer to take them out as if they were its own.
      const refs = !kept ? found.refs : listed === undefined ? [kept] : []
      const on = listed === undefined ? base : { ...base, model: listed }
      const made = recipeFromFields(found.settings, refs, on, offersFor(here.info, on.model))
      const recipe = keeps ? { ...made, source: { model: model.id, plugin, asset } } : made
      const unread = [
        ...(found.settings.unread ?? []),
        ...(sampler && made.sampler !== sampler ? [`采样器 ${sampler}`] : []),
        ...(scheduler && made.scheduler !== scheduler ? [`调度器 ${scheduler}`] : []),
      ]
      return {
        recipe: plugins ? { ...recipe, plugins: { ...recipe.plugins, [plugin]: plugins } } : recipe,
        ...named,
        ...(unread.length ? { unread } : {}),
      }
    }
    if (pixelsOnly(found.recipe)) return 'project-only'
    const own = ownRecipe.safeParse(found.recipe)
    if (!own.success) return null
    // The file the recipe's model came from is in the project it was exported from, not in the file read here.
    const { source: _source, ...recipe } = own.data
    // The seed the picture was made with, so making it again gives the same picture even if the recipe drew a new one.
    return { recipe: { ...recipe, seed: found.seed ?? own.data.seed }, ...named }
  }
}

/**
 * The recipe the picture in `file`, of type `mime`, the project keeps as `asset`, carries (`fromAnswer`); null when no
 * importer finds one. An inspection uses `keepsNothing`; an import can also name the person for the worker (`ReadOptions`).
 */
export async function embeddedRecipe(
  formats: Pick<ImageFormats, 'read'>,
  file: string,
  mime: string,
  asset: string,
  base: Recipe,
  here: Listed,
  options: Pick<ReadOptions, 'account' | 'keepsNothing'> = {},
): Promise<FoundRecipe | null> {
  const read = await formats.read(file, mime, fromAnswer(base, here, asset), options)
  return read && read.value !== 'project-only' ? { importer: read.by, ...read.value } : null
}

/**
 * The prompt of the recipe the picture in `file`, of type `mime`, carries, empty for one without, and the name of the
 * importer that read it; null when none finds one. For a picture nobody has asked to make anew, so only importers that
 * keep nothing of what they read are asked.
 */
export async function embeddedPrompt(
  formats: Pick<ImageFormats, 'read'>,
  file: string,
  mime: string,
): Promise<{ prompt: string; from: string } | null> {
  const promptOf = (answer: unknown) => {
    const found = importedSchema.parse(answer)
    if ('settings' in found) return { prompt: found.settings.prompt }
    if (pixelsOnly(found.recipe)) return { prompt: '' }
    const own = ownRecipe.safeParse(found.recipe)
    return own.success ? { prompt: own.data.prompt } : null
  }
  const read = await formats.read(file, mime, promptOf, { keepsNothing: true })
  return read && { ...read.value, from: read.by }
}

/**
 * The recipe `text`, a file of type `mime` brought in without a picture and named `name`, carries, such as a workflow
 * (`fromAnswer`, `alone`), as the project would keep it as `asset`, for `account` (`embeddedRecipe`); null when no
 * importer finds one.
 */
export async function textRecipe(
  formats: Pick<ImageFormats, 'readText'>,
  text: string,
  name: string,
  mime: string,
  asset: string,
  base: Recipe,
  here: Listed,
  account?: Account,
): Promise<FoundRecipe | null> {
  const stem = name.replace(/^[\s\S]*[\\/]/, '').replace(/\.[^.]+$/, '')
  const read = await formats.readText(text, name, mime, fromAnswer(base, here, asset, stem), account ? { account } : {})
  return read && read.value !== 'project-only' ? { importer: read.by, ...read.value } : null
}
