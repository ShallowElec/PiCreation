/**
 * Large-file downloads that survive a dropped connection, a quit app or a power cut: the file is fetched in Range
 * chunks, a few at a time, into `<target>.part`; the chunks already written, and how far each one under way got, are
 * listed in `<target>.part.json`, so a new attempt fetches only what is missing. Every source must serve the same bytes
 * (mirrors of one file); a route picks the source of each request and learns from how it went, and a request that
 * fails is tried again from the source it picks next. The finished file is checked against its SHA-256 before it takes
 * its name. Run by the kernel's Net service, for the download queue and for plugins' `context.net.download`.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { setGlobalProxyFromEnv } from 'node:http'
import { dirname } from 'node:path'

/** One place a file can be fetched from. */
export interface Source {
  url: string
  /** Who serves this copy: a mirror's id, or the host of a URL taken as it is. */
  via: string
  /** Sent only to this source's own origin, and no more once a redirect leaves it: e.g. Authorization or a cookie. */
  headers?: Record<string, string>
  /** An independent copy that may hold other bytes, to use only after every exact source lacks the file. */
  loose?: boolean
}

/** How one request to a source went. */
export interface Sample {
  source: Source
  ok: boolean
  /** Bytes received, those of a request that broke off included. */
  bytes: number
  ms: number
  status?: number
  /** The wait the server asked for in Retry-After. */
  retryAfterMs?: number
}

/** Chooses the source of each request of one download. */
export interface Route {
  /**
   * The source for the next request, or null when none is left. `inFlight` counts the requests under way per source;
   * `failed` holds the sources that lack the file.
   */
  pick(inFlight: ReadonlyMap<Source, number>, failed: ReadonlySet<Source>): Source | null
  /** Told after every GET of the download, except one the download called off. */
  report(sample: Sample): void
}

export interface FileToFetch {
  sources: Source[]
  target: string
  /** Bytes; asked of the sources when not given. */
  size?: number
  sha256?: string
}

export interface DownloadOptions {
  /** Bytes per Range request; the part file's map is only reused by a download with the same. */
  chunk?: number
  /** Waits as long as receiving `bytes` more should take, to keep within a bandwidth limit. */
  throttle?(bytes: number): Promise<void>
  /** Where each request goes; `inOrder(file.sources)` when not given. */
  route?: Route
  /** Told once every byte is there and the SHA-256 is being checked, which takes a while for a big file. */
  verifying?(): void
}

const CHUNK = 16 * 2 ** 20
const PARALLEL = 3
/** Multi-gigabyte downloads over home connections see resets and mirror hiccups; each chunk gets this many tries. */
const ATTEMPTS = 5
/** The limit of the fetch standard. */
const REDIRECTS = 10
const NONE: ReadonlyMap<Source, number> = new Map()
const NO_SOURCE = '没有能下载这个文件的地址'

interface Progress {
  size: number
  chunk: number
  sha256?: string
  done: number[]
  /** By chunk index: how many bytes from its start a chunk not done has written, so a pause or a break loses none. */
  partial?: Record<string, number>
}

/** A source that answered with no file: what that means for the person, with the answer itself for 「详情」. */
export class HttpError extends Error {
  readonly status: number
  readonly detail: string
  constructor(status: number, { url }: Pick<Source, 'url'>) {
    super(
      status === 401 || status === 403
        ? '下载源拒绝访问：换源重试'
        : status === 404 || status === 410
          ? '下载源上没有这个文件：换源重试'
          : status === 429
            ? '下载源限制了次数：稍后重试或换源'
            : status >= 500
              ? '下载源暂时出错：稍后重试或换源'
              : `下载源没有返回文件：换源重试（状态码 ${status}）`,
    )
    this.status = status
    this.detail = `HTTP ${status} from ${URL.parse(url)?.host ?? url}`
  }
}

/** A source that answered with a web page where a file was asked for, such as one to sign in on. */
class PageError extends Error {
  readonly detail: string
  constructor({ url }: Pick<Source, 'url'>) {
    super('下载源返回了网页，不是文件：换源重试')
    this.detail = `text/html from ${URL.parse(url)?.host ?? url}`
  }
}

/** Whether `response` says it is a web page, though the file `target` is none. */
const saysPage = (response: Response, target: string): boolean =>
  /^(?:text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get('content-type') ?? '') && !/\.x?html?$/i.test(target)
/** How a page starts: a server may call any file it does not know text/html, and none of those starts so. */
const startsPage = (first: Uint8Array): boolean => /^(?:\xef\xbb\xbf)?\s*</.test(Buffer.from(first.subarray(0, 512)).toString('latin1'))

export async function sha256Of(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** Sources for URLs taken as they are, no mirror known: each URL is its own origin and gets `headers`. */
export function sourcesOf(urls: readonly string[], headers?: Record<string, string>): Source[] {
  return urls.map((url) => ({ url, via: new URL(url).host, ...(headers ? { headers } : {}) }))
}

/**
 * The sources in the order given: the first that does not lack the file, exact ones before loose ones. A source whose
 * request went wrong moves to the back, so a host that is down or flaky hands over to the next one.
 */
export function inOrder(sources: readonly Source[]): Route {
  const order = [...sources]
  return {
    pick: (_, failed) => order.find((s) => !s.loose && !failed.has(s)) ?? order.find((s) => !failed.has(s)) ?? null,
    report(sample) {
      const at = order.indexOf(sample.source)
      if (!sample.ok && at >= 0) order.push(...order.splice(at, 1))
    },
  }
}

/**
 * Fetches `url`, following redirects itself so that `headers` reach only the URL's own origin and are not sent again
 * once a redirect leaves it; fetch would keep every header but Authorization, and an API key or a cookie would reach
 * the CDN. A redirect from https to anything but https is refused. Meant for GET and HEAD, as a redirect repeats the
 * request unchanged. Returns the last response and the URL that gave it.
 */
export async function scopedFetch(
  url: string,
  init: Omit<RequestInit, 'headers' | 'redirect'> & { headers?: Record<string, string> },
  headers: Record<string, string> = {},
  fetcher: typeof fetch = fetch,
): Promise<{ response: Response; url: string }> {
  const origin = new URL(url).origin
  let at = new URL(url)
  let scoped = true
  for (let hop = 0; ; hop++) {
    scoped &&= at.origin === origin
    const response = await fetcher(at, { ...init, headers: { ...init.headers, ...(scoped ? headers : {}) }, redirect: 'manual' })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status > 399 || location === null) return { response, url: at.href }
    await response.body?.cancel()
    const next = new URL(location, at)
    if (next.protocol !== 'https:' && !(next.protocol === 'http:' && at.protocol === 'http:')) {
      throw new Error(`下载地址从 ${at.protocol} 跳转到 ${next.protocol}，不安全，已拒绝`)
    }
    if (hop + 1 >= REDIRECTS) throw new Error('下载地址跳转次数太多')
    at = next
  }
}

/**
 * Whether a failure says something about the whole host rather than this URL: no answer, a transfer cut short, a server
 * error, or a request turned away for load. Any other answer (401, 403, 404, 410, 416…) is about one file or one
 * credential: the source lacks the file, and cooling its host would steer every other download away from a host that
 * works.
 */
export function hostTrouble(status: number | undefined): boolean {
  return status === undefined || status < 300 || status === 429 || status >= 500
}

/** Milliseconds from a Retry-After value, which is seconds or a date. */
export function retryAfter(value: string | null): number | undefined {
  if (value === null) return undefined
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isNaN(ms) ? undefined : Math.max(0, ms)
}

/** One GET to `source`, whose response `take` reads, counting the bytes it gets; the route learns how it went. */
async function get(
  source: Source,
  route: Route,
  signal: AbortSignal,
  headers: Record<string, string>,
  take: (response: Response, count: (bytes: number) => void) => Promise<void>,
): Promise<void> {
  const sample: Sample = { source, ok: false, bytes: 0, ms: 0 }
  const started = performance.now()
  try {
    const { response } = await scopedFetch(source.url, { headers, signal }, source.headers)
    sample.status = response.status
    const wait = retryAfter(response.headers.get('retry-after'))
    if (wait !== undefined) sample.retryAfterMs = wait
    await take(response, (bytes) => (sample.bytes += bytes))
    sample.ok = true
  } finally {
    sample.ms = performance.now() - started
    // A request the download called off says nothing about the source.
    if (!signal.aborted) route.report(sample)
  }
}

/**
 * The size of the file `target` from the first source, in route order, that answers with one, not with that of a web page;
 * null when those that answer do not say. A mirror that lacks the file must not hide the size another one knows, so every source gets asked.
 */
async function sizeOf(target: string, route: Route, signal: AbortSignal): Promise<number | null> {
  const tried = new Set<Source>()
  let answered = false
  let error: unknown
  for (let source = route.pick(NONE, tried); source; source = route.pick(NONE, tried)) {
    tried.add(source)
    try {
      const { response } = await scopedFetch(source.url, { method: 'HEAD', signal }, source.headers)
      answered = true
      const length = Number(response.headers.get('content-length'))
      if (response.ok && length > 0 && !saysPage(response, target)) return length
    } catch (failure) {
      if (signal.aborted) throw failure
      error = failure
    }
  }
  if (!answered && error !== undefined) throw error
  return null
}

let unsetProxy: (() => void) | undefined

/**
 * What a proxy must not carry: this machine's own addresses, where the kernel and the processes it starts talk, and
 * the hosts the environment exempts, as every tool that takes a proxy honours them.
 */
export const NO_PROXY = ['localhost,127.0.0.1,::1', process.env['NO_PROXY'] || process.env['no_proxy']].filter(Boolean).join(',')

/**
 * The proxy the environment names, empty for none: the https one, as most downloads are, else the http one, in either
 * case as tools read both. A rented machine names its own there (AutoDL's 学术加速 does), and a worker takes it.
 * One with no scheme is http, as curl reads it; one that is still no http(s) address, which Node would refuse at
 * start, is passed over with a `warn` naming its variable, so the worker starts as it did before taking proxies.
 */
export function envProxy(env: NodeJS.ProcessEnv, warn: (message: string) => void): string {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = env[name]?.trim()
    if (!value) continue
    const proxy = value.includes('://') ? value : `http://${value}`
    const url = URL.parse(proxy)
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return proxy
    // The value is left out, as it may hold a password.
    warn(`ignoring the proxy in ${name}: it is not an http or https address`)
  }
  return ''
}

/**
 * Sends every request this process makes through `proxy` (an http or https address), or straight out when it is
 * empty. Requests to this machine never go through it.
 */
export function useProxy(proxy: string): void {
  unsetProxy?.()
  unsetProxy = proxy ? setGlobalProxyFromEnv({ HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY }) : undefined
}

/**
 * A file of unknown size cannot be fetched in chunks; it comes in one piece, and a source that fails hands over to
 * the next, which starts the part file over. Returns the source that delivered it.
 */
async function whole(
  file: FileToFetch,
  route: Route,
  signal: AbortSignal,
  received: (bytes: number) => void,
  options: DownloadOptions,
): Promise<Source> {
  const failed = new Set<Source>()
  let error: unknown = new Error(NO_SOURCE)
  for (let source = route.pick(NONE, failed); source; source = route.pick(NONE, failed)) {
    try {
      await get(source, route, signal, {}, async (response, count) => {
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new HttpError(response.status, source)
        }
        const page = saysPage(response, file.target)
        const handle = await open(`${file.target}.part`, 'w')
        let bytes = 0
        try {
          for await (const piece of response.body) {
            if (page && bytes === 0 && startsPage(piece)) throw new PageError(source)
            await handle.write(piece)
            bytes += piece.byteLength
            count(piece.byteLength)
            received(bytes)
            await options.throttle?.(piece.byteLength)
          }
        } finally {
          await handle.close()
        }
      })
      return source
    } catch (failure) {
      if (signal.aborted) throw failure
      // Each source gets one go: a retry would start the whole file over anyway.
      failed.add(source)
      error = failure
    }
  }
  throw error
}

/**
 * Fetches `file` to its target, resuming a part file left by an earlier attempt. `received` gets the bytes on disk
 * and, once known, the whole size. Resolves with the source that delivered the most bytes.
 */
export async function download(
  file: FileToFetch,
  signal: AbortSignal,
  received: (bytes: number, total?: number) => void,
  options: DownloadOptions = {},
): Promise<{ served: Source }> {
  const [first] = file.sources
  if (!first) throw new Error(NO_SOURCE)
  const route = options.route ?? inOrder(file.sources)
  const part = `${file.target}.part`
  const map = `${part}.json`
  await mkdir(dirname(file.target), { recursive: true })
  const size = file.size ?? (await sizeOf(file.target, route, signal))
  let served: Source
  if (size === null) served = await whole(file, route, signal, received, options)
  else {
    const delivered = await chunked({ ...file, size }, route, signal, (bytes) => received(bytes, size), options)
    // Chunks an earlier attempt finished got no bytes now, and where they came from was not kept.
    served = [...delivered].sort((a, b) => b[1] - a[1])[0]?.[0] ?? first
  }
  if (file.sha256) options.verifying?.()
  if (file.sha256 && (await sha256Of(part, signal)) !== file.sha256) {
    await rm(part, { force: true })
    received(0, size ?? undefined)
    await rm(map, { force: true })
    throw new Error('文件校验失败，已删除：重新下载')
  }
  await rename(part, file.target)
  await rm(map, { force: true })
  return { served }
}

/** Fetches the chunks still missing; resolves with the bytes each source delivered. */
async function chunked(
  file: FileToFetch & { size: number },
  route: Route,
  signal: AbortSignal,
  received: (bytes: number) => void,
  options: DownloadOptions,
): Promise<Map<Source, number>> {
  const chunk = options.chunk ?? CHUNK
  const part = `${file.target}.part`
  const map = `${part}.json`
  const kept = await readFile(map, 'utf8')
    .then((text) => JSON.parse(text) as Progress)
    .catch(() => null)
  const partSize = (await stat(part).catch(() => null))?.size
  const resumes = kept?.size === file.size && kept.chunk === chunk && kept.sha256 === file.sha256 && partSize !== undefined
  const progress: Progress = { size: file.size, chunk, ...(file.sha256 ? { sha256: file.sha256 } : {}), done: resumes ? kept.done : [] }
  const count = Math.ceil(file.size / chunk)
  const done = new Set(progress.done.filter((i) => i >= 0 && i < count))
  const length = (i: number) => Math.min(chunk, file.size - i * chunk)
  const got = new Map(
    Object.entries((resumes && kept.partial) || {})
      .map(([i, n]) => [Number(i), n] as const)
      .filter(([i, n]) => !done.has(i) && i >= 0 && i < count && n > 0 && n < length(i)),
  )
  let bytes = [...done].reduce((sum, i) => sum + length(i), 0) + [...got.values()].reduce((a, b) => a + b, 0)
  received(bytes)
  const delivered = new Map<Source, number>()
  // Saves run one after another, so two workers finishing chunks at once cannot interleave their writes; one that
  // failed fails its caller and does not stop the next.
  let saving = Promise.resolve()
  const save = () => {
    progress.done = [...done]
    progress.partial = Object.fromEntries(got)
    const text = JSON.stringify(progress)
    const write = () => writeFile(map, text)
    saving = saving.then(write, write)
    return saving
  }
  const handle = await open(part, resumes ? 'r+' : 'w+')
  const workers: Promise<void>[] = []
  try {
    const queue = Array.from({ length: count }, (_, i) => i).filter((i) => !done.has(i))
    const fetchChunk = (i: number, source: Source) => {
      // A chunk an attempt broke off goes on from the bytes it wrote: every source serves the same bytes.
      const start = i * chunk + (got.get(i) ?? 0)
      const end = i * chunk + length(i) - 1
      return get(source, route, signal, { range: `bytes=${start}-${end}` }, async (response, counted) => {
        // A server that ignores Range answers with the whole file, which is all this chunk needs when the file is one
        // chunk; it is written from the start, over what an earlier attempt kept.
        const whole = response.status === 200 && i === 0 && end === file.size - 1
        const page = response.ok && saysPage(response, file.target)
        if ((response.status !== 206 && !whole) || !response.body) {
          await response.body?.cancel()
          throw page ? new PageError(source) : new HttpError(response.status, source)
        }
        if (whole) {
          bytes -= got.get(i) ?? 0
          got.delete(i)
        }
        let at = whole ? 0 : start
        for await (const piece of response.body) {
          if (page && at === 0 && startsPage(piece)) throw new PageError(source)
          if (at + piece.byteLength > end + 1) {
            // A source that sends more than it was asked for may have sent wrong bytes before; the chunk starts over.
            bytes -= at - i * chunk
            got.delete(i)
            throw new Error('下载源返回的数据有误：换源重试')
          }
          await handle.write(piece, 0, piece.byteLength, at)
          at += piece.byteLength
          got.set(i, at - i * chunk)
          bytes += piece.byteLength
          counted(piece.byteLength)
          received(bytes)
          await options.throttle?.(piece.byteLength)
        }
        if (at !== end + 1) throw new Error('连接中断：重试即可继续下载')
      })
    }
    // A source that lacks the file stays out for the rest of this download; every source gets two goes at a chunk.
    const attempts = Math.max(ATTEMPTS, 2 * file.sources.length)
    const inFlight = new Map<Source, number>()
    const failed = new Set<Source>()
    let lastError: unknown = new Error(NO_SOURCE)
    const worker = async () => {
      for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
        for (let attempt = 1; ; attempt++) {
          const source = route.pick(inFlight, failed)
          if (!source) throw lastError
          inFlight.set(source, (inFlight.get(source) ?? 0) + 1)
          try {
            await fetchChunk(i, source)
            delivered.set(source, (delivered.get(source) ?? 0) + length(i))
            break
          } catch (error) {
            if (signal.aborted) throw signal.reason
            if (error instanceof PageError || (error instanceof HttpError && !hostTrouble(error.status))) failed.add(source)
            lastError = error
            if (attempt >= attempts) throw error
          } finally {
            inFlight.set(source, inFlight.get(source)! - 1)
          }
        }
        done.add(i)
        got.delete(i)
        await save()
      }
    }
    workers.push(...Array.from({ length: Math.min(PARALLEL, queue.length) }, worker))
    await Promise.all(workers)
  } finally {
    // Once every worker has stopped writing, what the chunks under way got is listed with the rest: a pause, a quit or
    // a failure keeps every byte that came, and the next attempt goes on from there.
    await Promise.allSettled(workers)
    await save()
    await handle.close()
  }
  return delivered
}
