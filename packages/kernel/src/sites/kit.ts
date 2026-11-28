/**
 * The site kit: interprets site rules (`readSite`, plugin-api's contributions/sites.ts) with no I/O. It recognises a
 * site's model pages, names the requests a page needs round by round, and maps their answers to an offer, with the
 * example pictures made with the model and what made them; a site's lookups (a model by a file's hash, a model's newest
 * version, the model an example names) go through rounds the same way. A rule is
 * data from a plugin and an answer comes from the network, so what they make is checked here in code whatever the rule
 * says: requests and files are https on the site's hosts, files stay inside the site's folder and are model files
 * (or, in a group of files that are one model, the configs and parts it needs), and hashes, sizes and kinds that are
 * not well formed are left out. A site's code hook, which makes an offer the rule cannot map, is held to the same
 * checks: the rule's mapping and the hook each make a draft, and one function turns either into the offer.
 */
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type {
  ImportedSettings,
  Json,
  ModelRef,
  Site,
  SiteCondition,
  SiteFileDraft,
  SiteLookup,
  SiteOfferDraft,
  SitePage,
  SitePageMatch,
} from '@picreation/plugin-api'
import { first, render, select, TABLES } from '@picreation/provider-kit/template'
import { z } from 'zod'
import { kindSchema } from '../shared/models'
import { MODEL_FORMATS } from '../shared/models'
import { KernelError } from '../shared/rpc'
import {
  isDownloadStart,
  onHosts,
  SITE_ANSWER_LIMIT,
  type SiteAnswer,
  type SiteExample,
  type SiteFileGroup,
  type SiteFileOffer,
  type SiteOffer,
  type SiteRequest,
  type SiteShellRule,
  type SiteStep,
} from '../shared/sites'

/** A site's page that `matchPage` recognised. */
export interface PageMatch {
  site: string
  page: string
  url: string
  /** The groups the page's pattern captured, decoded. */
  params: Record<string, string>
}

/** A file of an offer with what downloading it takes. */
interface OfferedFile extends SiteFileOffer {
  /** The canonical URL: https on the site's hosts. */
  url: string
  /** Relative to the library's folder, starting with the site's id. */
  path: string
  /** The offer's `ref` with the file's own. */
  ref: Record<string, string>
}

/** Files an offer has to be downloaded together. */
interface KitGroup extends Omit<SiteFileGroup, 'files'> {
  files: OfferedFile[]
  /** For a model folder, the folder its files make, relative to the library's folder as their paths are. */
  folder?: string
}

/** A model an example picture was made with, and what tells which one it is. */
export interface KitResource {
  name: string
  kind: ModelRef['kind']
  /** A LoRA's weight. */
  weight?: number
  sha256?: string
  autov2?: string
  /** What the site's `resolve` lookup finds the model's page by. */
  ref: Record<string, string>
}

export interface KitExample extends Omit<SiteExample, 'resources'> {
  resources: KitResource[]
}

export interface KitOffer extends Omit<SiteOffer, 'files' | 'groups' | 'examples'> {
  /** The files that can be downloaded alone. */
  files: OfferedFile[]
  groups: KitGroup[]
  examples?: KitExample[]
  /** The offer's own `ref`, without a file's: what a folder of its files keeps. */
  ref: Record<string, string>
}

type Variables = Record<string, unknown>

const NONE = { none: true } as const

/** The rule's pattern as a URLPattern; the protocol is always https, whatever the rule says. */
const pattern = (init: Record<string, string>) => new URLPattern({ ...init, protocol: 'https' })

/** The groups with a value, decoded; null when one is not valid percent-encoding, so the URL is no page of the site. */
function decoded(groups: Record<string, string | undefined>): Record<string, string> | null {
  try {
    return Object.fromEntries(Object.entries(groups).flatMap(([k, v]) => (v === undefined ? [] : [[k, decodeURIComponent(v)]])))
  } catch {
    return null
  }
}

/** The first page of the first rule that `url` is, unless its groups have a value the page's `except` lists. */
export function matchPage(rules: readonly Site[], url: string): PageMatch | null {
  for (const rule of rules) {
    if (!onHosts(url, rule.hosts)) continue
    for (const page of rule.pages) {
      const found = pattern(page.match).exec(url)
      const params = found && decoded({ ...found.hostname.groups, ...found.search.groups, ...found.pathname.groups })
      const excepted = (p: Record<string, string>) =>
        Object.entries(page.except ?? {}).some(([group, values]) => values.includes(p[group] ?? ''))
      if (params && !excepted(params)) return { site: rule.id, page: page.id, url, params }
    }
  }
  return null
}

/** The part of a rule a shell needs. */
export function shellRule(rule: Site): SiteShellRule {
  return { id: rule.id, name: rule.name, home: rule.home, hosts: rule.hosts, signIn: rule.signIn ?? [], downloads: rule.downloads ?? [] }
}

/** `value` as an https URL on the site's hosts with no user name or password in it, else undefined. */
function siteUrl(rule: Site, value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null
  return url && !url.username && !url.password && onHosts(url.href, rule.hosts) ? url.href : undefined
}

/** What a model folder or a set of parts needs beside its weights: configs and tokenizer files. */
const COMPANIONS = new Set(['.json', '.txt', '.model'])
/** One part of weights split in several: the name, the part, how many there are, and the format. */
const PART = /^(.+)-(\d{5})-of-(\d{5})\.(safetensors|bin)$/
/** Pickled weights under the names diffusers and transformers load, as older diffusers folders have only these. */
const PICKLED_WEIGHTS = /^(diffusion_pytorch_model|pytorch_model)(\.[^.]+)?\.bin$/
/** What every diffusers component folder holds, and a folder of other files, such as ComfyUI's `text_encoders/`, does not. */
const COMPONENT_CONFIGS = new Set(['config.json', 'scheduler_config.json', 'tokenizer_config.json', 'preprocessor_config.json'])

const extensionOf = (path: string) => /\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? ''
const isModelFile = (path: string) => Object.hasOwn(MODEL_FORMATS, extensionOf(path))

/** Weights that come only in a group: parts, and `.bin` weights under a name diffusers loads. */
const isGroupWeight = (path: string) => PART.test(posix.basename(path)) || PICKLED_WEIGHTS.test(posix.basename(path))

/**
 * Whether a file of this path may be downloaded: a model file, or, as one of a group's files, also a config, a
 * tokenizer file or weights in `.bin`, which are no model on their own.
 */
export function mayDownload(path: string, inGroup: boolean): boolean {
  return isModelFile(path) || (inGroup && (COMPANIONS.has(extensionOf(path)) || isGroupWeight(path)))
}

/**
 * `path` inside the site's folder of the library, or undefined when it could leave that folder (absolute, `..`, a
 * drive or a backslash), has an empty or control-character segment, or is no file the offer can have. A segment may
 * not end in a dot or a space, since Windows drops those, which makes `.. ` a `..`.
 */
function libraryPath(rule: Site, path: string | undefined, grouped: boolean): string | undefined {
  const segments = path?.split('/') ?? []
  if (!segments.length || segments.some((s) => s === '' || /[. ]$|[\\:]|\p{Cc}/u.test(s))) return undefined
  return path && mayDownload(path, grouped) ? `${rule.id}/${path}` : undefined
}

/** A template's value as trimmed, non-empty text; undefined when it has none or it is a list or an object. */
async function text(template: string | undefined, variables: Variables): Promise<string | undefined> {
  if (template === undefined) return undefined
  const value = await render(template, variables)
  if (value === undefined || value === null || typeof value === 'object') return undefined
  return String(value).trim() || undefined
}

/** Each template of a record filled in, those with no value left out. */
async function texts(templates: Record<string, string> | undefined, variables: Variables): Promise<Record<string, string>> {
  const entries = await Promise.all(Object.entries(templates ?? {}).map(async ([k, t]) => [k, await text(t, variables)] as const))
  return Object.fromEntries(entries.filter((e): e is [string, string] => e[1] !== undefined))
}

type Test = SiteCondition[string]

/** A condition with the templates among its values filled in; a value with none stays undefined and never holds. */
async function filled(condition: SiteCondition, variables: Variables): Promise<[string, Test | undefined][]> {
  const fill = async (v: unknown) => (typeof v === 'string' ? ((await render(v, variables)) as Test | undefined) : (v as Test))
  return Promise.all(
    Object.entries(condition).map(async ([path, test]) => {
      if (!Array.isArray(test)) return [path, await fill(test)] as [string, Test | undefined]
      const values = await Promise.all(test.map(fill))
      return [path, values.filter((v) => v !== undefined) as Test]
    }),
  )
}

/** Whether every test of a filled condition holds for `item`, each path read from the item. */
function holds(condition: [string, Test | undefined][], item: unknown): boolean {
  return condition.every(([path, test]) => {
    const value = first(item, path)
    if (test === undefined) return false
    if (Array.isArray(test)) return test.includes(value as never)
    if (typeof test !== 'object') return value === test
    const number = typeof value === 'number' ? value : undefined
    return (
      (test.exists === undefined || (value !== undefined) === test.exists) &&
      (test.lte === undefined || (number !== undefined && number <= test.lte)) &&
      (test.gte === undefined || (number !== undefined && number >= test.gte))
    )
  })
}

const holdsFor = async (condition: SiteCondition | undefined, item: unknown, variables: Variables) =>
  !condition || holds(await filled(condition, variables), item)

type OfferRule = NonNullable<SitePage['offer']>
type FileRule = OfferRule['files']

/** A file as the rule's `files` maps one item; undefined when it has no name, address or path. */
async function draftFile(spec: FileRule, item: unknown, variables: Variables): Promise<SiteFileDraft | undefined> {
  const name = await text(spec.name, variables)
  const url = await render(spec.url, variables)
  const path = await text(spec.path, variables)
  if (!name || typeof url !== 'string' || !path) return undefined
  const file: SiteFileDraft = { name, url, path, ref: await texts(spec.ref, variables) }
  const size = spec.size === undefined ? undefined : await render(spec.size, variables)
  const sha256 = await text(spec.sha256, variables)
  if (typeof size === 'number') file.size = size
  if (sha256) file.sha256 = sha256
  for (const c of spec.kind ?? []) {
    if (!(await holdsFor(c.when, item, variables))) continue
    const kind = await render(c.value, variables)
    if (typeof kind === 'string') file.kind = kind as SiteFileDraft['kind']
    break
  }
  return file
}

const { basename, dirname } = posix
const isWeight = (file: OfferedFile) => isModelFile(file.path) || isGroupWeight(file.path)
/** A weight's name without its part number and extension: `model.fp16` for `model.fp16-00001-of-00002.safetensors`. */
const stemOf = (file: OfferedFile) => basename(file.path).replace(/(-\d{5}-of-\d{5})?\.[^.]+$/, '')
/** A variant such as `model.fp16.safetensors`, `model.fp16-00001-of-00002.safetensors` or the index `model.safetensors.index.fp16.json`. */
const isVariant = (file: OfferedFile) => (isWeight(file) ? stemOf(file).includes('.') : /\.index\.[^.]+\.json$/.test(file.path))
/**
 * The `fp16` variant, which diffusers loads with `variant="fp16"`: weights such as those above, the older
 * `model-00001-of-00002.fp16.safetensors`, and the index of their parts in either naming.
 */
const isHalf = (file: OfferedFile) =>
  isWeight(file) ? stemOf(file).endsWith('.fp16') : /\.index\.fp16\.json$|\.fp16\.index\.json$/.test(file.path)
const isIndex = (file: OfferedFile) => /\.index(\.[^.]+)?\.json$/.test(file.path)
/** Pickled weights and their index, which a folder with safetensors weights does not need. */
const isPickled = (file: OfferedFile) => /\.bin(\.index(\.[^.]+)?\.json)?$/.test(file.path)

/** The files, less those `unwanted` holds for in each folder that has a weight it does not hold for. */
function prefer(files: OfferedFile[], unwanted: (file: OfferedFile) => boolean): OfferedFile[] {
  const covered = new Set(files.filter((f) => isWeight(f) && !unwanted(f)).map((f) => dirname(f.path)))
  return files.filter((f) => !unwanted(f) || !covered.has(dirname(f.path)))
}

const sizeOf = (files: OfferedFile[]) => {
  const sizes = files.map((f) => f.size)
  return sizes.every((s) => s !== undefined) ? { size: sizes.reduce((sum, s) => sum + s, 0) } : {}
}

/**
 * Whether every component with weights has them in `fp16`, among the weights it would take: safetensors over pickled.
 * Such a folder is half the size, and the diffusers server runs these models in half precision either way.
 */
function allHalf(components: OfferedFile[]): boolean {
  const weights = prefer(components, isPickled).filter(isWeight)
  const folders = new Set(weights.map((f) => dirname(f.path)))
  return folders.size > 0 && [...folders].every((folder) => weights.some((f) => isHalf(f) && dirname(f.path) === folder))
}

/**
 * A group for each folder with a `model_index.json` below the site's folder: it and the files of its component
 * folders, which diffusers loads. Of a component's weights it takes the `fp16` variant when every component has one,
 * which the diffusers server then loads with `variant="fp16"`; else those diffusers loads by default, without a variant
 * when there are such. Either way it takes safetensors over pickled ones. The kit sees file names, not the index's
 * contents, so a component is a subfolder that holds a component's config. A `model_index.json` at the top of the
 * site's folder would make the whole folder, every model of the site, one model, so it makes no group.
 */
function diffusersGroups(rule: Site, files: OfferedFile[], card: string): KitGroup[] {
  const indexes = files.filter((f) => basename(f.path) === 'model_index.json' && dirname(f.path) !== rule.id)
  return indexes.map((index) => {
    const folder = dirname(index.path)
    const configs = files.filter((f) => COMPONENT_CONFIGS.has(basename(f.path)) && dirname(dirname(f.path)) === folder)
    const componentFolders = new Set(configs.map((f) => dirname(f.path)))
    const components = files.filter((f) => componentFolders.has(dirname(f.path)))
    const taken = allHalf(components) ? components.filter((f) => isHalf(f) || !(isWeight(f) || isIndex(f))) : prefer(components, isVariant)
    const members = [index, ...prefer(taken, isPickled)]
    const name = dirname(index.name)
    return { id: randomUUID(), name: name === '.' ? card : name, files: members, folder, ...sizeOf(members) }
  })
}

/** A group for each set of parts that has every part, with its index when the offer has it. */
function shardGroups(files: OfferedFile[]): KitGroup[] {
  const sets = new Map<string, OfferedFile[]>()
  for (const file of files) {
    const [, stem, , count, format] = PART.exec(basename(file.path)) ?? []
    if (!stem) continue
    const key = `${dirname(file.path)}/${stem}.${format}\n${count}`
    sets.set(key, [...(sets.get(key) ?? []), file])
  }
  return [...sets].flatMap(([key, parts]) => {
    const [whole = '', count] = key.split('\n')
    const numbers = new Set(parts.map((p) => Number(PART.exec(basename(p.path))?.[2])))
    if (numbers.size !== Number(count) || [...numbers].some((n) => n < 1 || n > Number(count))) return []
    // A variant's index puts the variant last: `model.fp16-00001-of-00002.safetensors` goes with `model.safetensors.index.fp16.json`.
    const variant = /^(.+)\.([^./]+)\.([^.]+)$/.exec(whole)
    const names = [`${whole}.index.json`, ...(variant ? [`${variant[1]}.${variant[3]}.index.${variant[2]}.json`] : [])]
    const index = files.filter((f) => names.includes(f.path))
    const members = [...parts, ...index]
    const name = parts[0]!.name.replace(/-\d{5}-of-\d{5}(\.[^.]+)$/, '$1')
    return [{ id: randomUUID(), name, files: members, ...sizeOf(members) }]
  })
}

type ExampleRule = NonNullable<SitePage['examples']>

/** A template's value as a finite number, from a number or from text that is one; else undefined. */
async function numeric(template: string | undefined, variables: Variables): Promise<number | undefined> {
  const value = template === undefined ? undefined : await render(template, variables)
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) ? n : undefined
}

/** A template's value as lower-case hex of `digits` digits, else undefined. */
async function hash(template: string | undefined, variables: Variables, digits: number): Promise<string | undefined> {
  const value = (await text(template, variables))?.toLowerCase()
  return value && new RegExp(`^[0-9a-f]{${digits}}$`).test(value) ? value : undefined
}

const RESOURCE_KINDS: readonly string[] = ['model', 'lora', 'vae'] satisfies ModelRef['kind'][]

/** The models one example lists, from the first of the rule's lists that has any. */
async function resources(specs: ExampleRule['resources'], variables: Variables): Promise<KitResource[]> {
  for (const spec of specs ?? []) {
    const found: KitResource[] = []
    for (const item of select(variables, spec.each)) {
      const scope = { ...variables, [spec.as]: item }
      if (!(await holdsFor(spec.where, item, scope))) continue
      const name = await text(spec.name, scope)
      const kind = await text(spec.kind, scope)
      if (!name || !kind || !RESOURCE_KINDS.includes(kind)) continue
      const resource: KitResource = { name, kind: kind as ModelRef['kind'], ref: await texts(spec.ref, scope) }
      const weight = await numeric(spec.weight, scope)
      const sha256 = await hash(spec.sha256, scope, 64)
      const autov2 = await hash(spec.autov2, scope, 10)
      if (weight !== undefined) resource.weight = weight
      if (sha256) resource.sha256 = sha256
      if (autov2) resource.autov2 = autov2
      found.push(resource)
    }
    if (found.length) return found
  }
  return []
}

/** The fields of one example as another tool's settings; undefined without a prompt. */
async function settings(fields: ExampleRule['fields'], variables: Variables): Promise<ImportedSettings | undefined> {
  const prompt = await text(fields.prompt, variables)
  if (!prompt) return undefined
  const made: ImportedSettings = { prompt }
  const negative = await text(fields.negative, variables)
  if (negative) made.negative = negative
  const [, w, h] = /^(\d+)\s*[x×]\s*(\d+)$/.exec((await text(fields.size, variables)) ?? '') ?? []
  const numbers = {
    seed: await numeric(fields.seed, variables),
    steps: await numeric(fields.steps, variables),
    cfg: await numeric(fields.cfg, variables),
    width: (await numeric(fields.width, variables)) ?? (w === undefined ? undefined : Number(w)),
    height: (await numeric(fields.height, variables)) ?? (h === undefined ? undefined : Number(h)),
  }
  for (const [key, n] of Object.entries(numbers)) if (n !== undefined) made[key as keyof typeof numbers] = n
  const sampler = await text(fields.sampler, variables)
  const scheduler = await text(fields.scheduler, variables)
  if (sampler) made.sampler = sampler
  if (scheduler) made.scheduler = scheduler
  return made
}

/** The example pictures the rule lists, each an https picture with a prompt. */
async function makeExamples(spec: ExampleRule, variables: Variables): Promise<KitExample[]> {
  const made: KitExample[] = []
  for (const item of select(variables, spec.each)) {
    const scope = { ...variables, [spec.as]: item }
    if (!(await holdsFor(spec.where, item, scope))) continue
    const picture = URL.parse((await text(spec.picture, scope)) ?? '')
    const fields = await settings(spec.fields, scope)
    if (picture?.protocol !== 'https:' || !fields) continue
    made.push({ index: made.length, picture: picture.href, fields, resources: await resources(spec.resources, scope) })
  }
  return made
}

/** What the rule's `offer` maps the answers to, before the kit's checks; null when they name no model. */
async function mapped(offer: OfferRule, match: PageMatch, variables: Variables): Promise<SiteOfferDraft | null> {
  const name = await text(offer.card.name, variables)
  const page = offer.page === undefined ? match.url : await render(offer.page, variables)
  if (!name || typeof page !== 'string') return null
  const card: SiteOfferDraft['card'] = { name }
  const cover = await text(offer.card.cover, variables)
  const base = await text(offer.card.coverBase, variables)
  const coverUrl = cover === undefined ? null : URL.parse(cover, base)
  if (coverUrl) card.cover = coverUrl.href
  const words = offer.card.triggerWords && (await render(offer.card.triggerWords as Json, variables))
  if (Array.isArray(words)) card.triggerWords = words.filter((w) => typeof w === 'string')
  const licence = await text(offer.card.licence, variables)
  if (licence) card.licence = licence
  const notes = await text(offer.card.notes, variables)
  if (notes) card.notes = notes
  const spec = offer.files
  const files: SiteFileDraft[] = []
  for (const item of select(variables, spec.each)) {
    const scope = { ...variables, [spec.as]: item }
    if (!(await holdsFor(spec.where, item, scope))) continue
    const file = await draftFile(spec, item, scope)
    if (file) files.push(file)
  }
  const draft: SiteOfferDraft = { page, card, files, ref: await texts(offer.ref, variables), groups: offer.groups ?? [] }
  const architecture = await text(offer.architecture, variables)
  if (architecture) draft.architecture = architecture
  const version = await text(offer.version, variables)
  if (version) draft.version = version
  return draft
}

/** A value of a draft that is not as it should be is left out, as a template with no value is. */
const optional = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined)
const words = z.string().trim().min(1)
/** The entries that are text, trimmed, blanks left out; a hook's draft is not held to the types. */
const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(value !== null && typeof value === 'object' ? value : {}).flatMap(([k, v]) =>
      typeof v === 'string' && v.trim() ? [[k, v.trim()]] : [],
    ),
  )
const fileDraft = z.object({
  name: words,
  url: z.string(),
  path: words,
  size: optional(z.number().int().nonnegative()),
  sha256: optional(
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[0-9a-f]{64}$/),
  ),
  kind: optional(kindSchema),
  ref: z.unknown().optional(),
})
const offerDraft = z.object({
  page: optional(z.string()),
  version: optional(words),
  architecture: optional(words),
  ref: z.unknown().optional(),
  card: z.object({
    name: words,
    cover: optional(z.string()),
    triggerWords: optional(z.array(z.unknown())),
    licence: optional(words),
    notes: optional(words),
  }),
  files: z.array(z.unknown()).catch([]),
  groups: z.array(z.enum(['diffusers', 'shards'])).catch([]),
})

/**
 * The offer a draft makes, whether the rule mapped it or the site's hook made it; undefined when it names no model
 * or its page is off the site. A file off the site, outside the site's folder or not one the offer can have is left
 * out, as are malformed sizes, hashes and kinds.
 */
function checked(rule: Site, match: PageMatch, draft: unknown): KitOffer | undefined {
  const read = offerDraft.safeParse(draft)
  const at = read.success ? siteUrl(rule, read.data.page ?? match.url) : undefined
  if (!read.success || !at) return undefined
  const { data } = read
  const card: KitOffer['card'] = { name: data.card.name }
  const cover = URL.parse(data.card.cover ?? '')
  if (cover?.protocol === 'https:') card.cover = cover.href
  const triggerWords = (data.card.triggerWords ?? []).flatMap((w) => (typeof w === 'string' && w.trim() ? [w.trim()] : []))
  if (triggerWords.length) card.triggerWords = triggerWords
  if (data.card.licence) card.licence = data.card.licence
  if (data.card.notes) card.notes = data.card.notes

  const ref = strings(data.ref)
  const strategies = data.groups
  const files: OfferedFile[] = []
  for (const given of data.files) {
    const parsed = fileDraft.safeParse(given)
    if (!parsed.success) continue
    const { name, size, sha256, kind } = parsed.data
    const url = siteUrl(rule, parsed.data.url)
    const path = libraryPath(rule, parsed.data.path, strategies.length > 0)
    // Two files bound for one path would overwrite each other; the first keeps it.
    if (!url || !path || files.some((f) => f.path === path)) continue
    const file: OfferedFile = { id: randomUUID(), name, url, path, ref: { ...ref, ...strings(parsed.data.ref) } }
    if (size !== undefined) file.size = size
    if (sha256 !== undefined) file.sha256 = sha256
    if (kind !== undefined) file.kind = kind
    files.push(file)
  }
  const shards = strategies.includes('shards') ? shardGroups(files) : []
  const groups = [...(strategies.includes('diffusers') ? diffusersGroups(rule, files, card.name) : []), ...shards]
  // A part is no model on its own, so it comes only with its set.
  const parts = new Set(shards.flatMap((g) => g.files))
  const alone = files.filter((f) => isModelFile(f.path) && !parts.has(f))
  const made: KitOffer = { id: randomUUID(), site: rule.id, page: at, card, files: alone, groups, ref }
  if (data.architecture) made.architecture = data.architecture
  if (data.version) made.version = data.version
  return made
}

/**
 * A site's code hook as the kit calls it, with the page's answers, the page and what the rule maps them to: the
 * plugin's draft, unchecked, or null for none.
 */
export type HookCall = (answers: Record<string, Json>, page: SitePageMatch, draft: SiteOfferDraft | null) => Promise<unknown>

const tooLarge = (body: unknown) => Buffer.byteLength(JSON.stringify(body) ?? '') > SITE_ANSWER_LIMIT

/**
 * The next step on a matched page, from the answers so far (none at first): the requests whose `after` are all
 * answered, and once every request is, the offer, which the site's `hook`, when it has one, makes from the answers
 * and the rule's draft. A failed answer, a request URL off the site, or answers that name no model give none. A
 * capture page gives capture at once: what it offers is what the site itself downloads there.
 */
export async function step(
  rule: Site,
  match: PageMatch,
  answers: Readonly<Record<string, SiteAnswer>>,
  hook?: HookCall,
): Promise<SiteStep<KitOffer>> {
  const page = rule.pages.find((p) => p.id === match.page)
  if (match.site !== rule.id || !page) throw new Error(`${match.site} ${match.page} is not a page of site ${rule.id}`)
  // The rule's schema gives a capture page no requests.
  if (page.capture) return { capture: { page: match.url } }
  const variables: Variables = {
    url: match.url,
    params: match.params,
    query: Object.fromEntries(new URL(match.url).searchParams),
    [TABLES]: rule.tables ?? {},
  }
  const next = await advance(rule, page, variables, answers)
  if (next) return next
  const draft = page.offer ? await mapped(page.offer, match, variables) : null
  // The hook gets the answers alone, never what the requests were signed in with.
  const bodies = Object.fromEntries(Object.keys(page.requests ?? {}).map((name) => [name, variables[name] as Json]))
  const offer = checked(rule, match, hook ? await hook(bodies, { id: page.id, url: match.url, params: match.params }, draft) : draft)
  if (!offer) return NONE
  const examples = page.examples && (await makeExamples(page.examples, variables))
  if (examples?.length) offer.examples = examples
  return { offer }
}

/** A download a site started on one of its capture pages, as the library takes it. */
export interface Captured {
  /** Where the site started it: https on the site's hosts, one of its download paths. */
  url: string
  /** Relative to the library's folder, starting with the site's id. */
  path: string
  /** The file's name less its extension. */
  name: string
}

/**
 * The download the site started from `url` on the capture page `match`, which the site names `filename`; undefined
 * unless the page is a capture page, the URL one of the site's download paths, and the file a model file. The site
 * names the file, so only the last segment of its name counts. It goes in a folder of the page's model inside the
 * site's folder: the named groups the page's pattern captured, such as the model's id, not a wildcard's text such as
 * a title in the address, else the page's id.
 */
export function captured(rule: Site, match: PageMatch, url: string, filename: string): Captured | undefined {
  const page = rule.pages.find((p) => p.id === match.page)
  const at = siteUrl(rule, url)
  if (match.site !== rule.id || !page?.capture || !at || !isDownloadStart(rule, at)) return undefined
  const file = filename.split(/[\\/]/).pop() ?? ''
  const folder =
    Object.entries(match.params)
      .flatMap(([group, value]) => (/^\d+$/.test(group) ? [] : [value]))
      .join('-')
      .replace(/[^\w.-]+/g, '-')
      .slice(0, 80)
      .replace(/^[.-]+|[.-]+$/g, '') || page.id
  const path = libraryPath(rule, `${folder}/${file}`, false)
  const name = file.replace(/\.[^.]+$/, '').trim()
  return path && name ? { url: at, path, name } : undefined
}

/** What a lookup found: the model's page on the site, and the version it is at there when the lookup says. */
export interface Found {
  page: string
  version?: string
}

export type LookupStep = { fetch: SiteRequest[] } | { found: Found } | { none: true }

/**
 * The next step of one of a site's lookups (`identify` or `updates`), as `step` is of a page: requests, then what was
 * found. `given` is what its templates see besides the answers: the hashes, or the model's `ref`. A found page off the
 * site gives none.
 */
export async function lookupStep(
  rule: Site,
  lookup: SiteLookup,
  given: Variables,
  answers: Readonly<Record<string, SiteAnswer>>,
): Promise<LookupStep> {
  const variables: Variables = { ...given, [TABLES]: rule.tables ?? {} }
  const next = await advance(rule, lookup, variables, answers)
  if (next) return next
  const page = siteUrl(rule, await render(lookup.page, variables))
  if (!page) return NONE
  const version = await text(lookup.version, variables)
  return { found: version ? { page, version } : { page } }
}

/**
 * Takes the answers so far into `variables`, makes the bindings from them, and names the requests to fetch next, whose
 * URLs may use those bindings; once every request is answered, it gives undefined. None for a failed answer or a
 * request URL off the site.
 */
async function advance(
  rule: Site,
  { requests: declared = {}, let: bindings = {} }: Pick<SitePage, 'requests' | 'let'>,
  variables: Variables,
  answers: Readonly<Record<string, SiteAnswer>>,
): Promise<{ fetch: SiteRequest[] } | typeof NONE | undefined> {
  const requests = Object.entries(declared)
  const answered = new Set<string>()
  for (const [name] of requests) {
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined
    if (!answer) continue
    if (answer.status < 200 || answer.status >= 300) return NONE
    if (tooLarge(answer.body)) throw new KernelError('refused', '网站返回的模型信息超过 8 MiB，没有读取')
    variables[name] = answer.body
    answered.add(name)
  }
  for (const [name, binding] of Object.entries(bindings)) {
    const candidates = select(variables, binding.from)
    const where = binding.where && (await filled(binding.where, variables))
    const chosen = where ? candidates.find((c) => holds(where, c)) : candidates[0]
    const value = chosen ?? (binding.fallback === 'first' ? candidates[0] : undefined)
    if (value !== undefined) variables[name] = value
  }
  const ready = requests.filter(([name, r]) => !answered.has(name) && (r.after ?? []).every((n) => answered.has(n)))
  if (!ready.length) return undefined
  const fetch = []
  for (const [name, r] of ready) {
    const url = siteUrl(rule, await render(r.url, variables))
    if (!url) return NONE
    fetch.push({ name, url })
  }
  return { fetch }
}
