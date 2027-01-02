/** The model library and the download queue as pages see them. */
import type { Capability, Choice, CreativeTools, DownloadState, ModelEntry, ModelFormat, ModelKind, Price } from '@picreation/plugin-api'
import { z } from 'zod'
import type { BackendInfo, BackendModel } from './api'
import type { Provenance, Recipe, RecipeRef } from './image'

/**
 * Whether what model `m` does on backend `b` costs nothing: not on a platform, which gets the picture too, nor on a
 * machine paid for by the time, nor on a server whose owner has set a price for its GPU.
 */
export const costsNothing = (b: { cloud?: boolean; billed?: boolean }, m: Pick<BackendModel, 'prices'>): boolean =>
  !b.cloud && !b.billed && !m.prices?.some((p) => p.amount > 0)

/** The extensions the library lists, by format; `.sft` is a short safetensors name some tools use. */
export const MODEL_FORMATS: Record<string, Exclude<ModelFormat, 'folder'>> = {
  '.safetensors': 'safetensors',
  '.sft': 'safetensors',
  '.gguf': 'gguf',
  '.ckpt': 'ckpt',
  '.pt': 'ckpt',
  '.pth': 'ckpt',
}

/** Where a remote machine's copy of a model stands, as its worker's library last said. */
export interface MachineCopy {
  /** Its worker lists it; false once a worker that listed it no longer does. */
  present: boolean
  /** When its worker last said so, in ms since the epoch. */
  checkedAt: number
  /** Settings on this copy's file card, kept separate from the project's card for per-setting fallback. */
  settings?: ModelEntry['card']['settings']
}

/**
 * A model of the library wherever its copies are: on this machine at `path` and its `copies`, on remote machines by id in
 * `machines`, or both. One held only by machines has no `path`. Plugins see only this machine's (`ModelEntry`).
 */
export interface LibraryEntry extends Omit<ModelEntry, 'path'> {
  path?: string
  machines?: Record<string, MachineCopy>
}

/** The places on this machine that hold an entry's bytes: none for one held only by remote machines. */
export const pathsOf = (m: LibraryEntry): string[] => (m.path === undefined ? m.copies : [m.path, ...m.copies])

/**
 * The address model `m` can be downloaded from again: the one it came from, for a file known by its hash, which a remote
 * machine downloads it from itself; one without is sent there from this machine. A model folder has none of its own,
 * only its files had.
 */
export const sourceOf = (m: LibraryEntry): string | undefined =>
  m.format !== 'folder' && m.sha256 !== undefined ? m.source.url : undefined

/** The address the app downloads file `m` of its own folder from again: the one it came from, unless none is known. */
export const againFrom = (m: LibraryEntry): string | undefined => (m.downloaded && m.format !== 'folder' ? m.source.url : undefined)

/** The library's entry for a file or folder, which may be listed under another of its copies. */
export const entryFor = <E extends LibraryEntry>(models: E[], file: string): E | undefined =>
  models.find((m) => m.path === file || m.copies.includes(file))

/** The 模型库's id of model `model` of platform `backend`, which has no file to be known by. */
const cloudModelId = (backend: string, model: string) => `cloud:${backend}:${model}`

/** The 模型库's id of a platform's model that has an identity, the same whichever platform offers it. */
const identityId = (identity: string) => `cloud:${identity}`

/** The 模型库's id of a platform's choice: one of its identity, else one of its own. */
const platformRef = (backend: string, choice: Choice) =>
  choice.identity === undefined ? cloudModelId(backend, choice.id) : identityId(choice.identity)

/** A path's last part, with either separator, as a server on another system may write it. */
const baseName = (path: string) => path.replace(/^.*[\\/]/, '')

/**
 * The library's entry a backend's choice is: the one of its SHA-256, wherever its copies are; else the one of the file
 * it names by path; else, for a backend that knows its file only by name, the one entry with a file of that name.
 * A name alone cannot override a full digest or distinguish two files of the same name.
 */
export function entryOf<E extends LibraryEntry>(choice: Choice, models: E[]): E | undefined {
  const hashed = choice.sha256 === undefined ? undefined : models.find((m) => m.sha256 === choice.sha256)
  if (hashed) return hashed
  if (choice.file !== undefined) return entryFor(models, choice.file)
  const name = choice.fileName
  if (name === undefined || (choice.sha256 !== undefined && /^[0-9a-f]{64}$/i.test(choice.sha256))) return undefined
  const named = models.filter((m) => pathsOf(m).some((p) => baseName(p) === name))
  return named.length === 1 ? named[0] : undefined
}

/**
 * What a recipe names a backend's choice by, the same whichever backend runs it: the library's entry of its file, a
 * platform's model by its 模型库 id, which platforms offering one model share through its identity, else the backend's
 * own id, for a choice that is no file the library holds, such as a workflow.
 */
export const modelRef = (backend: string, cloud: boolean, choice: Choice, models: LibraryEntry[]): string =>
  entryOf(choice, models)?.id ?? (cloud ? platformRef(backend, choice) : choice.id)

/**
 * The other ids a recipe made before may name a choice by: the backend's own, those it says the choice went by before
 * (`formerIds`), the library's ids of its file before it was hashed, which the entry's `sha256:` id replaces, and a
 * platform's own 模型库 id of a model before it was given an identity.
 */
export function formerRefs(backend: string, cloud: boolean, choice: Choice, models: LibraryEntry[]): string[] {
  const entry = entryOf(choice, models)
  const paths = [...(choice.file === undefined ? [] : [choice.file]), ...(entry ? pathsOf(entry) : [])]
  return [choice.id, ...(choice.formerIds ?? []), ...paths.map((p) => `path:${p}`), ...(cloud ? [cloudModelId(backend, choice.id)] : [])]
}

/** The kinds of a backend's choices that recipes name by `modelRef`, as a result's provenance lists them. */
export type ChoiceKind = 'model' | 'lora' | 'vae' | 'control'

/** The id recipes name a model, LoRA, VAE or ControlNet by now, for an id one may have named it by before; undefined when none is known. */
export type CurrentIds = (kind: ChoiceKind, id: string) => string | undefined

/**
 * `r` with its model, LoRAs, VAE and ControlNet named by the ids `current` gives them; `r` itself when every id in it
 * is current. A VAE or ControlNet of '' is the model's own, or the backend's first, and stays ''.
 */
export function renamedRecipe(r: Recipe, current: CurrentIds): Recipe {
  const now = (kind: ChoiceKind, id: string) => (id && current(kind, id)) || id
  const model = now('model', r.model)
  const loras = r.loras.map((l) => ({ ...l, id: now('lora', l.id) }))
  const vae = now('vae', r.vae)
  const adapter = now('control', r.control.adapter)
  const modelFields = renamedOrigins(r.modelFields, (id) => now('model', id))
  const same = loras.every((l, i) => l.id === r.loras[i]?.id) && modelFields === r.modelFields
  if (same && model === r.model && vae === r.vae && adapter === r.control.adapter) return r
  const control = adapter === r.control.adapter ? r.control : { ...r.control, adapter }
  return { ...r, model, loras, vae, control, ...(modelFields ? { modelFields } : {}) }
}

/**
 * `origins`, the models a recipe's field values were set for (`Recipe.modelFields`), each named by `rename`; `origins`
 * itself when that names none anew, so a recipe's values stay its model's as the model's id changes.
 */
export function renamedOrigins(origins: Recipe['modelFields'], rename: (id: string) => string): Recipe['modelFields'] {
  if (!origins) return origins
  let changed = false
  const renamed = Object.fromEntries(
    Object.entries(origins).map(([plugin, set]) => [
      plugin,
      Object.fromEntries(
        Object.entries(set).map(([id, origin]) => {
          const model = rename(origin.model)
          changed ||= model !== origin.model
          return [id, model === origin.model ? origin : { ...origin, model }]
        }),
      ),
    ]),
  )
  return changed ? renamed : origins
}

/** A path on a machine: POSIX, in the home folder, on a Windows drive, or on a share. */
const ABSOLUTE = /^(?:\/(?!\/)|~[\\/]|[A-Za-z]:[\\/]|\\\\)/
/** An id that names a path after a prefix of its own, such as ComfyUI's `workflow:/home/…/flux.json`. */
const PREFIXED = /^([A-Za-z][\w+.-]*:)(.*)$/s

/** The path `value` holds, alone or after an id's prefix of its own, with that prefix; undefined when it holds none. */
export function pathIn(value: string): { prefix: string; path: string } | undefined {
  if (ABSOLUTE.test(value)) return { prefix: '', path: value }
  const [, prefix = '', rest = ''] = PREFIXED.exec(value) ?? []
  return ABSOLUTE.test(rest) ? { prefix, path: rest } : undefined
}

/**
 * The file `path` ends in, and its name without a model file's or a workflow's extension: a folder's name, such as
 * `FLUX.1-dev`, may hold a dot of its own.
 */
function fileNamed(path: string): { file: string; name: string } {
  const file = path.split(/[\\/]/).findLast((part) => part !== '') ?? ''
  const dot = file.lastIndexOf('.')
  const extension = dot > 0 ? file.slice(dot).toLowerCase() : ''
  return { file, name: Object.hasOwn(MODEL_FORMATS, extension) || extension === '.json' ? file.slice(0, dot) : file }
}

/** What a picture knows of its models' files: the refs of its recipes and what its results were made with. */
export interface FileFacts {
  recipe: Pick<Recipe, 'refs'> | null
  results: readonly { made?: { recipe: Pick<Recipe, 'refs'>; provenance?: Pick<Provenance, 'models'> } }[]
}

/**
 * What picture `p` can name a model, LoRA, VAE or ControlNet of id `id` by without the path the id holds: the library's
 * id of its file when the picture knows the file's hash, from a ref of the file's name or from a result whose provenance
 * lists that id; else the file's name without a model file's or a workflow's extension, as an import names a model it
 * cannot find. An id that holds no path is `id` itself.
 */
export function pathFree(kind: ChoiceKind, id: string, p: FileFacts): string {
  const held = pathIn(id)
  if (!held) return id
  const { file, name } = fileNamed(held.path)
  const recipes = [p.recipe, ...p.results.map((r) => r.made?.recipe)].filter((r) => r !== null && r !== undefined)
  const sha256 =
    recipes.flatMap((r) => r.refs).find((r) => r.kind === kind && (r.name === name || r.name === file) && r.sha256)?.sha256 ??
    p.results.flatMap((r) => r.made?.provenance?.models ?? []).find((m) => m.kind === kind && m.id === id && m.sha256)?.sha256
  return sha256 ? `sha256:${sha256}` : name
}

/**
 * `r` of picture `p` with each model, LoRA, VAE and ControlNet whose id holds a path named without it (`pathFree`),
 * except those `kept` keeps; `r` itself when none is. One the picture knows no hash of comes to a name alone, and reads
 * as an import names a file it cannot find: the model by that name with a ref of it, a LoRA or VAE as a ref alone,
 * which `applyRefs` puts in place once a backend offers it. A ControlNet has no ref and keeps the name.
 */
export function pathFreeRecipe(r: Recipe, p: FileFacts, kept: (kind: ChoiceKind, id: string) => boolean = () => false): Recipe {
  const free = (kind: ChoiceKind, id: string) => (id && !kept(kind, id) ? pathFree(kind, id, p) : id)
  const refs = [...r.refs]
  /** Whether `id`, which `was` is now named, is a name alone, which a ref of `kind` then stands for. */
  const toRef = (kind: RecipeRef['kind'], was: string, id: string, strength?: number) => {
    if (id === was || refHash(id) !== undefined) return false
    if (!refs.some((ref) => ref.kind === kind && ref.name === id))
      refs.push({ kind, name: id, ...(strength === undefined ? {} : { strength }) })
    return true
  }
  const model = free('model', r.model)
  const loras = r.loras.flatMap((l) => {
    const id = free('lora', l.id)
    return toRef('lora', l.id, id, l.strength) ? [] : [id === l.id ? l : { ...l, id }]
  })
  const vae = free('vae', r.vae)
  const adapter = free('control', r.control.adapter)
  const modelFields = renamedOrigins(r.modelFields, (id) => free('model', id))
  const same = loras.length === r.loras.length && loras.every((l, i) => l === r.loras[i]) && modelFields === r.modelFields
  if (same && model === r.model && vae === r.vae && adapter === r.control.adapter) return r
  toRef('model', r.model, model)
  const control = adapter === r.control.adapter ? r.control : { ...r.control, adapter }
  return { ...r, model, loras, vae: toRef('vae', r.vae, vae) ? '' : vae, control, refs, ...(modelFields ? { modelFields } : {}) }
}

/** The SHA-256 a model id names, when it is a library entry's id of a hashed file. */
export const refHash = (ref: string): string | undefined => /^sha256:([0-9a-f]{64})$/.exec(ref)?.[1]

/** A SHA-256 as A1111 and Civitai write it in a picture's infotext (AutoV2): its first 10 hex digits, lowercase. */
export const autoV2 = (sha256: string): string => sha256.slice(0, 10).toLowerCase()

/**
 * What a recipe's model is called wherever the app names it, the kernel's messages too: as a backend in `offered`
 * names it; else as the model library has it, by its file's name unless given another; else by the name the recipe
 * brought along for it, such as a workflow's that its backend does not list yet. Never by its full hash: a hashed file nothing else names goes by the short one other tools show;
 * nor by a path, which a recipe pasted from another machine may hold: a file nothing names goes by its file's name.
 */
export function modelTitle(
  offered: readonly Pick<BackendModel, 'id' | 'name'>[],
  library: readonly LibraryEntry[],
  recipe: Pick<Recipe, 'model' | 'refs'>,
): string {
  const { model, refs } = recipe
  const sha256 = refHash(model)
  const held = pathIn(model)
  return (
    offered.find((m) => m.id === model)?.name ??
    library.find((m) => m.id === model)?.card.name ??
    refs.find((r) => r.kind === 'model' && r.name === model)?.title ??
    refs.find((r) => r.kind === 'model' && sha256 !== undefined && r.sha256 === sha256)?.name ??
    (sha256 !== undefined ? `AutoV2 ${autoV2(sha256)}` : held ? fileNamed(held.path).name : model)
  )
}

/**
 * The family a backend's choice is or is made for: what the library worked out for its file, which every backend that
 * uses the file then agrees on, else what the backend says.
 */
export const familyOf = (choice: Choice, models: LibraryEntry[]): string | undefined =>
  entryOf(choice, models)?.architecture ?? choice.family

/** Another tool's models folder found on this machine and not used yet. */
export interface FoundFolder {
  path: string
  tool: string
}

/** A folder or file the library lists models from. */
export interface ModelFolder {
  path: string
  /** The app's own folder, where downloaded models go; it cannot be removed. */
  own?: boolean
  /** The tool the folder belongs to, when it is another tool's models folder. */
  tool?: string
  /** Downloads went here before they were moved to the app's own folder of now. */
  former?: true
  /** How many models it holds; absent until it was first looked through. */
  count?: number
  /** Why it cannot be used now, e.g. it is gone. */
  problem?: string
}

export interface ModelsState {
  models: LibraryEntry[]
  folders: ModelFolder[]
  found: FoundFolder[]
  /** Looking through the folders, or working out files' hashes, is under way. */
  busy: boolean
  /** By model id: the newer version the site a model came from has, and its page there. */
  updates?: Record<string, ModelUpdate>
}

/** A newer version of a model on the site it was downloaded from. */
export interface ModelUpdate {
  version: string
  page: string
}

/** How the app reaches the network for downloads. */
export interface NetSettings {
  /** An http(s) proxy for every request the app makes, e.g. `http://127.0.0.1:7890`; empty for none. */
  proxy: string
  /** Bytes per second all downloads share; 0 for no limit. */
  bandwidth: number
  /** How many downloads run at once. */
  parallel: number
  /** `auto` lets mirrors serve where they prove better; `off` keeps every request on the canonical URLs. */
  mirrors: 'auto' | 'off'
  /** By upstream id: `origin`, or the id of the mirror the user chose for it. */
  picks: Record<string, string>
}

/** How one upstream's sources are doing, and which of them a download would start on now. */
export interface UpstreamStatus {
  id: string
  name: string
  /** `origin` or a mirror's id: where a download under way comes from, else where one would start now. */
  current: string
  /** The origin first, then the mirrors that may serve a tool. */
  sources: {
    /** `origin` or a mirror's id. */
    id: string
    name: string
    bytesPerSecond?: number
    measuredAt?: number
    /** Why it is cooling down after a failure, as UI text. */
    down?: string
  }[]
}

/**
 * Where a download stands: a queued, paused or failed one keeps what it has; `verifying` has every byte and is checking
 * the SHA-256.
 */
export type DownloadStage = DownloadState | 'verifying'

/** One file of a download. */
export interface DownloadPart {
  id: string
  name: string
  kind?: ModelKind
  state: DownloadStage
  bytes: number
  size?: number
}

/**
 * A download as pages show it: one model, which may be several files (a model folder, or a model and what it needs),
 * each a part with its own progress. Pausing, resuming and cancelling act on all of it.
 */
export interface DownloadGroup {
  /** That of its first file, which the calls on the download take. */
  id: string
  /** A file being sent to a remote machine, which cannot retain a reversible partial transfer. */
  upload?: true
  name: string
  kind?: ModelKind
  /** A part that failed fails it; else one under way, queued, paused, cancelled, in that order, says. */
  state: DownloadStage
  /** While queued: its place in line, 1 for the next to start. */
  position?: number
  parts: DownloadPart[]
  bytes: number
  /** Unknown while a part's size is. */
  size?: number
  bytesPerSecond?: number
  /** At its pace over the last few seconds; absent until it has come in for that long without a stall. */
  etaSeconds?: number
  /** While under way: bytes per second over the last 60 s, one a second, the oldest first. */
  speeds?: number[]
  /** Where its bytes come from: a mirror's name, or the host of the address its asker gave. */
  source?: string
  /** Why it failed, as a sentence. */
  problem?: string
  /** For a download into the model library: its model folder, else its first file. */
  path?: string
  /** Once done: when, in ms since the epoch. */
  ended?: number
  /** The remote machine downloading it, by id, into its own library; absent for this machine's (`path` then too). */
  machine?: string
  /** The model site's page it was asked for from, when it was. */
  page?: string
  /** The first run's starter plan it was queued for, by the plan's id (`StarterPlan`). */
  starter?: string
  /** Another page may have cancelled this group while it still retains its files for undo. */
  cancelPending?: true
}

export interface DownloadsState {
  downloads: DownloadGroup[]
  net: NetSettings
  upstreams: UpstreamStatus[]
}

/** What a model's card says, as a page edits it and a plugin tells it. */
export const cardSchema = z
  .object({
    name: z.string(),
    cover: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
    triggerWords: z.array(z.string()),
    settings: z.record(z.string(), z.union([z.string(), z.number()])),
    licence: z.string(),
    notes: z.string(),
  })
  .partial()

export const kindSchema = z.enum([
  'model',
  'video',
  'text-encoder',
  'vae',
  'lora',
  'control',
  'embedding',
  'upscaler',
  'other',
] as const satisfies readonly ModelKind[])

/** What the person says a model is, which wins over what the library worked out and what plugins said. */
export const modelTypeSchema = z.strictObject({ kind: kindSchema.optional(), architecture: z.string().min(1).optional() })
export type ModelType = z.infer<typeof modelTypeSchema>

/**
 * How a model of the 模型库 stands: `partial` lacks parts it needs (`LibraryModel.missing`), `incomplete` is a file cut
 * short, or a model folder without weights its configs call for, `update` has a newer version on its site,
 * `unrecognised` is a file nothing could name, `identifying` a model folder whose identity is still being worked out
 * from its weights, until which a recipe on another machine cannot name it.
 */
export type ModelState = 'ready' | 'partial' | 'incomplete' | 'downloading' | 'identifying' | 'update' | 'unrecognised'

/** Where a model is from: the app's downloads, a folder or file imported, another tool's folder shared, or a platform. */
export type ModelOrigin = 'downloaded' | 'imported' | 'shared' | 'cloud'

/**
 * What the 模型库 filters by, each a chip per value: kind, base family, the capabilities it can be run for, the
 * backends that offer it, origin, state, licence, and `yes` for a favourite.
 */
export const FACETS = ['kind', 'base', 'makes', 'runsOn', 'source', 'state', 'licence', 'favourite'] as const
export type Facet = (typeof FACETS)[number]

/**
 * A search of the 模型库. `text` matches every word in the name, trigger words or notes; a model passes a facet when it
 * has any of the values asked for it, and every facet asked. Size, last used and added sort the most first.
 */
export const modelQuerySchema = z.strictObject({
  /** An exact library id, in addition to any text and facets. */
  id: z.string().min(1).optional(),
  text: z.string().default(''),
  facets: z.partialRecord(z.enum(FACETS), z.array(z.string())).default({}),
  sort: z.enum(['name', 'size', 'used', 'added']).default('name'),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(1000).default(100),
})
/** A search with its defaults filled in. */
export type ModelSearch = z.output<typeof modelQuerySchema>

/** A part a model needs that neither its file nor the library holds, and the backends' downloads that would fetch one. */
export interface MissingPart {
  kind: 'vae' | 'text-encoder'
  offers: { backend: string; item: string; name: string; size?: number }[]
}

/**
 * The platforms' models the 模型库 lists: those of each platform the person has a key for, which have no file. One the
 * platform refused stays, so its models say 需密钥 where the key is to be changed rather than leave the library.
 */
export function listedCloudModels(info: Pick<BackendInfo, 'backends' | 'models'>): BackendModel[] {
  const keyed = new Set(info.backends.filter((b) => b.cloud && b.ready && !b.missing).map((b) => b.id))
  return info.models.filter((m) => m.file === undefined && keyed.has(m.backend))
}

/**
 * The names of the text encoders classify.ts itself names, by id. Every other family's name comes from the plugin that
 * contributes it (`modelFamilies`), so a family no plugin turned on contributes is shown by its id.
 */
export const LIBRARY_FAMILIES: Record<string, string> = {
  clip: 'CLIP',
  t5: 'T5',
}

/** Search facets, not backend tasks. A library entry can have them on only some of its running places. */
export type CreativeTag = `creative:${keyof CreativeTools | 'palette' | 'style'}`

export function creativeTags(tools: CreativeTools): CreativeTag[] {
  const tags: CreativeTag[] = []
  if (tools.layout) {
    tags.push('creative:layout')
    if (tools.layout.palette) tags.push('creative:palette')
    if (tools.layout.style) tags.push('creative:style')
  }
  if (tools.background) tags.push('creative:background')
  if (tools.drawing) tags.push('creative:drawing')
  if (tools.transparent) tags.push('creative:transparent')
  if (tools.motion) tags.push('creative:motion')
  if (tools.studio) tags.push('creative:studio')
  return tags
}

/** One set of weights in the 模型库, wherever its copies are, or a model of a platform the person has a key for. */
export interface LibraryModel {
  /**
   * The library's id, `download:<path>` while it downloads; for a platform's model `cloud:<identity>`, or
   * `cloud:<backend>:<model>` for one without an identity.
   */
  id: string
  name: string
  kind: ModelKind
  architecture?: string
  state: ModelState
  source: ModelOrigin
  /** Every place on this machine its bytes are, the one used first; none for a platform's model or one held only remotely. */
  locations: string[]
  /** The machines that hold it, `null` for this one first, then the remote machines by id; none for a platform's model. */
  machines: { machine: string | null; present: boolean }[]
  /** Bytes of one copy. */
  size: number
  /** The backends that offer it now. */
  runsOn: string[]
  /** What those backends can run it for. */
  capabilities: Capability[]
  /** The editors any of those backends offers, counted once per model. */
  creativeTags?: CreativeTag[]
  /** Why none of them can run it here (`ModelChoice.unfit`), as the first says it. */
  unfit?: string
  /** With none that can run it as it is, how many things one of them still lacks for it (`ModelChoice.lacking`), and which. */
  lacking?: { count: number; why: string }
  /** A platform's model: each platform that offers it, with what a run costs and about how many seconds it takes there. */
  platforms?: { backend: string; prices?: Price[]; seconds?: number }[]
  missing?: MissingPart[]
  /** Of a download under way. */
  progress?: { bytes: number; size?: number }
  update?: ModelUpdate
  favourite: boolean
  /** When a run last used it, in ms since the epoch. */
  used?: number
  /** When the library first listed it, in ms since the epoch. */
  added?: number
  /** The type the person set; `kind` and `architecture` already follow it. */
  type?: ModelType
  /** The library's entry, with its card; absent for a platform's model and one still downloading. */
  entry?: LibraryEntry
}

export interface ModelsPage {
  /** The page of models asked for. */
  models: LibraryModel[]
  /** How many models match in all. */
  total: number
  /** By facet and value, how many models would match with that value asked in place of the facet's others. */
  facets: Record<Facet, Record<string, number>>
  /** Bytes on disk of the whole library, every copy counted, by kind and by library folder. */
  disk: { kinds: Partial<Record<ModelKind, number>>; folders: Record<string, number> }
}
