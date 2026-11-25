/**
 * The one way the kernel's downloads reach the internet. A caller names a file by its canonical URLs; the mirror rules
 * and the user's settings turn them into the sources to try, the health record routes each request to a good one, and
 * every transfer shares the proxy and the bandwidth limit. Which copy served the file comes back with it, so callers
 * keep and show canonical URLs.
 */
import { download, scopedFetch, useProxy, type Route, type Source } from '../download'
import type { NetSettings } from '../shared/models'
import { Health } from './health'
import { expand, type Candidate, type MirrorRules, type MirrorSettings } from './mirrors'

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
}

export interface NetDeps {
  rules(): Promise<MirrorRules>
  /** Prefs saved before the mirror settings existed hold neither field: auto, with no picks. */
  settings(): NetSettings & Partial<MirrorSettings>
  health?: Health
  fetch?: typeof fetch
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

export class Net {
  readonly #deps: NetDeps
  readonly #health: Health
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #sleep: (ms: number) => Promise<void>
  /** Bytes per second all transfers share; 0 for no limit. */
  #bandwidth = 0
  /** Bytes that may be received now without going over the limit; below 0, the debt to wait off. */
  #allowance = 0
  #refilled: number

  constructor(deps: NetDeps) {
    this.#deps = deps
    this.#fetch = deps.fetch ?? fetch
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
    options: { chunk?: number } = {},
  ): Promise<Served> {
    const candidates = await this.#sources(request.urls, request.headers, request)
    const sources = [...candidates.keys()]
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
    let meter: { at: number; bytes: number } | undefined
    let bytesPerSecond: number | undefined
    const received = (bytes: number, total = request.size) => {
      const now = this.#now()
      if (!meter) meter = { at: now, bytes }
      else if (now - meter.at >= SPEED_MS) {
        bytesPerSecond = ((bytes - meter.bytes) * 1000) / (now - meter.at)
        meter = { at: now, bytes }
      }
      const at = leading()
      const via = at && candidates.get(at)?.mirror?.name
      progress({
        bytes,
        ...(total !== undefined ? { total } : {}),
        ...(bytesPerSecond ? { bytesPerSecond } : {}),
        ...(bytesPerSecond && total ? { etaSeconds: Math.max(0, (total - bytes) / bytesPerSecond) } : {}),
        ...(via ? { via } : {}),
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
    )
    const mirror = candidates.get(served)?.mirror
    return { url: served.url, ...(mirror ? { mirror } : {}) }
  }

  /**
   * One HTTP request through the proxy, to the URL's origin unless `mirrors` is on; then the sources are tried in the
   * health record's order until one answers ok. When none does, the first answer comes back, else the last error.
   */
  async fetch(url: string, init: NetFetchInit = {}): Promise<Response> {
    const { mirrors = false, timeoutMs = FETCH_TIMEOUT, signal, headers, method, body } = init
    const timeout = AbortSignal.timeout(timeoutMs)
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    const scoped = headers && { [new URL(url).origin]: headers }
    const sources = await this.#sources([url], scoped, { checked: true }, mirrors ? undefined : ORIGIN_ONLY)
    const route = await this.#health.route([...sources.keys()], {}, abort)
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
          this.#fetch,
        )
        route.report({ source, ok: response.ok, bytes: 0, ms: this.#now() - started, status: response.status })
        if (response.ok) {
          await answer?.body?.cancel()
          return response
        }
        if (answer) await response.body?.cancel()
        else answer = response
      } catch (failure) {
        if (abort.aborted) throw failure
        route.report({ source, ok: false, bytes: 0, ms: this.#now() - started })
        error = failure
      }
    }
    if (answer) return answer
    throw error
  }

  /** The JSON answer to a request as `fetch` makes it; an answer that is not ok is an error naming the host. */
  async json<T>(url: string, init?: NetFetchInit): Promise<T> {
    const response = await this.fetch(url, init)
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`${new URL(url).host} 回答 HTTP ${response.status}`)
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
    const rules = await this.#deps.rules()
    const { mirrors = 'auto', picks = {} } = settings ?? this.#deps.settings()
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

  /** Waits off what receiving `bytes` takes at the limit, shared by every transfer under way. */
  async #throttle(bytes: number): Promise<void> {
    if (!this.#bandwidth) return
    const now = this.#now()
    this.#allowance = Math.min(this.#bandwidth, this.#allowance + ((now - this.#refilled) * this.#bandwidth) / 1000) - bytes
    this.#refilled = now
    if (this.#allowance < 0) await this.#sleep((-this.#allowance * 1000) / this.#bandwidth)
  }
}
