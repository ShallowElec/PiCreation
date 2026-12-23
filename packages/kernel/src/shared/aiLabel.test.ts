import sharp, { type Sharp } from 'sharp'
import { describe, expect, it } from 'vitest'
import { aiLabel, labelledPicture, pictureLabel } from './aiLabel'

const LABEL = aiLabel('PiCreation', '0123456789abcdef0123456789abcdef')
/** As a platform signs its own: with JSON of its own inside a field. */
const THEIRS =
  '{"Label":"1","ContentProducer":"001191110102MA01","ProduceID":"7f","ReservedCode1":"{\\"SecurityData\\":{\\"Type\\":\\"TC260PG\\"}}"}'
const quoted = THEIRS.replace(/"/g, '&quot;')

const formats: [string, (picture: Sharp) => Sharp][] = [
  ['PNG', (picture) => picture.png()],
  ['JPEG', (picture) => picture.flatten().jpeg()],
  ['WebP', (picture) => picture.webp()],
  ['WebP with no alpha', (picture) => picture.flatten().webp()],
  ['lossless WebP', (picture) => picture.webp({ lossless: true })],
]
const picture = () => sharp({ create: { width: 7, height: 5, channels: 4, background: { r: 200, g: 120, b: 40, alpha: 0.5 } } })
const packet = (says: string) =>
  `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${says}</rdf:RDF></x:xmpmeta>`

/** `jpeg` with `xmp` in it, of any length, as `sharp` leaves out one near the longest there may be. */
function withXmp(jpeg: Buffer, xmp: string): Buffer {
  const data = `http://ns.adobe.com/xap/1.0/\0${xmp}`
  const size = data.length + 2
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.of(0xff, 0xe1, size >> 8, size & 0xff), Buffer.from(data), jpeg.subarray(2)])
}

/** `png` with a text chunk of `text` after its header, for reading its text alone: the chunk has no checksum. */
function withText(png: Buffer, text: string): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(text.length)
  return Buffer.concat([png.subarray(0, 33), length, Buffer.from(`tEXt${text}`), Buffer.alloc(4), png.subarray(33)])
}

describe('labelledPicture', () => {
  it.each(formats)('puts the label into the XMP of a %s once, and leaves every pixel as it is', async (_, encode) => {
    const bytes = await encode(picture()).toBuffer()
    const labelled = await labelledPicture(bytes, LABEL)
    const { xmp } = await sharp(labelled).metadata()
    expect(xmp?.toString().match(/<TC260:AIGC>.*?<\/TC260:AIGC>/g)).toEqual([`<TC260:AIGC>${LABEL}</TC260:AIGC>`])
    expect(await sharp(labelled).raw().toBuffer()).toEqual(await sharp(bytes).raw().toBuffer())
    expect(await pictureLabel(labelled)).toBe(LABEL)
  })

  it.each(formats)('keeps the EXIF of a %s, and what else its XMP says', async (_, encode) => {
    const says = '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:source>灯塔</dc:source></rdf:Description>'
    const bytes = await encode(picture())
      .withExif({ IFD0: { Copyright: 'someone' } })
      .withXmp(packet(says))
      .toBuffer()
    const { exif, xmp } = await sharp(await labelledPicture(bytes, LABEL)).metadata()
    expect(exif).toEqual((await sharp(bytes).metadata()).exif)
    expect(xmp?.toString()).toContain(says)
    expect(xmp?.toString()).toContain(LABEL)
  })

  it('leaves what follows the end of a WebP where it was, such as a picture somebody appended', async () => {
    const appended = Buffer.from('ffd8ffe01000000000112233445566778899aabbccddeeff', 'hex')
    const bytes = await picture().webp().toBuffer()
    const labelled = Buffer.from(await labelledPicture(Buffer.concat([bytes, appended]), LABEL))
    expect(labelled.subarray(-appended.length)).toEqual(appended)
    expect(await sharp(labelled).raw().toBuffer()).toEqual(await sharp(bytes).raw().toBuffer())
  })

  it.each<[string, () => Promise<Buffer>]>([
    ['a JPEG whose XMP is full', async () => withXmp(await picture().flatten().jpeg().toBuffer(), packet('x'.repeat(65_100)))],
    ['a PNG cut short', async () => (await picture().png().toBuffer()).subarray(0, 20)],
    ['a WebP cut short', async () => (await picture().webp().toBuffer()).subarray(0, -5)],
  ])('refuses %s, rather than write one that does not open', async (_, bytes) => {
    const file = await bytes()
    await expect(labelledPicture(file, LABEL)).rejects.toThrow()
  })
})

/** `jpeg` with `text` as the comment of its EXIF, in UTF-16 of either byte order, for reading that alone. */
function withComment(jpeg: Buffer, text: string, bigEndian: boolean): Buffer {
  const wide = Buffer.from(text, 'utf16le')
  const data = Buffer.concat([Buffer.from('Exif\0\0UNICODE\0'), bigEndian ? wide.swap16() : wide])
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.of(0xff, 0xe1, 0, data.length + 2), data, jpeg.subarray(2)])
}

describe('pictureLabel', () => {
  const property = packet(`<a:AIGC xmlns:a="urn:a">${quoted}</a:AIGC>`)
  it.each<[string, () => Promise<Buffer>]>([
    ['the text of a PNG', async () => withText(await picture().png().toBuffer(), `AIGC\0${THEIRS}`)],
    ['the compressed XMP of a PNG', () => picture().png().withXmp(property).toBuffer()],
    ['the XMP of a WebP', () => picture().webp().withXmp(property).toBuffer()],
    [
      'an attribute in XMP',
      () =>
        picture()
          .webp()
          .withXmp(packet(`<b xmlns:a="urn:a" a:AIGC="${quoted}"/>`))
          .toBuffer(),
    ],
    [
      'EXIF',
      () =>
        picture()
          .jpeg()
          .withExif({ IFD0: { ImageDescription: `{"AIGC":${THEIRS}}` } })
          .toBuffer(),
    ],
  ])('reads the label a platform put into %s, as it wrote it', async (_, bytes) => {
    expect(await pictureLabel(await bytes())).toBe(THEIRS)
  })

  it.each([
    ['with the first byte of each letter first', true],
    ['with it last', false],
  ])('reads the label out of EXIF in UTF-16 %s', async (_, bigEndian) => {
    const theirs = '{"Label":"1","ContentProducer":"某平台","ProduceID":"7f"}'
    expect(await pictureLabel(withComment(await picture().flatten().jpeg().toBuffer(), `{"AIGC":${theirs}}`, bigEndian))).toBe(theirs)
  })

  // Reading each place to the end took seconds.
  it.each(['AIGC{"', 'AIGC{{{{'])('is soon done with a picture that says nothing but %s', { timeout: 1_000 }, async (word) => {
    expect(await pictureLabel(Buffer.from(word.repeat(65_536 / word.length)))).toBeUndefined()
  })

  it.each([
    ['the word in a prompt', 'parameters\0a poster that says AIGC {bold}'],
    ['a workflow with a label deep in it', 'AIGC\0{"nodes":[{"Label":"1"}]}'],
  ])('takes %s for no label', async (_, text) => {
    expect(await pictureLabel(withText(await picture().png().toBuffer(), text))).toBeUndefined()
  })
})
