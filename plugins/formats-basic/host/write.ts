/**
 * A picture's recipe written into its file, in the forms other image tools read, without decoding or encoding the
 * picture again:
 * - PNG: two iTXt chunks (UTF-8 text) right after the header, in place of any text chunks of the same names.
 *   `parameters` is the recipe in A1111's text form (the description, `Negative prompt: …`, then `Steps, Sampler,
 *   Schedule type, CFG scale, Shift, Seed, Size, Model hash, Model, Model id, Tier, VAE hash, VAE, LoRAs, Lora hashes,
 *   Version`, each left out when empty or unknown); `picreation` is JSON `{ app, name, recipe, seed, edits,
 *   provenance }`, the edits being the edit steps' settings as in a recipe file. A picture whose backend ran a ComfyUI
 *   graph also gets `prompt`, that graph as JSON, which ComfyUI opens as a workflow.
 * - JPEG and WebP: XMP, with the name as `dc:title`, the `parameters` text as `dc:description` and the same JSON as
 *   `picreation:recipe`, in place of any of those the picture had; what else its XMP says stays. A JPEG has its packet
 *   as an APP1 segment after its JFIF and EXIF ones, a WebP as an `XMP ` chunk of the extended format.
 * Hashes are AutoV2, the first 10 hex digits of the file's SHA-256, by which A1111 names models and Civitai finds them.
 */
import { crc32 } from 'node:zlib'
import type { ExportMeta } from '@picreation/plugin-api'

const autoV2 = (sha256: string) => sha256.slice(0, 10).toLowerCase()

/**
 * The recipe as A1111 writes it into `parameters`, which the app also puts on the clipboard for 复制参数; null for an
 * imported picture.
 */
export function parameters(m: ExportMeta): string | null {
  const r = m.recipe
  if (!r) return null
  const files = m.provenance?.models ?? []
  const file = (kind: string, id: string) => files.find((f) => f.kind === kind && f.id === id)
  const hash = (kind: string, id: string) => {
    const sha256 = file(kind, id)?.sha256
    return sha256 && autoV2(sha256)
  }
  // A model the library hashed goes by `sha256:<hex>` (`ModelEntry.id`), which tells its hash where its result recorded none.
  const model = file('model', r.model)?.sha256 ?? /^sha256:([0-9a-f]{64})$/.exec(r.model)?.[1]
  const loraHashes = r.loras.flatMap((l) => {
    const lora = file('lora', l.id)
    return lora?.sha256 ? [`${lora.name}: ${autoV2(lora.sha256)}`] : []
  })
  const fields: [string, string | number | undefined][] = [
    ['Steps', r.steps],
    ['Sampler', r.sampler],
    ['Schedule type', r.scheduler],
    ['CFG scale', r.cfg],
    ['Shift', r.shift],
    ['Seed', m.seed ?? r.seed ?? undefined],
    ['Size', `${r.width}x${r.height}`],
    ['Model hash', model && autoV2(model)],
    ['Model', m.modelName ?? r.model],
    ['Model id', r.model],
    ['Tier', r.tier],
    ['VAE hash', r.vae ? hash('vae', r.vae) : undefined],
    // By its name, as A1111 writes it: its id is a hash, or a path on the machine that ran it.
    ['VAE', r.vae ? file('vae', r.vae)?.name : undefined],
    ['LoRAs', r.loras.map((l) => `${l.id}:${l.strength}`).join(' ') || undefined],
    // Quoted, as A1111 does, since the list has commas of its own.
    ['Lora hashes', loraHashes.length ? `"${loraHashes.join(', ')}"` : undefined],
    ['Version', m.provenance ? `PiCreation ${m.provenance.app}` : undefined],
  ]
  // A setting left empty, such as the tier of a model that has none, is no setting to another tool.
  const line = fields.flatMap(([k, v]) => (v === undefined || v === '' ? [] : [`${k}: ${v}`])).join(', ')
  return [r.prompt, ...(r.negative ? [`Negative prompt: ${r.negative}`] : []), line].join('\n')
}

const recipeJson = (m: ExportMeta) =>
  JSON.stringify({
    app: 'PiCreation',
    name: m.name,
    recipe: m.recipe,
    ...(m.seed === undefined ? {} : { seed: m.seed }),
    edits: m.edits,
    ...(m.provenance ? { provenance: m.provenance } : {}),
  })

/** A PNG chunk: length, type, data and the CRC of type and data. */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** The signature and the IHDR chunk, which always come first. */
const PNG_HEAD = 8 + 25
const TEXT_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt'])

/**
 * The PNG with the recipe as text right after its header, before the pixels, where readers that stop at the pixels
 * still find it. Text chunks of the same names go, so a reader does not find an older recipe first.
 */
export function pngText(png: Buffer, m: ExportMeta): Buffer {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('latin1', 12, 16) !== 'IHDR') throw new Error('这不是 PNG 图片')
  const text = parameters(m)
  const entries: [string, string][] = [
    ...(text ? [['parameters', text] as [string, string]] : []),
    ['picreation', recipeJson(m)],
    ...(m.request?.format === 'comfy-api' ? [['prompt', JSON.stringify(m.request.body)] as [string, string]] : []),
  ]
  const keys = new Set(entries.map(([key]) => key))
  const rest: Buffer[] = []
  for (let at = PNG_HEAD; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at)
    const type = png.toString('latin1', at + 4, at + 8)
    // A text chunk's keyword ends at its first zero byte.
    const replaced = TEXT_CHUNKS.has(type) && keys.has(png.toString('latin1', at + 8, png.indexOf(0, at + 8)))
    if (!replaced) rest.push(png.subarray(at, end))
    at = end
  }
  const chunks = entries.map(([key, value]) =>
    chunk('iTXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(value, 'utf8')])),
  )
  return Buffer.concat([png.subarray(0, PNG_HEAD), ...chunks, ...rest])
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const PACKET = [
  '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
  '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
].join('')
const OWN = '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:picreation="urn:picreation:recipe:1">'
/** The properties written here as a packet may already have them, which would be damaged by having one twice. */
const REPLACED = /<(dc:title|dc:description|picreation:recipe)(?:\s[^>]*)?(?:\/>|>.*?<\/\1>)/gs

/**
 * The XMP packet with the recipe in it. What else `before`, the packet the picture came with, says stays: a platform
 * tells there that a model made the picture (`Iptc4xmpExt:DigitalSourceType`, `TC260:AIGC`), which must not get lost.
 */
function xmp(m: ExportMeta, before: string): string {
  const alt = (text: string) => `<rdf:Alt><rdf:li xml:lang="x-default">${xml(text)}</rdf:li></rdf:Alt>`
  const description = parameters(m)
  const own = [
    OWN,
    `<dc:title>${alt(m.name)}</dc:title>`,
    description ? `<dc:description>${alt(description)}</dc:description>` : '',
    `<picreation:recipe>${xml(recipeJson(m))}</picreation:recipe>`,
    '</rdf:Description>',
  ].join('')
  const end = '</rdf:RDF>'
  const packet = before.includes(end) ? before.replace(REPLACED, '').replace(`${OWN}</rdf:Description>`, '') : PACKET
  const at = packet.lastIndexOf(end)
  return packet.slice(0, at) + own + packet.slice(at)
}

/** What starts the payload of a JPEG APP1 segment that holds XMP. */
const XMP_NAMESPACE = 'http://ns.adobe.com/xap/1.0/\0'
const APP0 = 0xe0
const APP1 = 0xe1
/** Start of scan: the compressed pixels follow, up to the end. */
const SOS = 0xda

/**
 * The JPEG with the recipe as an XMP segment after its leading JFIF and EXIF segments, which readers expect first. Only
 * the segments before the pixels are walked; the pixels are copied as they are.
 */
export function jpegXmp(jpeg: Buffer, m: ExportMeta): Buffer {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('这不是 JPEG 图片')
  const kept: Buffer[] = []
  let leading = 0
  let before = ''
  let at = 2
  while (at + 4 <= jpeg.length && jpeg[at + 1] !== SOS) {
    if (jpeg[at] !== 0xff) throw new Error('JPEG 文件已损坏')
    const marker = jpeg[at + 1]
    const end = at + 2 + jpeg.readUInt16BE(at + 2)
    const data = at + 4 + XMP_NAMESPACE.length
    if (marker === APP1 && jpeg.toString('latin1', at + 4, data) === XMP_NAMESPACE) before = jpeg.toString('utf8', data, end)
    else {
      kept.push(jpeg.subarray(at, end))
      if (leading === kept.length - 1 && (marker === APP0 || marker === APP1)) leading = kept.length
    }
    at = end
  }
  const packet = Buffer.concat([Buffer.from(XMP_NAMESPACE, 'latin1'), Buffer.from(xmp(m, before), 'utf8')])
  // A segment's length counts its own two bytes and stops at 65535; extended XMP across segments is not written.
  if (packet.length + 2 > 0xffff) throw new Error('生成参数太长，JPEG 的 XMP 段放不下：改为导出 PNG')
  const length = Buffer.alloc(2)
  length.writeUInt16BE(packet.length + 2)
  const segment = Buffer.concat([Buffer.from([0xff, APP1]), length, packet])
  return Buffer.concat([jpeg.subarray(0, 2), ...kept.slice(0, leading), segment, ...kept.slice(leading), jpeg.subarray(at)])
}

/** A RIFF chunk: its type, its size and its data, padded to an even length. */
function riff(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(type, 0, 'latin1')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, Buffer.alloc(data.length & 1)])
}

/** The canvas of a simple WebP from its one image chunk: VP8 (lossy, no alpha) or VP8L (lossless). */
function canvasOf(type: string | undefined, data: Buffer | undefined): { width: number; height: number; alpha: boolean } {
  if (type === 'VP8 ' && data && data.length >= 10 && data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a)
    return { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff, alpha: false }
  if (type === 'VP8L' && data && data.length >= 5 && data[0] === 0x2f) {
    const bits = data.readUInt32LE(1)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alpha: ((bits >>> 28) & 1) === 1 }
  }
  throw new Error('WebP 文件已损坏')
}

/** VP8X flags. */
const XMP_FLAG = 0x04
const ALPHA_FLAG = 0x10

/**
 * The WebP with the recipe as an XMP chunk at its end, where the format puts metadata. A simple WebP becomes an
 * extended one, which needs a VP8X chunk first that gives the canvas size and says XMP follows. Bytes after its end stay.
 */
export function webpXmp(webp: Buffer, m: ExportMeta): Buffer {
  if (webp.toString('latin1', 0, 4) !== 'RIFF' || webp.toString('latin1', 8, 12) !== 'WEBP') throw new Error('这不是 WebP 图片')
  // What follows the end the file states, such as a picture appended to it, is none of its chunks.
  const end = 8 + webp.readUInt32LE(4)
  if (end > webp.length) throw new Error('WebP 文件已损坏')
  const chunks: { type: string; data: Buffer }[] = []
  for (let at = 12; at + 8 <= end;) {
    const size = webp.readUInt32LE(at + 4)
    chunks.push({ type: webp.toString('latin1', at, at + 4), data: webp.subarray(at + 8, at + 8 + size) })
    at += 8 + size + (size & 1)
  }
  const [first] = chunks
  let header: Buffer
  if (first?.type === 'VP8X') header = Buffer.from(first.data)
  else {
    const { width, height, alpha } = canvasOf(first?.type, first?.data)
    header = Buffer.alloc(10)
    header[0] = alpha ? ALPHA_FLAG : 0
    header.writeUIntLE(width - 1, 4, 3)
    header.writeUIntLE(height - 1, 7, 3)
  }
  header[0] = (header[0] ?? 0) | XMP_FLAG
  const body = Buffer.concat([
    riff('VP8X', header),
    ...chunks.filter((c) => c.type !== 'VP8X' && c.type !== 'XMP ').map((c) => riff(c.type, c.data)),
    riff('XMP ', Buffer.from(xmp(m, chunks.find((c) => c.type === 'XMP ')?.data.toString('utf8') ?? ''), 'utf8')),
  ])
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(4 + body.length, 4)
  head.write('WEBP', 8, 'latin1')
  return Buffer.concat([head, body, webp.subarray(end)])
}
