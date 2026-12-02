import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from '../kernel'

const SITE = 'https://cap.example'
// The title in the address is not the model's folder, its id is.
const PAGE = `${SITE}/m/42/pixel-art`
const WEIGHTS = 'weights the site serves'

/** A site with no API: its model pages are capture pages, and one page that does have an offer. */
const rule = {
  schemaVersion: 1,
  id: 'cap',
  name: 'Cap',
  home: `${SITE}/`,
  hosts: ['cap.example'],
  downloads: ['/dl/*'],
  pages: [
    { id: 'model', match: { hostname: 'cap.example', pathname: '/m/:id{/*}?' }, capture: true },
    {
      id: 'offered',
      match: { hostname: 'cap.example', pathname: '/o/:id' },
      requests: { model: { url: `${SITE}/api/{{params.id}}` } },
      offer: {
        card: { name: '{{model.name}}' },
        files: { each: 'model.files[]', as: 'f', name: '{{f}}', path: '{{f}}', url: `${SITE}/dl/{{f}}` },
      },
    },
  ],
}

let dir = ''
let kernel: Kernel
let server: Server
/** The headers of every request the site got, by path. */
const seen = new Map<string, IncomingHttpHeaders>()
const models = () => join(dir, 'data', 'models')

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-capture-'))
  const plugin = join(dir, 'plugins', 'cap')
  await mkdir(join(plugin, 'sites'), { recursive: true })
  await writeFile(join(plugin, 'sites', 'cap.json'), JSON.stringify(rule))
  const manifest = {
    schemaVersion: 2,
    id: 'test.cap',
    version: '0.1.0',
    name: 'Cap',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    capabilities: { net: { hosts: ['*.cap.example'], reason: '读取模型网站' } },
    contributes: { sites: ['sites/cap.json'] },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  server = createServer((req, res) => {
    if (req.method === 'GET') seen.set(req.url ?? '', req.headers)
    const content = Buffer.from(WEIGHTS)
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

const listed = (found: (m: ModelEntry) => boolean) =>
  new Promise<ModelEntry>((resolve) =>
    kernel.on('models', ({ models }) => {
      const entry = models.find(found)
      if (entry) resolve(entry)
    }),
  )

describe('captureDownload', () => {
  it('queues a download the site started on a capture page into the page’s folder, with the session’s cookie', async () => {
    const target = join(models(), 'cap', '42', 'Pixel.safetensors')
    const entry = listed((m) => m.path === target)
    const request = { site: 'cap', page: PAGE, url: `${SITE}/dl/a1?sig=x`, filename: '../elsewhere/Pixel.safetensors', cookie: 's=1' }
    const { queued, already } = await kernel.captureDownload(request)
    expect([queued.length, already]).toEqual([1, []])
    expect(await entry).toMatchObject({
      downloaded: true,
      card: { name: 'Pixel', notes: `来源页面：${PAGE}` },
      source: { url: `${SITE}/dl/a1?sig=x`, site: 'Cap', page: PAGE, siteId: 'cap' },
    })
    expect(seen.get('/dl/a1?sig=x')?.cookie).toBe('s=1')
  })

  it.each([
    ['a site no plugin describes', { site: 'other' }, '没有网站 other'],
    ['a page off the site', { page: 'https://elsewhere.example/m/42' }, '只能从模型网站的下载地址下载模型文件'],
    ['a page of the site with an offer', { page: `${SITE}/o/1` }, '只能从模型网站的下载地址下载模型文件'],
    ['a URL off the site', { url: 'https://elsewhere.example/dl/a1' }, '只能从模型网站的下载地址下载模型文件'],
    ['a URL over http', { url: 'http://cap.example/dl/a1' }, '只能从模型网站的下载地址下载模型文件'],
    ['a URL of the site that is no download path', { url: `${SITE}/api/a1` }, '只能从模型网站的下载地址下载模型文件'],
    ['a URL with a user name in it', { url: 'https://me@cap.example/dl/a1' }, '只能从模型网站的下载地址下载模型文件'],
    ['a file that is no model', { filename: 'cover.png' }, '只能从模型网站的下载地址下载模型文件'],
    ['a file with no name but its extension', { filename: '.safetensors' }, '只能从模型网站的下载地址下载模型文件'],
    ['a file already in the library', { page: `${SITE}/m/7`, filename: 'Taken.safetensors' }, '模型库中已有同名文件，没有覆盖'],
  ])('captureDownload validates url, filename and target: refuses %s', async (_, change, message) => {
    await mkdir(join(models(), 'cap', '7'), { recursive: true })
    await writeFile(join(models(), 'cap', '7', 'Taken.safetensors'), 'the user’s own file')
    const request = { site: 'cap', page: PAGE, url: `${SITE}/dl/b2`, filename: 'Model.safetensors', ...change }
    await expect(kernel.captureDownload(request)).rejects.toThrow(message)
  })
})
