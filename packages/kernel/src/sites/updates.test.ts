import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel, type KernelOptions } from '../kernel'
import { autoV2, type LibraryEntry, type ModelsState } from '../shared/models'
import { weights } from '../testing'

const SITE = 'https://hub.example'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

const rule = {
  schemaVersion: 1,
  id: 'hub',
  name: 'Hub',
  home: `${SITE}/`,
  hosts: ['hub.example'],
  pages: [
    {
      id: 'model',
      match: { hostname: 'hub.example', pathname: '/m/:id' },
      requests: { model: { url: `${SITE}/api/{{params.id}}` } },
      offer: {
        version: '{{model.version}}',
        ref: { model: '{{params.id}}' },
        card: { name: '{{model.name}}' },
        files: {
          each: 'model.files[]',
          as: 'f',
          name: '{{f.name}}',
          path: '{{params.id}}/{{f.name}}',
          url: `${SITE}/files/{{f.name}}`,
          sha256: '{{f.sha}}',
        },
      },
    },
  ],
  identify: {
    requests: { version: { url: `${SITE}/by-hash/{{sha256|default:autov2}}` } },
    page: `${SITE}/m/{{version.model}}`,
  },
  updates: {
    requests: { latest: { url: `${SITE}/latest/{{ref.model}}` } },
    page: `${SITE}/m/{{ref.model}}`,
    version: '{{latest.version}}',
  },
}

/** What each file the site serves holds, by name. */
const content = (file: string) => weights(`the bytes of ${file}`)
/** The site's models by id: each one's current version and its one file. */
const MODELS: Record<string, { name: string; version: string; file: string }> = {
  1: { name: 'Pixel', version: 'v1', file: 'pixel-v1.safetensors' },
  2: { name: 'Sketch', version: 'v1', file: 'sketch-v1.safetensors' },
  3: { name: 'Line', version: 'v1', file: 'line-v1.safetensors' },
}
/** A file the user has on disk that the site knows as model 1, and one it does not know. */
const KNOWN = weights('the bytes the site knows')
const UNKNOWN = weights('bytes nobody knows')

let dir = ''
let kernel: Kernel
let server: Server
let latest: ModelsState | undefined
/** The path of every request the site got. */
const asked: string[] = []
/** Whether the site answers its newest versions with a server error. */
let failing = false
let options: Extract<KernelOptions, { projectsDir: string }>

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-site-updates-'))
  const plugin = join(dir, 'plugins', 'hub')
  await mkdir(join(plugin, 'sites'), { recursive: true })
  await writeFile(join(plugin, 'sites', 'hub.json'), JSON.stringify(rule))
  const manifest = {
    schemaVersion: 2,
    id: 'test.hub',
    version: '0.1.0',
    name: 'Hub',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { sites: ['sites/hub.json'] },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  await mkdir(join(dir, 'local'))
  await writeFile(join(dir, 'local', 'known.safetensors'), KNOWN)
  await writeFile(join(dir, 'local', 'unknown.safetensors'), UNKNOWN)

  server = createServer((req, res) => {
    const path = req.url ?? ''
    if (req.method === 'GET') asked.push(path)
    const json = (body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    const [, route = '', arg = ''] = /^\/([a-z-]+)\/(.+)$/.exec(path) ?? []
    const model = MODELS[arg]
    if (route === 'api' && model) return json({ ...model, files: [{ name: model.file, sha: sha(content(model.file)) }] })
    if (route === 'latest' && failing) return res.writeHead(500).end()
    if (route === 'latest' && model) return json({ version: model.version })
    if (route === 'by-hash' && (arg === sha(KNOWN) || arg === autoV2(sha(KNOWN)))) return json({ model: '1' })
    if (route === 'files') {
      const bytes = Buffer.from(content(arg))
      if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': String(bytes.length) }).end()
      return res.writeHead(200, { 'content-length': String(bytes.length) }).end(bytes)
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // The site is this server: tests reach no network.
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => fetch(String(url).replace(SITE, local), init))
  options = {
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
    fakeBackend: true,
    secrets: { load: async () => ({}), save: async () => undefined },
  }
  await start()
})

async function start(): Promise<void> {
  kernel = await createKernel(options)
  kernel.on('models', (state) => (latest = state))
}

afterAll(async () => {
  await kernel.close()
  vi.unstubAllGlobals()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

/** The library's entry `found` holds for, once it is listed. */
const listed = (found: (m: LibraryEntry) => boolean) =>
  vi.waitFor(() => {
    const entry = latest?.models.find(found)
    if (!entry) throw new Error('not listed yet')
    return entry
  })

/** Downloads the version of model `id` its page offers now, and resolves with its library entry. */
async function download(id: string): Promise<LibraryEntry> {
  const page = await kernel.siteOffer(`${SITE}/m/${id}`)
  if (!('offer' in page)) throw new Error(`no offer for model ${id}`)
  await kernel.downloadModel({ offer: page.offer.id, files: [page.offer.files[0]!.id] })
  return listed((m) => m.source.siteId === 'hub' && m.source.ref?.model === id && m.source.version === MODELS[id]!.version)
}

/** Imports a file of the user's and resolves with its entry once its hash is worked out. */
async function imported(name: string): Promise<LibraryEntry> {
  const path = join(dir, 'local', name)
  await kernel.importModels([path])
  return listed((m) => m.path === path && m.sha256 !== undefined)
}

describe('site updates', () => {
  it('marks a model whose site has a newer version', async () => {
    const old = await download('1')
    MODELS[1] = { name: 'Pixel', version: 'v2', file: 'pixel-v2.safetensors' }
    await kernel.checkModelUpdates()
    expect(latest?.updates?.[old.id]).toEqual({ version: 'v2', page: `${SITE}/m/1` })
  })

  it('clears the mark once the newer version is in the library', async () => {
    const old = await download('2')
    MODELS[2] = { name: 'Sketch', version: 'v2', file: 'sketch-v2.safetensors' }
    await kernel.checkModelUpdates()
    expect(latest?.updates).toHaveProperty(old.id)
    await download('2')
    await vi.waitFor(() => expect(latest?.updates).not.toHaveProperty(old.id))
  })

  it('fails a check that a site could not answer, keeping the marks it had', async () => {
    const marked = latest?.updates ?? {}
    expect(Object.keys(marked)).not.toHaveLength(0)
    failing = true
    try {
      await expect(kernel.checkModelUpdates()).rejects.toThrow(/Hub.*状态码 500/)
    } finally {
      failing = false
    }
    expect((await kernel.session()).models.updates).toEqual(marked)
  })

  it('drops the mark of a model that is gone, also for the next start', async () => {
    const old = await download('3')
    MODELS[3] = { name: 'Line', version: 'v2', file: 'line-v2.safetensors' }
    await kernel.checkModelUpdates()
    expect(latest?.updates).toHaveProperty(old.id)
    await kernel.removeModels([old.id])
    await vi.waitFor(() => expect(latest?.updates).not.toHaveProperty(old.id))
    await kernel.close()
    await start()
    expect((await kernel.session()).models.updates).not.toHaveProperty(old.id)
  })

  it('does not ask sites about models without a site source', async () => {
    const mine = await imported('unknown.safetensors')
    asked.length = 0
    await kernel.checkModelUpdates()
    // Only the models downloaded from the site are asked about, by their id there, and no hash leaves.
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((path) => /^\/latest\/\d+$/.test(path))).toBe(true)
    expect(latest?.updates).not.toHaveProperty(mine.id)
  })

  it.each([
    ['known.safetensors', 'Pixel'],
    ['unknown.safetensors', undefined],
  ])('identifies a model by its hash on the first site that knows it: %s is %s', async (file, name) => {
    const mine = await imported(file)
    const offer = await kernel.identifyModel(mine.id)
    expect(offer?.card.name).toBe(name)
  })

  it.each([{ sha256: sha(KNOWN) }, { autov2: autoV2(sha(KNOWN)).toUpperCase() }])(
    'looks up a bare hash that is not in the library: %o',
    async (hashes) => {
      const offer = await kernel.lookupModel(hashes)
      expect(offer).toMatchObject({ site: 'hub', page: `${SITE}/m/1`, card: { name: 'Pixel' } })
    },
  )

  it('keeps the marks for the next start', async () => {
    const marked = latest?.updates ?? {}
    expect(Object.keys(marked)).not.toHaveLength(0)
    await kernel.close()
    await start()
    const { models } = await kernel.session()
    expect(models.updates).toEqual(marked)
  })

  it('adopting an expired offer leaves the card unchanged', async () => {
    const mine = await imported('known.safetensors')
    const offer = await kernel.identifyModel(mine.id)
    if (!offer) throw new Error('the site did not know the file')
    // The kernel keeps offers in memory only, so after a restart this one is gone, as it is an hour on.
    await kernel.close()
    latest = undefined
    await start()
    await listed((m) => m.id === mine.id)
    await expect(kernel.adoptSiteSource(mine.id, offer.id)).rejects.toThrow(/过期/)
    const after = (await kernel.session()).models.models.find((m) => m.id === mine.id)
    expect(after).toMatchObject({ card: mine.card, source: mine.source })
  })

  it('adoptSiteSource records the card and site source of an offer', async () => {
    const mine = await imported('known.safetensors')
    const offer = await kernel.identifyModel(mine.id)
    if (!offer) throw new Error('the site did not know the file')
    await kernel.adoptSiteSource(mine.id, offer.id)
    const adopted = await listed((m) => m.id === mine.id && m.source.siteId !== undefined)
    expect(adopted.card.name).toBe('Pixel')
    expect(adopted.source).toEqual({ site: 'Hub', page: `${SITE}/m/1`, siteId: 'hub', ref: { model: '1' }, version: MODELS[1]!.version })
  })
})
