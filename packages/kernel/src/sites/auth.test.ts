import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from '../kernel'
import type { SiteOffer } from '../shared/sites'

/** Two sites, each the only one of its plugin, that let a model's API and file through only with their own token. */
const TOKENS = { gated: 'hf_gated-0123456789', other: 'hf_other-9876543210' }
const WEIGHTS = 'gated weights'
const sha = createHash('sha256').update(WEIGHTS).digest('hex')

const rule = (id: keyof typeof TOKENS) => ({
  schemaVersion: 1,
  id,
  name: id,
  ...(id === 'gated' ? { icon: 'icons/gated site.svg' } : {}),
  home: `https://${id}.example/`,
  hosts: [`${id}.example`],
  auth: { credential: 'token', header: 'Authorization', value: 'Bearer {{token}}', help: `https://${id}.example/tokens` },
  pages: [
    {
      id: 'model',
      match: { hostname: `${id}.example`, pathname: '/m/:id' },
      requests: { model: { url: `https://${id}.example/api/{{params.id}}` } },
      offer: {
        card: { name: '{{model.name}}' },
        files: {
          each: 'model.files[]',
          as: 'f',
          name: '{{f.name}}',
          path: '{{params.id}}/{{f.name}}',
          url: `https://${id}.example/files/{{f.name}}`,
          sha256: '{{f.sha}}',
        },
      },
    },
  ],
})

let dir = ''
let kernel: Kernel
let server: Server
/** The headers of every request a site got, by host and path. */
const seen = new Map<string, IncomingHttpHeaders>()

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-site-auth-'))
  for (const id of ['gated', 'other'] as const) {
    const plugin = join(dir, 'plugins', id)
    await mkdir(join(plugin, 'sites'), { recursive: true })
    await writeFile(join(plugin, 'sites', `${id}.json`), JSON.stringify(rule(id)))
    const manifest = {
      schemaVersion: 2,
      id: `test.${id}`,
      version: '0.1.0',
      name: id,
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
      contributes: {
        sites: [`sites/${id}.json`],
        credentials: {
          token: { type: 'secret', title: 'API 令牌', optional: true },
          // Another credential of the same plugin, which signing out of the site must leave alone.
          account: { type: 'text', title: '账户', optional: true },
        },
      },
    }
    await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  }
  server = createServer((req, res) => {
    const host = req.headers['x-site'] as keyof typeof TOKENS
    const path = req.url ?? ''
    if (req.method === 'GET') seen.set(`${host}${path}`, req.headers)
    if (req.headers.authorization !== `Bearer ${TOKENS[host]}`) return res.writeHead(401).end()
    if (path.startsWith('/api/'))
      return (
        res
          .writeHead(200, { 'content-type': 'application/json' })
          // The model `bad` names a hash its file does not have, so its download fails and keeps its headers to resume.
          .end(JSON.stringify({ name: 'Gated', files: [{ name: 'w.safetensors', sha: path === '/api/bad' ? 'f'.repeat(64) : sha }] }))
      )
    const content = Buffer.from(WEIGHTS)
    if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': String(content.length) }).end()
    const [, start = 0, end = content.length - 1] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')?.map(Number) ?? []
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` }).end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // Both sites are this server, told apart by a header: tests reach no network.
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => {
    const { hostname, pathname } = new URL(String(url))
    const headers = new Headers(init?.headers)
    headers.set('x-site', hostname.split('.')[0]!)
    return fetch(`${local}${pathname}`, { ...init, headers })
  })
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
    fakeBackend: true,
    secrets: { load: async () => ({}), save: async () => undefined },
  })
})

afterAll(async () => {
  await kernel.close()
  vi.unstubAllGlobals()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  await kernel.saveCredential('test.gated', 'token', TOKENS.gated)
  await kernel.saveCredential('test.gated', 'account', 'me')
  await kernel.saveCredential('test.other', 'token', TOKENS.other)
})

const PAGE = 'https://gated.example/m/1'

async function offer(page = PAGE): Promise<SiteOffer> {
  const next = await kernel.siteOffer(page)
  if (!('offer' in next)) throw new Error('no offer')
  return next.offer
}

/** Whether each credential of the two plugins is saved. */
async function saved(): Promise<Record<string, boolean>> {
  const { plugins } = (await kernel.session()).plugins
  return Object.fromEntries(
    plugins.filter((p) => p.id.startsWith('test.')).flatMap((p) => p.credentials.map((c) => [`${p.id}.${c.key}`, c.saved])),
  )
}

describe('a site’s API token', () => {
  it('uses the site’s token for kernel-side requests and downloads', async () => {
    const { id, files } = await offer()
    expect(await kernel.siteStep('gated', PAGE, {})).toMatchObject({ offer: { card: { name: 'Gated' } } })
    await kernel.downloadModel({ offer: id, files: [files[0]!.id], cookie: 'session=1' })
    const file = await vi.waitFor(() => seen.get('gated/files/w.safetensors') ?? Promise.reject(new Error('not requested yet')))
    expect(file).toMatchObject({ authorization: `Bearer ${TOKENS.gated}` })
    expect(file).not.toHaveProperty('cookie')
  })

  it.each<[string, () => Promise<unknown>]>([
    ['siteRules', () => kernel.siteRules()],
    ['siteStep', () => kernel.siteStep('gated', PAGE, {})],
    ['siteOffer', () => kernel.siteOffer(PAGE)],
    [
      'downloadModel',
      async () => {
        const { id, files } = await offer('https://gated.example/m/2')
        return kernel.downloadModel({ offer: id, files: [files[0]!.id] })
      },
    ],
    ['a failed siteOffer', () => kernel.siteOffer('https://other.example/m/1').catch((e: unknown) => String(e))],
    ['session', () => kernel.session()],
    ['logs', () => kernel.logs()],
  ])('never returns the token: %s', async (_, made) => {
    // The other site's token is wrong for it here, so a failure names the host it tried with that token.
    await kernel.saveCredential('test.other', 'token', TOKENS.gated)
    const text = JSON.stringify(await made())
    for (const token of Object.values(TOKENS)) expect(text).not.toContain(token)
  })

  it('names where the token is saved and where the site makes one, but not the token', async () => {
    expect((await kernel.siteRules()).find((s) => s.id === 'gated')?.token).toEqual({
      plugin: 'test.gated',
      credential: 'token',
      help: 'https://gated.example/tokens',
    })
  })

  it('gives a site’s icon as its address on the kernel, and no icon for a site without one', async () => {
    const rules = await kernel.siteRules()
    expect(rules.find((s) => s.id === 'gated')?.icon).toBe('/plugins/test.gated/icons/icons/gated%20site.svg')
    expect(rules.find((s) => s.id === 'other')).not.toHaveProperty('icon')
  })

  it('clearSiteLogin removes only that site’s token, and the kernel then reads the site signed out', async () => {
    await kernel.clearSiteLogin('gated')
    expect(await saved()).toEqual({
      'test.gated.token': false,
      'test.gated.account': true,
      'test.other.token': true,
      'test.other.account': false,
    })
    await expect(kernel.siteOffer(PAGE)).rejects.toThrow('HTTP 401')
  })

  it('clearSiteLogin takes the token out of the site’s downloads kept in downloads.json', async () => {
    const { id, files } = await offer('https://gated.example/m/bad')
    const { queued } = await kernel.downloadModel({ offer: id, files: [files[0]!.id] })
    const queue = join(dir, 'data', 'downloads.json')
    // This download's own failure: the earlier tests' downloads, restarted without the token by the sign-out above,
    // fail too, and one of them landing first would let the read below run before this download was saved.
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(queue, 'utf8'))).toContainEqual(expect.objectContaining({ id: queued[0], state: 'failed' })),
    )
    expect(await readFile(queue, 'utf8')).toContain(TOKENS.gated)
    await kernel.clearSiteLogin('gated')
    expect(await readFile(queue, 'utf8')).not.toContain(TOKENS.gated)
  })
})
