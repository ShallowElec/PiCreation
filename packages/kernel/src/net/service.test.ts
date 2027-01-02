import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Mirror } from '@picreation/plugin-api'
import type { NetSettings, UpstreamStatus } from '../shared/models'
import { DEFAULT_NET } from '../shared/prefs'
import { Health } from './health'
import { compile, type MirrorRules, type MirrorSettings } from './mirrors'
import { Net, type NetDeps, type Progress } from './service'

const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const sha256 = createHash('sha256').update(content).digest('hex')
let dir: string
let server: Server
let base: string
/** Each request: its path and its Authorization header. */
let seen: { url: string; auth?: string }[] = []
/** While set, the mirror answers no chunk after the first. */
let stall = false

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-net-'))
  seen = []
  stall = false
  // `<path>` is the origin, `/mirror/<path>` its mirror; the origin's metadata is down, the mirror's answers. A request
  // without a range asks whether a file is there: all are but those named missing.
  server = createServer((request, response) => {
    const url = request.url ?? ''
    seen.push({ url, ...(request.headers.authorization ? { auth: request.headers.authorization } : {}) })
    if (url.endsWith('/meta')) {
      response.writeHead(url.startsWith('/mirror/') ? 200 : 503)
      response.end('{"version":"1"}')
      return
    }
    if (!request.headers.range) {
      response.writeHead(url.includes('missing') ? 404 : 200)
      response.end()
      return
    }
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')!.map(Number) as [number, number, number]
    if (stall && start > 0 && url.startsWith('/mirror/')) return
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

/** Fails the run on an error the service can only report. */
const error = (message: string) => {
  throw new Error(message)
}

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
  const service = new Net({ rules: async () => rules, settings: () => ({ ...DEFAULT_NET, ...settings }), error, ...deps })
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

  it('leaves the time to connect out of a resumed download’s speed', async () => {
    let clock = 0
    const speeds: number[] = []
    const target = join(dir, 'a')
    await writeFile(`${target}.part`, content.subarray(0, 24))
    await writeFile(`${target}.part.json`, JSON.stringify({ size: content.length, chunk: 8, sha256, done: [0, 1, 2] }))
    const told = (p: Progress) => {
      if (p.bytesPerSecond !== undefined) speeds.push(p.bytesPerSecond)
      // The bytes on disk are told at once; connecting then takes 20 s, and each piece after it comes a second apart.
      clock += speeds.length || p.bytes > 24 ? 1000 : 20_000
    }
    const request = { urls: [`${base}/a`], target, size: content.length, sha256 }
    await net({ mirrors: 'off' }, { now: () => clock }).download(request, new AbortController().signal, told, { chunk: 8 })
    expect(speeds.length).toBeGreaterThan(0)
    expect(Math.min(...speeds)).toBeGreaterThanOrEqual(4)
  })

  it('drops the speed and remaining time when verification discards the partial file', async () => {
    let clock = 0
    const samples: Progress[] = []
    const request = { urls: [`${base}/bad`], target: join(dir, 'bad'), size: content.length, sha256: 'f'.repeat(64) }
    const service = net({ mirrors: 'off' }, { now: () => clock })
    const measure = (p: Progress) => {
      samples.push(p)
      clock += 1000
    }
    await expect(service.download(request, new AbortController().signal, measure, { chunk: 8 })).rejects.toThrow('校验失败')
    expect(samples.some((s) => (s.bytesPerSecond ?? 0) > 0)).toBe(true)
    expect(samples.at(-1)).toMatchObject({ bytes: 0, total: content.length })
    expect(samples.at(-1)?.bytesPerSecond).toBeUndefined()
    expect(samples.at(-1)?.etaSeconds).toBeUndefined()
  })

  it('names as current the source a download under way comes from, though a new measure would start one elsewhere', async () => {
    stall = true
    const health = measured({ m: 2 })
    const service = net({}, { health })
    const stop = new AbortController()
    let source: string | undefined
    const request = { urls: [`${base}/a`], target: join(dir, 'a'), size: content.length, sha256 }
    const under = service.download(request, stop.signal, (p) => (source = p.source?.id), { chunk: 8 })
    await expect.poll(() => source).toBe('m')
    health.report({ source: { url: `${base}/`, via: new URL(base).host }, ok: true, bytes: 10 * MiB, ms: 1000 })
    expect(service.status()[0]?.current).toBe('m')
    stop.abort()
    await expect(under).rejects.toThrow()
    expect(service.status()[0]?.current).toBe('origin')
  })
})

const MiB = 2 ** 20
const prefix = (from: string, to: string) => ({ from: `${from}{path*}`, to: `${to}{path*}`, example: { from: '', to: '' } })
const mirror = (id: string, upstream: string, rewrite: Mirror['rewrite'], more: Partial<Mirror> = {}): Mirror => ({
  id,
  name: id,
  upstream,
  rewrite,
  exact: true,
  partial: false,
  index: true,
  ...more,
})
const PYPI = 'files.pythonhosted.org'
const INDEX = 'https://pypi.org/simple'
/** A PyPI mirror at `at`, which sets the index variables to its own index. */
const pypiMirror = (id: string, at: string, more: Partial<Mirror> = {}) =>
  mirror(id, 'pypi', [prefix(`https://${PYPI}/packages/`, `${at}/packages/`), prefix(`${INDEX}/`, `${at}/simple/`)], {
    env: { UV_DEFAULT_INDEX: `${at}/simple`, PIP_INDEX_URL: `${at}/simple` },
    ...more,
  })
/** PyPI with two mirrors, one that serves files but no index, and a loose copy; no probe file, so nothing is measured. */
const pypi = compile([
  {
    plugin: 'test',
    file: {
      schemaVersion: 1,
      upstreams: [{ id: 'pypi', name: 'PyPI', match: [`https://${PYPI}/packages/{path*}`, `${INDEX}/{path*}`] }],
      mirrors: [
        pypiMirror('tuna', 'https://pypi.tuna.tsinghua.edu.cn'),
        pypiMirror('aliyun', 'https://mirrors.aliyun.com/pypi'),
        pypiMirror('files', 'https://files.example', { index: false, env: {} }),
        pypiMirror('copy', 'https://copy.example', { exact: false }),
      ],
    },
  },
])

/** A health record that knows these speeds in MiB/s, by source; `down` cools a source down. */
function measured(speeds: Record<string, number | 'down'>): Health {
  const health = new Health({ now: () => 0 })
  for (const [via, speed] of Object.entries(speeds)) {
    const source = { url: `https://${via}/`, via }
    health.report(
      speed === 'down' ? { source, ok: false, bytes: 0, ms: 0, status: 503 } : { source, ok: true, bytes: speed * MiB, ms: 1000 },
    )
  }
  return health
}

function children(
  settings: Partial<NetSettings>,
  speeds: Record<string, number | 'down'> = {},
  rules = pypi,
  deps: Partial<NetDeps> = {},
): Net {
  return new Net({ rules: async () => rules, settings: () => ({ ...DEFAULT_NET, ...settings }), health: measured(speeds), error, ...deps })
}

const envOf = (id: string) => pypi.mirrors.find((m) => m.id === id)!.env

describe('Net for the processes the app starts', () => {
  it.each<[string, Partial<NetSettings>, Record<string, number | 'down'>, string | undefined]>([
    ['mirrors off keep the origin, past a pick', { mirrors: 'off', picks: { pypi: 'tuna' } }, { [PYPI]: 1, tuna: 10 }, undefined],
    ['a picked mirror serves although the origin is faster', { picks: { pypi: 'tuna' } }, { [PYPI]: 10, tuna: 1 }, 'tuna'],
    ['a picked origin serves although it is down', { picks: { pypi: 'origin' } }, { [PYPI]: 'down', tuna: 10 }, undefined],
    ['an unknown pick leaves it to the speeds', { picks: { pypi: 'gone' } }, { [PYPI]: 1, tuna: 2.5 }, 'tuna'],
    ['auto keeps an origin a mirror beats by 1.5×', {}, { [PYPI]: 10, tuna: 15, aliyun: 1 }, undefined],
    ['auto takes a mirror 2.5× faster', {}, { [PYPI]: 10, tuna: 25, aliyun: 1 }, 'tuna'],
    ['auto takes the fastest mirror when the origin is down', {}, { [PYPI]: 'down', tuna: 2, aliyun: 3 }, 'aliyun'],
    ['auto never takes a loose mirror', {}, { [PYPI]: 1, copy: 100 }, undefined],
    ['a loose mirror cannot be picked', { picks: { pypi: 'copy' } }, { [PYPI]: 1, copy: 100 }, undefined],
  ])('chooses a source: %s', async (_, settings, speeds, chosen) => {
    expect(await children(settings, speeds).env(['pypi'])).toEqual(chosen ? envOf(chosen) : {})
  })

  it('gives a process the proxy in both cases, this machine left out, besides the chosen mirror’s variables', async () => {
    const proxy = 'http://127.0.0.1:7890'
    const loopback = 'localhost,127.0.0.1,::1'
    const vars = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: loopback, no_proxy: loopback }
    expect(await children({ proxy, picks: { pypi: 'tuna' } }).env(['pypi', 'unknown'])).toEqual({ ...vars, ...envOf('tuna') })
    expect(await children({ proxy, mirrors: 'off', picks: { pypi: 'tuna' } }).env(['pypi'])).toEqual(vars)
  })

  it('measures an upstream on its probe file before choosing, and leaves an unreachable origin for the mirror', async () => {
    // Nothing listens on port 1, so the origin refuses at once.
    const origin = 'http://127.0.0.1:1/'
    const rules = compile([
      {
        plugin: 'test',
        file: {
          schemaVersion: 1,
          upstreams: [{ id: 'site', name: 'Site', match: [`${origin}{path*}`], probe: `${origin}probe.bin` }],
          mirrors: [mirror('m', 'site', [prefix(origin, `${base}/mirror/`)], { env: { HF_ENDPOINT: `${base}/mirror` } })],
        },
      },
    ])
    const service = new Net({ rules: async () => rules, settings: () => DEFAULT_NET, error })
    expect(await service.env(['site'])).toEqual({ HF_ENDPOINT: `${base}/mirror` })
    expect(seen.map((s) => s.url)).toEqual(['/mirror/probe.bin'])
  })

  it('measures each source once while the measurement is fresh, and again when asked', async () => {
    const rules = compile([
      {
        plugin: 'test',
        file: {
          schemaVersion: 1,
          upstreams: [{ id: 'site', name: 'Site', match: [`${base}/{path*}`], probe: `${base}/probe.bin` }],
          mirrors: [mirror('m', 'site', [prefix(`${base}/`, `${base}/mirror/`)])],
        },
      },
    ])
    const told: UpstreamStatus[][] = []
    const service = new Net({ rules: async () => rules, settings: () => DEFAULT_NET, changed: (status) => void told.push(status), error })
    await service.resolve(`${base}/a.bin`)
    await service.resolve(`${base}/b.bin`)
    expect(seen).toHaveLength(2)
    await service.probe()
    expect(seen.map((s) => s.url).sort()).toEqual(['/mirror/probe.bin', '/mirror/probe.bin', '/probe.bin', '/probe.bin'])
    await expect.poll(() => told.at(-1)?.[0]?.sources.every((s) => s.bytesPerSecond)).toBe(true)
  })

  it.each<[string, Record<string, number | 'down'>, string]>([
    ['the fastest source, even by less than a process needs to leave the origin', { [PYPI]: 679, tuna: 824 }, 'tuna'],
    ['the origin while it is the fastest', { [PYPI]: 900, tuna: 824 }, 'origin'],
    ['the origin while nothing is measured', {}, 'origin'],
    ['the first mirror up while the origin is down and nothing else is measured', { [PYPI]: 'down' }, 'tuna'],
  ])('names as current, in auto, %s, as a download starts on it', (_, speeds, current) => {
    const service = children({}, speeds)
    service.rulesChanged()
    return expect.poll(() => service.status()[0]?.current).toBe(current)
  })

  it('tells the status of each upstream: the source a download starts on, and how each source is doing', async () => {
    const status = await new Promise<UpstreamStatus[]>((resolve) => {
      children({}, { [PYPI]: 'down', tuna: 2 }, pypi, { changed: resolve }).rulesChanged()
    })
    expect(status).toEqual([
      {
        id: 'pypi',
        name: 'PyPI',
        current: 'tuna',
        sources: [
          { id: 'origin', name: '官方', down: '服务器出错（HTTP 503）' },
          { id: 'tuna', name: 'tuna', bytesPerSecond: 2 * MiB, measuredAt: 0 },
          { id: 'aliyun', name: 'aliyun' },
          { id: 'files', name: 'files' },
        ],
      },
    ])
  })

  it('tells last the status under the rules read last, when they change while one is being told', async () => {
    const told: UpstreamStatus[][] = []
    let first!: (rules: MirrorRules) => void
    let rules = new Promise<MirrorRules>((resolve) => (first = resolve))
    const service = children({}, {}, pypi, { rules: () => rules, changed: (status) => void told.push(status) })
    service.rulesChanged()
    rules = Promise.resolve(compile([]))
    service.rulesChanged()
    first(pypi)
    await expect.poll(() => told.map((status) => status.length)).toEqual([1, 0])
  })

  it('reports rules it cannot read, and tells the status once they can be read', async () => {
    const errors: string[] = []
    const told: UpstreamStatus[][] = []
    let read = (): Promise<MirrorRules> => Promise.reject(new Error('EACCES'))
    const changed = (status: UpstreamStatus[]) => void told.push(status)
    const service = children({}, {}, pypi, { rules: () => read(), changed, error: (message) => void errors.push(message) })
    service.rulesChanged()
    await expect.poll(() => errors).toEqual(['could not tell the mirror status: EACCES'])
    read = async () => pypi
    service.rulesChanged()
    await expect.poll(() => told).toHaveLength(1)
  })

  it.each<[string, Partial<NetSettings>, Record<string, number | 'down'>, string[]]>([
    ['mirrors off', { mirrors: 'off', picks: { pypi: 'tuna' } }, { tuna: 10 }, [INDEX]],
    ['the origin picked', { picks: { pypi: 'origin' } }, { [PYPI]: 'down', tuna: 10 }, [INDEX]],
    ['a mirror picked', { picks: { pypi: 'aliyun' } }, { tuna: 10 }, ['https://mirrors.aliyun.com/pypi/simple', INDEX]],
    [
      'auto choosing a mirror',
      {},
      { [PYPI]: 1, tuna: 3, aliyun: 5, files: 100, copy: 100 },
      ['https://mirrors.aliyun.com/pypi/simple', 'https://pypi.tuna.tsinghua.edu.cn/simple', INDEX],
    ],
    [
      'auto keeping the origin',
      {},
      { [PYPI]: 10, tuna: 3, aliyun: 5 },
      [INDEX, 'https://mirrors.aliyun.com/pypi/simple', 'https://pypi.tuna.tsinghua.edu.cn/simple'],
    ],
  ])('lists the indexes to try in order with %s', async (_, settings, speeds, indexes) => {
    expect(await children(settings, speeds).mirrors(INDEX)).toEqual(indexes)
  })

  it.each<[string, Partial<NetSettings>, Record<string, number | 'down'>, string[]]>([
    ['mirrors off', { mirrors: 'off', picks: { pypi: 'tuna' } }, { tuna: 10 }, ['origin']],
    ['a mirror picked', { picks: { pypi: 'aliyun' } }, { tuna: 10 }, ['aliyun', 'origin']],
    ['auto choosing a mirror', {}, { [PYPI]: 1, tuna: 3, aliyun: 5, files: 100, copy: 100 }, ['aliyun', 'tuna', 'origin']],
    ['auto keeping the origin', {}, { [PYPI]: 10, tuna: 3, aliyun: 5 }, ['origin', 'aliyun', 'tuna']],
  ])('lists the variables for a process to try in order with %s', async (_, settings, speeds, sources) => {
    const tried = await children(settings, speeds).envsToTry('pypi')
    expect(tried.map((t) => t.source.id)).toEqual(sources)
    expect(tried.map((t) => t.env)).toEqual(sources.map((id) => (id === 'origin' ? {} : envOf(id))))
  })

  it.each<[string, Partial<NetSettings>, Record<string, number | 'down'>, string, 'file' | 'index', string]>([
    ['a file a partial mirror has', { picks: { torch: 'files' } }, {}, 'cu128/torch.whl', 'file', '/files/cu128/torch.whl'],
    ['a file a partial mirror lacks', { picks: { torch: 'files' } }, {}, 'cu128/missing.whl', 'file', ''],
    ['an index from a picked mirror that serves no indexes', { picks: { torch: 'files' } }, {}, 'cu128', 'index', ''],
    ['an index in auto, past a faster mirror that serves none', {}, { 'download.pytorch.org': 1, files: 100 }, 'cu128', 'index', ''],
    ['an index from a picked partial mirror that has it', { picks: { torch: 'index' } }, {}, 'cu128', 'index', '/index/cu128'],
  ])('hands a process %s', async (_, settings, speeds, path, use, served) => {
    const torch = 'https://download.pytorch.org/whl/'
    const rules = compile([
      {
        plugin: 'test',
        file: {
          schemaVersion: 1,
          upstreams: [{ id: 'torch', name: 'PyTorch', match: [`${torch}{path*}`] }],
          mirrors: [
            mirror('files', 'torch', [prefix(torch, `${base}/files/`)], { partial: true, index: false }),
            mirror('index', 'torch', [prefix(torch, `${base}/index/`)], { partial: true }),
          ],
        },
      },
    ])
    expect(await children(settings, speeds, rules).resolve(`${torch}${path}`, use)).toBe(served ? `${base}${served}` : `${torch}${path}`)
  })

  const GH = 'https://github.com/'
  const PBS = `${GH}astral-sh/python-build-standalone/releases/`
  const release = `${PBS}download/cpython.tar.gz`
  const ghfast = `https://ghfast.example/${release}`
  it.each<[string, Partial<NetSettings>, Record<string, number | 'down'>, string, string]>([
    ['the pick on the enclosing upstream alone', { picks: { github: 'ghfast' } }, { 'github.com': 1, npm: 100 }, ghfast, 'ghfast'],
    ['the inner upstream’s pick over the enclosing one', { picks: { github: 'ghfast', pbs: 'origin' } }, { npm: 100 }, release, 'origin'],
    [
      'the inner upstream’s pick of the enclosing one’s mirror',
      { picks: { pbs: 'ghfast' } },
      { 'github.com': 10, npm: 100 },
      ghfast,
      'ghfast',
    ],
    ['in auto, the enclosing upstream’s mirrors too', {}, { 'github.com': 1, ghfast: 10 }, ghfast, 'ghfast'],
  ])('chooses for an upstream inside another as downloads do: %s', async (_, settings, speeds, resolved, current) => {
    const rules = compile([
      {
        plugin: 'test',
        file: {
          schemaVersion: 1,
          upstreams: [
            { id: 'github', name: 'GitHub', match: [`${GH}{path*}`] },
            { id: 'pbs', name: 'python-build-standalone', match: [`${PBS}{path*}`] },
          ],
          mirrors: [
            mirror('ghfast', 'github', [prefix(GH, `https://ghfast.example/${GH}`)]),
            mirror('npm', 'pbs', [prefix(PBS, 'https://npm.example/pbs/')]),
          ],
        },
      },
    ])
    const service = children(settings, speeds, rules)
    expect(await service.resolve(release)).toBe(resolved)
    expect(service.status().find((u) => u.id === 'pbs')?.current).toBe(current)
  })

  it.each([
    ['the inner upstream for a URL inside it', `${PBS}download/a.tar.gz`, 'pbs'],
    ['the enclosing upstream for a URL outside the inner one', `${GH}owner/repo`, 'github'],
    ['none for a URL no upstream owns', 'https://example.com/a', undefined],
  ])('names %s as the upstream that owns it', async (_, url, upstream) => {
    const rules = compile([
      {
        plugin: 'test',
        file: {
          schemaVersion: 1,
          upstreams: [
            { id: 'github', name: 'GitHub', match: [`${GH}{path*}`] },
            { id: 'pbs', name: 'python-build-standalone', match: [`${PBS}{path*}`] },
          ],
          mirrors: [],
        },
      },
    ])
    expect(await children({}, {}, rules).upstreamOf(url)).toBe(upstream)
  })
})
