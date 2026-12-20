import { z } from 'zod'
import type { RequestDescription } from '../backend'
import { byId, defineKind, uniqueIds } from './kind'

/**
 * Writers of a picture's recipe into its file, each for the file types it lists. The app uses the first one of a plugin
 * turned on that takes a file's type, when a run stores a picture and when an export keeps the recipe; with none, the
 * file stays as it is. The plugin's host code registers the writer under the same id (`context.exporters.register`).
 */
export const exporters = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'an exporter id is lower case letters, digits and dashes, starting with a letter'),
        /** Chinese, shown with the plugin. */
        name: z.string().min(1),
        /** The file types it writes into, such as `image/png`. */
        mime: z.array(z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/, 'a file type such as image/png')).min(1),
      }),
    )
    .refine(uniqueIds, 'each exporter needs an id of its own'),
  entries: byId,
})

/** What made a picture, as the app records it on a result. */
export interface ExportProvenance {
  /** The app's version. */
  app: string
  backend: { id: string; plugin: string; version: string }
  engine?: { name: string; version: string }
  /** The model and the LoRAs, VAE and control adapter it used, with each file's SHA-256 when the app knows it. */
  models: { kind: 'model' | 'lora' | 'vae' | 'control'; id: string; name: string; sha256?: string }[]
}

/**
 * The recipe a picture was made from, as the app stores it. The fields named here are those other tools read; a writer
 * that keeps the app's own copy writes the whole object, the fields not named included.
 */
export interface ExportRecipe {
  prompt: string
  negative: string
  model: string
  tier: string
  loras: { id: string; strength: number }[]
  sampler: string
  scheduler: string
  /** '' for the model's own. */
  vae: string
  steps: number
  cfg: number
  shift: number
  seed: number | null
  width: number
  height: number
  [field: string]: unknown
}

/** What goes into a picture's file. */
export interface ExportMeta {
  /** The picture's name. */
  name: string
  /** Null for an imported picture, which carries only its name. */
  recipe: ExportRecipe | null
  /** The seed it was made with, which the recipe leaves open when it draws a new one each run. */
  seed?: number
  /** The model's name as the app shows it: as a backend, the model library or the recipe names it. */
  modelName?: string
  /** The settings of the edit steps it went through, as in a recipe file. */
  edits: unknown[]
  provenance?: ExportProvenance
  /** What its backend ran for it in its own terms, with the seed it used, when the backend describes requests. */
  request?: RequestDescription
}

/**
 * What a plugin's host code implements for each exporter its manifest declares. Files are exchanged by path, so no
 * pixels cross between the processes.
 */
export interface Exporter {
  /** Writes the picture in `from`, a file of type `mime`, to the new file `to` with `meta` inside; `from` is only read. */
  embed(from: string, to: string, mime: string, meta: ExportMeta): Promise<void>
  /**
   * The recipe in `meta` as text other tools read, such as A1111's `parameters`; null when it has none. The app puts the
   * first exporter's text on the clipboard when 复制参数 copies a picture's settings; an exporter without this method
   * has none. `meta` carries no `request`: the copy does not wait for the backend to describe the request.
   */
  text?(meta: ExportMeta): Promise<string | null>
}
