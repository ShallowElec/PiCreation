import { z } from 'zod'

/** The plugin-api version this package implements. A plugin declares a caret range of it in `engines`. */
export const API_VERSION = '0.3.0'

const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const caretRange = /^\^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const insidePlugin = (path: string) => !/^([\\/]|[A-Za-z]:)/.test(path) && !path.split(/[\\/]/).includes('..')

export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/, 'id must be publisher.name in lower case, e.g. picreation.nodes'),
  version: z.string().regex(version, 'version must be major.minor.patch'),
  name: z.string().min(1),
  engines: z.strictObject({
    '@picreation/plugin-api': z.string().regex(caretRange, 'the plugin-api range must be a caret range such as ^0.1.0'),
  }),
  host: z.string().min(1).refine(insidePlugin, 'host must be a path inside the plugin folder').optional(),
  /** Backends the host code registers, with the name the user picks them by. */
  backends: z.array(z.strictObject({ id: z.string().regex(/^[a-z0-9-]+$/), name: z.string().min(1) })).optional(),
  /**
   * Settings the user can change, shown by the app: `file` is one file, `folders` a list of folders, `choice` one of
   * its `options` (the first is the default). The host code reads them through its context.
   */
  settings: z
    .record(
      z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.enum(['file', 'folders']), title: z.string().min(1), description: z.string().optional() }),
        z.strictObject({
          type: z.literal('choice'),
          title: z.string().min(1),
          description: z.string().optional(),
          options: z.array(z.strictObject({ value: z.string().min(1), title: z.string().min(1) })).min(1),
        }),
      ]),
    )
    .optional(),
  /**
   * What the plugin needs to reach a provider: `secret` is an API key or token, which the app keeps encrypted and never
   * shows again; `text` is something like a region or a base URL. The app asks for them in its settings and hands them
   * to the backend with every call; one not marked `optional` must be filled in before a run.
   */
  credentials: z
    .record(
      z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/),
      z.strictObject({
        type: z.enum(['secret', 'text']),
        title: z.string().min(1),
        description: z.string().optional(),
        optional: z.boolean().optional(),
      }),
    )
    .optional(),
})

export type Manifest = z.infer<typeof manifestSchema>

/** Whether `version` falls in a caret range, as npm reads one: `^1.2.3` is >=1.2.3 <2.0.0, `^0.2.3` is >=0.2.3 <0.3.0, `^0.0.3` is 0.0.3. */
export function satisfiesCaret(range: string, candidate: string): boolean {
  const low = caretRange.exec(range)?.slice(1).map(Number)
  const v = version.exec(candidate)?.slice(1).map(Number)
  if (!low || !v) return false
  const fixed = low[0] !== 0 ? 1 : low[1] !== 0 ? 2 : 3
  for (let i = 0; i < fixed; i++) if (v[i] !== low[i]) return false
  for (let i = fixed; i < 3; i++) if (v[i] !== low[i]) return (v[i] ?? 0) > (low[i] ?? 0)
  return true
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; reason: string }

/** Validates a parsed manifest.json and checks that this plugin-api version satisfies it. */
export function readManifest(json: unknown): ManifestResult {
  const parsed = manifestSchema.safeParse(json)
  if (!parsed.success) return { ok: false, reason: z.prettifyError(parsed.error) }
  const range = parsed.data.engines['@picreation/plugin-api']
  if (!satisfiesCaret(range, API_VERSION)) {
    return { ok: false, reason: `needs plugin-api ${range}, this app has ${API_VERSION}` }
  }
  return { ok: true, manifest: parsed.data }
}
