import { z } from 'zod'
import { contributesSchema } from './contributions'
import { httpsUrl, insidePlugin } from './contributions/kind'
import { explainIssues } from './issues'

/**
 * The plugin-api version this package implements. A plugin declares a caret range of it in `engines`. Under 0.x a
 * caret range pins the minor (`satisfiesCaret`), so an additive change bumps the patch and a breaking one the minor.
 *
 * 0.7.0 is a minor because it refuses what 0.6.0 took: a model tier id mapped to no quality level, a tool folder at
 * the root, and a recipe field of a type other than text, number, boolean and choice. 0.7.1 adds a model's own
 * fields and former ids, an imported recipe's model and plugin values, the request an export carries, and an engine's
 * page and editor. 0.7.2 adds a credential field's steps, a credential listener that the app waits for, the settings
 * a model takes and keeps fixed and whether its engine opens it, an imported model's name and what an import left
 * unread, an exporter's recipe as text other tools read, what a model a library offers can do and whether its download
 * is paused, a model that runs on the processor alone, a program that gives way to others, the task `erase` with a
 * redraw's mode for it, the task `depth`, the failure of a run too little GPU memory was free for, models of several
 * files offered as one download, a model file's header, the grid of a model's sizes, why a model cannot run on the
 * machine, an engine that wants its pictures upright and opaque, the task `camera-angle`, which way a program failed to
 * start, the most memory a card may have whose driver does not say, what a result did not follow of its request
 * (`Made.note`), and for what a request to a platform costs: the platform's page of jobs, a note before the request
 * leaves and once it is over, how its job stands, and a run that is no longer watched though not cancelled. 0.7.3 adds
 * whether an importer keeps what it reads, a failure's code for a job whose result came too late, an edit step's icon,
 * group, order, button word and whether it is retired, how a model that takes no mask is shown a selection, a redraw of
 * a picture made wider, that a number is the strength of a redraw through a mask, the words a step needs where its
 * model takes none, and the most reference pictures a model takes. 0.7.4 adds local execution and measurements
 * of a backend's model variants. 0.7.5 lets a plugin keep all stderr out of logs and failure messages. 0.7.6 lets
 * individual models override the backend's handling of transparent inputs and each engine show its own connection fields.
 * 0.7.7 adds declarative creative tools, planned input checks and managed native engine installations.
 * 0.7.8 adds local studio operations with ordered media inputs and grouped outputs for layers and tracking.
 * 0.7.9 adds text, semantic selections, multi-source audio and video edits, and camera and recognition results.
 * 0.7.10 adds model licence confirmation and environment setup, geometric drawings, point tracks, speech timing,
 * colour tables, panel annotations and the studio operations that produce or consume them.
 * 0.7.11 adds image reconstruction and scene rendering with reusable binary glTF assets.
 * 0.7.12 lets models suggest initial step counts and guidance scales for new pictures.
 * 0.7.13 adds a pixel limit for masked redraws and the provider template's binary mask.
 * 0.7.14 adds PBR reconstruction, source material channels and automatic scene placement.
 * 0.7.15 lets a model family suggest initial step counts and guidance scales, and tells plugins the families' names.
 * 0.7.16 adds input picture counts to edit plans and quotes, and prices for input pictures and output pixel ranges.
 * 0.7.17 lets models and families suggest a whole start (sampler, scheduler, words to avoid, size) and name the languages
 * a model reads, lets downloads and starter plans name the model family, and lets an edit step soften the edge of its mask.
 * 0.7.18 lets an edit step ask for a colour.
 * 0.7.19 adds model sheets with sourced guidance and starting settings, and lets a model offer name its repository.
 * 0.7.20 lets a plugin identify and withdraw its own requests for a file shared by several download groups.
 */
export const API_VERSION = '0.7.20'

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
    return { ok: false, reason: `需要插件接口 ${range}，当前应用是 ${API_VERSION}` }
  }
  return { ok: true, manifest: parsed.data }
}
