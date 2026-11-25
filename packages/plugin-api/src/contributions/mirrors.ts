import { z } from 'zod'
import { defineKind, insidePlugin } from './kind'

/**
 * A URL template: `{name}` matches one path segment, `{name*}` the rest of the URL (slashes and query included). It
 * starts with https and a literal host, so a rule can never reach a host its text does not name.
 */
export interface UrlTemplate {
  readonly text: string
  /** The text before the first variable: the longer it is, the more specific the template. */
  readonly prefix: string
  readonly names: readonly string[]
  /** The variables' values when the whole of `url` fits, untouched (percent-encoding included). */
  match(url: string): Record<string, string> | undefined
  fill(values: Record<string, string>): string
  /** Whether every URL that `inner` matches fits this template too. */
  covers(inner: UrlTemplate): boolean
}

const VARIABLE = /\{([a-zA-Z][a-zA-Z0-9]*)(\*?)\}/g
const escape = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const HOST = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?\//

/**
 * Why `text` is not a valid template, or undefined. A pattern (`match`, `from`) may take its rest only at the end, and
 * holds at most one variable per path segment: two variables a split point could fall between make a URL that fails
 * to match backtrack for a time that grows by a power of their count, and these patterns come from plugin data.
 */
function templateProblem(text: string, pattern: boolean): string | undefined {
  if (!HOST.test(text)) return `${text} must start with https:// and a literal host in lower case`
  if (/[{}]/.test(text.replace(VARIABLE, ''))) return `${text} has a brace that is not a {name} or {name*}`
  const variables = [...text.matchAll(VARIABLE)]
  const names = variables.map((v) => v[1])
  if (new Set(names).size !== names.length) return `${text} names a variable twice`
  if (!pattern) return undefined
  if (variables.some((v) => v[2] && v.index + v[0].length !== text.length)) return `${text} has a {name*} before its end`
  const shared = variables.some((v, i) => {
    const next = variables[i + 1]
    return next && !/[/?#]/.test(text.slice(v.index + v[0].length, next.index))
  })
  if (shared) return `${text} has two variables in one path segment`
  return undefined
}

/** Compiles a template that `templateProblem` accepts. */
export function urlTemplate(text: string): UrlTemplate {
  const names: string[] = []
  let source = ''
  let last = 0
  for (const v of text.matchAll(VARIABLE)) {
    source += escape(text.slice(last, v.index)) + (v[2] ? '(.*)' : '([^/?#]+)')
    names.push(v[1] as string)
    last = v.index + v[0].length
  }
  const regex = new RegExp(`^${source}${escape(text.slice(last))}$`)
  const prefix = text.slice(0, text.search(/\{|$/))
  return {
    text,
    prefix,
    names,
    match(url) {
      const found = regex.exec(url)
      return found ? Object.fromEntries(names.map((name, i) => [name, found[i + 1] as string])) : undefined
    },
    fill: (values) => text.replace(VARIABLE, (_, name: string) => values[name] ?? ''),
    // The inner template's own text stands in for all its URLs: a `{name}` stays one segment that only a variable
    // can match (no literal holds a brace). A rest stands in twice, as nothing and with a slash, `?` and `#` added,
    // since it may be empty and only a rest can match those three.
    covers: (inner) =>
      ['', '/?#'].every((tail) => regex.test(inner.text.replace(VARIABLE, (all, _, rest: string) => (rest ? tail && all + tail : all)))),
  }
}

const template = (pattern: boolean) =>
  z.string().superRefine((text, ctx) => {
    const problem = templateProblem(text, pattern)
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })

const id = z.string().regex(/^[a-z0-9-]+$/, 'an id is lower case letters, digits and dashes')

const upstream = z
  .strictObject({
    id,
    name: z.string().min(1),
    /** The canonical URLs this upstream owns, e.g. `https://huggingface.co/{path*}`. */
    match: z.array(template(true)).min(1),
    /** A stable file of at least 1 MiB on the origin, used to rank mirrors for child processes. */
    probe: z.string().optional(),
  })
  .refine((u) => u.probe === undefined || u.match.some((t) => !templateProblem(t, true) && urlTemplate(t).match(u.probe ?? '')), {
    message: 'probe must be a URL this upstream matches',
    path: ['probe'],
  })

const rule = z
  .strictObject({
    /** Must lie inside the upstream's `match`; checked when the files of all plugins are combined. */
    from: template(true),
    /** Uses only names that `from` binds. */
    to: template(false),
    /** Must rewrite to `to`, so a rule is never trusted without one URL it was checked on. */
    example: z.strictObject({ from: z.string(), to: z.string() }),
  })
  .superRefine(({ from, to, example }, ctx) => {
    if (templateProblem(from, true) || templateProblem(to, false)) return
    const source = urlTemplate(from)
    const unbound = urlTemplate(to).names.filter((name) => !source.names.includes(name))
    if (unbound.length) {
      ctx.addIssue({ code: 'custom', path: ['to'], message: `${to} uses ${unbound.join(', ')}, which ${from} does not bind` })
      return
    }
    const values = source.match(example.from)
    const got = values && urlTemplate(to).fill(values)
    if (got !== example.to) {
      ctx.addIssue({
        code: 'custom',
        path: ['example'],
        message: `rule ${from}: example ${example.from} ${got ? `rewrites to ${got}, not ${example.to}` : 'does not match it'}`,
      })
    }
  })

/**
 * The variables a mirror may set for child processes. Each only points a tool at another host; a free name could set
 * `LD_PRELOAD`, `NODE_OPTIONS` or `PYTHONPATH` from a data file.
 */
const ENDPOINT = z.enum(['HF_ENDPOINT', 'PIP_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_INDEX_URL', 'UV_PYTHON_INSTALL_MIRROR'])
const originOf = (url: string) => /^https:\/\/[^/]*/.exec(url)?.[0]

const mirror = z
  .strictObject({
    id,
    name: z.string().min(1),
    /** The id of the upstream this mirror serves. */
    upstream: id,
    rewrite: z.array(rule).min(1),
    /** false: an independent copy that may hold other bytes (ModelScope `master`), used only for files with a SHA-256. */
    exact: z.boolean().default(true),
    /** Lags the origin, so each URL is confirmed before a child process is handed it. */
    partial: z.boolean().default(false),
    /** Usable as a package index (`--index-url`); false for a plain file mirror. */
    index: z.boolean().default(true),
    /** Set for child processes when this mirror is chosen for its upstream; each value is on a host `rewrite` names. */
    env: z.partialRecord(ENDPOINT, z.string()).optional(),
  })
  .superRefine(({ rewrite, env = {} }, ctx) => {
    const origins = new Set(rewrite.map((r) => originOf(r.to)))
    for (const [name, value] of Object.entries(env)) {
      const origin = originOf(value)
      if (origin && origins.has(origin) && !/\s/.test(value)) continue
      ctx.addIssue({
        code: 'custom',
        path: ['env', name],
        message: `${name} ${value} is not an https URL on a host this mirror rewrites to`,
      })
    }
  })

/** One file a manifest lists under `contributes.mirrors`. */
export const mirrorsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  upstreams: z.array(upstream).default([]),
  mirrors: z.array(mirror).default([]),
})

export type MirrorsFile = z.infer<typeof mirrorsFileSchema>
export type Upstream = MirrorsFile['upstreams'][number]
export type Mirror = MirrorsFile['mirrors'][number]

/** Mirror rules, one JSON file each (read with `mirrorsFileSchema`), so a rule update is data rather than code. */
export const mirrors = defineKind({
  schema: z
    .array(
      z
        .string()
        .regex(/\.json$/, 'a mirrors file is a .json file')
        .refine(insidePlugin, 'a mirrors file must be inside the plugin folder'),
    )
    .refine((files) => new Set(files).size === files.length, 'each mirrors file is listed once'),
  entries: (files) => files.map((file) => ({ id: file, data: { file } })),
})
