import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256Of } from './download'
import { lies, photo } from './fakePhoto'
import { oklabOf } from './materials/colour'
import type { Materials } from './materials/materials'
import { openLibrary } from './materials/testing'
import { IndexerProcess } from './materialsIndexer'
import { materialEntrySchema, materialQuerySchema } from './shared/materials'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-indexer-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const file = async (name: string, bytes: Uint8Array | string) => {
  const path = join(dir, name)
  await writeFile(path, bytes)
  return path
}
/** A picture of a round sun and a red house, or of the same two elsewhere, `width` pixels wide. */
const drawn = (sun: [number, number], house: [number, number], width = 640) =>
  sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="${width}"><rect width="640" height="400" fill="#28364a"/>
      <circle cx="${sun[0]}" cy="${sun[1]}" r="90" fill="#e8d9a0"/><rect x="${house[0]}" y="${house[1]}" width="90" height="70" fill="#d02030"/></svg>`),
  )
const evening = (width?: number) => drawn([160, 130], [460, 270], width)

/** A library in `dir` that `indexer` reads the pictures of. */
const library = (indexer: IndexerProcess, warn: (message: string) => void = () => {}) =>
  openLibrary(join(dir, 'library'), { indexers: [indexer], hash: (path, bytes) => indexer.hash(path, bytes), warn })
const keep = async (materials: Materials, ...paths: string[]) => materials.add(paths.map((path) => materialEntrySchema.parse({ path })))
const allRead = (materials: Materials) => vi.waitFor(() => expect(materials.state().left).toBe(0), { timeout: 10_000 })

describe('reading a picture', { timeout: 20_000 }, () => {
  let indexer: IndexerProcess
  beforeAll(() => {
    indexer = new IndexerProcess(() => {})
  })
  afterAll(() => indexer.close())

  it('tells its size and shows it small as it is meant to be seen, when a camera stored it on its side', async () => {
    const stored = await evening().withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const small = join(dir, 'small.webp')
    expect(await indexer.read(await file('照片.jpg', stored), small)).toMatchObject({ width: 400, height: 640 })
    const { data, info } = await sharp(small).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height]).toEqual([400, 640])
    // The sun, stored at the top left, shows at the top right.
    const redAt = (x: number, y: number) => data[(y * info.width + x) * info.channels]
    expect([redAt(270, 160), redAt(130, 160)]).toEqual([expect.closeTo(0xe8, -1), expect.closeTo(0x28, -1)])
  })

  it('finds its colours, a small strong one among them', async () => {
    const { colours = [] } = await indexer.read(await file('傍晚.png', await evening().png().toBuffer()))
    const near = (hex: string) => {
      const { l, a, b } = oklabOf(hex)
      return colours.findIndex((colour) => Math.hypot(colour.l - l, colour.a - a, colour.b - b) < 0.02)
    }
    expect([near('#28364a'), near('#e8d9a0'), near('#d02030')]).toEqual([0, 1, 2])
    expect(colours[2]!.share).toBeCloseTo((90 * 70) / (640 * 400), 2)
  })

  it('makes it be found by a smaller copy in another format, which is not kept', async () => {
    const materials = await library(indexer)
    const other = await drawn([500, 260], [90, 60]).png().toBuffer()
    await keep(materials, await file('傍晚.png', await evening().png().toBuffer()), await file('正午.png', other))
    await allRead(materials)
    const copy = await evening(200).webp({ quality: 60 }).toBuffer()
    const look = await materials.look(await materials.upload(Readable.from([copy])))
    expect(materials.search(materialQuerySchema.parse({ like: { look } })).tiles.map((tile) => tile.name)).toEqual(['傍晚'])
    expect(await readdir(join(dir, 'library', 'incoming'))).toEqual([])
    await materials.close()
  })

  it('gives one that FFmpeg decoded the shape, colours and rights of the file it was in', async () => {
    const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description
      xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator><rdf:Seq><rdf:li>阿青</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>`
    const red = sharp({ create: { width: 90, height: 60, channels: 3, background: '#e03030' } })
    const whole = await red.withIccProfile('p3').withXmp(xmp).png().toBuffer()
    const bare = () => sharp(whole, { ignoreIcc: true }).png()
    const kept = await file('照片.png', whole)
    const right = await indexer.read(kept)
    const squashed = await file('squashed.png', await bare().resize(40, 80, { fit: 'fill' }).toBuffer())
    expect(await indexer.ask({ path: squashed, width: 1024, of: kept, squashed: true })).toEqual(right)
    expect(right).toMatchObject({ width: 90, height: 60, author: '阿青' })

    // Of a format sharp has no reader for: what it says is found where it lies, and its shape is not known.
    const { icc } = await sharp(whole).metadata()
    const other = await file('照片.psd', Buffer.concat([Buffer.from('8BPS'), Buffer.from(xmp), icc!]))
    const decoded = await file('decoded.png', await bare().toBuffer())
    expect(await indexer.ask({ path: decoded, width: 1024, of: other })).toEqual(right)
    await expect(indexer.ask({ path: squashed, width: 1024, of: other, squashed: true })).rejects.toMatchObject({ code: 'refused' })
  })

  it('takes one that FFmpeg decoded as it lies, whatever tag it was left with', async () => {
    const [other, small] = [await file('照片.jxl', 'no reader of sharp’s knows this'), join(dir, 'small.webp')]
    const decoded = await file('decoded.png', await photo(6).png().toBuffer())
    expect(await indexer.ask({ path: decoded, small, width: 1024, of: other })).toMatchObject({ width: 20, height: 40 })
    expect(await lies(small)).toEqual({ ...(await lies(decoded)), tag: 1 })
  })

  it('shows what there is of one that was cut off on its way, however wide', async () => {
    const materials = await library(indexer)
    const whole = await evening(1600).jpeg().toBuffer()
    await keep(materials, await file('半张.jpg', whole.subarray(0, whole.length * 0.6)))
    await allRead(materials)
    const [tile] = materials.search(materialQuerySchema.parse({})).tiles
    expect(tile).toMatchObject({ state: 'ready', width: 1600, height: 1000 })
    for (const width of [512, 1024] as const) {
      const shown = await materials.thumbnail(tile!.hash, width)
      expect([(await sharp(shown?.bytes).metadata()).width, shown?.lasting]).toEqual([width, true])
    }
    await materials.close()
  })

  it.each([
    ['图片已损坏，无法读取', '\x89PNG\r\n\x1a\n and nothing more'],
    ['不支持这种图片', 'BM\x46\0\0\0 of a kind sharp has no reader for'],
  ])('says why one cannot be read: %s', async (reason, bytes) => {
    const path = await file('坏的', Buffer.from(bytes, 'latin1'))
    await expect(indexer.read(path)).rejects.toMatchObject({ code: 'refused', message: reason })
  })

  it.runIf(process.platform === 'linux')('tells by the code of the system when there is no room for the small one', async () => {
    const path = await file('傍晚.png', await evening().png().toBuffer())
    const small = join(dir, 'small.webp')
    await symlink('/dev/full', small)
    await expect(indexer.read(path, small)).rejects.toMatchObject({ code: 'ENOSPC' })
  })

  it('hashes a file of any kind beside it, and tells by the code of the system why one cannot be', async () => {
    const [picture, film] = [await file('傍晚.png', await evening().png().toBuffer()), await file('片.mp4', 'a whole film')]
    const [{ width }, hash] = await Promise.all([indexer.read(picture), indexer.hash(film, 12)])
    expect([width, hash]).toEqual([640, await sha256Of(film)])
    await expect(indexer.hash(join(dir, 'gone.mp4'), 12)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('looking through an index', { timeout: 20_000 }, () => {
  let indexer: IndexerProcess
  beforeAll(() => {
    indexer = new IndexerProcess(() => {})
  })
  afterAll(() => indexer.close())

  it('copies one that is in use as it is at one moment, and tells of a damaged one, copied or not', async () => {
    const [path, copy] = [join(dir, 'index.sqlite'), join(dir, 'copy.sqlite')]
    const index = new DatabaseSync(path)
    index.exec('PRAGMA journal_mode = WAL; CREATE TABLE meta (name, value); CREATE TABLE item (name)')
    const add = index.prepare('INSERT INTO item VALUES (?)')
    for (let n = 0; n < 2000; n++) add.run('x'.repeat(1000))
    const copying = indexer.whole(path, copy)
    const writing = setInterval(() => add.run('later'), 1)
    expect(await copying.finally(() => clearInterval(writing))).toBe(true)
    index.close()
    expect([await indexer.whole(copy), await readdir(dir)]).toEqual([true, ['copy.sqlite', 'index.sqlite']])
    const bytes = await readFile(copy)
    await writeFile(copy, bytes.fill(0xff, 400_000, 420_000))
    expect([await indexer.whole(copy), await indexer.whole(copy, join(dir, 'again.sqlite'))]).toEqual([false, false])
    await expect(indexer.whole(join(dir, 'none.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('the rights in a picture', { timeout: 20_000 }, () => {
  let indexer: IndexerProcess
  beforeAll(() => {
    indexer = new IndexerProcess(() => {})
  })
  afterAll(() => indexer.close())

  const picture = () => sharp({ create: { width: 8, height: 8, channels: 3, background: '#808080' } }).jpeg()
  const xmp = (attributes: string, inside = '') =>
    picture()
      .withXmp(
        `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
          <rdf:Description rdf:about="" ${attributes}>${inside}</rdf:Description></rdf:RDF></x:xmpmeta>`,
      )
      .toBuffer()
  /** A JPEG with IPTC records as Photoshop keeps them, after a thumbnail that holds what looks like one. */
  const iptc = async (...records: [section: number, number: number, value: string | Buffer][]) => {
    const sized = (bytes: Buffer, width: 2 | 4) => {
      const size = Buffer.alloc(width)
      size.writeUIntBE(bytes.length, 0, width)
      return Buffer.concat([size, bytes])
    }
    const parts = records.map(([section, number, value]) =>
      Buffer.concat([Buffer.from([0x1c, section, number]), sized(Buffer.from(value), 2)]),
    )
    const block = Buffer.concat([
      Buffer.from('Photoshop 3.0\x008BIM\x04\x0c\0\0', 'latin1'),
      sized(Buffer.from('\x1c\x02\x50\0\x04junk\0', 'latin1'), 4),
      Buffer.from('8BIM\x04\x04\0\0', 'latin1'),
      sized(Buffer.concat(parts), 4),
    ])
    const jpeg = await picture().toBuffer()
    const length = Buffer.alloc(2)
    length.writeUInt16BE(block.length + 2)
    return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xed]), length, block, jpeg.subarray(2)])
  }

  it.each([
    [
      'XMP that writes them as elements',
      () =>
        xmp(
          'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:cc="http://creativecommons.org/ns#" xmlns:xmpRights="http://ns.adobe.com/xap/1.0/rights/"',
          `<dc:creator><rdf:Seq><rdf:li>阿青</rdf:li><rdf:li>Li &amp; Co</rdf:li></rdf:Seq></dc:creator>
           <dc:rights><rdf:Alt><rdf:li xml:lang="en">All mine</rdf:li><rdf:li xml:lang="x-default">© 2026 阿青</rdf:li></rdf:Alt></dc:rights>
           <xmpRights:UsageTerms><rdf:Alt><rdf:li xml:lang="x-default">署名后可用</rdf:li></rdf:Alt></xmpRights:UsageTerms>
           <cc:license rdf:resource="https://creativecommons.org/licenses/by-sa/4.0/"/>`,
        ),
      {
        author: '阿青、Li & Co',
        licence: 'CC BY-SA 4.0',
        rights: { copyright: '© 2026 阿青', terms: '署名后可用', url: 'https://creativecommons.org/licenses/by-sa/4.0/' },
      },
    ],
    [
      'XMP that writes them as attributes, under prefixes of its own',
      () =>
        xmp(`xmlns:r="http://ns.adobe.com/xap/1.0/rights/" r:WebStatement='https://creativecommons.org/publicdomain/zero/1.0/'
          xmlns:e="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
          e:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"`),
      { licence: 'CC0 1.0', rights: { url: 'https://creativecommons.org/publicdomain/zero/1.0/', ai: 'partly' } },
    ],
    [
      'China’s label of what AI made',
      () => xmp('xmlns:TC260="http://www.tc260.org.cn/ns/AIGC/1.0/" TC260:AIGC="{&quot;Label&quot;:&quot;1&quot;}"'),
      { rights: { ai: 'made' } },
    ],
    [
      'that label under its own name, of what AI may have made',
      () => xmp('xmlns:TC260="http://www.tc260.org.cn/ns/AIGC/1.0/"', '<TC260:AIGC>{"AIGC":{"Label":"3","ProduceID":"7"}}</TC260:AIGC>'),
      { rights: { ai: 'maybe' } },
    ],
    [
      'IPTC records marked as UTF-8',
      () => iptc([1, 90, '\x1b%G'], [2, 80, '阿青'], [2, 116, '© 2026 阿青']),
      { author: '阿青', rights: { copyright: '© 2026 阿青' } },
    ],
    ['older IPTC records, in the letters of their time', () => iptc([2, 80, Buffer.from('José', 'latin1')]), { author: 'José' }],
  ])('are read from %s', async (_, made, rights) => {
    const { author, licence, rights: said } = await indexer.read(await file('图.jpg', await made()))
    expect({ author, licence, rights: said }).toEqual(rights)
  })
})

describe('the process that reads', { timeout: 20_000 }, () => {
  /**
   * What runs in its place, and does what a file says: ends in the middle of writing the small picture, or stands still,
   * as at a file on a drive that does not answer; for a minute at most, should nothing end it. A file to hash is so long
   * that it gets to the end of it only the second time.
   */
  const ODD = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
process.on('message', ({ id, read, hash }) => {
  if (hash) return existsSync(hash + '.begun') ? process.send({ id, answer: { hash: 'whole' } }) : writeFileSync(hash + '.begun', '')
  const says = readFileSync(read.path, 'latin1')
  if (read.small) writeFileSync(read.small, 'half of a pic')
  if (says.includes('ends')) process.exit(1)
  if (says.includes('stands still')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
  process.send({ id, answer: { facts: { width: 1, height: 1 } } })
})
process.send('ready')`
  let indexer: IndexerProcess
  const warned: string[] = []
  const picture = (says: string) => file(`${says}.png`, Buffer.from(`\x89PNG that ${says}`, 'latin1'))

  beforeEach(async () => {
    warned.length = 0
    indexer = new IndexerProcess((message) => warned.push(message), await file('odd.mjs', ODD))
  })
  afterEach(async () => {
    vi.useRealTimers()
    await indexer.close()
  })

  it('ends at one file, which alone is told as unreadable, and leaves nothing half written', async () => {
    const materials = await library(indexer)
    await keep(materials, await picture('is fine'), await picture('ends it'), await picture('is fine too'))
    await allRead(materials)
    expect(materials.problems()).toMatchObject([{ name: 'ends it', reason: '读取时出错' }])
    expect(materials.search(materialQuerySchema.parse({ order: 'oldest' })).tiles.map((tile) => tile.state)).toEqual([
      'ready',
      'failed',
      'ready',
    ])
    expect(await readdir(join(dir, 'library', 'derived', '512'))).toHaveLength(2)
    // What it left is deleted right after its file was told of.
    await vi.waitFor(async () => expect(await readdir(join(dir, 'library', 'incoming'))).toEqual([]))
    await materials.close()
  })

  it('begins anew with the file it was hashing when it ends at a picture', async () => {
    const hashing = indexer.hash(await file('片.mp4', 'a whole film'), 12)
    await expect(indexer.read(await picture('ends it'))).rejects.toThrow('读取时出错')
    expect(await hashing).toBe('whole')
  })

  it('leaves the library answering while it stands still, and ends with it', async () => {
    const materials = await library(indexer)
    await keep(materials, await picture('stands still'))
    // It has begun once the small picture is there.
    await vi.waitFor(async () => expect(await readdir(join(dir, 'library', 'incoming'))).toHaveLength(1), { timeout: 10_000 })
    await keep(materials, await picture('comes after'))
    const [after] = materials.search(materialQuerySchema.parse({ text: 'after' })).tiles
    materials.change([after!.id], { note: '还没读' })
    expect([materials.state().left, materials.details([after!.id])[0]?.note]).toEqual([2, '还没读'])
    await materials.close()
    await indexer.close()
    expect(warned).toEqual([])
  })

  it('is ended when it takes more than five minutes at a file, and goes on with the next', async () => {
    const small = join(dir, 'small.webp')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const reading = expect(indexer.read(await picture('stands still'), small)).rejects.toThrow('读取超过 5 分钟，已跳过')
    await vi.waitFor(() => readFile(small), { timeout: 10_000 })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await reading
    expect(await indexer.read(await picture('is fine'))).toEqual({ width: 1, height: 1 })
  })

  it('has what it did not handle told as an error of the app, and goes on', async () => {
    const said = `import { catchFaults } from ${JSON.stringify(new URL('./faults.ts', import.meta.url).href)}
catchFaults({ log: (fault) => process.send({ fault }) })
process.on('message', ({ id }) => {
  void Promise.reject(new Error('no such colour'))
  setTimeout(() => process.send({ id, answer: { hash: 'whole' } }), 20)
})
process.send('ready')`
    const told: unknown[][] = []
    const indexer = new IndexerProcess((...warning) => told.push(warning), await file('fault.mjs', said))
    expect(await indexer.hash('a', 1)).toBe('whole')
    expect(told).toEqual([[expect.stringContaining('Error: no such colour'), 'error']])
    await indexer.close()
  })

  it('that cannot start leaves files waiting, as nothing is wrong with them', async () => {
    const broken = new IndexerProcess(() => {}, await file('broken.mjs', 'process.exit(1)'))
    const materials = await library(broken, (message) => warned.push(message))
    await keep(materials, await picture('is fine'))
    await vi.waitFor(() => expect(warned).toEqual([expect.stringContaining('无法启动读取文件的进程')]), { timeout: 10_000 })
    expect(materials.state()).toMatchObject({ left: 1, failed: 0 })
    await materials.close()
  })
})
