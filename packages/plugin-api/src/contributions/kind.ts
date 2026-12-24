import { z } from 'zod'

/** One kind of contribution a manifest declares under `contributes`. */
export interface KindDef<V, D> {
  /** The value under `contributes.<kind>` in manifest.json. */
  schema: z.ZodType<V>
  /** Flattens the value into index entries; ids are unique per plugin and kind. */
  entries(value: V): { id: string; data: D }[]
}

/** Ties a kind's `entries` to the value its schema reads, so each kind file type-checks on its own. */
export function defineKind<V, D>(def: KindDef<V, D>): KindDef<V, D> {
  return def
}

/** Entries for a kind declared as a record, keyed by its keys. */
export function byKey<D>(value: Record<string, D>): { id: string; data: D }[] {
  return Object.entries(value).map(([id, data]) => ({ id, data }))
}

/** Whether a path a manifest names stays inside the plugin's folder: relative, and never climbing out with `..`. */
export const insidePlugin = (path: string) => !/^([\\/]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).includes('..')

/** An address a manifest gives for people to open: https only, as the desktop app opens no other in the browser. */
export const httpsUrl = z.url({ protocol: /^https$/ })

/** A picture inside the plugin folder that the app shows as an icon, such as a site's: an SVG or a PNG. */
export const pluginImage = z
  .string()
  .regex(/\.(svg|png)$/, 'an icon file is a .svg or .png file')
  .refine(insidePlugin, 'an icon file must be inside the plugin folder')

/** An icon a contribution names: one of `names`, the app's own, or a picture inside the plugin folder. */
export const iconOf = (names: readonly string[]) =>
  z
    .string()
    .refine(
      (icon) => names.includes(icon) || pluginImage.safeParse(icon).success,
      `an icon is one of ${names.join(', ')}, or a .svg or .png file inside the plugin folder`,
    )

/** Whether every entry of a kind declared as a list has an id of its own. */
export const uniqueIds = (list: { id: string }[]) => new Set(list.map((e) => e.id)).size === list.length

/** The id of an interactive contribution within its plugin; the app's own ids are camelCase, such as `fitAll`. */
export const localId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*$/, 'an id is letters, digits and dashes, starting with a letter')

/** Entries of a kind declared as a list of items with ids, keyed by them. */
export const byId = <D extends { id: string }>(list: D[]): { id: string; data: Omit<D, 'id'> }[] =>
  list.map(({ id, ...data }) => ({ id, data }))

/** Entries of a kind declared as a list whose items have no id of their own, keyed by their place in it. */
export const byPlace = <D>(list: D[]): { id: string; data: D }[] => list.map((data, i) => ({ id: String(i), data }))

/**
 * A kind declared as a list of JSON data files inside the plugin, one entry per file keyed by its path, so a rule or a
 * provider is updated or removed as data rather than code. Each file is read with the kind's own file schema.
 */
export function jsonFiles(what: string): KindDef<string[], { file: string }> {
  return defineKind({
    schema: z
      .array(
        z
          .string()
          .regex(/\.json$/, `a ${what} file is a .json file`)
          .refine(insidePlugin, `a ${what} file must be inside the plugin folder`),
      )
      .refine((files) => new Set(files).size === files.length, `each ${what} file is listed once`),
    entries: (files) => files.map((file) => ({ id: file, data: { file } })),
  })
}
