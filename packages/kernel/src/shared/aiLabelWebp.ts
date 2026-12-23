/** The AI label of a WebP, in the XMP chunk that only one with the extended header has. The layout is that of RFC 9649, §2. */
import { encoder, joined, latin1, packetWith, viewOf } from './aiLabelXmp'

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

export function webp(bytes: Uint8Array, label: string): Uint8Array {
  const view = viewOf(bytes)
  // What follows the end the file states, such as a picture appended to it, is none of its chunks.
  const end = 8 + view.getUint32(4, true)
  const chunks: { type: string; data: Uint8Array; whole: Uint8Array }[] = []
  for (let at = 12; at < end;) {
    const next = at + 8 + view.getUint32(at + 4, true)
    if (next > end || end > bytes.length) throw new Error('a damaged WebP')
    const [type, whole] = [latin1.decode(bytes.subarray(at, at + 4)), bytes.subarray(at, next)]
    // Some leave out the byte that pads a last chunk of an odd length, which another one now follows.
    chunks.push({ type, data: whole.subarray(8), whole: joined(whole, new Uint8Array(whole.length % 2)) })
    at = next + ((next - at) % 2)
  }
  const [first] = chunks
  if (!first) throw new Error('a damaged WebP')
  const header = first.type === 'VP8X' ? first.data.slice() : extendedHeader(first.type, first.data)
  // Says that XMP follows, which has its place at the end.
  header[0]! |= 0x04
  const body = joined(
    encoder.encode('WEBP'),
    riff('VP8X', header),
    ...chunks.filter(({ type }) => type !== 'VP8X' && type !== 'XMP ').map(({ whole }) => whole),
    riff('XMP ', packetWith(label, chunks.find(({ type }) => type === 'XMP ')?.data)),
  )
  return joined(riff('RIFF', body), bytes.subarray(end))
}
