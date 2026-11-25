import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKernel, type Kernel } from './kernel'

const content = Buffer.from('not really a model, but a file the library lists by its extension')
let dir = ''
let kernel: Kernel
let server: Server
let base = ''

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-download-model-'))
  kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.0.0' })
  server = createServer((req, res) => {
    const [, start = 0, end = content.length - 1] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')?.map(Number) ?? []
    if (req.method === 'HEAD') return res.writeHead(200, { 'content-length': String(content.length) }).end()
    res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` }).end(content.subarray(start, end + 1))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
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
      urls: [`${base}/api/download/models/135931`],
      file: 'civitai/120096/pixel-art-xl.safetensors',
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
      path: join(dir, 'data', 'models', 'civitai', '120096', 'pixel-art-xl.safetensors'),
      source: { url: `${base}/api/download/models/135931`, site: 'Civitai', page: 'https://civitai.com/models/120096' },
      card: { triggerWords: ['pixel art'] },
    })
  })

  it.each([
    ['a file outside the library', '../elsewhere.safetensors', 'a download cannot go outside its folder'],
    ['a file that is not a model', 'civitai/training-data.zip', '只能下载模型文件'],
  ])('refuses %s', async (_, file, message) => {
    await expect(kernel.downloadModel({ urls: [`${base}/file`], file, name: 'x' })).rejects.toThrow(message)
  })
})
