/**
 * The label in a file's metadata that says a model made it, which China's GB 45438—2025 asks for: its value (annex E),
 * and how a picture carries it, for the kernel and for the page, which draws some pictures anew. It is written as XMP
 * (TC260-PG-20259A), without encoding the picture again; what a video or a sound carries is in `label/`.
 */

/** Whom a label names when no platform made the file. */
export const APP = 'PiCreation'

/**
 * The label of what `producer` made, `id`: the start of the file's own hash, or what else tells the work apart. Whoever
 * labels a file first stands as the one who passes it on as well. Neither may hold a quote, a backslash or a space.
 */
export const aiLabel = (producer: string, id: string): string =>
  JSON.stringify({
    Label: '1',
    ContentProducer: producer,
    ProduceID: id,
    ReservedCode1: '',
    ContentPropagator: producer,
    PropagateID: id,
    ReservedCode2: '',
  })

/** Whether `json` is an object with a `Label`, as no other JSON where one may stand is, such as a workflow. */
function isLabel(json: string): boolean {
  try {
    return Object.hasOwn(JSON.parse(json) as object, 'Label')
  } catch {
    return false
  }
}

/** The label `text` begins with, by its braces outside strings, since platforms put JSON of their own in its fields. */
export function labelAt(text: string): string | undefined {
  if (!text.startsWith('{')) return undefined
  let depth = 0
  for (const { 0: token, index } of text.matchAll(/"(?:\\.|[^"\\])*"|[{}]/gs)) {
    if (token === '{') depth++
    if (token !== '}' || --depth > 0) continue
    const value = text.slice(0, index + 1)
    return isLabel(value) ? value : undefined
  }
  return undefined
}

const utf8 = new TextDecoder()
/** One character a byte, so a place in the text is that place in the bytes. */
const latin1 = new TextDecoder('latin1')
const encoder = new TextEncoder()

/** The most of a file read as one label. */
const LONGEST = 64 * 1024

const unescaped = (xml: string) =>
  xml
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** What may stand between the word `AIGC` and its value: a sign or two, after the attributes of an XML element. */
const BETWEEN = /^(?:\s[^<>{]*(?=>))?[>\0"'=:\s]*/

/** The label in `bytes`, as JSON after the word `AIGC`. */
function labelIn(bytes: Uint8Array): string | undefined {
  for (let at = bytes.indexOf(0x41); at >= 0; at = bytes.indexOf(0x41, at + 1)) {
    if (bytes[at + 1] !== 0x49 || bytes[at + 2] !== 0x47 || bytes[at + 3] !== 0x43) continue
    const label = labelAt(unescaped(utf8.decode(bytes.subarray(at + 4, at + 4 + LONGEST))).replace(BETWEEN, ''))
    if (label !== undefined) return label
  }
  return undefined
}

/**
 * The label the picture file `bytes` carries, of any format, wherever its platform put it: platforms write it into XMP,
 * as a property or an attribute, into a PNG's text and into EXIF. A PNG may have the text compressed.
 */
export async function pictureLabel(bytes: Uint8Array): Promise<string | undefined> {
  const label = labelIn(bytes)
  if (label !== undefined || bytes[0] !== 0x89) return label
  for (const { keyword, text, packed } of pngTexts(bytes)) {
    // Text that does not unpack says nothing, and the picture is still fine.
    const plain = packed ? await inflated(text).catch(() => undefined) : undefined
    const inside = plain && labelIn(joined(encoder.encode(keyword), plain))
    if (inside !== undefined) return inside
  }
  return undefined
}

function joined(...parts: Uint8Array[]): Uint8Array {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.length)

const RDF_END = '</rdf:RDF>'
const PACKET = encoder.encode(
  '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${RDF_END}</x:xmpmeta><?xpacket end="w"?>`,
)

/** XMP packet `before` with `label` beside what else it says; a packet of its own when the picture had none. */
function packetWith(label: string, before: Uint8Array = PACKET): Uint8Array {
  const at = latin1.decode(before).lastIndexOf(RDF_END)
  if (at < 0) throw new Error('its XMP has no RDF')
  const property =
    '<rdf:Description rdf:about="" xmlns:TC260="http://www.tc260.org.cn/ns/AIGC/1.0/">' +
    `<TC260:AIGC>${escaped(label)}</TC260:AIGC></rdf:Description>`
  return joined(before.subarray(0, at), encoder.encode(property), before.subarray(at))
}

/** The CRC-32 a PNG chunk ends with. */
function crc32(bytes: Uint8Array): number {
  let crc = ~0
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return ~crc >>> 0
}

/** The signature and the header chunk, which always come first. */
const PNG_HEAD = 8 + 25
/** The keyword of the text chunk that holds XMP, which libvips, and so `sharp`, writes compressed. */
const PNG_XMP = 'XML:com.adobe.xmp'

/** A PNG's text chunks: where each stands, its keyword and its text, `packed` when that is compressed. */
function pngTexts(bytes: Uint8Array): { at: number; end: number; keyword: string; text: Uint8Array; packed: boolean }[] {
  const view = viewOf(bytes)
  const found = []
  let end = PNG_HEAD
  while (end + 12 <= bytes.length) {
    const at = end
    end += 12 + view.getUint32(at)
    const type = latin1.decode(bytes.subarray(at + 4, at + 8))
    const data = bytes.subarray(at + 8, end - 4)
    const zero = data.indexOf(0)
    if (zero < 0 || !['tEXt', 'zTXt', 'iTXt'].includes(type)) continue
    // An iTXt says whether it is compressed and how, then names a language and the keyword in it, each up to a zero.
    const start = type === 'iTXt' ? data.indexOf(0, data.indexOf(0, zero + 3) + 1) + 1 : zero + (type === 'zTXt' ? 2 : 1)
    const packed = type === 'zTXt' || (type === 'iTXt' && data[zero + 1] === 1)
    found.push({ at, end, keyword: latin1.decode(data.subarray(0, zero)), text: data.subarray(start), packed })
  }
  return found
}

/** The most text taken out of one chunk: pictures come from anywhere, and zeros pack a thousandfold. */
const UNPACKED = 16 * 1024 * 1024

async function inflated(packed: Uint8Array): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of new Blob([packed.slice()]).stream().pipeThrough(new DecompressionStream('deflate'))) {
    size += part.length
    if (size > UNPACKED) throw new Error('its text is too long')
    parts.push(part)
  }
  return joined(...parts)
}

async function png(bytes: Uint8Array, label: string): Promise<Uint8Array> {
  if (bytes.length < PNG_HEAD || latin1.decode(bytes.subarray(12, 16)) !== 'IHDR') throw new Error('a damaged PNG')
  const old = pngTexts(bytes).find(({ keyword }) => keyword === PNG_XMP)
  const packet = packetWith(label, old?.packed ? await inflated(old.text) : old?.text)
  // Not compressed, so that what looks for the label finds it, in no language and with no keyword in one.
  const named = joined(encoder.encode(`iTXt${PNG_XMP}\0\0\0\0\0`), packet)
  const chunk = joined(new Uint8Array(4), named, new Uint8Array(4))
  viewOf(chunk).setUint32(0, named.length - 4)
  viewOf(chunk).setUint32(chunk.length - 4, crc32(named))
  // Before the pixels, where a reader that stops at them still finds it.
  const [at, end] = [old?.at ?? PNG_HEAD, old?.end ?? PNG_HEAD]
  return joined(bytes.subarray(0, PNG_HEAD), chunk, bytes.subarray(PNG_HEAD, at), bytes.subarray(end))
}

/** What starts the payload of a JPEG APP1 segment that holds XMP. */
const JPEG_XMP = 'http://ns.adobe.com/xap/1.0/\0'

function jpeg(bytes: Uint8Array, label: string): Uint8Array {
  const view = viewOf(bytes)
  // The XMP goes after the JFIF and EXIF segments, which readers expect first.
  let leading = 2
  let old: { at: number; end: number } | undefined
  // Up to the start of the scan: the compressed pixels follow.
  for (let at = 2; bytes[at + 1] !== 0xda;) {
    if (bytes[at] !== 0xff) throw new Error('a damaged JPEG')
    const marker = bytes[at + 1]
    const end = at + 2 + view.getUint16(at + 2)
    if (marker === 0xe1 && latin1.decode(bytes.subarray(at + 4, at + 4 + JPEG_XMP.length)) === JPEG_XMP) old ??= { at, end }
    else if (leading === at && (marker === 0xe0 || marker === 0xe1)) leading = end
    at = end
  }
  const packet = packetWith(label, old && bytes.subarray(old.at + 4 + JPEG_XMP.length, old.end))
  const segment = joined(Uint8Array.of(0xff, 0xe1, 0, 0), encoder.encode(JPEG_XMP), packet)
  // A segment's length counts its own two bytes and stops at 65535.
  if (segment.length - 2 > 0xffff) throw new Error('its XMP has no room left')
  viewOf(segment).setUint16(2, segment.length - 2)
  return joined(bytes.subarray(0, leading), segment, bytes.subarray(leading, old?.at ?? leading), bytes.subarray(old?.end ?? leading))
}

/** A RIFF chunk: its type, its size and its data, padded to an even length. */
function riff(type: string, data: Uint8Array): Uint8Array {
  const chunk = joined(encoder.encode(type), new Uint8Array(4), data, new Uint8Array(data.length % 2))
  viewOf(chunk).setUint32(4, data.length, true)
  return chunk
}

/** The header chunk of an extended WebP for one that has only its image chunk, `type`: its canvas and whether it has alpha. */
function extendedHeader(type: string, data: Uint8Array): Uint8Array {
  const view = viewOf(data)
  const lossless = type === 'VP8L'
  if (!lossless && type !== 'VP8 ') throw new Error('a damaged WebP')
  const bits = lossless ? view.getUint32(1, true) : 0
  const width = lossless ? bits & 0x3fff : (view.getUint16(6, true) & 0x3fff) - 1
  const height = lossless ? (bits >>> 14) & 0x3fff : (view.getUint16(8, true) & 0x3fff) - 1
  const header = new Uint8Array(10)
  header[0] = bits & (1 << 28) ? 0x10 : 0
  viewOf(header).setUint16(4, width, true)
  viewOf(header).setUint16(7, height, true)
  return header
}

function webp(bytes: Uint8Array, label: string): Uint8Array {
  const view = viewOf(bytes)
  const chunks: { type: string; data: Uint8Array }[] = []
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true)
    chunks.push({ type: latin1.decode(bytes.subarray(at, at + 4)), data: bytes.subarray(at + 8, at + 8 + size) })
    at += 8 + size + (size % 2)
  }
  const [first] = chunks
  if (!first) throw new Error('a damaged WebP')
  const header = first.type === 'VP8X' ? first.data.slice() : extendedHeader(first.type, first.data)
  // Says that XMP follows, which has its place at the end.
  header[0]! |= 0x04
  const body = joined(
    encoder.encode('WEBP'),
    riff('VP8X', header),
    ...chunks.filter(({ type }) => type !== 'VP8X' && type !== 'XMP ').map(({ type, data }) => riff(type, data)),
    riff('XMP ', packetWith(label, chunks.find(({ type }) => type === 'XMP ')?.data)),
  )
  return riff('RIFF', body)
}

/**
 * The PNG, JPEG or WebP file `bytes` with `label` in its XMP, everything else in it as it is; throws when the file is
 * damaged or has no room for it.
 */
export const labelledPicture = async (bytes: Uint8Array, label: string): Promise<Uint8Array> =>
  (bytes[0] === 0x89 ? png : bytes[0] === 0xff ? jpeg : webp)(bytes, label)

/** `drawn`, the picture of the file `source` as another file, with the label that one carries. */
export async function relabelled(drawn: Uint8Array, source: Uint8Array): Promise<Uint8Array> {
  const label = await pictureLabel(source)
  return label === undefined ? drawn : labelledPicture(drawn, label)
}
