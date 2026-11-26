/**
 * How well each source of downloads is doing, and the route that spreads one download's requests over the good ones.
 * A source is known by its `via` (a mirror's id, or the host of a URL taken as it is), so what one download learns
 * about a mirror steers the next. Kept in memory: a restart often follows a change of network, which calls for new
 * measurements anyway.
 */
import { hostTrouble, retryAfter, scopedFetch, type Route, type Sample, type Source } from '../download'

/** Probing costs a sample per source; below this size the file is fetched before probes would pay for themselves. */
const PROBE_FROM = 32 * 2 ** 20
/** Big enough to get past TCP slow start on a fast line, small enough to cost little on a slow one. */
const PROBE_BYTES = 2 * 2 ** 20
/** A source that takes longer to send the sample is of no use for a big file, and the download should not wait. */
const PROBE_TIMEOUT = 8_000
/** Lines and mirrors change over the day; a measurement older than this is taken again before the next big file. */
const TTL = 30 * 60_000
/** Weight of the newest sample: quick to follow a mirror that slows down, smooth enough to ride out one slow chunk. */
const ALPHA = 0.3
/** Shorter requests measure latency more than throughput, so they leave the score alone. */
const MIN_SAMPLE = 256 * 2 ** 10
/** Sources at least this fraction of the best share the requests; a clearly faster one gets them all. */
const NEAR_BEST = 0.5
/** The first wait after a host fails: long enough to stop hammering it, short enough for a blip to pass. */
const COOLDOWN = 30_000
/** Doubling stops here, so a host that comes back is tried again within minutes. */
const MAX_COOLDOWN = 10 * 60_000

export interface Speed {
  bytesPerSecond?: number
  measuredAt?: number
  /** Set while the source cools down after a failure; `reason` is UI text. */
  down?: { until: number; reason: string }
}

interface Key {
  bytesPerSecond?: number
  measuredAt?: number
  /** When `measure` last found the source without its probe file; it waits out the TTL then, as after a speed. */
  lackedAt?: number
  /** Failures since the last success. */
  failures: number
  until?: number
  reason?: string
}

/** What one probe found: a speed, a source that lacks the file (other size, another 4xx), or a host in trouble. */
type Probe = 'ok' | 'lacks' | 'down'

export class Health {
  readonly #now: () => number
  readonly #fetch: typeof fetch
  readonly #keys = new Map<string, Key>()
  readonly #measuring = new Map<string, Promise<boolean>>()

  constructor(deps: { now?: () => number; fetch?: typeof fetch } = {}) {
    this.#now = deps.now ?? Date.now
    this.#fetch = deps.fetch ?? fetch
  }

  /**
   * A route over `sources`, given in order of preference (the origin first). For a big file it first probes the
   * sources whose speed is unknown or old, so the download starts on the fastest; one that lacks the file is left out
   * of this route.
   */
  async route(sources: Source[], file: { size?: number }, signal: AbortSignal): Promise<Route> {
    const dropped = new Set<Source>()
    const { size } = file
    // Loose sources serve only once every exact one failed, so their speed would not change the order.
    const exact = sources.filter((s) => !s.loose)
    if (size !== undefined && size >= PROBE_FROM && exact.length >= 2) {
      await Promise.all(
        exact
          .filter((s) => !this.#cooling(s.via) && this.#stale(s.via))
          .map(async (s) => {
            if ((await this.#probe(s, size, signal)) === 'lacks') dropped.add(s)
          }),
      )
    }
    return {
      pick: (inFlight, failed) => this.#pick(sources, inFlight, (s) => failed.has(s) || dropped.has(s)),
      report: (sample) => this.report(sample),
    }
  }

  /** Learns from one request of a download. */
  report(sample: Sample): void {
    const { via } = sample.source
    if (sample.ok) {
      this.#succeeded(via)
      if (sample.bytes >= MIN_SAMPLE) this.#score(via, sample.bytes, sample.ms)
    } else if (hostTrouble(sample.status)) {
      this.#failed(via, reasonOf(sample.status), sample.status === 429 ? sample.retryAfterMs : undefined)
    }
  }

  speed(via: string): Speed {
    const key = this.#keys.get(via)
    if (!key) return {}
    return {
      ...(key.bytesPerSecond !== undefined ? { bytesPerSecond: key.bytesPerSecond } : {}),
      ...(key.measuredAt !== undefined ? { measuredAt: key.measuredAt } : {}),
      ...(this.#cooling(via) ? { down: { until: key.until!, reason: key.reason! } } : {}),
    }
  }

  /**
   * Probes `via` on `url`, a file it serves, unless it was measured or found without the file within the TTL, or cools
   * down; `again` probes it regardless, as when the user asks. Callers for a `via` already being probed share that
   * probe. True when it learned a speed or a failure, which `speed` then tells.
   */
  measure(via: string, url: string, again = false): Promise<boolean> {
    const lacked = this.#keys.get(via)?.lackedAt
    if (!again && (this.#cooling(via) || !this.#stale(via) || (lacked !== undefined && this.#within(lacked)))) {
      return Promise.resolve(false)
    }
    let measuring = this.#measuring.get(via)
    if (!measuring) {
      measuring = this.#probe({ url, via }, undefined, undefined)
        .then((probe) => {
          if (probe !== 'lacks') return true
          this.#key(via).lackedAt = this.#now()
          return false
        })
        .finally(() => this.#measuring.delete(via))
      this.#measuring.set(via, measuring)
    }
    return measuring
  }

  async #probe(source: Source, size: number | undefined, signal: AbortSignal | undefined): Promise<Probe> {
    const timeout = AbortSignal.timeout(PROBE_TIMEOUT)
    const init = { headers: { range: `bytes=0-${PROBE_BYTES - 1}` }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
    let status: number | undefined
    try {
      const { response } = await scopedFetch(source.url, init, source.headers, this.#fetch)
      status = response.status
      const total = totalOf(response)
      if (!response.ok || !response.body || (size !== undefined && total !== undefined && total !== size)) {
        await response.body?.cancel()
        if (response.ok || !hostTrouble(status)) return 'lacks'
        this.#failed(source.via, reasonOf(status), status === 429 ? retryAfter(response.headers.get('retry-after')) : undefined)
        return 'down'
      }
      // Timed from the first byte, so the time to connect does not count against a far but fast mirror.
      const started = this.#now()
      let bytes = 0
      for await (const piece of response.body) {
        bytes += piece.byteLength
        // A server that ignores the range sends the whole file; the sample is enough.
        if (bytes >= PROBE_BYTES) break
      }
      this.#succeeded(source.via)
      this.#score(source.via, bytes, this.#now() - started)
      return 'ok'
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      this.#failed(source.via, error instanceof Error && error.name === 'TimeoutError' ? '超时' : reasonOf(status))
      return 'down'
    }
  }

  #pick(sources: readonly Source[], inFlight: ReadonlyMap<Source, number>, out: (s: Source) => boolean): Source | null {
    const left = sources.filter((s) => !out(s))
    const exact = left.filter((s) => !s.loose)
    const pool = exact.length > 0 ? exact : left
    if (pool.length === 0) return null
    const open = pool.filter((s) => !this.#cooling(s.via))
    // Every source is cooling down: the one back first keeps the download going rather than failing it.
    if (open.length === 0) return pool.reduce((a, b) => (this.#until(b) < this.#until(a) ? b : a))
    const score = (s: Source) => this.#keys.get(s.via)?.bytesPerSecond ?? 0
    const best = Math.max(...open.map(score))
    // Nothing measured yet: the order of preference stands.
    if (best === 0) return open[0]!
    const load = (s: Source) => inFlight.get(s) ?? 0
    return open
      .filter((s) => score(s) >= NEAR_BEST * best)
      .reduce((a, b) => (load(b) < load(a) || (load(b) === load(a) && score(b) > score(a)) ? b : a))
  }

  #key(via: string): Key {
    let key = this.#keys.get(via)
    if (!key) this.#keys.set(via, (key = { failures: 0 }))
    return key
  }

  #stale(via: string): boolean {
    const at = this.#keys.get(via)?.measuredAt
    return at === undefined || !this.#within(at)
  }

  /** Whether `at` is recent enough to stand for now. */
  #within(at: number): boolean {
    return this.#now() - at < TTL
  }

  #until(source: Source): number {
    return this.#keys.get(source.via)?.until ?? 0
  }

  #cooling(via: string): boolean {
    return this.#now() < (this.#keys.get(via)?.until ?? 0)
  }

  #score(via: string, bytes: number, ms: number): void {
    const key = this.#key(via)
    const speed = (bytes * 1000) / Math.max(ms, 1)
    key.bytesPerSecond = key.bytesPerSecond === undefined ? speed : ALPHA * speed + (1 - ALPHA) * key.bytesPerSecond
    key.measuredAt = this.#now()
  }

  #succeeded(via: string): void {
    const key = this.#key(via)
    key.failures = 0
    delete key.until
    delete key.reason
  }

  #failed(via: string, reason: string, waitMs?: number): void {
    const key = this.#key(via)
    const now = this.#now()
    // Requests under way when a host goes down fail together: one outage, not several failures in a row.
    if (this.#cooling(via) && waitMs === undefined) return
    key.failures += 1
    const backoff = Math.min(COOLDOWN * 2 ** (key.failures - 1), MAX_COOLDOWN)
    key.until = Math.max(key.until ?? 0, now + (waitMs ?? backoff))
    key.reason = reason
  }
}

/** The whole file's size from a 206's Content-Range or a 200's Content-Length; undefined when the answer omits it. */
function totalOf(response: Response): number | undefined {
  const value =
    response.status === 206 ? /\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1] : response.headers.get('content-length')
  return value == null ? undefined : Number(value)
}

/** Why a source is cooling down, as the settings show it. */
function reasonOf(status: number | undefined): string {
  if (status === undefined || status < 300) return '连接中断'
  if (status === 429) return '请求太多'
  if (status >= 500) return `服务器出错（HTTP ${status}）`
  return `HTTP ${status}`
}
