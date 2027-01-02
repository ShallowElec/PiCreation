/**
 * The one way the kernel's downloads reach the internet. A caller names a file by its canonical URLs; the mirror rules
 * and the user's settings turn them into the sources to try, the health record routes each request to a good one, and
 * every transfer shares the proxy and the bandwidth limit. Which copy served the file comes back with it, so callers
 * keep and show canonical URLs. The processes the app starts get the proxy, and the mirror for each upstream they
 * reach, from here too, chosen on the same measurements.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { download, NO_PROXY, scopedFetch, useProxy, type Route, type Source } from '../download'
import { statusProblem } from '../shared/http'
import type { NetSettings, UpstreamStatus } from '../shared/models'
import { KernelError } from '../shared/rpc'
import { isPublicAddress } from './address'
import { Health } from './health'
import {
  enclosing,
  expand,
  pickFor,
  rewriteWith,
  upstreamsOf,
  type Candidate,
  type MirrorRules,
  type MirrorSettings,
  type RuleMirror,
  type RuleUpstream,
} from './mirrors'

export interface NetRequest {
  /** Canonical copies of one file, in order of preference. */
  urls: string[]
  /** By origin: sent only to that origin, never to a mirror, and no more once a redirect leaves it. */
  headers?: Record<string, Record<string, string>>
  size?: number
  sha256?: string
}

export interface Progress {
  /** On disk so far. */
  bytes: number
  total?: number
  bytesPerSecond?: number
  etaSeconds?: number
  /** The name of the mirror that delivered most so far; absent while a canonical URL does. */
  via?: string
  /** The source that delivered most so far: a mirror's id and name, or a canonical URL's host as both. */
  source?: { id: string; name: string }
}

/** How a download runs, beyond what the chunked downloader takes. */
export interface TransferOptions {
  chunk?: number
  /**
   * Sources not to use, by id (`Progress.source`), such as the one whose bytes failed their SHA-256 last time. When
   * that leaves none, every source is tried: the one avoided may serve good bytes this time, and there is no other.
   */
  avoid?: readonly string[]
  verifying?(): void
}

/** Who delivered a file. */
export interface Served {
  url: string
  /** Set when a mirror did. */
  mirror?: { id: string; name: string }
}

export interface NetFetchInit {
  method?: string
  /** Sent only to the URL's own origin. */
  headers?: Record<string, string>
  body?: string | Uint8Array<ArrayBuffer>
  signal?: AbortSignal
  /** Covers the answer's body too. */
  timeoutMs?: number
  /**
   * Whether mirrors may answer. Off by default: metadata such as hashes and versions must come from the origin, or a
   * mirror could vouch for its own bytes. On only for an answer the caller checks itself, by a signature.
   */
  mirrors?: boolean
  /**
   * Only https on the public internet, for a URL someone else chose, such as a page an agent reads: a URL, or a
   * redirect, whose host is or resolves to an address of this machine or of a private or reserved network is refused
   * before it is asked.
   */
  publicOnly?: boolean
  /**
   * Called before each request goes out, the first and every redirect hop, before its host is even resolved, since a
   * lookup already tells the name's DNS server what is in the name. A KernelError it throws ends the fetch, as a refused
   * address does. Its time does not count toward `timeoutMs`, which starts again once it returns: it may wait on the
   * person.
   */
  beforeRequest?(url: URL): Promise<void>
}

export interface NetDeps {
  rules(): Promise<MirrorRules>
  settings(): NetSettings
  /** The status changed other than by a download's progress, which the queue passes on with its own. */
  changed?(status: UpstreamStatus[]): void
  /** Hears why the status could not be told: the rules could not be read. */
  error(message: string): void
  health?: Health
  fetch?: typeof fetch
  /** The addresses a host name resolves to. */
  lookup?(host: string): Promise<string[]>
  now?(): number
  sleep?(ms: number): Promise<void>
}

/** Speed is measured over at least this long, in ms, so it does not jump with every piece. */
const SPEED_MS = 1000
/** A metadata request answers within seconds on a working line; one that takes longer is better retried by the user. */
const FETCH_TIMEOUT = 20_000
const NONE: ReadonlyMap<Source, number> = new Map()
/** Keeps a request on its canonical URLs, even past a mirror the user picked. */
const ORIGIN_ONLY: MirrorSettings = { mirrors: 'off', picks: {} }
/**
 * How much faster than the origin a mirror must be before a process is sent to it in auto. A process installs what it
 * is told, mostly without a hash the app knows, so it leaves the origin only for a clear win.
 */
const MARGIN = 2
/** A partial mirror that has a file says so at once; waiting longer would hold up the process more than the origin. */
const CONFIRM_TIMEOUT = 5000
/** The origin's entry in a status, under its UI name. */
const ORIGIN = { id: 'origin', name: '官方' }

/** A download under way, as the status names its source: its first URL's most specific upstream, and that source's id. */
interface Using {
  upstream: string | undefined
  source?: string | undefined
}

/** What a process takes from a mirror: files, a package index (`--index-url`), or variables that cover every URL. */
type Use = 'file' | 'index' | 'env'

export class Net {
  readonly #deps: NetDeps
  readonly #health: Health
  readonly #fetch: typeof fetch
  readonly #lookup: (host: string) => Promise<string[]>
  readonly #now: () => number
  readonly #sleep: (ms: number) => Promise<void>
  /** Bytes per second all transfers share; 0 for no limit. */
  #bandwidth = 0
  /** Bytes that may be received now without going over the limit; below 0, the debt to wait off. */
  #allowance = 0
  #refilled: number
  /** The rules last read, for a status that must answer at once. */
  #rules: MirrorRules | undefined
  #announcing = false
  /** The downloads under way, each with its upstream and the source it comes from once one has delivered. */
  readonly #using = new Set<Using>()
  /** Asked for while a telling was under way, so the rules it reads may already be old. */
  #again = false

  constructor(deps: NetDeps) {
    this.#deps = deps
    this.#fetch = deps.fetch ?? fetch
    this.#lookup = deps.lookup ?? (async (host) => (await lookup(host, { all: true })).map((a) => a.address))
    this.#health = deps.health ?? new Health({ fetch: this.#fetch })
    this.#now = deps.now ?? Date.now
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.#refilled = this.#now()
  }

  /** Puts the proxy and the bandwidth limit of the settings to work; called at start and after every change. */
  apply(): void {
    const { proxy, bandwidth } = this.#deps.settings()
    useProxy(proxy)
    this.#bandwidth = bandwidth
    this.#allowance = Math.min(this.#allowance, bandwidth)
  }

  /**
   * Fetches a file to `target`, resuming its part file, from the sources its URLs expand to. Mirrors are chosen anew
   * on every call, so a resumed download follows the rules and settings of now. Resolves with who delivered it.
   */
  async download(
    request: NetRequest & { target: string },
    signal: AbortSignal,
    progress: (p: Progress) => void,
    { avoid = [], ...options }: TransferOptions = {},
  ): Promise<Served> {
    const candidates = await this.#sources(request.urls, request.headers, request)
    const all = [...candidates.keys()]
    const others = all.filter((s) => !avoid.includes(s.via))
    const sources = others.length > 0 ? others : all
    const route = await this.#health.route(sources, request, signal)
    // The source that delivered most so far, else the one asked last: a whole-file transfer reports only once done.
    const delivered = new Map<Source, number>()
    let asked: Source | undefined
    const leading = () => [...delivered].sort((a, b) => b[1] - a[1])[0]?.[0] ?? asked
    const tracked: Route = {
      pick(inFlight, failed) {
        const source = route.pick(inFlight, failed)
        if (source) asked = source
        return source
      },
      report(sample) {
        if (sample.ok) delivered.set(sample.source, (delivered.get(sample.source) ?? 0) + sample.bytes)
        route.report(sample)
      },
    }
    // The source 当前 names for the upstream while this runs, as the download's row names it (`Progress.source`).
    const using: Using = { upstream: upstreamsOf(request.urls[0]!, this.#rules!)[0]?.id }
    this.#using.add(using)
    let meter: { at: number; bytes: number } | undefined
    let bytesPerSecond: number | undefined
    let first: number | undefined
    const received = (bytes: number, total = request.size) => {
      const now = this.#now()
      // Discarding a corrupt partial file is not a negative transfer or a measurement of the next attempt.
      if (bytes === 0) {
        first = undefined
        meter = undefined
        bytesPerSecond = undefined
      }
      first ??= bytes
      // Metered from the first byte fetched: what was on disk already is told at once, and the time to connect after
      // it is no measure of the speed.
      if (!meter || meter.bytes === first) meter = { at: now, bytes }
      else if (now - meter.at >= SPEED_MS) {
        bytesPerSecond = ((bytes - meter.bytes) * 1000) / (now - meter.at)
        meter = { at: now, bytes }
      }
      const at = leading()
      const via = at && candidates.get(at)?.mirror?.name
      const source = at && (candidates.get(at)?.mirror?.id ?? ORIGIN.id)
      if (source !== using.source) {
        using.source = source
        this.#announce()
      }
      progress({
        bytes,
        ...(total !== undefined ? { total } : {}),
        ...(bytesPerSecond ? { bytesPerSecond } : {}),
        ...(bytesPerSecond && total ? { etaSeconds: Math.max(0, (total - bytes) / bytesPerSecond) } : {}),
        ...(via ? { via } : {}),
        ...(at ? { source: { id: at.via, name: via || at.via } } : {}),
      })
    }
    const { served } = await download(
      {
        sources,
        target: request.target,
        ...(request.size !== undefined ? { size: request.size } : {}),
        ...(request.sha256 ? { sha256: request.sha256 } : {}),
      },
      signal,
      received,
      { ...options, route: tracked, throttle: (bytes) => this.#throttle(bytes) },
    ).finally(() => {
      this.#using.delete(using)
      if (using.source) this.#announce()
    })
    const mirror = candidates.get(served)?.mirror
    return { url: served.url, ...(mirror ? { mirror } : {}) }
  }

  /**
   * One HTTP request through the proxy, to the URL's origin unless `mirrors` is on; then the sources are tried in the
   * health record's order until one answers ok. When none does, the first answer comes back, else the last error.
   */
  async fetch(url: string, init: NetFetchInit = {}): Promise<Response> {
    const { mirrors = false, publicOnly = false, timeoutMs = FETCH_TIMEOUT, signal, headers, method, body, beforeRequest } = init
    const timeout = new AbortController()
    let clock: ReturnType<typeof setTimeout> | undefined
    const start = () => {
      // Unref'd, as the timeout covers the body too and so outlives this call; it must not keep the kernel up.
      clock = setTimeout(() => timeout.abort(new DOMException('The operation timed out.', 'TimeoutError')), timeoutMs).unref()
    }
    start()
    const abort = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    const scoped = headers && { [new URL(url).origin]: headers }
    const sources = await this.#sources([url], scoped, { checked: true }, mirrors ? undefined : ORIGIN_ONLY)
    const route = await this.#health.route([...sources.keys()], {}, abort)
    const base = publicOnly ? this.#publicFetch : this.#fetch
    const fetcher: typeof fetch = beforeRequest
      ? async (input, hop) => {
          clearTimeout(clock)
          try {
            await beforeRequest(new URL(input instanceof Request ? input.url : input))
          } finally {
            start()
          }
          return base(input, hop)
        }
      : base
    const tried = new Set<Source>()
    let answer: Response | undefined
    let error: unknown
    for (let source = route.pick(NONE, tried); source; source = route.pick(NONE, tried)) {
      tried.add(source)
      const started = this.#now()
      try {
        const { response } = await scopedFetch(
          source.url,
          { signal: abort, ...(method ? { method } : {}), ...(body !== undefined ? { body } : {}) },
          source.headers,
          fetcher,
        )
        route.report({ source, ok: response.ok, bytes: 0, ms: this.#now() - started, status: response.status })
        if (response.ok) {
          await answer?.body?.cancel()
          return response
        }
        if (answer) await response.body?.cancel()
        else answer = response
      } catch (failure) {
        // A refused address says nothing of how the host is doing, and no other source makes it allowed.
        if (abort.aborted || failure instanceof KernelError) throw failure
        route.report({ source, ok: false, bytes: 0, ms: this.#now() - started })
        error = failure
      }
    }
    if (answer) return answer
    throw error
  }

  /** `fetch` for `publicOnly`; every hop of a redirect comes through it, so none can lead back into a private network. */
  readonly #publicFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol !== 'https:') throw new KernelError('forbidden', `只能读取 https 地址，${url.href} 不是`)
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    // Checked when asked, so a name that resolves elsewhere a moment later is not caught; a proxy resolves on its side.
    let addresses: string[]
    try {
      addresses = isIP(host) ? [host] : await this.#lookup(host)
    } catch {
      // A proxy may still reach a name this machine cannot resolve, so the host is unchecked, not down.
      throw new KernelError('unavailable', `本机解析不了 ${url.hostname}，无法确认它不是内网地址，不能读取`)
    }
    const inside = addresses.find((address) => !isPublicAddress(address))
    if (inside !== undefined) throw new KernelError('forbidden', `${url.host} 指向本机或内网地址 ${inside}，不能读取`)
    return this.#fetch(input, init)
  }

  /** The JSON answer to a request as `fetch` makes it; an answer that is not ok is an error naming the host. */
  async json<T>(url: string, init?: NetFetchInit): Promise<T> {
    const response = await this.fetch(url, init)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(statusProblem(new URL(url).host, response.status))
    }
    return (await response.json()) as T
  }

  /**
   * The sources `urls` expand to under the rules of now and `settings`, by default the user's, each with the candidate
   * it came from.
   */
  async #sources(
    urls: string[],
    headers: Record<string, Record<string, string>> | undefined,
    file: { sha256?: string; checked?: boolean },
    settings?: MirrorSettings,
  ): Promise<Map<Source, Candidate>> {
    const rules = await this.#rulesNow()
    const { mirrors, picks } = settings ?? this.#deps.settings()
    return new Map(
      expand(urls, rules, { mirrors, picks }, file).map((candidate) => {
        // A mirror is a third party: a credential for the origin must never reach it.
        const own = candidate.mirror ? undefined : headers?.[candidate.origin]
        const source: Source = {
          url: candidate.url,
          via: candidate.via,
          ...(own ? { headers: own } : {}),
          ...(candidate.exact ? {} : { loose: true }),
        }
        return [source, candidate]
      }),
    )
  }

  /**
   * The variables a process that reaches `upstreams` (ids such as `pypi` or `huggingface`) needs besides its own: the
   * proxy, and the `env` of the mirror chosen for each upstream. An unknown id adds nothing.
   */
  async env(upstreams: string[]): Promise<Record<string, string>> {
    const env = this.#proxyEnv()
    const rules = await this.#rulesNow()
    const chosen = await Promise.all(
      upstreams.map(async (id) => {
        const upstream = rules.upstreams.find((u) => u.id === id)
        return upstream && this.#choose(enclosing(upstream, rules), rules, 'env')
      }),
    )
    for (const mirror of chosen) Object.assign(env, mirror?.env)
    return env
  }

  /**
   * The URL to hand a process for the canonical `url`: as the mirror chosen for the upstreams that own it serves it, or
   * `url` itself when that is the origin, no rule of the mirror covers it, or a partial mirror lacks it.
   */
  async resolve(url: string, use: 'file' | 'index' = 'file'): Promise<string> {
    const rules = await this.#rulesNow()
    const { match, back } = folder(url, use)
    const chain = upstreamsOf(match, rules)
    const mirror = chain.length > 0 ? await this.#choose(chain, rules, use) : undefined
    const rewritten = mirror && (await this.#serves(mirror, match, use))
    return rewritten ? back(rewritten) : url
  }

  /** The id of the most specific upstream that owns the canonical `url`, whose status says where its files come from now. */
  async upstreamOf(url: string): Promise<string | undefined> {
    return upstreamsOf(url, await this.#rulesNow())[0]?.id
  }

  /**
   * The index URLs to try for `canonicalIndex` (e.g. `https://pypi.org/simple`), each a fallback for the one before:
   * the choice `resolve` makes first, then in auto the other mirrors that serve indexes, fastest first, and the
   * canonical URL last unless it is the choice. A picked mirror falls back to the origin alone; with mirrors off or the
   * origin picked, the canonical URL is the only one. Meant for an installer that checks every file's hash.
   */
  async mirrors(canonicalIndex: string): Promise<string[]> {
    const rules = await this.#rulesNow()
    const { match, back } = folder(canonicalIndex, 'index')
    const chain = upstreamsOf(match, rules)
    if (chain.length === 0) return [canonicalIndex]
    const order = await this.#fallbacks(chain, rules, 'index')
    const urls = await Promise.all(order.map(async (m) => (m === 'origin' ? match : this.#serves(m, match, 'index'))))
    return [...new Set(urls.filter((url) => url !== undefined).map(back))]
  }

  /**
   * The variables to try in turn for a process that reaches `upstream`, each a fallback for the one before, in the order
   * `mirrors` gives indexes: the choice `env` makes first, the origin (the proxy alone) last unless it is the choice.
   * Each names its source, as a status does. Meant for a process that checks what it downloads, as uv does a Python's
   * hash: a mirror may lack a file the process asks for, which only running it tells.
   */
  async envsToTry(upstream: string): Promise<{ source: { id: string; name: string }; env: Record<string, string> }[]> {
    const proxy = this.#proxyEnv()
    const rules = await this.#rulesNow()
    const known = rules.upstreams.find((u) => u.id === upstream)
    const order = known ? await this.#fallbacks(enclosing(known, rules), rules, 'env') : ['origin' as const]
    return order.map((m) =>
      m === 'origin' ? { source: ORIGIN, env: proxy } : { source: { id: m.id, name: m.name }, env: { ...proxy, ...m.env } },
    )
  }

  /** The proxy's variables for a process, none without one. */
  #proxyEnv(): Record<string, string> {
    const { proxy } = this.#deps.settings()
    // Tools read one case or the other (curl and Python's urllib the lower), and on Linux they are separate variables.
    return proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY, http_proxy: proxy, https_proxy: proxy, no_proxy: NO_PROXY } : {}
  }

  /** The sources of `chain` for `use`, in the order `mirrors` tries indexes. */
  async #fallbacks(chain: RuleUpstream[], rules: MirrorRules, use: Use): Promise<(RuleMirror | 'origin')[]> {
    const setting = this.#setting(chain, rules, use)
    if (setting === 'origin') return ['origin']
    if (setting !== 'auto') return [setting, 'origin']
    const chosen = await this.#choose(chain, rules, use)
    const others = this.#ranked(chain, rules, use).filter((m) => m !== chosen)
    return chosen ? [chosen, ...others, 'origin'] : ['origin', ...others]
  }

  /**
   * Each upstream as the settings show it: the source a download under way comes from, else the one a download starts
   * on now, and how each source is doing.
   */
  status(): UpstreamStatus[] {
    const rules = this.#rules
    if (!rules) return []
    return rules.upstreams.map((upstream) => {
      const chain = enclosing(upstream, rules)
      return {
        id: upstream.id,
        name: upstream.name,
        current: this.#coming(upstream.id) ?? this.#leading(chain, rules),
        sources: [
          { ...ORIGIN, ...this.#reading(originOf(upstream)) },
          ...this.#eligible(chain, rules, 'file').map((m) => ({ id: m.id, name: m.name, ...this.#reading(m.id) })),
        ],
      }
    })
  }

  /** The source, by status id, the first download under way from `upstream` comes from, once one has delivered. */
  #coming(upstream: string): string | undefined {
    return [...this.#using].find((u) => u.upstream === upstream && u.source)?.source
  }

  /** Measures every upstream's origin and mirrors on its probe file again, as the user asks, then tells the status. */
  async probe(): Promise<void> {
    const rules = await this.#rulesNow()
    await Promise.all(rules.upstreams.map((upstream) => this.#measure([upstream], rules, 'file', true)))
    this.#announce()
  }

  /** The plugins' mirror rules were read again, so the status may name other upstreams and mirrors. */
  rulesChanged(): void {
    this.#announce()
  }

  /**
   * The mirror a process should use for an upstream `chain` (the upstream, then those around it, as `upstreamsOf` gives
   * them), measuring the sources first when the choice is up to them.
   */
  async #choose(chain: RuleUpstream[], rules: MirrorRules, use: Use): Promise<RuleMirror | undefined> {
    if (this.#setting(chain, rules, use) === 'auto' && (await this.#measure(chain, rules, use, false))) this.#announce()
    return this.#decide(chain, rules, use)
  }

  /**
   * The mirror for `chain` on what is known now; undefined for the origin. In auto a mirror wins only over an origin
   * that is down, or by the margin over the origin's measured speed: an origin not measured yet has not failed.
   */
  #decide(chain: RuleUpstream[], rules: MirrorRules, use: Use): RuleMirror | undefined {
    const setting = this.#setting(chain, rules, use)
    if (setting !== 'auto') return setting === 'origin' ? undefined : setting
    const best = this.#ranked(chain, rules, use)[0]
    const fastest = best ? this.#speedOf(best.id) : 0
    if (!fastest) return undefined
    const origin = this.#health.speed(originOf(chain[0]!))
    if (origin.down) return best
    return origin.bytesPerSecond !== undefined && fastest >= MARGIN * origin.bytesPerSecond ? best : undefined
  }

  /**
   * The source, by status id, a download from `chain` starts on now. In auto that is the fastest measured one that is
   * not down, as the download's route picks (`Health`), not the choice for a process (`#decide`): its margin over the
   * origin would name a source other than the one the download list shows. With nothing measured, the first that is
   * up, the origin first.
   */
  #leading(chain: RuleUpstream[], rules: MirrorRules): string {
    const setting = this.#setting(chain, rules, 'file')
    if (setting !== 'auto') return setting === 'origin' ? ORIGIN.id : setting.id
    const sources = [
      { id: ORIGIN.id, via: originOf(chain[0]!) },
      ...this.#eligible(chain, rules, 'file').map((m) => ({ id: m.id, via: m.id })),
    ]
    const up = sources.filter((s) => !this.#health.speed(s.via).down)
    return up.reduce((best, s) => (this.#speedOf(s.via) > this.#speedOf(best.via) ? s : best), up[0] ?? sources[0]!).id
  }

  /**
   * What the settings decide alone: the origin, the mirror the user picked, or `auto` when the speeds decide. The pick
   * is the one downloads take; one that is gone, or cannot serve this use, leaves the choice to the speeds.
   */
  #setting(chain: RuleUpstream[], rules: MirrorRules, use: Use): RuleMirror | 'origin' | 'auto' {
    const { mirrors, picks } = this.#deps.settings()
    if (mirrors === 'off') return 'origin'
    return pickFor(chain, this.#eligible(chain, rules, use), picks) ?? 'auto'
  }

  /**
   * The mirrors of the upstreams in `chain` a process may be sent to for `use`, the most specific upstream's first.
   * Never a loose one, whose other bytes a process cannot tell. For variables only one that sets some and is not
   * partial, since a variable sends every URL there unconfirmed.
   */
  #eligible(chain: RuleUpstream[], rules: MirrorRules, use: Use): RuleMirror[] {
    return chain.flatMap((upstream) =>
      rules.mirrors.filter(
        (m) =>
          m.upstream === upstream.id &&
          m.exact &&
          (use !== 'index' || m.index) &&
          (use !== 'env' || (!m.partial && Object.keys(m.env ?? {}).length > 0)),
      ),
    )
  }

  /** The eligible mirrors, fastest first; those not measured or cooling down last, in the order `#eligible` gives. */
  #ranked(chain: RuleUpstream[], rules: MirrorRules, use: Use): RuleMirror[] {
    return this.#eligible(chain, rules, use).sort((a, b) => this.#speedOf(b.id) - this.#speedOf(a.id))
  }

  /** Bytes per second, or 0 when not measured or cooling down. */
  #speedOf(via: string): number {
    const speed = this.#health.speed(via)
    return speed.down ? 0 : (speed.bytesPerSecond ?? 0)
  }

  #reading(via: string): Omit<UpstreamStatus['sources'][number], 'id' | 'name'> {
    const { bytesPerSecond, measuredAt, down } = this.#health.speed(via)
    return {
      ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
      ...(measuredAt !== undefined ? { measuredAt } : {}),
      ...(down ? { down: down.reason } : {}),
    }
  }

  /**
   * Probes each upstream of `chain` that has a probe file, its origin and its eligible mirrors on it: those not measured
   * lately, or all `again`. True when what is known of some source changed.
   */
  async #measure(chain: RuleUpstream[], rules: MirrorRules, use: Use, again: boolean): Promise<boolean> {
    const eligible = this.#eligible(chain, rules, use)
    const probes = chain.flatMap((upstream) => {
      const { probe } = upstream
      if (!probe) return []
      const mirrors = eligible
        .filter((m) => m.upstream === upstream.id)
        .flatMap((m) => {
          const url = rewriteWith(m, probe)
          return url === undefined ? [] : [{ via: m.id, url }]
        })
      return [{ via: originOf(upstream), url: probe }, ...mirrors]
    })
    const probed = await Promise.all(probes.map(({ via, url }) => this.#health.measure(via, url, again)))
    return probed.some(Boolean)
  }

  /** `url` as `mirror` serves it; from a partial mirror only once it answers that it has it. */
  async #serves(mirror: RuleMirror, url: string, use: Use): Promise<string | undefined> {
    const rewritten = rewriteWith(mirror, url)
    if (!rewritten || !mirror.partial) return rewritten
    const init = { method: use === 'index' ? 'GET' : 'HEAD', signal: AbortSignal.timeout(CONFIRM_TIMEOUT) }
    try {
      const { response } = await scopedFetch(rewritten, init, undefined, this.#fetch)
      await response.body?.cancel()
      return response.ok ? rewritten : undefined
    } catch {
      // No answer is no confirmation: the caller then takes the canonical URL, which is what confirming is for.
      return undefined
    }
  }

  async #rulesNow(): Promise<MirrorRules> {
    this.#rules = await this.#deps.rules()
    return this.#rules
  }

  /**
   * Tells `changed` the status under the rules of now. Calls made while those are read share one more telling after
   * it, so the last status told follows the last call.
   */
  #announce(): void {
    if (this.#announcing) {
      this.#again = true
      return
    }
    this.#announcing = true
    this.#again = false
    void this.#rulesNow()
      .then(() => this.#deps.changed?.(this.status()))
      .catch((error: unknown) => {
        this.#deps.error(`could not tell the mirror status: ${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => {
        this.#announcing = false
        if (this.#again) this.#announce()
      })
  }

  /** Waits off what receiving `bytes` takes at the limit, shared by every transfer under way. */
  async #throttle(bytes: number): Promise<void> {
    if (!this.#bandwidth) return
    const now = this.#now()
    this.#allowance = Math.min(this.#bandwidth, this.#allowance + ((now - this.#refilled) * this.#bandwidth) / 1000) - bytes
    this.#refilled = now
    if (this.#allowance < 0) await this.#sleep((-this.#allowance * 1000) / this.#bandwidth)
  }
}

/** The health record's key for an upstream's origin: the host of its probe file, else of its first URL pattern. */
function originOf(upstream: RuleUpstream): string {
  return new URL(upstream.probe ?? upstream.match[0]!.prefix).host
}

/**
 * An index is named without its trailing slash (`https://pypi.org/simple`, as uv.lock and pip name it), while the rules
 * match the pages under it: it is matched with the slash, and a URL made from it handed back without one.
 */
function folder(url: string, use: Use): { match: string; back(made: string): string } {
  if (use !== 'index' || url.endsWith('/')) return { match: url, back: (made) => made }
  return { match: `${url}/`, back: (made) => made.replace(/\/$/, '') }
}
