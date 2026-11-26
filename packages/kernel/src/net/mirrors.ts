/**
 * Mirror rules from every plugin, combined, and the expansion of a canonical URL into the sources a download may use.
 * Pure: choosing among the sources by speed and failing over belong to the transport and its health record.
 */
import { urlTemplate, type Mirror, type MirrorsFile, type Upstream, type UrlTemplate } from '@picreation/plugin-api'
import type { NetSettings } from '../shared/models'

export interface RuleUpstream extends Omit<Upstream, 'match'> {
  match: UrlTemplate[]
}

export interface RuleMirror extends Omit<Mirror, 'rewrite'> {
  rewrite: { from: UrlTemplate; to: UrlTemplate }[]
}

export interface MirrorRules {
  /** In load order. */
  upstreams: RuleUpstream[]
  mirrors: RuleMirror[]
  /** Declarations left out, and why. */
  problems: string[]
}

export type MirrorSettings = Pick<NetSettings, 'mirrors' | 'picks'>

export interface Candidate {
  url: string
  /** The mirror's id, or the canonical URL's host when the origin serves. */
  via: string
  mirror?: { id: string; name: string }
  /** false for a loose mirror, whose bytes only a SHA-256 can vouch for. */
  exact: boolean
  /** The canonical URL's origin: the headers scoped to it go to this candidate only when it is that origin. */
  origin: string
}

/** Combines the mirrors files of all plugins, in load order; on a duplicate id the first declaration wins. */
export function compile(files: { plugin: string; file: MirrorsFile }[]): MirrorRules {
  const problems: string[] = []
  const upstreams: RuleUpstream[] = []
  const owners = new Map<string, string>()
  const unique = (what: string, id: string, plugin: string) => {
    const key = `${what} ${id}`
    const owner = owners.get(key)
    if (owner) problems.push(`${plugin}: ${key} is already declared by ${owner}`)
    else owners.set(key, plugin)
    return !owner
  }
  for (const { plugin, file } of files) {
    for (const u of file.upstreams) {
      if (unique('upstream', u.id, plugin)) upstreams.push({ ...u, match: u.match.map(urlTemplate) })
    }
  }
  // Mirrors are read after every upstream, since a plugin may add a mirror to an upstream another plugin declares.
  const mirrors: RuleMirror[] = []
  for (const { plugin, file } of files) {
    for (const m of file.mirrors) {
      const upstream = upstreams.find((u) => u.id === m.upstream)
      if (!upstream) {
        problems.push(`${plugin}: mirror ${m.id} serves upstream ${m.upstream}, which no plugin declares`)
        continue
      }
      if (!unique('mirror', m.id, plugin)) continue
      // A rule reaching past its upstream would let a plugin redirect URLs of a site it never named.
      const rewrite = m.rewrite.flatMap(({ from, to }) => {
        const rule = { from: urlTemplate(from), to: urlTemplate(to) }
        if (upstream.match.some((t) => t.covers(rule.from))) return [rule]
        problems.push(`${plugin}: mirror ${m.id} rewrites ${from}, which upstream ${upstream.id} does not match`)
        return []
      })
      if (rewrite.length) mirrors.push({ ...m, rewrite })
    }
  }
  return { upstreams, mirrors, problems }
}

/** The upstreams that own `url`, most specific (longest literal prefix) first. */
export function upstreamsOf(url: string, rules: MirrorRules): RuleUpstream[] {
  return rules.upstreams
    .map((upstream) => ({
      upstream,
      prefix: Math.max(-1, ...upstream.match.filter((t) => t.match(url)).map((t) => t.prefix.length)),
    }))
    .filter(({ prefix }) => prefix >= 0)
    .sort((a, b) => b.prefix - a.prefix)
    .map(({ upstream }) => upstream)
}

/**
 * The upstreams that own every URL of `upstream`: itself first, then those around it, most specific first. It is the
 * chain `upstreamsOf` gives a URL of `upstream` that no other upstream inside it owns.
 */
export function enclosing(upstream: RuleUpstream, rules: MirrorRules): RuleUpstream[] {
  const specificity = (u: RuleUpstream) => Math.max(...u.match.map((t) => t.prefix.length))
  const around = rules.upstreams.filter(
    (u) => u !== upstream && upstream.match.every((inner) => u.match.some((outer) => outer.covers(inner))),
  )
  return [upstream, ...around.sort((a, b) => specificity(b) - specificity(a))]
}

/** `url` as `mirror` serves it, or undefined when none of its rules covers it. */
export function rewriteWith(mirror: RuleMirror, url: string): string | undefined {
  for (const { from, to } of mirror.rewrite) {
    const values = from.match(url)
    if (values) return to.fill(values)
  }
  return undefined
}

function through(mirror: RuleMirror, url: string, origin: string): Candidate | undefined {
  const rewritten = rewriteWith(mirror, url)
  if (rewritten === undefined) return undefined
  return { url: rewritten, via: mirror.id, mirror: { id: mirror.id, name: mirror.name }, exact: mirror.exact, origin }
}

/**
 * The user's choice for the most specific of `upstreams` (a chain, most specific first) that has one among `mirrors`;
 * downloads and processes both choose by it. A pick names `origin` or an exact mirror of that upstream or of one around
 * it, as the settings offer them: Python's row lists GitHub's mirrors too. A loose mirror cannot be picked, since only a
 * SHA-256 makes its bytes safe, and a pick not among `mirrors` is ignored.
 */
export function pickFor(
  upstreams: RuleUpstream[],
  mirrors: RuleMirror[],
  picks: Record<string, string>,
): RuleMirror | 'origin' | undefined {
  for (const [i, upstream] of upstreams.entries()) {
    const pick = picks[upstream.id]
    if (pick === 'origin') return pick
    const outward = upstreams.slice(i)
    const mirror = mirrors.find((m) => m.id === pick && m.exact && outward.some((u) => u.id === m.upstream))
    if (mirror) return mirror
  }
  return undefined
}

/**
 * The sources for a file, in the order to try them before any speed is known. Each canonical URL expands in the order
 * given. A picked mirror comes first, then the canonical URLs; in auto, third-party mirrors join only for a file whose
 * SHA-256 is known, or that the caller `checked` another way (a signature), since the bytes a mirror serves are trusted
 * only once they are checked, and loose ones come last.
 */
export function expand(
  urls: string[],
  rules: MirrorRules,
  settings: MirrorSettings,
  file: { sha256?: string; checked?: boolean },
): Candidate[] {
  const picked: Candidate[] = []
  const canonical: Candidate[] = []
  const exact: Candidate[] = []
  const loose: Candidate[] = []
  for (const url of urls) {
    const { origin, host } = new URL(url)
    canonical.push({ url, via: host, exact: true, origin })
    if (settings.mirrors === 'off') continue
    const upstreams = upstreamsOf(url, rules)
    const pick = pickFor(upstreams, rules.mirrors, settings.picks)
    if (pick === 'origin') continue
    if (pick) {
      const candidate = through(pick, url, origin)
      if (candidate) picked.push(candidate)
      continue
    }
    if (!file.sha256 && !file.checked) continue
    for (const upstream of upstreams) {
      for (const mirror of rules.mirrors.filter((m) => m.upstream === upstream.id)) {
        const candidate = through(mirror, url, origin)
        if (candidate) (candidate.exact ? exact : loose).push(candidate)
      }
    }
  }
  const seen = new Set<string>()
  return [...picked, ...canonical, ...exact, ...loose].filter(({ url }) => !seen.has(url) && seen.add(url))
}
