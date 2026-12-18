/**
 * Recipes pictures carry from the tool that made them, read when a picture is imported so it can be made again. The
 * importers of the plugins turned on read the file (`imageFormats.ts`; the built-in ones are `plugins/formats-basic`);
 * here what they found becomes a recipe. Another tool's settings replace those fields of a recipe the backend would
 * start from: a sampler or scheduler the backend does not offer keeps the backend's, and the models the picture names
 * go into `refs`, for `applyRefs` to put the ones this machine has in place, unless the settings name a model a
 * backend here lists, such as a workflow the importer's own plugin keeps.
 */
import type { ImportedSettings, ModelRef } from '@picreation/plugin-api'
import { z } from 'zod'
import type { ImageFormats } from './imageFormats'
import { modelRefSchema, offersFor, recipeSchema, type Offering, type Recipe } from './shared/image'

export interface FoundRecipe {
  /** The importer that read it, by the name its plugin gives it. */
  importer: string
  recipe: Recipe
  /** The picture's name, when the file says it. */
  name?: string
}

// An importer runs in a plugin's process, so what it answers is checked before the kernel builds on it.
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
  model: z.object({ backend: z.string(), id: z.string() }).optional(),
  plugins: z.record(z.string(), z.json()).optional(),
}) satisfies z.ZodType<ImportedSettings>
const importedSchema = z.union([
  z.object({ name, settings: settingsSchema, refs: z.array(modelRefSchema) }),
  z.object({ name, recipe: z.unknown(), seed: z.number().optional() }),
])

const within = (v: number | undefined, min: number, max: number, whole = false) =>
  v === undefined ? undefined : Math.min(max, Math.max(min, whole ? Math.round(v) : v))

/**
 * Another tool's settings and the models it names as a whole recipe built on `base`, with what the backend `offers`.
 * The model keeps the name the tool gave it until `applyRefs` finds it here; LoRAs and a VAE only come in that way.
 */
export function recipeFromFields(
  f: ImportedSettings,
  refs: ModelRef[],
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
  /** Every backend's models, each with the backend it is listed for, and what each offers (`offersFor`). */
  info: Offering
  /** The id recipes name model `id` by now, for any id it may have gone by; undefined when no backend has it. */
  current(id: string): string | undefined
}

/**
 * The recipe the picture in `file`, of type `mime`, carries, as a whole recipe built on `base` with what the backends
 * here list; null when no importer finds one. PiCreation's own recipe that this version cannot read is passed over, so
 * the next importer can read the same picture's `parameters` instead.
 */
export async function embeddedRecipe(
  formats: Pick<ImageFormats, 'read'>,
  file: string,
  mime: string,
  base: Recipe,
  here: Listed,
): Promise<FoundRecipe | null> {
  const read = await formats.read(file, mime, (answer, plugin) => {
    const found = importedSchema.parse(answer)
    const named = found.name === undefined ? {} : { name: found.name }
    if ('settings' in found) {
      const { model, plugins } = found.settings
      const now = model && here.current(model.id)
      const listed = now !== undefined && here.info.models.some((m) => m.id === now && m.backend === model?.backend) ? now : undefined
      // A model a backend lists is the one it was made with, so what the refs name for it stands for nothing more.
      const refs = listed === undefined ? found.refs : found.refs.filter((r) => r.kind !== 'model')
      const on = listed === undefined ? base : { ...base, model: listed }
      const recipe = recipeFromFields(found.settings, refs, on, offersFor(here.info, on.model))
      return { recipe: plugins ? { ...recipe, plugins: { ...recipe.plugins, [plugin]: plugins } } : recipe, ...named }
    }
    const own = recipeSchema.safeParse(found.recipe)
    if (!own.success) return null
    // The seed the picture was made with, so making it again gives the same picture even if the recipe drew a new one.
    return { recipe: { ...own.data, seed: found.seed ?? own.data.seed }, ...named }
  })
  return read && { importer: read.by, ...read.value }
}
