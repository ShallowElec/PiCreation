/**
 * The site kit: interprets site rules (`readSite`, plugin-api's contributions/sites.ts) with no I/O. It recognises a
 * site's model pages, names the requests a page needs round by round, and maps their answers to an offer. A rule is
 * data from a plugin and an answer comes from the network, so what they make is checked here in code whatever the rule
 * says: requests and files are https on the site's hosts, files stay inside the site's folder and are model files,
 * and hashes, sizes and kinds that are not well formed are left out.
 */
import { randomUUID } from 'node:crypto'
import type { Json, Site, SiteCondition, SitePage } from '@picreation/plugin-api'
import { first, render, select, TABLES } from '@picreation/provider-kit/template'
import { kindSchema } from '../modelLibrary'
import { MODEL_FORMATS } from '../shared/models'
import { KernelError } from '../shared/rpc'
import {
  onHosts,
  SITE_ANSWER_LIMIT,
  type SiteAnswer,
  type SiteFileOffer,
  type SiteOffer,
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

export interface KitOffer extends SiteOffer {
  files: OfferedFile[]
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

/** Whether `url` is one of the site's download addresses, whose redirect elsewhere leads to the file. */
export function isDownloadStart(rule: Site, url: string): boolean {
  return onHosts(url, rule.hosts) && (rule.downloads ?? []).some((pathname) => pattern({ pathname }).test(url))
}

/** `value` as an https URL on the site's hosts with no user name or password in it, else undefined. */
function siteUrl(rule: Site, value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null
  return url && !url.username && !url.password && onHosts(url.href, rule.hosts) ? url.href : undefined
}

/**
 * `path` inside the site's folder of the library, or undefined when it could leave that folder (absolute, `..`, a
 * drive or a backslash), has an empty or control-character segment, or is not a model file. A segment may not end in
 * a dot or a space, since Windows drops those, which makes `.. ` a `..`.
 */
function libraryPath(rule: Site, path: string | undefined): string | undefined {
  const segments = path?.split('/') ?? []
  if (!segments.length || segments.some((s) => s === '' || /[. ]$|[\\:]|\p{Cc}/u.test(s))) return undefined
  const extension = /\.[^.]+$/.exec(segments.at(-1) ?? '')?.[0].toLowerCase() ?? ''
  return Object.hasOwn(MODEL_FORMATS, extension) ? `${rule.id}/${path}` : undefined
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

type FileRule = SitePage['offer']['files']

async function offeredFile(rule: Site, spec: FileRule, item: unknown, variables: Variables, ref: Record<string, string>) {
  const name = await text(spec.name, variables)
  const url = siteUrl(rule, await render(spec.url, variables))
  const path = libraryPath(rule, await text(spec.path, variables))
  if (!name || !url || !path) return undefined
  const size = spec.size === undefined ? undefined : await render(spec.size, variables)
  const sha256 = (await text(spec.sha256, variables))?.toLowerCase()
  let kind: unknown
  for (const c of spec.kind ?? []) {
    if (!(await holdsFor(c.when, item, variables))) continue
    kind = await render(c.value, variables)
    break
  }
  const known = kindSchema.safeParse(kind)
  const file: OfferedFile = { id: randomUUID(), name, url, path, ref: { ...ref, ...(await texts(spec.ref, variables)) } }
  if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) file.size = size
  if (sha256 && /^[0-9a-f]{64}$/.test(sha256)) file.sha256 = sha256
  if (known.success) file.kind = known.data
  return file
}

/** The offer the page's answers make; undefined when they do not name a model or its page is off the site. */
async function makeOffer(rule: Site, page: SitePage, match: PageMatch, variables: Variables): Promise<KitOffer | undefined> {
  const { offer } = page
  const name = await text(offer.card.name, variables)
  const at = offer.page === undefined ? match.url : siteUrl(rule, await render(offer.page, variables))
  if (!name || !at) return undefined
  const card: KitOffer['card'] = { name }
  const cover = await text(offer.card.cover, variables)
  const base = await text(offer.card.coverBase, variables)
  const coverUrl = cover === undefined ? null : URL.parse(cover, base)
  if (coverUrl?.protocol === 'https:') card.cover = coverUrl.href
  const words = offer.card.triggerWords && (await render(offer.card.triggerWords as Json, variables))
  const triggerWords = Array.isArray(words) ? words.flatMap((w) => (typeof w === 'string' && w.trim() ? [w.trim()] : [])) : []
  if (triggerWords.length) card.triggerWords = triggerWords
  const licence = await text(offer.card.licence, variables)
  if (licence) card.licence = licence
  const notes = await text(offer.card.notes, variables)
  if (notes) card.notes = notes

  const ref = await texts(offer.ref, variables)
  const spec = offer.files
  const files: OfferedFile[] = []
  for (const item of select(variables, spec.each)) {
    const scope = { ...variables, [spec.as]: item }
    if (!(await holdsFor(spec.where, item, scope))) continue
    const file = await offeredFile(rule, spec, item, scope, ref)
    // Two files bound for one path would overwrite each other; the first keeps it.
    if (file && !files.some((f) => f.path === file.path)) files.push(file)
  }
  const made: KitOffer = { id: randomUUID(), site: rule.id, page: at, card, files }
  const architecture = await text(offer.architecture, variables)
  if (architecture) made.architecture = architecture
  const version = await text(offer.version, variables)
  if (version) made.version = version
  return made
}

const tooLarge = (body: unknown) => Buffer.byteLength(JSON.stringify(body) ?? '') > SITE_ANSWER_LIMIT

/**
 * The next step on a matched page, from the answers so far (none at first): the requests whose `after` are all
 * answered, and once every request is, the offer. A failed answer, a request URL off the site, or answers that name
 * no model give none.
 */
export async function step(rule: Site, match: PageMatch, answers: Readonly<Record<string, SiteAnswer>>): Promise<SiteStep<KitOffer>> {
  const page = rule.pages.find((p) => p.id === match.page)
  if (match.site !== rule.id || !page) throw new Error(`${match.site} ${match.page} is not a page of site ${rule.id}`)
  const variables: Variables = {
    url: match.url,
    params: match.params,
    query: Object.fromEntries(new URL(match.url).searchParams),
    [TABLES]: rule.tables ?? {},
  }
  const requests = Object.entries(page.requests ?? {})
  const answered = new Set<string>()
  for (const [name] of requests) {
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined
    if (!answer) continue
    if (answer.status < 200 || answer.status >= 300) return NONE
    if (tooLarge(answer.body)) throw new KernelError('refused', '网站返回的模型信息超过 8 MiB，没有读取')
    variables[name] = answer.body
    answered.add(name)
  }
  const ready = requests.filter(([name, r]) => !answered.has(name) && (r.after ?? []).every((n) => answered.has(n)))
  if (ready.length) {
    const fetch = []
    for (const [name, r] of ready) {
      const url = siteUrl(rule, await render(r.url, variables))
      if (!url) return NONE
      fetch.push({ name, url })
    }
    return { fetch }
  }
  for (const [name, binding] of Object.entries(page.let ?? {})) {
    const candidates = select(variables, binding.from)
    const where = binding.where && (await filled(binding.where, variables))
    const chosen = where ? candidates.find((c) => holds(where, c)) : candidates[0]
    const value = chosen ?? (binding.fallback === 'first' ? candidates[0] : undefined)
    if (value !== undefined) variables[name] = value
  }
  const offer = await makeOffer(rule, page, match, variables)
  return offer ? { offer } : NONE
}
