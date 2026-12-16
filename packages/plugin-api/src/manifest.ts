import { z } from 'zod'
import { contributesSchema } from './contributions'
import { httpsUrl, insidePlugin } from './contributions/kind'
import { explainIssues } from './issues'

/**
 * The plugin-api version this package implements. A plugin declares a caret range of it in `engines`. Under 0.x a
 * caret range pins the minor (`satisfiesCaret`), so an additive change bumps the patch and a breaking one the minor.
 *
 * Since 0.6.0, 0.6.1 adds the manifest's `description`, `author`, `homepage` and `repository`; the contribution
 * `starterPlans`, a backend's `components`, `choice` credentials and a credential's `getKeyUrl`, a site's and a settings
 * section's `icon`, a Python environment's `bytes`, a model family's `metadata`, `embeddingTensors`, `usualParts` and
 * several signatures, a tool's `installs` and `folderKinds`, and a login provider on any pi provider with `billing` and
 * `defaultModel` left out; `Choice.fileName`, `sha256` and `identity`, `ModelChoice.levels`, prices per `hour`,
 * `BackendCatalog.noModels`, `GenerateRequest.plugins`, `Made.gpuSeconds` and `Backend.checkKey`; `LibraryItem.tip` and
 * `licence`, `LibraryState.unsupported`, a download's `group`, `context.spend`, the log level `debug`; and the exports
 * `stepTitles`, `settingValueSchema`, `SECTION_ICONS`, `isSectionIcon` and the module `quality`. It also refuses what
 * 0.6.0 took: a model tier id that is no quality level (`unmappedTier`), a tool folder at the root rather than at `~`
 * or a variable, and a recipe field of a type other than text, number, boolean and choice; and it no longer exports
 * the helpers of `capabilities`, which a manifest may still declare and nothing reads.
 */
export const API_VERSION = '0.6.1'

const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const caretRange = /^\^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
/** One SPDX licence id, such as `Apache-2.0`, `GPL-2.0+` or `LicenseRef-Own`, optionally behind a `DocumentRef-…:`. */
const spdxId = '(DocumentRef-[A-Za-z0-9.-]+:)?[A-Za-z0-9][A-Za-z0-9.-]*\\+?'
/** An SPDX licence expression: ids joined by AND, OR and WITH, in brackets as needed. Brackets are not counted. */
const spdx = new RegExp(`^\\(*${spdxId}\\)*( (AND|OR|WITH) \\(*${spdxId}\\)*)*$`)

export const manifestSchema = z.strictObject({
  schemaVersion: z.literal(2, 'this app reads manifest schemaVersion 2, which declares everything under contributes'),
  id: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/, 'id must be publisher.name in lower case, e.g. picreation.nodes'),
  version: z.string().regex(version, 'version must be major.minor.patch'),
  name: z.string().min(1),
  /** What the plugin does, in one or two sentences for people, which the plugin's page and its rows show. */
  description: z.string().min(1).optional(),
  /** Who made it. */
  author: z.string().min(1).optional(),
  /** Its own page, and where its source is: links on the plugin's page. */
  homepage: httpsUrl.optional(),
  repository: httpsUrl.optional(),
  /**
   * The SPDX licence expression the plugin is under. The app runs a plugin without one; the plugins in this
   * repository need one (plugins/README.md).
   */
  license: z.string().regex(spdx, 'license must be an SPDX licence expression such as Apache-2.0 or MIT').optional(),
  engines: z.strictObject({
    '@picreation/plugin-api': z.string().regex(caretRange, 'the plugin-api range must be a caret range such as ^0.1.0'),
  }),
  host: z.string().min(1).refine(insidePlugin, 'host must be a path inside the plugin folder').optional(),
  /** Its page module, an ES module the app's page imports. The page may load the files of its folder. */
  ui: z.string().min(1).refine(insidePlugin, 'ui must be a path inside the plugin folder').optional(),
  contributes: contributesSchema.optional(),
  /** Where the plugin came from: `generatedBy: 'agent'` for one an agent wrote from the platform's docs at `docs`. */
  meta: z.strictObject({ generatedBy: z.literal('agent'), docs: z.url({ protocol: /^https$/ }) }).optional(),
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

/**
 * `json` without `capabilities`, which manifests declared while plugins ran under a permission model. Plugins now run
 * with the app's rights, so it is read by nothing, and dropped rather than refused so that those manifests still load.
 */
function withoutCapabilities(json: unknown): unknown {
  if (typeof json !== 'object' || json === null || !('capabilities' in json)) return json
  const { capabilities: _, ...rest } = json
  return rest
}

/** Validates a parsed manifest.json and checks that this plugin-api version satisfies it. */
export function readManifest(json: unknown): ManifestResult {
  const parsed = manifestSchema.safeParse(withoutCapabilities(json))
  if (!parsed.success) return { ok: false, reason: explainIssues(parsed.error) }
  const range = parsed.data.engines['@picreation/plugin-api']
  if (!satisfiesCaret(range, API_VERSION)) {
    return { ok: false, reason: `needs plugin-api ${range}, this app has ${API_VERSION}` }
  }
  return { ok: true, manifest: parsed.data }
}
