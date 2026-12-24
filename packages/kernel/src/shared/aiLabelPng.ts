/**
 * The AI label of a PNG, in the text chunk that holds its XMP. The layout is that of the W3C's PNG specification, third
 * edition (§5.3 and §11.3.3), and of Adobe's XMP specification, part 3 (2020, §1.1.5).
 */
import { encoder, joined, latin1, packetWith, viewOf } from './aiLabelXmp'

/** The CRC-32 a PNG chunk ends with. */
function crc32(bytes: Uint8Array): number {
  let crc = ~0
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return ~crc >>> 0
}

/** A PNG chunk of `named`, its type and its data. */
export function pngChunk(named: Uint8Array): Uint8Array {
  const chunk = joined(new Uint8Array(4), named, new Uint8Array(4))
  viewOf(chunk).setUint32(0, named.length - 4)
  viewOf(chunk).setUint32(chunk.length - 4, crc32(named))
  return chunk
}

/** The signature and the header chunk, which always come first. */
const PNG_HEAD = 8 + 25
/** The keyword of the text chunk that holds XMP, which libvips, and so `sharp`, writes compressed. */
const PNG_XMP = 'XML:com.adobe.xmp'

/** A PNG's text chunks: where each stands, its keyword and its text, `packed` when that is compressed. */
export function pngTexts(bytes: Uint8Array): { at: number; end: number; keyword: string; text: Uint8Array; packed: boolean }[] {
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

export async function inflated(packed: Uint8Array): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of new Blob([packed.slice()]).stream().pipeThrough(new DecompressionStream('deflate'))) {
    size += part.length
    if (size > UNPACKED) throw new Error('its text is too long')
    parts.push(part)
  }
  return joined(...parts)
}

export async function png(bytes: Uint8Array, label: string): Promise<Uint8Array> {
  if (bytes.length < PNG_HEAD || latin1.decode(bytes.subarray(12, 16)) !== 'IHDR') throw new Error('a damaged PNG')
  const old = pngTexts(bytes).find(({ keyword }) => keyword === PNG_XMP)
  const packet = packetWith(label, old?.packed ? await inflated(old.text) : old?.text)
  // Not compressed, so that what looks for the label finds it, in no language and with no keyword in one.
  const chunk = pngChunk(joined(encoder.encode(`iTXt${PNG_XMP}\0\0\0\0\0`), packet))
  // Before the pixels, where a reader that stops at them still finds it.
  const [at, end] = [old?.at ?? PNG_HEAD, old?.end ?? PNG_HEAD]
  return joined(bytes.subarray(0, PNG_HEAD), chunk, bytes.subarray(PNG_HEAD, at), bytes.subarray(end))
}
