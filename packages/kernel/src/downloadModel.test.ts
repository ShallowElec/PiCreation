import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import type { LibraryEntry } from './shared/models'
import { SITE_ANSWER_LIMIT, type SiteOffer } from './shared/sites'
import { weights } from './testing'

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
        groups: ['diffusers'],
      },
    },
  ],
}

/** The files of model 6, a diffusers folder. */
const MEMBERS = ['model_index.json', 'unet/config.json', 'unet/diffusion_pytorch_model.safetensors']
/** What the user already has of the model the site lists as 2. */
const HAD = weights('the user already had')
/** What each file served holds, by name. */
const FILES: Record<string, string> = {
  'pixel.safetensors': weights('pixel art'),
  'taken.safetensors': weights('the site’s'),
  'cookie.safetensors': weights('a cookie unlocks'),
  'token.safetensors': weights('a token unlocks'),
  'single.safetensors': weights('the one file of its model'),
  'cut.safetensors': weights('cut short once here'),
  'detail-a.safetensors': weights('the first of two files'),
  'detail-b.safetensors': weights('the second of two files'),
  'model_index.json': JSON.stringify({ _class_name: 'StableDiffusionXLPipeline' }),
  'unet/config.json': '{}',
  'unet/diffusion_pytorch_model.safetensors': weights('unet'),
}
/** Served only once this is resolved, so a test can see the library while a group is still downloading. */
const held = new Map<string, Promise<void>>()
const model = (name: string, file: string, content = FILES[file]!) => ({
  name,
  version: 'v1',
  word: 'wink',
  files: [{ name: file, sha: sha(content) }],
})
const pipeline = {
  name: 'Pipeline',
  version: 'v1',
  // The configs are small files the site keeps out of LFS, so it gives no hash for them.
  files: MEMBERS.map((name) => (name.endsWith('.json') ? { name } : { name, sha: sha(FILES[name]!) })),
}
/** The site's API answers, by model id. */
const MODELS: Record<string, unknown> = {
  1: model('Pixel', 'pixel.safetensors'),
  2: model('Pixel again', 'copy.safetensors', HAD),
  3: model('Taken', 'taken.safetensors'),
  4: model('Cookie', 'cookie.safetensors'),
  5: model('Token', 'token.safetensors'),
  6: pipeline,
  7: pipeline,
  8: pipeline,
  9: model('Single', 'single.safetensors'),
  11: model('Cut', 'cut.safetensors'),
  10: {
    ...model('Two files', 'detail-a.safetensors'),
    files: ['detail-a', 'detail-b'].map((n) => ({ name: `${n}.safetensors`, sha: sha(FILES[`${n}.safetensors`]!) })),
  },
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
    contributes: {
      sites: ['sites/hub.json'],
      credentials: { token: { type: 'secret', title: 'API 令牌', optional: true } },
      modelFamilies: [{ id: 'sdxl', name: 'SDXL', kind: 'image', diffusersClass: 'StableDiffusionXL' }],
    },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  const respond = (req: IncomingMessage, res: ServerResponse) => {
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
  }
  server = createServer((req, res) => {
    const wait = held.get(req.url ?? '')
    if (wait) void wait.then(() => respond(req, res))
    else respond(req, res)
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

/** The offer of model `id`'s page, stepped through as a site window does, answering from the site's API. */
async function offerOf(id: string): Promise<SiteOffer> {
  const page = `${SITE}/m/${id}`
  const first = await kernel.siteStep('hub', page, {})
  const next = 'fetch' in first ? await kernel.siteStep('hub', page, { model: { status: 200, body: MODELS[id] } }) : first
  if (!('offer' in next)) throw new Error(`no offer on ${page}`)
  return next.offer
}

const listed = (found: (m: LibraryEntry) => boolean) =>
  new Promise<LibraryEntry>((resolve) =>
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

  it('names a file picked among several of one model after itself in the library, as the queue does', async () => {
    const offer = await offerOf('10')
    const picked = offer.files.find((f) => f.name === 'detail-b.safetensors')!
    const path = join(models(), 'hub', '10', 'detail-b.safetensors')
    const entry = listed((m) => m.path === path)
    await kernel.downloadModel({ offer: offer.id, files: [picked.id] })
    expect((await entry).card).toMatchObject({ name: 'detail-b.safetensors', triggerWords: ['wink'] })
  })

  it('queues all members of a group into its folder and lists the folder, as one model known by the identity its offer showed, once they are all there', async () => {
    const offer = await offerOf('6')
    expect(offer.files.map((f) => f.name)).toEqual(['unet/diffusion_pytorch_model.safetensors'])
    const folder = join(models(), 'hub', '6')
    const weights = '/files/unet/diffusion_pytorch_model.safetensors'
    // The weights wait until the index is downloaded, which alone already makes the folder look like a model.
    const { promise: indexDone, resolve: release } = Promise.withResolvers<void>()
    held.set(weights, indexDone)
    kernel.on('downloads', ({ downloads }) => {
      if (downloads.some((d) => d.path === folder && d.parts.some((p) => p.name === 'model_index.json' && p.state === 'done'))) release()
    })
    const whole = new Promise<boolean>((resolve) =>
      kernel.on('models', ({ models }) => {
        if (models.some((m) => m.path === folder)) resolve(MEMBERS.every((f) => existsSync(join(folder, f))))
      }),
    )
    const entry = listed((m) => m.path === folder)
    const { queued } = await kernel.downloadModel({ offer: offer.id, group: offer.groups[0]!.id })
    expect(queued).toHaveLength(3)
    expect(await whole).toBe(true)
    const { source, ...listedEntry } = await entry
    expect(listedEntry).toMatchObject({ format: 'folder', architecture: 'sdxl', downloaded: true, card: { name: 'Pipeline' } })
    expect(listedEntry.id).toBe(`sha256:${offer.groups[0]!.sha256!}`)
    expect(source).toEqual({ site: 'Hub', page: `${SITE}/m/6`, siteId: 'hub', ref: { model: '6' }, version: 'v1' })
    held.delete(weights)
  })

  it('downloads a group whose weights were downloaded alone before', async () => {
    const offer = await offerOf('7')
    const folder = join(models(), 'hub', '7')
    const weights = listed((m) => m.path === join(folder, 'unet', 'diffusion_pytorch_model.safetensors') && m.sha256 !== undefined)
    await kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })
    await weights
    // Model 6's folder has the same weights, so this one is listed as a copy of it.
    const whole = listed((m) => [m.path, ...m.copies].includes(folder))
    expect((await kernel.downloadModel({ offer: offer.id, group: offer.groups[0]!.id })).queued).toHaveLength(3)
    expect(await whole).toMatchObject({ format: 'folder', card: { name: 'Pipeline' } })
  })

  it.each([
    ['a model of one file after the model', '9', 'Single'],
    ['a file picked among a model’s several after the file', '8', 'unet/diffusion_pytorch_model.safetensors'],
  ])('names the download of %s', async (_, id, name) => {
    const offer = await offerOf(id)
    const { promise: queuedAs, resolve: queuedAsIs } = Promise.withResolvers<string>()
    const shown = new Promise<string>((resolve) =>
      kernel.on('downloads', ({ downloads }) => {
        void queuedAs.then((queued) => {
          const download = downloads.find((d) => d.id === queued)
          if (download) resolve(download.name)
        })
      }),
    )
    const { queued } = await kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })
    queuedAsIs(queued[0]!)
    expect(await shown).toBe(name)
  })

  it.each<[string, (offer: SiteOffer) => unknown, string]>([
    ['an offer it did not make', () => ({ offer: 'made-up', files: ['x'] }), '这个模型信息已过期'],
    ['a file that is not in the offer', (offer) => ({ offer: offer.id, files: ['made-up'] }), '这个模型没有这个文件'],
    ['a group that is not in the offer', (offer) => ({ offer: offer.id, group: 'made-up' }), '这个模型没有这组文件'],
    [
      'files and a group at once',
      (offer) => ({ offer: offer.id, files: [offer.files[0]!.id], group: 'made-up' }),
      'either files or a group',
    ],
    ['an address given by the caller', (offer) => ({ offer: offer.id, files: [offer.files[0]!.id], urls: [`${SITE}/x`] }), 'urls'],
  ])('refuses %s', async (_, request, message) => {
    const offer = await offerOf('1')
    await expect(kernel.downloadModel(request(offer) as never)).rejects.toThrow(message)
  })

  it('downloads a file cut short since again from where it came, signed in to its site, and keeps its card', async () => {
    const path = join(models(), 'hub', '11', 'cut.safetensors')
    const offer = await offerOf('11')
    const whole = listed((m) => m.path === path)
    await kernel.downloadModel({ offer: offer.id, files: [offer.files[0]!.id] })
    const { card, source } = await whole
    await truncate(path, 5)
    const cut = listed((m) => m.path === path && m.size === 5)
    await kernel.rescanModels()
    await kernel.saveCredential(PLUGIN, 'token', 'secret')
    seen.clear()
    const again = listed((m) => m.path === path && m.size === FILES['cut.safetensors']!.length)
    await kernel.downloadModelAgain((await cut).id)
    expect(await again).toMatchObject({ card, source })
    expect(seen.get('/files/cut.safetensors')).toMatchObject({ authorization: 'Bearer secret' })
    await kernel.saveCredential(PLUGIN, 'token', '')
  })

  it('refuses to download a file again that it knows no address of', async () => {
    await mkdir(join(models(), 'mine'), { recursive: true })
    await writeFile(join(models(), 'mine', 'copied.safetensors'), weights('copied by hand'))
    const copied = listed((m) => m.path === join(models(), 'mine', 'copied.safetensors'))
    await kernel.rescanModels()
    await expect(kernel.downloadModelAgain((await copied).id)).rejects.toThrow('不知道它的下载地址')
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
    await writeFile(join(models(), 'mine', 'had.safetensors'), HAD)
    const hashed = listed((m) => m.sha256 === sha(HAD))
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
    ['a server error', 'busy', '暂时出错：稍后重试（状态码 503）'],
    ['a refusal and that a token may let it in', 'private', '拒绝访问：可能需要登录，在模型库「获取模型」中填写访问令牌（状态码 401）'],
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
