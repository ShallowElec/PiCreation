import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from '../kernel'
import { defaultRecipe, readImage, type Offering } from '../shared/image'
import { autoV2, type ModelsState } from '../shared/models'
import type { SiteOffer } from '../shared/sites'
import { exampleRecipe, reproduceExample, type ExampleParts } from './examples'
import type { KitExample, KitOffer } from './kit'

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
        card: { name: '{{model.name}}' },
        files: {
          each: 'model.files[]',
          as: 'f',
          name: '{{f.name}}',
          path: '{{params.id}}/{{f.name}}',
          url: `${SITE}/files/{{f.name}}`,
          sha256: '{{f.sha}}',
          kind: [{ value: '{{model.kind}}' }],
        },
      },
      examples: {
        each: 'model.images[]',
        as: 'e',
        picture: '{{e.url}}',
        fields: {
          prompt: '{{e.prompt}}',
          negative: '{{e.negative}}',
          seed: '{{e.seed}}',
          steps: '{{e.steps}}',
          cfg: '{{e.cfg}}',
          size: '{{e.size}}',
        },
        resources: [
          {
            each: 'e.made[]',
            as: 'r',
            name: '{{r.name}}',
            kind: '{{r.kind}}',
            weight: '{{r.weight}}',
            autov2: '{{r.autov2}}',
            ref: { model: '{{r.model}}' },
          },
        ],
      },
    },
  ],
  resolve: {
    requests: { v: { url: `${SITE}/api/{{ref.model}}` } },
    page: `${SITE}/m/{{v.id}}`,
  },
}

/** A LoRA the user has on disk, which the example names by its AutoV2. */
const INK = 'ink lora weights'
const BASE = 'base checkpoint weights'
/** The site's API answers, by model id: a LoRA whose picture was made with a checkpoint of the site and the user's LoRA. */
const MODELS: Record<string, unknown> = {
  1: {
    id: '1',
    name: 'Pixel',
    kind: 'lora',
    files: [{ name: 'pixel.safetensors', sha: sha('pixel lora weights') }],
    images: [
      {
        url: 'https://img.hub.example/1.png',
        prompt: 'a pixel cat',
        negative: 'blurry',
        seed: 42,
        steps: 28,
        cfg: 6.5,
        size: '512x768',
        made: [
          { name: 'Base', kind: 'model', model: '2' },
          { name: 'Ink', kind: 'lora', weight: 0.6, autov2: autoV2(sha(INK)) },
        ],
      },
    ],
  },
  2: {
    id: '2',
    name: 'Base',
    kind: 'model',
    files: [
      { name: 'base.ckpt', sha: sha('pickled') },
      { name: 'base.safetensors', sha: sha(BASE) },
    ],
  },
}

let dir = ''
let kernel: Kernel
let server: Server
let latest: ModelsState | undefined

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-site-examples-'))
  const plugin = join(dir, 'plugins', 'hub')
  await mkdir(join(plugin, 'sites'), { recursive: true })
  await writeFile(join(plugin, 'sites', 'hub.json'), JSON.stringify(rule))
  const manifest = {
    schemaVersion: 2,
    id: 'test.hub',
    version: '0.1.0',
    name: 'Hub',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    capabilities: { net: { hosts: ['*.hub.example'], reason: '读取模型网站' } },
    contributes: { sites: ['sites/hub.json'] },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  await mkdir(join(dir, 'local'))
  await writeFile(join(dir, 'local', 'ink.safetensors'), INK)

  server = createServer((req, res) => {
    const [, route = '', arg = ''] = /^\/([a-z]+)\/(.+)$/.exec(req.url ?? '') ?? []
    const model = MODELS[arg]
    if (route === 'api' && model) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(model))
    if (route === 'files') {
      const bytes = Buffer.from(arg === 'base.safetensors' ? BASE : arg)
      return res.writeHead(200, { 'content-length': String(bytes.length) }).end(req.method === 'HEAD' ? undefined : bytes)
    }
    res.writeHead(404).end()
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
  kernel.on('models', (state) => (latest = state))
  // The user's LoRA is in the library, its hash worked out.
  const ink = join(dir, 'local', 'ink.safetensors')
  await kernel.importModels([ink])
  await vi.waitFor(() => {
    if (!latest?.models.some((m) => m.path === ink && m.sha256)) throw new Error('not hashed yet')
  })
})

afterAll(async () => {
  await kernel.close()
  vi.unstubAllGlobals()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

async function pixelOffer(): Promise<SiteOffer> {
  const page = await kernel.siteOffer(`${SITE}/m/1`)
  if (!('offer' in page)) throw new Error('no offer')
  return page.offer
}

/** Makes the Pixel page's example again; the new picture's recipe and what was queued. */
async function reproduce() {
  const { node, queued } = await kernel.reproduceExample((await pixelOffer()).id, 0)
  const recipe = readImage((await kernel.session()).document.nodes[node])?.recipe
  return { node, queued, recipe }
}

describe('reproducing an example picture', () => {
  it('queues the resources that are missing', async () => {
    const offer = await pixelOffer()
    // The LoRA the library has is marked, and only the checkpoint goes to the queue, as its safetensors file.
    expect(offer.examples?.[0]?.resources).toEqual([
      { name: 'Base', kind: 'model' },
      { name: 'Ink', kind: 'lora', have: expect.any(String) },
    ])
    const { queued, recipe } = await reproduce()
    expect(queued).toHaveLength(1)
    const { downloads } = (await kernel.session()).downloads
    expect(downloads.find((d) => d.id === queued[0])?.path).toMatch(/base\.safetensors$/)
    // Until it is downloaded, the recipe knows the checkpoint by the file's hash.
    expect(recipe?.refs).toContainEqual({ kind: 'model', name: 'Base', sha256: sha(BASE) })
    // Once it is in the library, the tests after this one find it there rather than racing its download.
    await vi.waitFor(() => {
      if (!latest?.models.some((m) => m.sha256 === sha(BASE))) throw new Error('not downloaded yet')
    })
  })

  it("builds the recipe from an example's fields", async () => {
    const { recipe } = await reproduce()
    expect(recipe).toMatchObject({ prompt: 'a pixel cat', negative: 'blurry', seed: 42, steps: 28, cfg: 6.5, width: 512, height: 768 })
  })

  it.each([
    ['its SHA-256', { sha256: sha(INK) }],
    ['its AutoV2', { autov2: autoV2(sha(INK)) }],
  ])('uses library models found by %s', (_, hash) => {
    const entry: ModelEntry = {
      id: `sha256:${sha(INK)}`,
      sha256: sha(INK),
      path: '/models/ink.safetensors',
      copies: [],
      kind: 'lora',
      format: 'safetensors',
      size: 1,
      modified: 0,
      downloaded: false,
      source: {},
      card: { name: 'ink' },
    }
    const offers = { vaes: [], loras: [{ id: 'lora:ink', name: 'Ink wash', file: entry.path }], samplers: [], schedulers: [], controls: [] }
    const info: Offering = { capabilities: ['text-to-image'], ...offers, models: [] }
    const base = defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, info)
    const example: KitExample = { index: 0, picture: 'https://img.hub.example/1.png', fields: { prompt: 'a cat' }, resources: [] }
    const recipe = exampleRecipe(example, [{ name: 'Ink', kind: 'lora', weight: 0.6, ref: {}, ...hash }], base, info, [entry])
    expect(recipe).toMatchObject({ loras: [{ id: 'lora:ink', strength: 0.6 }], refs: [] })
  })

  it.each([
    ['its own site', 'hub', 'session=1'],
    ['another site, by its hash', 'other', undefined],
  ])("sends the example site's cookie only with a model found there: %s", async (_, site, sent) => {
    const file = { id: 'f', name: 'base.safetensors', kind: 'model' as const, url: '', path: '', ref: {} }
    const offer = (id: string, at: string, more: Partial<KitOffer> = {}): KitOffer => ({
      id,
      site: at,
      page: `https://${at}.example/m/${id}`,
      card: { name: id },
      files: [file],
      groups: [],
      ref: {},
      ...more,
    })
    const example: KitExample = { index: 0, picture: 'https://hub.example/1.png', fields: { prompt: 'a cat' }, resources: [] }
    const shown = offer('pixel', 'hub', {
      examples: [{ ...example, resources: [{ name: 'Base', kind: 'model', autov2: 'ab12cd34ef', ref: {} }] }],
    })
    const found = offer('base', site)
    const download = vi.fn<ExampleParts['download']>(async () => ({ queued: ['d'], already: [] }))
    const info: Offering = { capabilities: ['text-to-image'], models: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const parts: ExampleParts = {
      offer: (id) => (id === shown.id ? shown : undefined),
      pageOf: async () => found.page,
      offerAt: async () => found,
      download,
      models: () => [],
      backend: () => info,
      base: () => defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, info),
      nodes: () => ({}),
      create: () => 'node',
    }
    await reproduceExample(parts, shown.id, 0, 'session=1')
    expect(download).toHaveBeenCalledWith('base', 'f', sent)
  })

  it('creates the picture as one undo step', async () => {
    const { node } = await reproduce()
    expect((await kernel.session()).document.nodes).toHaveProperty(node)
    await kernel.undo()
    expect((await kernel.session()).document.nodes).not.toHaveProperty(node)
  })
})
