import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'

const content = Buffer.from('not really a model, but a file the library lists by its extension')
const SITE = 'https://civitai.com'
let dir = ''
let kernel: Kernel
let server: Server

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-download-model-'))
  kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.0.0' })
  server = createServer((req, res) => {
    const [, start = 0, end = content.length - 1] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')?.map(Number) ?? []
    if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': String(content.length) }).end()
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` }).end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // The site is this server: tests reach no network.
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string | URL | Request, init?: RequestInit) => fetch(String(url).replace(SITE, local), init))
})

afterAll(async () => {
  vi.unstubAllGlobals()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

describe('downloading a model a site offers', () => {
  it('puts the file in the library with its card and the page it came from', async () => {
    const listed = new Promise<ModelEntry>((resolve) =>
      kernel.on('models', ({ models }) => {
        const model = models.find((m) => m.card.name === 'Pixel Art XL')
        if (model) resolve(model)
      }),
    )
    await kernel.downloadModel({
      urls: [`${SITE}/api/download/models/135931`],
      file: 'civitai/120096/135931/pixel-art-xl.safetensors',
      name: 'Pixel Art XL',
      model: {
        kind: 'lora',
        card: { name: 'Pixel Art XL', triggerWords: ['pixel art'] },
        site: 'Civitai',
        page: 'https://civitai.com/models/120096',
      },
    })
    expect(await listed).toMatchObject({
      kind: 'lora',
      downloaded: true,
      path: join(dir, 'data', 'models', 'civitai', '120096', '135931', 'pixel-art-xl.safetensors'),
      source: { url: `${SITE}/api/download/models/135931`, site: 'Civitai', page: 'https://civitai.com/models/120096' },
      card: { triggerWords: ['pixel art'] },
    })
  })

  it.each([
    ['an address on another host', 'https://example.com/x.safetensors', 'civitai/x.safetensors', '只能从模型网站下载模型'],
    ['a host that only ends like a site’s', 'https://evilcivitai.com/x', 'civitai/x.safetensors', '只能从模型网站下载模型'],
    ['a plain http address', 'http://civitai.com/x', 'civitai/x.safetensors', '只能从模型网站下载模型'],
    ['a file outside the library', `${SITE}/x`, '../elsewhere.safetensors', 'a download cannot go outside its folder'],
    ['a file that is not a model', `${SITE}/x`, 'civitai/training-data.zip', '只能下载模型文件'],
  ])('refuses %s', async (_, url, file, message) => {
    await expect(kernel.downloadModel({ urls: [url], file, name: 'x' })).rejects.toThrow(message)
  })

  it('never replaces a file already in the library', async () => {
    await mkdir(join(dir, 'data', 'models', 'mine'), { recursive: true })
    await writeFile(join(dir, 'data', 'models', 'mine', 'own.safetensors'), 'the user’s own')
    await expect(kernel.downloadModel({ urls: [`${SITE}/x`], file: 'mine/own.safetensors', name: 'x' })).rejects.toThrow(
      '模型库中已有同名文件',
    )
  })

  it('installs no plugin from the library’s folder, where a site’s downloads land', async () => {
    const plugin = join(dir, 'data', 'models', 'civitai', 'plugin')
    await mkdir(plugin, { recursive: true })
    await expect(kernel.installPlugin(plugin)).rejects.toThrow('不能从模型库文件夹安装插件')
  })
})
