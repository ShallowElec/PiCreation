import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { fetchPicture } from './fetchPicture'
import { createKernel, type Kernel } from './kernel'
import { aiLabel, labelledPicture, pictureLabel } from './shared/aiLabel'

let dir = ''
let kernel: Kernel
let server: Server
let base = ''
let png: Buffer
let gif: Buffer
let tiff: Buffer
let webp: Buffer
let avif: Buffer
const label = aiLabel('acme.cloud', 'theirs')

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-fetch-'))
  kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.0.0' })
  const pixels = sharp({ create: { width: 40, height: 30, channels: 3, background: '#80a040' } })
  png = await pixels.clone().png().toBuffer()
  gif = await pixels.clone().gif().toBuffer()
  tiff = await sharp(await labelledPicture(await photo(6).png().toBuffer(), label))
    .keepMetadata()
    .tiff()
    .toBuffer()
  webp = await photo(6).webp().toBuffer()
  avif = await sharp(await labelledPicture(png, label))
    .keepXmp()
    .avif()
    .toBuffer()
  server = createServer((req, res) => {
    // As a proxy, the server is asked for the whole address.
    if (req.url === '/cat.png' || req.url === 'http://pictures.invalid/cat.png')
      res.writeHead(200, { 'content-type': 'image/png' }).end(png)
    else if (req.url === '/moved') res.writeHead(302, { location: '/cat.png' }).end()
    else if (req.url === '/cat.gif') res.writeHead(200, { 'content-type': 'image/gif' }).end(gif)
    else if (req.url === '/photo.tiff') res.writeHead(200, { 'content-type': 'image/tiff' }).end(tiff)
    else if (req.url === '/photo.webp') res.writeHead(200, { 'content-type': 'image/webp' }).end(webp)
    else if (req.url === '/cat.avif') res.writeHead(200, { 'content-type': 'image/avif' }).end(avif)
    else if (req.url === '/page') res.writeHead(200, { 'content-type': 'text/html' }).end('<html></html>')
    else if (req.url === '/huge') res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(60 * 2 ** 20) }).end()
    else if (req.url === '/stream') {
      // No length up front: only counting what arrives finds it too large.
      res.writeHead(200, { 'content-type': 'image/png' })
      res.write(png)
      res.end(Buffer.alloc(4096))
    } else if (req.url === '/slow') setTimeout(() => res.writeHead(200, { 'content-type': 'image/png' }).end(png), 500)
    else res.writeHead(404).end()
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

describe('importing a picture from an address', () => {
  it.each(['/cat.png', '/moved'])('stores the picture served at %s, following redirects', async (path) => {
    const asset = await kernel.importUrl(`${base}${path}`)
    expect(asset).toMatch(/\.png$/)
    expect(await kernel.pictureInfo(asset)).toMatchObject({ width: 40, height: 30, recipe: null })
  })

  it.each([
    ['from an address', () => kernel.importUrl(`${base}/photo.webp`)],
    ['from a page', () => kernel.importImage(new Uint8Array(webp))],
  ])('stores a WebP %s upright, as no page turns one', async (_, bring) => {
    const asset = await bring()
    expect(await lies(join((await kernel.session()).project.dir, 'assets', asset))).toEqual(UPRIGHT)
  })

  it('turns a GIF into a PNG, since a project stores only PNG, JPEG and WebP', async () => {
    const asset = await kernel.importUrl(`${base}/cat.gif`)
    expect(asset).toMatch(/\.png$/)
    expect(await kernel.pictureInfo(asset)).toMatchObject({ width: 40, height: 30 })
  })

  it('turns a TIFF into a PNG as it shows, not as the camera stored it', async () => {
    expect(await lies(await fetchPicture(`${base}/photo.tiff`))).toEqual(UPRIGHT)
  })

  it.each(['cat.avif', 'photo.tiff'])('keeps the AI label of %s, which it turns into a PNG', async (name) => {
    expect(await pictureLabel(await fetchPicture(`${base}/${name}`))).toBe(label)
  })

  it.each([
    ['a page that is not a picture', '/page', '这个地址不是图片'],
    ['a picture larger than 50 MB by its length', '/huge', '图片超过 50 MB，没有导入'],
    ['an address that is not http or https', 'file:///etc/passwd', '只能从 http 或 https 地址导入图片'],
    ['a missing picture', '/nothing.png', '上找不到这个页面或文件（状态码 404）'],
  ])('refuses %s', async (_, path, message) => {
    await expect(kernel.importUrl(path.startsWith('/') ? `${base}${path}` : path)).rejects.toThrow(message)
  })

  it('goes through the proxy the network settings name', async () => {
    await kernel.saveNetSettings({ proxy: base, bandwidth: 0, parallel: 2 })
    try {
      expect(await kernel.importUrl('http://pictures.invalid/cat.png')).toMatch(/\.png$/)
    } finally {
      await kernel.saveNetSettings({ proxy: '', bandwidth: 0, parallel: 2 })
    }
  })

  it('stops a download that grows past the limit while it arrives, and one that takes too long', async () => {
    await expect(fetchPicture(`${base}/stream`, { maxBytes: png.length + 100, timeoutMs: 5000 })).rejects.toThrow('图片超过')
    await expect(fetchPicture(`${base}/slow`, { maxBytes: 2 ** 20, timeoutMs: 100 })).rejects.toThrow('图片在 0.1 秒内没有下载完')
  })
})
