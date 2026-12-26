import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { codec, plainPicture, thumbnail } from './codec'

let dir = ''
afterEach(() => rm(dir, { recursive: true, force: true }))

/** A 2×1 picture file made from `channels` bytes per pixel. */
async function file(channels: 1 | 3 | 4, bytes: number[]): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'picreation-codec-'))
  const path = join(dir, 'p.png')
  await writeFile(
    path,
    await sharp(Buffer.from(bytes), { raw: { width: 2, height: 1, channels } })
      .png()
      .toBuffer(),
  )
  return path
}

/** A photo of red over blue, 20 wide and 40 high, as a camera held upright stores it: on its side, with how to turn it. */
async function photo(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'picreation-codec-'))
  const path = join(dir, 'photo.jpg')
  const stored = '<path d="M0 0h20v20H0z" fill="#f00"/><path d="M20 0h20v20H20z" fill="#00f"/>'
  await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">${stored}</svg>`))
    .withMetadata({ orientation: 6 })
    .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
    .toFile(path)
  return path
}
const near = (...colour: number[]) => colour.map((value) => expect.closeTo(value, -1))

describe('codec', () => {
  it.each([
    ['gray', 1 as const, [10, 200], [10, 10, 10, 255, 200, 200, 200, 255]],
    ['RGB without alpha', 3 as const, [255, 0, 0, 0, 0, 255], [255, 0, 0, 255, 0, 0, 255, 255]],
    ['RGBA', 4 as const, [1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6, 7, 8]],
  ])('reads a %s picture as RGBA pixels', async (_, channels, bytes, rgba) => {
    expect(await codec.read(await file(channels, bytes))).toEqual({ width: 2, height: 1, data: Uint8Array.from(rgba) })
  })

  it('reads a photo as it shows, not as the camera stored it', async () => {
    const { width, height, data } = await codec.read(await photo())
    expect([width, height, [...data.subarray(0, 3)], [...data.subarray(-4, -1)]]).toEqual([20, 40, near(255, 0, 0), near(0, 0, 255)])
  })

  it('encodes pixels as a PNG that reads back the same', async () => {
    const bitmap = { width: 2, height: 1, data: Uint8Array.from([9, 8, 7, 255, 1, 2, 3, 128]) }
    dir = await mkdtemp(join(tmpdir(), 'picreation-codec-'))
    await writeFile(join(dir, 'out.png'), await codec.encode(bitmap))
    expect(await codec.read(join(dir, 'out.png'))).toEqual(bitmap)
  })

  it('resizes to exactly the size asked for, also changing the aspect', async () => {
    const out = await codec.resize({ width: 2, height: 1, data: new Uint8Array(8).fill(255) }, 3, 3)
    expect([out.width, out.height, out.data.length]).toEqual([3, 3, 36])
  })
})

describe('a picture for a program that reads colours alone', () => {
  /** The pixels of what stands in for the file at `path`; null where that itself does. */
  const plain = async (path: string) => {
    const made = await plainPicture(path)
    if (!made) return null
    await writeFile(join(dir, 'plain.png'), made)
    return codec.read(join(dir, 'plain.png'))
  }

  it('is laid on white where it is see-through', async () => {
    expect((await plain(await file(4, [200, 0, 0, 0, 0, 0, 200, 255])))?.data).toEqual(Uint8Array.of(255, 255, 255, 255, 0, 0, 200, 255))
  })

  it('stands upright, as a photo shows', async () => {
    const { width, height, data } = (await plain(await photo()))!
    expect([width, height, [...data.subarray(0, 3)]]).toEqual([20, 40, near(255, 0, 0)])
  })

  it('decodes opaque WebP references for builds that only read PNG and JPEG', async () => {
    const source = await file(3, [1, 2, 3, 4, 5, 6])
    const webp = join(dir, 'ref.webp')
    await sharp(source).webp({ lossless: true }).toFile(webp)
    expect(await plainPicture(webp)).toBeNull()
    expect(await sharp((await plainPicture(webp, false))!).metadata()).toMatchObject({ format: 'png', width: 2, height: 1 })
    expect(await plainPicture(source, false)).toBeNull()
  })

  it('is the file itself where that is upright and opaque', async () => {
    expect(await plain(await file(3, [1, 2, 3, 4, 5, 6]))).toBeNull()
  })
})

describe('thumbnail', () => {
  it('is a WebP no wider than the picture', async () => {
    const webp = await thumbnail(await file(3, [255, 0, 0, 0, 0, 255]), 64)
    expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', width: 2 })
  })

  it('shows a photo as it is meant to be seen, not as the camera stored it', async () => {
    const { data, info } = await sharp(await thumbnail(await photo(), 64))
      .raw()
      .toBuffer({ resolveWithObject: true })
    expect([info.width, info.height, [...data.subarray(0, 3)], [...data.subarray(-3)]]).toEqual([20, 40, near(255, 0, 0), near(0, 0, 255)])
  })

  it('is narrower than asked for of a picture that would be taller than a WebP can be', async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-codec-'))
    const path = join(dir, 'long.png')
    await sharp({ create: { width: 10, height: 20_000, channels: 3, background: '#808080' } }).toFile(path)
    expect(await sharp(await thumbnail(path, 64)).metadata()).toMatchObject({ width: 8, height: 16_383 })
  })

  it('keeps the transparency of a cut-out', async () => {
    const webp = await thumbnail(await file(4, [255, 0, 0, 0, 0, 0, 255, 255]), 64)
    const { data } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    expect([data[3], data[7]]).toEqual([0, 255])
  })

  it('shows a file as it is now when it was written over since the last one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-codec-'))
    const path = join(dir, 'p.webp')
    const shades = []
    for (const background of ['#202020', '#e0e0e0']) {
      await writeFile(
        path,
        await sharp({ create: { width: 90, height: 60, channels: 3, background } })
          .webp()
          .toBuffer(),
      )
      shades.push(
        (
          await sharp(await thumbnail(path, 64))
            .raw()
            .toBuffer()
        )[0],
      )
    }
    expect(shades).toEqual([expect.closeTo(0x20, -1), expect.closeTo(0xe0, -1)])
  })
})
