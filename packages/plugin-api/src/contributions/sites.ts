/**
 * Model sites as data: how the app recognises a site's model pages, which of the site's API requests describe the
 * model on one, and how their answers map to the files it offers and the card the library keeps. The kernel's site kit
 * (`packages/kernel/src/sites/kit.ts`) interprets a rule and checks what it makes, so a site is added or fixed as data.
 *
 * Templates are provider-kit's: `{{name}}` with filters such as `{{name|uri}}` (listed at `render` in its
 * template.ts). They see `url` (the page), `params` (the groups the page's `match` captured, decoded), `query` (the
 * page's query parameters), each request's answer by the request's name once it is in, and each `let` binding, made
 * from the answers in before each round of requests, so a later round's request can use one. Paths are dotted keys with `[]` for every item of an array. A condition maps paths, read from the item
 * under test, to what each must be: a value, one of a list, or `{ lte, gte, exists }`. A value may be a template; one
 * that has no value never holds.
 */
import { z } from 'zod'
import { explainIssues } from '../issues'
import { TEMPLATE_EXPRESSION, TEMPLATE_FILTER, TEMPLATE_FILTERS } from '../template'
import { httpsUrl, jsonFiles, pluginImage } from './kind'

// plugin-api is built for no particular runtime; URLPattern is global in Node 24+, Electron and the browsers.
declare const URLPattern: new (init: Record<string, string>) => object

const compiles = (init: Record<string, string>) => {
  try {
    new URLPattern(init)
    return true
  } catch {
    return false
  }
}

const id = z.string().regex(/^[a-z0-9-]+$/, 'an id is lower case letters, digits and dashes')
/** What a template can name: no dashes or dots, which a path reads differently, and never `__proto__`. */
const name = z.string().regex(/^[A-Za-z]\w*$/, 'a name is letters, digits and _, starting with a letter')
const hostname = z.string().regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'a host is a domain name in lower case, such as civitai.com')
const path = z.string().regex(/^[\w$-]+(\[\])?(\.[\w$-]+(\[\])?)*$/, 'a path is dotted keys, with [] for each item of an array')
const template = z.string()
const scalar = z.union([z.string(), z.number(), z.boolean()])

const condition = z.record(
  path,
  z.union([
    scalar,
    z.array(scalar),
    z.strictObject({ lte: z.number().optional(), gte: z.number().optional(), exists: z.boolean().optional() }),
  ]),
)

const pattern = z
  .strictObject({ hostname: z.string(), pathname: z.string(), search: z.string().optional() })
  .refine(compiles, 'match is not a URL pattern')

const request = z.strictObject({
  url: template,
  /** Requests whose answers this one's URL needs; they are fetched in an earlier round. */
  after: z.array(name).optional(),
})

const binding = z.strictObject({
  /** The candidates; the binding is the first that `where` holds for. */
  from: path,
  where: condition.optional(),
  /** When no candidate fits: `first` takes the first candidate, `none` (the default) leaves the binding without a value. */
  fallback: z.enum(['first', 'none']).optional(),
})

const file = z.strictObject({
  /** One file per item at this path, which the file's templates see as `as`. */
  each: path,
  as: name,
  where: condition.optional(),
  /** What the user picks the file by. */
  name: template,
  /** Where it goes inside the site's folder of the library (`<site id>/` is put before it). */
  path: template,
  url: template,
  /** Exact bytes; leave it out when the site rounds sizes. */
  size: template.optional(),
  sha256: template.optional(),
  /** The library kind of the file: the value of the first case whose `when` holds for the item. */
  kind: z.array(z.strictObject({ when: condition.optional(), value: template })).optional(),
  /** Added to the offer's `ref` for this file. */
  ref: z.record(z.string().min(1), template).optional(),
})

const offer = z.strictObject({
  /** The model's page as the library keeps it; the page that was matched when absent. */
  page: template.optional(),
  /** What a newer version of the model would differ in, such as a version id or a file's hash. */
  version: template.optional(),
  /** What finds the model on the site again, such as its repo and revision. */
  ref: z.record(z.string().min(1), template).optional(),
  card: z.strictObject({
    name: template,
    cover: template.optional(),
    /** What a relative cover is resolved against. */
    coverBase: template.optional(),
    /** Blank words are left out. */
    triggerWords: z.array(z.union([template, z.strictObject({ $each: z.string().regex(/^\w+(\.\w+)*$/), do: template })])).optional(),
    licence: template.optional(),
    notes: template.optional(),
  }),
  architecture: template.optional(),
  files: file,
  /**
   * Files that are one model together, offered beside the files to also be downloaded as one: `diffusers`, a folder
   * below the site's folder with `model_index.json` and its component folders, those with a config such as `config.json`;
   * `shards`, weights split in parts (`model-00001-of-00002.safetensors`) with their index. A group may hold the configs and tokenizer files such a model needs (`.json`, `.txt`, `.model`)
   * and weights in `.bin`, which are never offered alone.
   */
  groups: z.array(z.enum(['diffusers', 'shards'])).optional(),
})

/**
 * A model an example picture was made with: `kind` is `model`, `lora` or `vae` (else the item is left out), `weight`
 * a LoRA's, and what tells which model it is: a file's hash, or what the site's `resolve` lookup finds its page by.
 */
const resource = z.strictObject({
  each: path,
  as: name,
  where: condition.optional(),
  name: template,
  kind: template,
  weight: template.optional(),
  sha256: template.optional(),
  autov2: template.optional(),
  ref: z.record(z.string().min(1), template).optional(),
})

/**
 * Pictures made with the model, each with what made it, to make one again: one per item at `each` that `where` holds
 * for, which the templates see as `as`. Only pictures the site rates safe belong here, and `where` says which those
 * are. A picture without a prompt is left out. `size` is `<width>x<height>`, which `width` and `height` override.
 */
const examples = z.strictObject({
  each: path,
  as: name,
  where: condition.optional(),
  picture: template,
  fields: z.strictObject({
    prompt: template,
    negative: template.optional(),
    seed: template.optional(),
    steps: template.optional(),
    cfg: template.optional(),
    sampler: template.optional(),
    scheduler: template.optional(),
    size: template.optional(),
    width: template.optional(),
    height: template.optional(),
  }),
  /** Where the models it was made with are listed, tried in order: the first that lists any counts, as a site may list them in more than one way. */
  resources: z.array(resource).optional(),
})

const page = z.strictObject({
  id,
  /** A URLPattern init; the protocol is always https and the host must be one of the site's `hosts`. */
  match: pattern,
  /** Values of `match` groups that are not a model's page, such as a site's own first path segments. */
  except: z.record(z.string(), z.array(z.string())).optional(),
  requests: z.record(name, request).optional(),
  let: z.record(name, binding).optional(),
  /** What the page offers; a page without one has `capture` instead, or, on a site with a hook, leaves the offer to it. */
  offer: offer.optional(),
  /**
   * For a site with no API that describes a model: the page has no requests and no offer, and a download the site
   * itself starts there, from one of the site's `downloads` paths, goes to the app's queue instead of the browser's.
   */
  capture: z.literal(true).optional(),
  /** Pictures made with the model the page offers, which the app can make again. */
  examples: examples.optional(),
})

/**
 * A lookup of a model on the site away from its pages: requests and bindings as a page has, then the model's page,
 * which the kernel reads as any page of the site, and the version the model is at there. `identify` templates see
 * `sha256` and `autov2`, a file's hash (`sha256` is missing when only the short one is known); `updates` templates see
 * `ref`, what the model's offer had as `ref` when it was downloaded; `resolve` templates see `ref`, what an example
 * picture's resource names its model by.
 */
const lookup = z.strictObject({
  requests: z.record(name, request),
  let: z.record(name, binding).optional(),
  /** For `updates`, the newest version's page as its offer names it, by which the library knows it once downloaded. */
  page: template,
  /** What the newest version differs in: the value the offer's `version` gave, or the file's SHA-256. */
  version: template.optional(),
})

/** The variables templates of pages or lookups see, which a request or binding cannot take the name of. */
const RESERVED = ['url', 'params', 'query', 'sha256', 'autov2', 'ref']
/** The most rounds of requests a page may take, so a page never keeps a window fetching. */
const MAX_ROUNDS = 4

/** How many rounds `requests` take; Infinity when some wait for each other. */
function rounds(requests: Record<string, { after?: string[] | undefined }>): number {
  const depth = new Map<string, number>()
  const visit = (at: string, trail: Set<string>): number => {
    const known = depth.get(at)
    if (known !== undefined) return known
    if (trail.has(at)) return Infinity
    trail.add(at)
    const before = (requests[at]?.after ?? []).filter((n) => Object.hasOwn(requests, n)).map((n) => visit(n, trail))
    trail.delete(at)
    const d = 1 + Math.max(0, ...before)
    depth.set(at, d)
    return d
  }
  return Math.max(0, ...Object.keys(requests).map((n) => visit(n, new Set())))
}

/** Every string in a value, to check the templates among them. */
const strings = (value: unknown): string[] =>
  typeof value === 'string' ? [value] : value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : []

const EXPRESSIONS = new RegExp(TEMPLATE_EXPRESSION, 'g')
const FILTER = new RegExp(TEMPLATE_FILTER, 'g')

/**
 * Why a string's templates cannot be rendered, or undefined. `render` throws on a filter it does not know, and leaves
 * a `{{` it cannot read as literal text, which would then go out inside a request's URL.
 */
function templateProblem(text: string, tables: Record<string, unknown>): string | undefined {
  for (const [, , filters = ''] of text.matchAll(EXPRESSIONS))
    for (const [, filter = '', argument = ''] of filters.matchAll(FILTER)) {
      if (!TEMPLATE_FILTERS.includes(filter)) return `${text} uses filter ${filter}, which templates do not have`
      if (filter === 'table' && !Object.hasOwn(tables, argument.trim()))
        return `${text} uses table ${argument.trim()}, which tables does not have`
    }
  if (text.replace(EXPRESSIONS, '').includes('{{')) return `${text} has a {{ that is not a {{name}} with known filters`
  return undefined
}

const siteSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    /** Also the library's folder for its files: `<id>/`. */
    id,
    name: z.string().min(1),
    /** What the app shows the site by, a file of the plugin's named from the plugin folder; its initial without one. */
    icon: pluginImage.optional(),
    home: httpsUrl,
    /** The site's own hosts, subdomains included: the only hosts its files, requests and sign-in tokens may be on. */
    hosts: z.array(hostname).min(1),
    /** Other hosts its window may go to, to sign in. */
    signIn: z.array(hostname).optional(),
    /** URLPattern pathnames on `hosts` that answer with a file, by a redirect to wherever it is stored. */
    downloads: z.array(z.string().refine((p) => compiles({ pathname: p }), 'a download path is not a URL pattern')).optional(),
    /** How a request signs in with the plugin's credential, e.g. header `Authorization`, value `Bearer {{token}}`. */
    auth: z
      .strictObject({
        credential: z.string().min(1),
        header: z.string().regex(/^[A-Za-z0-9-]+$/),
        value: template,
        help: httpsUrl.optional(),
      })
      .optional(),
    /** Value maps the `table:<name>` filter looks values up in, such as a site's base models to architectures. */
    tables: z.record(name, z.record(z.string(), z.string())).optional(),
    pages: z.array(page).min(1),
    /** Finds a model's page by a file's hash; the kernel asks only when the user asks which model a file is. */
    identify: lookup.optional(),
    /** Finds the newest version of a model downloaded from the site, by its `ref`. */
    updates: lookup.extend({ version: template }).optional(),
    /** Finds the page of a model an example picture was made with, by the resource's `ref`. */
    resolve: lookup.optional(),
    /**
     * The plugin's host code makes each page's offer from its answers and what its `offer` maps them to
     * (`context.sites.hook`, plugin-api's sites.ts), for a site whose answers the mapping cannot say; the kit checks
     * what the hook makes as it checks a mapped offer.
     */
    hook: z.boolean().optional(),
  })
  .superRefine((site, ctx) => {
    const problem = (message: string, ...at: (string | number)[]) => ctx.addIssue({ code: 'custom', message, path: at })
    if (new Set(site.pages.map((p) => p.id)).size !== site.pages.length) problem('each page has an id of its own', 'pages')
    const steps = ({ requests = {}, let: bindings = {} }: Pick<SitePage, 'requests' | 'let'>, ...at: (string | number)[]) => {
      const names = [...Object.keys(requests), ...Object.keys(bindings)]
      for (const taken of names.filter((n, i) => RESERVED.includes(n) || names.indexOf(n) !== i))
        problem(`${taken} is a reserved name or names a request and a binding both`, ...at)
      for (const [request, { after = [] }] of Object.entries(requests))
        for (const wanted of after.filter((n) => !Object.hasOwn(requests, n)))
          problem(`request ${request} comes after ${wanted}, which is not a request of this page or lookup`, ...at, 'requests', request)
      if (rounds(requests) > MAX_ROUNDS)
        problem(`its requests take more than ${MAX_ROUNDS} rounds, or wait for each other`, ...at, 'requests')
    }
    site.pages.forEach((page, i) => {
      steps(page, 'pages', i)
      const capture = page.capture === true
      const offers = page.offer !== undefined || (site.hook === true && !capture)
      if (capture === offers || (capture && (page.requests || page.let)))
        problem(
          'a page has an offer, or capture with no requests and no bindings; only a site with a hook may leave a page with neither',
          'pages',
          i,
        )
      if (capture && !site.downloads?.length) problem('a site with a capture page names its downloads', 'downloads')
    })
    if (site.identify) steps(site.identify, 'identify')
    if (site.updates) steps(site.updates, 'updates')
    if (site.resolve) steps(site.resolve, 'resolve')
    for (const text of strings([site.pages, site.auth, site.identify, site.updates, site.resolve])) {
      const wrong = templateProblem(text, site.tables ?? {})
      if (wrong) problem(wrong)
    }
  })

export type Site = z.infer<typeof siteSchema>
export type SitePage = Site['pages'][number]
export type SiteCondition = z.infer<typeof condition>
export type SiteLookup = z.infer<typeof lookup>

/** A site file read and checked, or why it cannot be used. */
export function readSite(json: unknown): { ok: true; site: Site } | { ok: false; reason: string } {
  const parsed = siteSchema.safeParse(json)
  return parsed.success ? { ok: true, site: parsed.data } : { ok: false, reason: explainIssues(parsed.error) }
}

/** Model site rules, one JSON file each (read with `readSite`). */
export const sites = jsonFiles('site')
