import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { download, envProxy, inOrder, scopedFetch, sourcesOf, type Route, type Sample, type Source } from './download'

const CHUNK = 8
const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const CHUNKS = Math.ceil(content.length / CHUNK)
const sha256 = createHash('sha256').update(content).digest('hex')
const PAGE = '\n<!doctype html><title>Sign in</title>'
const KEY = { 'x-api-key': 'secret' }
let dir: string
const servers: Server[] = []

interface Seen {
  method: string
  path: string
  range?: string
  key?: string
}

/**
 * A server on its own port, so its own origin. `/file` serves the content, `/missing` answers 404, `/refused` 401,
 * `/gone` 410, `/broken` 500, `/unsized` serves it whole but answers HEAD with 405, `/whole` ignores Range,
 * `/page` answers every request with a page to sign in on, `/called-page` serves the content as text/html, `/busy` asks
 * the first GET to wait 3 s, and `/go?to=<url>` redirects.
 */
async function serve() {
  const seen: Seen[] = []
  let busy = true
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    const range = request.headers.range
    const key = request.headers['x-api-key'] as string | undefined
    seen.push({ method: request.method!, path: url.pathname, ...(range ? { range } : {}), ...(key ? { key } : {}) })
    const to = url.searchParams.get('to')
    if (to) return response.writeHead(302, { location: to }).end()
    if (url.pathname === '/missing') return response.writeHead(404).end()
    if (url.pathname === '/refused') return response.writeHead(401).end()
    if (url.pathname === '/gone') return response.writeHead(410).end()
    if (url.pathname === '/page')
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': PAGE.length }).end(PAGE)
    if (url.pathname === '/called-page') response.setHeader('content-type', 'text/html')
    if (url.pathname === '/broken') return response.writeHead(500).end()
    if (url.pathname === '/unsized') return request.method === 'HEAD' ? response.writeHead(405).end() : response.end(content)
    if (url.pathname === '/whole' && request.method === 'GET') return response.end(content)
    if (url.pathname === '/busy' && request.method === 'GET' && busy) {
      busy = false
      return response.writeHead(429, { 'retry-after': '3' }).end()
    }
    if (request.method === 'HEAD') return response.writeHead(200, { 'content-length': content.length }).end()
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range ?? '')?.map(Number) ?? [0, 0, content.length - 1]
    response.writeHead(range ? 206 : 200, range ? { 'content-range': `bytes ${start}-${end}/${content.length}` } : {})
    response.end(content.subarray(start, end! + 1))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { origin, seen, gets: (path: string) => seen.filter((s) => s.method === 'GET' && s.path === path) }
}

const source = (url: string, extra: Partial<Source> = {}): Source => ({ url, via: new URL(url).host, ...extra })
const fetchTo = (target: string, sources: Source[], options: { size?: number; route?: Route } = {}) =>
  download({ sources, target, sha256, ...(options.size ? { size: options.size } : {}) }, new AbortController().signal, () => {}, {
    chunk: CHUNK,
    ...(options.route ? { route: options.route } : {}),
  })
/** A route that picks as `pick` says, learns nothing, and keeps every Sample. */
function spy(pick: (n: number, failed: ReadonlySet<Source>) => Source | null): Route & { samples: Sample[] } {
  let n = 0
  const samples: Sample[] = []
  return { samples, pick: (_, failed) => pick(n++, failed), report: (sample) => samples.push(sample) }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-download-'))
})
afterEach(async () => {
  for (const server of servers.splice(0)) server.close()
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe('download', () => {
  it('fetches only the chunks an earlier attempt did not finish, and checks the whole file', async () => {
    const mirror = await serve()
    const target = join(dir, 'model.safetensors')
    await writeFile(`${target}.part`, Buffer.concat([content.subarray(0, 16), Buffer.alloc(content.length - 16)]))
    await writeFile(`${target}.part.json`, JSON.stringify({ size: content.length, chunk: CHUNK, sha256, done: [0, 1] }))
    await fetchTo(target, sourcesOf([`${mirror.origin}/file`]), { size: content.length })
    expect(
      mirror
        .gets('/file')
        .map((s) => s.range)
        .sort(),
    ).toEqual(['bytes=16-23', 'bytes=24-31', 'bytes=32-35'])
    expect(await readFile(target)).toEqual(content)
    await expect(stat(`${target}.part.json`)).rejects.toThrow()
  })

  it('goes on with a one-chunk file that an attempt broke off, from a server that ignores Range', async () => {
    const mirror = await serve()
    const target = join(dir, 'vae.safetensors')
    const chunk = 64
    await writeFile(`${target}.part`, Buffer.concat([content.subarray(0, 10), Buffer.alloc(content.length - 10)]))
    await writeFile(`${target}.part.json`, JSON.stringify({ size: content.length, chunk, sha256, done: [], partial: { 0: 10 } }))
    await download(
      { sources: sourcesOf([`${mirror.origin}/whole`]), target, size: content.length, sha256 },
      new AbortController().signal,
      () => {},
      { chunk },
    )
    expect(await readFile(target)).toEqual(content)
    expect(mirror.gets('/whole')).toHaveLength(1)
  })

  it('ends the check of a whole file once told to stop, and next time checks it without fetching it again', async () => {
    const mirror = await serve()
    const target = join(dir, 'model.safetensors')
    const file = { sources: sourcesOf([`${mirror.origin}/file`]), target, size: content.length, sha256 }
    const abort = new AbortController()
    const stopped = download(file, abort.signal, () => {}, { chunk: CHUNK, verifying: () => abort.abort() })
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    await download(file, new AbortController().signal, () => {}, { chunk: CHUNK })
    expect(await readFile(target)).toEqual(content)
    expect(mirror.gets('/file')).toHaveLength(CHUNKS)
  })

  it('asks the server for the size when it is not given', async () => {
    const mirror = await serve()
    const target = join(dir, 'uv.tar.gz')
    const totals: (number | undefined)[] = []
    await download(
      { sources: sourcesOf([`${mirror.origin}/file`]), target, sha256 },
      new AbortController().signal,
      (_, total) => totals.push(total),
      {
        chunk: CHUNK,
      },
    )
    expect(await readFile(target)).toEqual(content)
    expect(totals.at(-1)).toBe(content.length)
  })

  it('refuses a file whose checksum is wrong and keeps nothing of it', async () => {
    const mirror = await serve()
    const target = join(dir, 'model.safetensors')
    const wrong = 'f'.repeat(64)
    const retained: number[] = []
    await expect(
      download(
        { sources: sourcesOf([`${mirror.origin}/file`]), target, size: content.length, sha256: wrong },
        new AbortController().signal,
        (bytes) => retained.push(bytes),
        {
          chunk: CHUNK,
        },
      ),
    ).rejects.toThrow('校验失败')
    expect(retained.slice(-2)).toEqual([content.length, 0])
    for (const path of [target, `${target}.part`, `${target}.part.json`]) await expect(stat(path)).rejects.toThrow()
  })

  describe('without a SHA-256 to check', () => {
    const unchecked = (target: string, urls: string[], size?: number, chunk = CHUNK) =>
      download({ sources: sourcesOf(urls), target, ...(size && { size }) }, new AbortController().signal, () => {}, { chunk })

    it.each([
      ['no size', undefined],
      ['the size of the file', content.length],
      ['a size that fits one request', CHUNK],
    ])('refuses a web page where a file was asked for, given %s', async (_, size) => {
      const { origin } = await serve()
      const target = join(dir, 'model.safetensors')
      await expect(unchecked(target, [`${origin}/page`], size)).rejects.toThrow('下载源返回了网页，不是文件：换源重试')
      await expect(stat(target)).rejects.toThrow()
    })

    it('takes the whole file from the next source when the first answers with a web page', async () => {
      const { origin } = await serve()
      const target = join(dir, 'model.safetensors')
      await unchecked(target, [`${origin}/page`, `${origin}/file`])
      expect(await readFile(target)).toEqual(content)
    })

    it.each([
      ['a file that its server calls a web page', 'model.safetensors', '/called-page', content],
      ['a web page that was asked for', 'about.html', '/page', Buffer.from(PAGE)],
    ])('takes %s', async (_, name, path, bytes) => {
      const { origin } = await serve()
      await unchecked(join(dir, name), [`${origin}${path}`], undefined, bytes.length)
      expect(await readFile(join(dir, name))).toEqual(bytes)
    })
  })

  it('takes the size from the next source when one lacks the file', async () => {
    const [a, b] = [await serve(), await serve()]
    const target = join(dir, 'model.safetensors')
    const totals: (number | undefined)[] = []
    await download(
      { sources: sourcesOf([`${a.origin}/missing`, `${b.origin}/file`]), target, sha256 },
      new AbortController().signal,
      (_, total) => totals.push(total),
      { chunk: CHUNK },
    )
    expect(totals.at(-1)).toBe(content.length)
    expect(b.gets('/file').every((s) => s.range)).toBe(true)
  })

  it('fetches a file of unknown size from the next source when the first fails', async () => {
    const [a, b] = [await serve(), await serve()]
    const target = join(dir, 'model.safetensors')
    const sources = sourcesOf([`${a.origin}/broken`, `${b.origin}/unsized`])
    const { served } = await fetchTo(target, sources)
    expect(await readFile(target)).toEqual(content)
    expect(served).toBe(sources[1])
  })

  it.each([
    ['404', '/missing'],
    ['401', '/refused'],
    ['410', '/gone'],
  ])('stops asking a source that answers %s for chunks', async (_, path) => {
    const [a, b] = [await serve(), await serve()]
    const target = join(dir, 'model.safetensors')
    const sources = sourcesOf([`${a.origin}${path}`, `${b.origin}/file`])
    const route = spy((_, failed) => sources.find((s) => !failed.has(s)) ?? null)
    await fetchTo(target, sources, { size: content.length, route })
    expect(await readFile(target)).toEqual(content)
    // Each worker may have asked once before the first answer came back, but no chunk after that.
    expect(a.gets(path).length).toBeLessThan(CHUNKS)
  })

  it('hands chunks over from a host that is down to the next source', async () => {
    const dead = await serve()
    servers.pop()!.close()
    const b = await serve()
    const target = join(dir, 'model.safetensors')
    await fetchTo(target, sourcesOf([`${dead.origin}/file`, `${b.origin}/file`]), { size: content.length })
    expect(await readFile(target)).toEqual(content)
  })

  it('spreads chunks over the sources the route picks and reports each response once', async () => {
    const [a, b] = [await serve(), await serve()]
    const sources = sourcesOf([`${a.origin}/file`, `${b.origin}/file`])
    const route = spy((n) => sources[n % 2]!)
    await fetchTo(join(dir, 'model.safetensors'), sources, { size: content.length, route })
    expect(a.gets('/file').length).toBeGreaterThan(0)
    expect(b.gets('/file').length).toBeGreaterThan(0)
    expect(route.samples.filter((s) => s.source === sources[0])).toHaveLength(a.gets('/file').length)
    expect(route.samples.filter((s) => s.source === sources[1])).toHaveLength(b.gets('/file').length)
    expect(route.samples.every((s) => s.ok && s.status === 206)).toBe(true)
    expect(route.samples.reduce((sum, s) => sum + s.bytes, 0)).toBe(content.length)
  })

  it('reports the wait a busy source asks for', async () => {
    const mirror = await serve()
    const sources = sourcesOf([`${mirror.origin}/busy`])
    const route = spy(() => sources[0]!)
    await fetchTo(join(dir, 'model.safetensors'), sources, { size: content.length, route })
    expect(route.samples).toContainEqual(expect.objectContaining({ ok: false, status: 429, retryAfterMs: 3000 }))
  })

  it('says the source that delivered the most bytes served the file', async () => {
    const [a, b] = [await serve(), await serve()]
    const sources = sourcesOf([`${a.origin}/file`, `${b.origin}/file`])
    const { served } = await fetchTo(join(dir, 'model.safetensors'), sources, {
      size: content.length,
      route: spy((n) => sources[n === 0 ? 1 : 0]!),
    })
    expect(served).toBe(sources[0])
  })

  it.each([
    ['not to a second source', false, (a: string, b: string) => [source(`${a}/missing`, { headers: KEY }), source(`${b}/file`)]],
    ['not after a redirect to another origin', false, (a: string, b: string) => [source(`${a}/file?to=${b}/file`, { headers: KEY })]],
    ['still after a redirect within it', true, (a: string) => [source(`${a}/missing?to=/file`, { headers: KEY })]],
  ])('sends headers only to their own origin: %s', async (_, sent, sources) => {
    const [a, b] = [await serve(), await serve()]
    await fetchTo(join(dir, 'model.safetensors'), sources(a.origin, b.origin), { size: content.length })
    const landed = sent ? a : b
    expect(landed.gets('/file').length).toBeGreaterThan(0)
    expect(landed.gets('/file').every((s) => s.key === (sent ? KEY['x-api-key'] : undefined))).toBe(true)
  })
})

describe('inOrder', () => {
  it('offers a loose source only once every exact one lacks the file', () => {
    const [loose, exact] = [source('https://a.test/f', { loose: true }), source('https://b.test/f')]
    const route = inOrder([loose, exact])
    route.report({ source: exact, ok: false, bytes: 0, ms: 1, status: 500 })
    expect(route.pick(new Map(), new Set())).toBe(exact)
    expect(route.pick(new Map(), new Set([exact]))).toBe(loose)
  })
})

describe('scopedFetch', () => {
  it('refuses a redirect from https to http', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://example.test/file' } }))
    vi.stubGlobal('fetch', fetch)
    await expect(scopedFetch('https://example.test/file', {})).rejects.toThrow('不安全')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('envProxy', () => {
  it.each([
    ['the https one before the http one', { HTTPS_PROXY: 'http://a.test:1', http_proxy: 'http://b.test:2' }, 'http://a.test:1', []],
    ['one with no scheme as http, as curl does', { https_proxy: '127.0.0.1:7890' }, 'http://127.0.0.1:7890', []],
    [
      'the next past one that is no http address, warning of it',
      { HTTPS_PROXY: 'socks5://127.0.0.1:1080', HTTP_PROXY: 'http://b.test:2' },
      'http://b.test:2',
      ['HTTPS_PROXY'],
    ],
    ['none when the only one cannot be read, warning of it', { http_proxy: 'http://' }, '', ['http_proxy']],
  ])('takes %s', (_, env, proxy, warned) => {
    const warn = vi.fn()
    expect(envProxy(env, warn)).toBe(proxy)
    expect(warn.mock.calls.flat()).toEqual(warned.map((name) => expect.stringContaining(name)))
  })
})
