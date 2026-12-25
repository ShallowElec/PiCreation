import { createHash } from 'node:crypto'
import type * as FsPromises from 'node:fs/promises'
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { asBroughtIn, liesTurned, uprightCopies } from './upright'

const disk = vi.hoisted(() => ({ isFull: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  const writeFile: typeof fs.writeFile = async (...args) => {
    if (disk.isFull) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
    await fs.writeFile(...args)
  }
  return { ...fs, writeFile }
})

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-upright-'))
  await mkdir(join(dir, 'assets'))
})
afterEach(async () => {
  disk.isFull = false
  await rm(dir, { recursive: true, force: true })
})

/** Keeps `bytes` as a project keeps an asset; gives its path. */
async function asset(bytes: Uint8Array, type: string): Promise<string> {
  const path = join(dir, 'assets', `${createHash('sha256').update(bytes).digest('hex')}.${type}`)
  await writeFile(path, bytes)
  return path
}
const upright = (path: string) => uprightCopies(join(dir, 'upright'))(path)

/** How far the colours of two pictures are apart as they show, of 255, on average. */
async function apart(one: string, other: string): Promise<number> {
  const shown = (file: string) => sharp(file).autoOrient().toColourspace('srgb').raw().toBuffer()
  const [first, second] = await Promise.all([shown(one), shown(other)])
  return first.reduce((sum, value, i) => sum + Math.abs(value - (second[i] ?? 0)), 0) / first.length
}

describe('uprightCopies', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('hands on a photo tagged %i as it shows, with no tag left', async (orientation) => {
    expect(await lies(await upright(await asset(await photo(orientation).jpeg().toBuffer(), 'jpg')))).toEqual(UPRIGHT)
  })

  it.each(['jpg', 'png', 'webp'] as const)('keeps the format of a turned %s, its profile and what else it says', async (type) => {
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><a tiff:Orientation="6" dc:title="灯塔"/></x:xmpmeta>'
    const stored = await photo(6)
      .withExifMerge({ IFD0: { Copyright: 'zoe' } })
      .withIccProfile('p3')
      .withXmp(xmp)
      .toFormat(type === 'jpg' ? 'jpeg' : type)
      .toBuffer()
    const copy = await upright(await asset(stored, type))
    const [before, after] = [await sharp(stored).metadata(), await sharp(copy).metadata()]
    expect(await lies(copy)).toEqual(UPRIGHT)
    expect([before.orientation, after.format, after.icc]).toEqual([6, before.format, before.icc])
    expect(after.exif?.toString('latin1')).toContain('zoe')
    expect(after.xmpAsString).toBe(xmp.replace('"6"', '"1"'))
  })

  it.each([
    ['a PNG of 16 bits', 'png', () => photo(8).toColourspace('rgb16').png(), { depth: 'ushort', space: 'rgb16' }, 0],
    ['a PNG with a profile', 'png', () => photo(6).withIccProfile('p3').png(), { depth: 'uchar', space: 'srgb' }, 0],
    ['a JPEG for print', 'jpg', () => photo(6).withIccProfile('cmyk').jpeg({ quality: 95 }), { space: 'srgb' }, 1],
  ])('keeps the colours of %s', async (_, type, stored, is, most) => {
    const path = await asset(await stored().toBuffer(), type)
    const copy = await upright(path)
    expect(await sharp(copy).metadata()).toMatchObject(is)
    expect(await apart(path, copy)).toBeLessThanOrEqual(most)
  })

  it('makes one copy for all who ask, and none of a copy', async () => {
    const path = await asset(await photo(6).jpeg().toBuffer(), 'jpg')
    const ask = uprightCopies(join(dir, 'upright'))
    const made = [ask(path), ask(path)].map(async (copy) => (await stat(await copy)).ino)
    const [first, second] = await Promise.all(made)
    expect(second).toBe(first)
    // A copy handed on once more, as by a step that has an engine work on the picture it got, is not copied again.
    const copy = await ask(path)
    expect([await ask(copy), (await stat(copy)).ino]).toEqual([copy, first])
  })

  it('makes one copy at a time, for each takes much memory', async () => {
    const large = await asset(await photo(6).resize({ width: 1500, kernel: 'nearest' }).png().toBuffer(), 'png')
    const small = await asset(await photo(6).png().toBuffer(), 'png')
    const ask = uprightCopies(join(dir, 'upright'))
    // Its tag is known then, so its turn comes first.
    await liesTurned(large)
    const done: string[] = []
    await Promise.all([large, small].map(async (path) => done.push(await ask(path).then(() => path))))
    expect(done).toEqual([large, small])
  })

  it('hands on a photo that is not all here yet as it is, and its copy once it is', async () => {
    const whole = await photo(6).jpeg().toBuffer()
    const path = await asset(whole, 'jpg')
    const ask = uprightCopies(join(dir, 'upright'))
    await writeFile(path, whole.subarray(0, -40))
    expect(await ask(path)).toBe(path)
    await writeFile(path, whole)
    expect(await lies(await ask(path))).toEqual(UPRIGHT)
  })

  // Windows and root read whatever a mode forbids.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'hands on the copy of a photo that could not be read at first, once it can be',
    async () => {
      const path = await asset(await photo(6).jpeg().toBuffer(), 'jpg')
      await chmod(path, 0)
      expect(await upright(path)).toBe(path)
      await chmod(path, 0o600)
      expect(await lies(await upright(path))).toEqual(UPRIGHT)
    },
  )

  it('hands on another picture under the name of one it has a copy of as it is', async () => {
    const path = await asset(await photo(6).jpeg().toBuffer(), 'jpg')
    const ask = uprightCopies(join(dir, 'upright'))
    await ask(path)
    const other = join(dir, basename(path))
    await photo(8).jpeg().toFile(other)
    expect(await ask(other)).toBe(other)
  })

  it('says in words why there is no copy', async () => {
    const [path, bytes] = [await asset(await photo(6).png().toBuffer(), 'png'), await photo(6).webp().toBuffer()]
    const pixels = bytes.indexOf('VP8 ') + 18
    const broken = await asset(bytes.fill(0xff, pixels, pixels + 20), 'webp')
    disk.isFull = true
    await expect(upright(path)).rejects.toThrow('磁盘空间不足，腾出空间后重试')
    await expect(upright(broken)).rejects.toThrow('图片已损坏，无法读取')
  })

  it('hands on a file itself that is upright, or no picture of a project', async () => {
    const turned = join(dir, 'turned.png')
    await photo(6).png().toFile(turned)
    const files = [await asset(await photo(1).png().toBuffer(), 'png'), await asset(Buffer.from('video'), 'mp4'), turned]
    expect(await Promise.all(files.map(upright))).toEqual(files)
    expect(await readdir(dir)).toEqual(['assets', 'turned.png'])
  })
})

/** A frame of 20×40 of its own. */
const frame = (shade: number) =>
  sharp({ create: { width: 20, height: 40, channels: 3, background: { r: shade * 40, g: 0, b: 0 } } })
    .png()
    .toBuffer()

describe('asBroughtIn', () => {
  it('turns a lossless WebP without a loss', async () => {
    const stored = await photo(6).webp({ lossless: true }).toBuffer()
    const kept = await asBroughtIn(stored)
    expect(await lies(kept)).toEqual(UPRIGHT)
    expect(Buffer.from(kept).includes('VP8L')).toBe(true)
  })

  it.each([
    ['an upright WebP', () => photo(1).webp()],
    [
      'an animated WebP',
      async () =>
        sharp(await Promise.all([1, 6].map(frame)), { join: { animated: true } })
          .withMetadata({ orientation: 6 })
          .webp(),
    ],
    ['a photo of a format that pages turn', () => photo(6).jpeg()],
  ])('leaves %s as it came', async (_, stored) => {
    const bytes = await (await stored()).toBuffer()
    expect(await asBroughtIn(bytes)).toBe(bytes)
  })

  /** Noise, as an even picture may be whole by the middle of its file. */
  // The same every time: of random pictures, a few read well without their end marker.
  const pixels = createHash('shake256', { outputLength: 200 * 200 * 3 }).digest()
  const noise = (format: 'png' | 'jpeg' | 'webp') =>
    sharp(pixels, { raw: { width: 200, height: 200, channels: 3 } })
      .toFormat(format)
      .toBuffer()

  it.each([
    ['a JPEG without its end marker', 'jpeg', (whole: Buffer) => whole.subarray(0, -2)],
    [
      'a PNG with a wrong checksum over its pixels',
      'png',
      (whole: Buffer) => {
        const wrong = Buffer.from(whole)
        // The last byte before the chunk's own checksum and the empty chunk that ends the file.
        wrong[whole.length - 17]! ^= 1
        return wrong
      },
    ],
  ] as const)('takes %s, all its pixels as they were and readable to all', async (_, format, spoil) => {
    const bytes = await noise(format)
    const spoiled = spoil(bytes)
    await expect(sharp(spoiled).raw().toBuffer()).rejects.toThrow()
    expect(
      await sharp(await asBroughtIn(spoiled))
        .raw()
        .toBuffer(),
    ).toEqual(await sharp(bytes).raw().toBuffer())
  })

  it.each([
    ['png', 0.5],
    ['jpeg', 0.5],
    ['jpeg', 0.99],
    ['webp', 0.5],
  ] as const)('refuses a %s of which only %f is there', async (format, part) => {
    const bytes = await noise(format)
    expect(await asBroughtIn(bytes)).toBe(bytes)
    await expect(asBroughtIn(bytes.subarray(0, bytes.length * part))).rejects.toMatchObject({
      code: 'refused',
      message: '图片已损坏，无法读取',
    })
  })
})
