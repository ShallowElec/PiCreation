import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compile, type MirrorSettings } from './mirrors'
import { Net, type NetDeps } from './service'

const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const sha256 = createHash('sha256').update(content).digest('hex')
let dir: string
let server: Server
let base: string
/** Each request: its path and its Authorization header. */
let seen: { url: string; auth?: string }[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-net-'))
  seen = []
  // `<path>` is the origin, `/mirror/<path>` its mirror; the origin's metadata is down, the mirror's answers.
  server = createServer((request, response) => {
    const url = request.url ?? ''
    seen.push({ url, ...(request.headers.authorization ? { auth: request.headers.authorization } : {}) })
    if (url.endsWith('/meta')) {
      response.writeHead(url.startsWith('/mirror/') ? 200 : 503)
      response.end('{"version":"1"}')
      return
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')!.map(Number) as [number, number, number]
    response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` })
    response.end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

/** A Net whose rules make the test server's `/mirror/<path>` a mirror, named 镜像, of `<path>`. */
function net(settings: Partial<MirrorSettings> & { bandwidth?: number } = {}, deps: Partial<NetDeps> = {}) {
  const rules = compile([
    {
      plugin: 'test',
      file: {
        schemaVersion: 1,
        upstreams: [{ id: 'site', name: 'Site', match: [`${base}/{path*}`] }],
        mirrors: [
          {
            id: 'm',
            name: '镜像',
            upstream: 'site',
            rewrite: [{ from: `${base}/{path*}`, to: `${base}/mirror/{path*}`, example: { from: '', to: '' } }],
            exact: true,
            partial: false,
            index: true,
          },
        ],
      },
    },
  ])
  const service = new Net({ rules: async () => rules, settings: () => ({ proxy: '', bandwidth: 0, parallel: 2, ...settings }), ...deps })
  service.apply()
  return service
}

const picked = { picks: { site: 'm' } }
const fetchTo = (service: Net, name: string, headers?: Record<string, Record<string, string>>) =>
  service.download(
    { urls: [`${base}/${name}`], target: join(dir, name), size: content.length, sha256, ...(headers ? { headers } : {}) },
    new AbortController().signal,
    () => {},
    { chunk: 8 },
  )

describe('Net', () => {
  it('downloads a file from the mirror chosen and says which served it', async () => {
    const served = await fetchTo(net(picked), 'model.safetensors')
    expect(await readFile(join(dir, 'model.safetensors'))).toEqual(content)
    expect(served).toEqual({ url: `${base}/mirror/model.safetensors`, mirror: { id: 'm', name: '镜像' } })
  })

  it('never sends a mirror the headers meant for the origin', async () => {
    await fetchTo(net(picked), 'private', { [base]: { authorization: 'Bearer secret' } })
    expect(seen.some((s) => s.url.startsWith('/mirror/'))).toBe(true)
    expect(seen.filter((s) => s.auth)).toEqual(seen.filter((s) => !s.url.startsWith('/mirror/')))
  })

  it.each<[string, Partial<MirrorSettings>, { mirrors?: boolean }, number, string[]]>([
    ['stays on the origin by default', {}, {}, 503, ['/meta']],
    ['stays on the origin by default, even past a picked mirror', picked, {}, 503, ['/meta']],
    ['asks the mirrors when told to', {}, { mirrors: true }, 200, ['/meta', '/mirror/meta']],
  ])('fetches metadata: %s', async (_, settings, init, status, asked) => {
    const response = await net(settings).fetch(`${base}/meta`, init)
    expect(response.status).toBe(status)
    expect(seen.map((s) => s.url)).toEqual(asked)
  })

  it('makes every transfer share one bandwidth limit', async () => {
    // The clock stands still, so only the bucket the transfers share can make the second one wait longer.
    const waits: number[] = []
    const service = net({ bandwidth: content.length }, { now: () => 0, sleep: async (ms) => void waits.push(ms) })
    await fetchTo(service, 'a')
    await fetchTo(service, 'b')
    expect(Math.max(...waits)).toBe(2000)
  })
})
