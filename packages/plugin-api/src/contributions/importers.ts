import { z } from 'zod'
import type { JobState } from '../backend'
import { byId, defineKind, uniqueIds } from './kind'

/**
 * Readers of the recipe a picture's file carries, each for the file types it lists. When a picture is imported the
 * app asks those of the plugins turned on that take its type, lowest `order` first, and uses the first answer it can
 * make a recipe of; with none, the picture comes in without a recipe. The plugin's host code registers the reader under
 * the same id (`context.importers.register`).
 */
export const importers = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'an importer id is lower case letters, digits and dashes, starting with a letter'),
        /** Chinese, shown with the plugin, and as where the recipe came from when a picture it read comes in. */
        name: z.string().min(1),
        /** The file types it reads, such as `image/png`. */
        mime: z.array(z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/, 'a file type such as image/png')).min(1),
        /** Lower is asked first; importers without one are asked after those with one. */
        order: z.number().optional(),
        /**
         * Whether reading a file keeps or lists something of it, such as its workflow as a model. The app reads files in
         * the background only through importers that say `false`; one that does not say counts as keeping.
         */
        keeps: z.boolean().optional(),
      }),
    )
    .refine(uniqueIds, 'each importer needs an id of its own'),
  entries: byId,
})

/**
 * A model, LoRA or VAE a picture's recipe names, with whatever the file says to tell which file it is. Hashes are lower
 * case hex: `sha256` the whole file's, `autov2` its first 10 digits, `autov3` the 12 that A1111 gives a safetensors
 * LoRA (the SHA-256 of the file without its header), `blake3` the whole file's, as InvokeAI gives it.
 */
export interface ModelRef {
  kind: 'model' | 'lora' | 'vae'
  /** As the tool names it, without folder or extension. */
  name: string
  sha256?: string
  autov2?: string
  autov3?: string
  blake3?: string
  /** The base-model family it is or is made for, as the app names them (sd1, sdxl, flux…). */
  family?: string
  /** A LoRA's weight. */
  strength?: number
}

/** What another tool says a picture was made with, which the app lays over a recipe of its own. */
export interface ImportedSettings {
  prompt: string
  negative?: string
  steps?: number
  cfg?: number
  shift?: number
  seed?: number
  width?: number
  height?: number
  /** As the ids backends list them, the ComfyUI way: `dpmpp_2m`, and `karras` for its schedule. */
  sampler?: string
  scheduler?: string
  /**
   * The model it was made with as a backend lists it, such as a workflow the importer's own plugin keeps: the recipe's
   * model when that backend lists it now. Else, for a picture, the model goes by `refs` as another tool's does; a file
   * without one, such as the workflow itself, keeps it, shown as lacking until that backend lists it, by `name`
   * meanwhile, as its id means nothing to a person. A recipe that keeps the model takes none of `refs`, as the model
   * brings its own, such as a workflow's checkpoint and LoRAs. Reading the same file again names the same model: the app
   * has the importer read a project's file again where that backend does not list the model, as on another computer.
   */
  model?: { backend: string; id: string; name?: string }
  /** Values of the importer's plugin's own fields, which become the recipe's `plugins[<that plugin's id>]`. */
  plugins?: Record<string, JobState>
  /**
   * What the file sets that no setting here takes, each as the tool names it, such as A1111's `Clip skip`: the app says
   * they were not read.
   */
  unread?: string[]
}

/**
 * What an importer found: PiCreation's own recipe as the app wrote it, whole, with the seed it was made with; or
 * another tool's settings and the models it names. The app tells where it came from by the importer's `name`.
 */
export type ImportedRecipe = { name?: string } & ({ recipe: unknown; seed?: number } | { settings: ImportedSettings; refs: ModelRef[] })

/** What a plugin's host code implements for each importer its manifest declares. Files are exchanged by path. */
export interface Importer {
  /** The recipe the picture in `file`, of type `mime`, carries in a form this importer reads; null when none. */
  read(file: string, mime: string): Promise<ImportedRecipe | null>
}
