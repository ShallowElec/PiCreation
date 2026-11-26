import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import { SITE_ANSWER_LIMIT, type SiteOffer } from './shared/sites'

const SITE = 'https://hub.example'
const PLUGIN = 'test.hub'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

const rule = {
  schemaVersion: 1,
  id: 'hub',
  name: 'Hub',
  home: `${SITE}/`,
  hosts: ['hub.example'],
  auth: { credential: 'token', header: 'Authorization', value: 'Bearer {{token}}' },
  pages: [
    {
      id: 'model',
      match: { hostname: 'hub.example', pathname: '/m/:id' },
      requests: { model: { url: `${SITE}/api/{{params.id}}` } },
      offer: {
        version: '{{model.version}}',
        ref: { model: '{{params.id}}' },
        card: { name: '{{model.name}}', triggerWords: ['{{model.word}}'] },
        files: {
          each: 'model.files[]',
          as: 'f',
          name: '{{f.name}}',
          path: '{{params.id}}/{{f.name}}',
          url: `${SITE}/files/{{f.name}}`,
          sha256: '{{f.sha}}',
          ref: { file: '{{f.name}}' },
          kind: [{ value: 'lora' }],
        },
      },
    },
  ],
}

/** What each file served holds, by name. */
const FILES: Record<string, string> = {
  'pixel.safetensors': 'pixel art weights',
  'taken.safetensors': 'the site’s weights',
  'cookie.safetensors': 'weights a cookie unlocks',
  'token.safetensors': 'weights a token unlocks',
}
const model = (name: string, file: string, content = FILES[file]!) => ({
  name,
  version: 'v1',
  word: 'wink',
  files: [{ name: file, sha: sha(content) }],
})
/** The site's API answers, by model id. */
const MODELS: Record<string, unknown> = {
  1: model('Pixel', 'pixel.safetensors'),
  2: model('Pixel again', 'copy.safetensors', 'bytes the user already had'),
  3: model('Taken', 'taken.safetensors'),
  4: model('Cookie', 'cookie.safetensors'),
  5: model('Token', 'token.safetensors'),
}
/** API answers that are not a model, by model id. */
const ODD: Record<string, (res: ServerResponse) => void> = {
  busy: (res) => res.writeHead(503).end(),
  private: (res) => res.writeHead(401).end(),
  missing: (res) => res.writeHead(404).end(),
  signin: (res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>请登录</html>'),
  // Says it is too large and sends no more, so reading it to the end would never finish.
  declared: (res) => res.writeHead(200, { 'content-length': String(SITE_ANSWER_LIMIT + 1) }).write('{}'),
  // Not JSON, so a body read whole would only come back as none.
  streamed: (res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    const chunk = Buffer.alloc(1024 * 1024, 'x')
    for (let sent = 0; sent <= SITE_ANSWER_LIMIT; sent += chunk.length) res.write(chunk)
    res.end()
  },
}

let dir = ''
let kernel: Kernel
let server: Server
/** The headers of every request the site got, by path. */
const seen = new Map<string, IncomingHttpHeaders>()
const models = () => join(dir, 'data', 'models')

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-download-model-'))
  const plugin = join(dir, 'plugins', 'hub')
  await mkdir(join(plugin, 'sites'), { recursive: true })
  await writeFile(join(plugin, 'sites', 'hub.json'), JSON.stringify(rule))
  const manifest = {
    schemaVersion: 2,
    id: PLUGIN,
    version: '0.1.0',
    name: 'Hub',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { sites: ['sites/hub.json'], credentials: { token: { type: 'secret', title: 'API 令牌', optional: true } } },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  server = createServer((req, res) => {
    const path = req.url ?? ''
    if (req.method === 'GET') seen.set(path, req.headers)
    const odd = ODD[/^\/api\/([a-z]+)$/.exec(path)?.[1] ?? '']
    if (odd) return odd(res)
    const api = /^\/api\/(\d+)$/.exec(path)?.[1]
    if (api) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(MODELS[api]))
    const content = Buffer.from(FILES[path.replace('/files/', '')] ?? '')
    if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': String(content.length) }).end()
    const [, start = 0, end = content.length - 1] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')?.map(Number) ?? []
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` }).end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // The site is this server: tests reach no network.
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => fetch(String(url).replace(SITE, local), init))
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
    backend: 'fake',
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

/** The offer of model `id`'s page, stepped through as a site window does, answering from the site's API. */
async function offerOf(id: string): Promise<SiteOffer> {
  const page = `${SITE}/m/${id}`
  const first = await kernel.siteStep('hub', page, {})
  const next = 'fetch' in first ? await kernel.siteStep('hub', page, { model: { status: 200, body: MODELS[id] } }) : first
  if (!('offer' in next)) throw new Error(`no offer on ${page}`)
  return next.offer
}

const listed = (found: (m: ModelEntry) => boolean) =>
  new Promise<ModelEntry>((resolve) =>
    kernel.on('models', ({ models }) => {
      const entry = models.find(found)
      if (entry) resolve(entry)
    }),
  )

/** Resolves with the headers of the site's first request for `path`. */
const requested = (path: string) =>
  vi.waitFor(() => {
    const headers = seen.get(path)
    if (!headers) throw new Error(`${path} not requested yet`)
    return headers
  })

describe('downloadModel', () => {
  it('queues the offered file under the site folder with its canonical URL', async () => {
    expect(await kernel.siteStep('hub', `${SITE}/m/1`, {})).toEqual({ fetch: [{ name: 'model', url: `${SITE}/api/1` }] })
    const offer = await offerOf('1')
    expect(offer.files[0]).not.toHaveProperty('url')
    const entry = listed((m) => m.card.name === 'Pixel')
    const { queued, already } = await kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })
    expect([queued.length, already]).toEqual([1, []])
    expect(await entry).toMatchObject({
      path: join(models(), 'hub', '1', 'pixel.safetensors'),
      kind: 'lora',
      downloaded: true,
      card: { triggerWords: ['wink'] },
      source: {
        url: `${SITE}/files/pixel.safetensors`,
        site: 'Hub',
        page: `${SITE}/m/1`,
        siteId: 'hub',
        ref: { model: '1', file: 'pixel.safetensors' },
        version: 'v1',
      },
    })
  })

  it.each<[string, (offer: SiteOffer) => unknown, string]>([
    ['an offer it did not make', () => ({ offer: 'made-up', files: ['x'] }), '这个模型信息已过期'],
    ['a file that is not in the offer', (offer) => ({ offer: offer.id, files: ['made-up'] }), '这个模型没有这个文件'],
    ['an address given by the caller', (offer) => ({ offer: offer.id, files: [offer.files[0]!.id], urls: [`${SITE}/x`] }), 'urls'],
  ])('refuses %s', async (_, request, message) => {
    const offer = await offerOf('1')
    await expect(kernel.downloadModel(request(offer) as never)).rejects.toThrow(message)
  })

  it('refuses to overwrite a file already there', async () => {
    const own = join(models(), 'hub', '3', 'taken.safetensors')
    await mkdir(join(models(), 'hub', '3'), { recursive: true })
    await writeFile(own, 'the user’s own')
    const offer = await offerOf('3')
    await expect(kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })).rejects.toThrow('模型库中已有同名文件，没有覆盖')
    expect(await readFile(own, 'utf8')).toBe('the user’s own')
  })

  it('reports a file already in the library by hash instead of downloading it', async () => {
    await mkdir(join(models(), 'mine'), { recursive: true })
    await writeFile(join(models(), 'mine', 'had.safetensors'), 'bytes the user already had')
    const hashed = listed((m) => m.sha256 === sha('bytes the user already had'))
    await kernel.rescanModels()
    const { id } = await hashed
    const offer = await offerOf('2')
    expect(offer.files[0]?.have).toBe(id)
    const merged = listed((m) => m.id === id && m.card.name === 'Pixel again')
    expect(await kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })).toEqual({ queued: [], already: [id] })
    expect(await merged).toMatchObject({ path: join(models(), 'mine', 'had.safetensors'), source: { siteId: 'hub', page: `${SITE}/m/2` } })
    expect(seen.has('/files/copy.safetensors')).toBe(false)
  })

  it.each([
    ['the cookie when no token is saved', '4', '', { cookie: 'session=1' }, ['authorization']],
    ['the token, not the cookie, when one is saved', '5', 'secret', { authorization: 'Bearer secret' }, ['cookie']],
  ])('sends the site %s', async (_, id, token, sent, unsent) => {
    await kernel.saveCredential(PLUGIN, 'token', token)
    const offer = await offerOf(id)
    const file = offer.files[0]!
    await kernel.downloadModel({ offer: offer.id, files: [file.id], cookie: 'session=1' })
    const headers = await requested(`/files/${file.name}`)
    expect(headers).toMatchObject(sent)
    for (const name of unsent) expect(headers).not.toHaveProperty(name)
    await kernel.saveCredential(PLUGIN, 'token', '')
  })

  it('drives the API itself for a pasted link', async () => {
    const next = await kernel.siteOffer(`${SITE}/m/1`)
    expect(next).toMatchObject({ offer: { site: 'hub', card: { name: 'Pixel' }, files: [{ name: 'pixel.safetensors' }] } })
    expect(seen.get('/api/1')).toMatchObject({ accept: 'application/json' })
  })

  it.each([
    ['a server error', 'busy', 'HTTP 503'],
    ['a refusal and that a token may let it in', 'private', 'HTTP 401；这个模型可能需要登录，可以在插件设置里填写 API 令牌'],
  ])('tells the user the site answered with %s, not that the page has no model', async (_, id, message) => {
    await expect(kernel.siteOffer(`${SITE}/m/${id}`)).rejects.toThrow(message)
  })

  it.each([
    ['a model the site does not have', 'missing'],
    ['an answer that is not JSON, such as a sign-in page', 'signin'],
  ])('finds no model in %s', async (_, id) => {
    expect(await kernel.siteOffer(`${SITE}/m/${id}`)).toEqual({ none: true })
  })

  it.each([
    ['says so in its Content-Length', 'declared'],
    ['is streamed without a length', 'streamed'],
  ])('refuses an answer over 8 MiB that %s', async (_, id) => {
    await expect(kernel.siteOffer(`${SITE}/m/${id}`)).rejects.toThrow('超过 8 MiB')
  })
})
