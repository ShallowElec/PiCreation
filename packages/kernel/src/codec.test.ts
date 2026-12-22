import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { codec, thumbnail } from './codec'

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

describe('codec', () => {
  it.each([
    ['gray', 1 as const, [10, 200], [10, 10, 10, 255, 200, 200, 200, 255]],
    ['RGB without alpha', 3 as const, [255, 0, 0, 0, 0, 255], [255, 0, 0, 255, 0, 0, 255, 255]],
    ['RGBA', 4 as const, [1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6, 7, 8]],
  ])('reads a %s picture as RGBA pixels', async (_, channels, bytes, rgba) => {
    expect(await codec.read(await file(channels, bytes))).toEqual({ width: 2, height: 1, data: Uint8Array.from(rgba) })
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

describe('thumbnail', () => {
  it('is a WebP no wider than the picture', async () => {
    const webp = await thumbnail(await file(3, [255, 0, 0, 0, 0, 255]), 64)
    expect(await sharp(webp).metadata()).toMatchObject({ format: 'webp', width: 2 })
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
