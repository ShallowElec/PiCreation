/**
 * A picture on disk and its AI label, which `shared/aiLabel.ts` reads and writes. What here tells apart is where the label
 * goes, its XMP, and all else, which stays as it is; the layouts are those named in `shared/aiLabelPng.ts` and beside it.
 */
import type { FileHandle } from 'node:fs/promises'
import { labelledPicture, pictureLabel } from '../shared/aiLabel'
import { read, saysGenerated, type Carrier, type Span } from './bytes'

const starts = (b: Buffer, at: number, text: string) => b.toString('latin1', at, at + text.length) === text

/** What a label changes in a PNG: the text chunk of its XMP. */
function pngXmp(b: Buffer): Span[] {
  const found: Span[] = []
  for (let at = 8, end: number; at + 12 <= b.length; at = end) {
    end = at + 12 + b.readUInt32BE(at)
    if (starts(b, at + 8, 'XML:com.adobe.xmp\0')) found.push([at, end])
  }
  return found
}

/** In a JPEG: the segment of its XMP, before the pixels. */
function jpegXmp(b: Buffer): Span[] {
  const found: Span[] = []
  for (let at = 2; b.readUInt16BE(at) !== 0xffda;) {
    const end = at + 2 + b.readUInt16BE(at + 2)
    if (starts(b, at, '\xff\xe1') && starts(b, at + 4, 'http://ns.adobe.com/xap/1.0/\0')) found.push([at, end])
    at = end
  }
  return found
}

/** In a WebP: the chunk of its XMP, that of its header, which says that one follows, its length and what pads a chunk. */
function webpXmp(b: Buffer): Span[] {
  const found: Span[] = [[4, 8]]
  const end = 8 + b.readUInt32LE(4)
  for (let at = 12; at < end;) {
    const next = at + 8 + b.readUInt32LE(at + 4)
    if (next > end) throw new Error('a WebP that does not end where its parts do')
    if (starts(b, at, 'XMP ') || starts(b, at, 'VP8X')) found.push([at, next])
    at = next + ((next - at) % 2)
    if (at > next && at <= end) found.push([next, at])
  }
  return found
}

export async function picture(file: FileHandle, size: number): Promise<Carrier> {
  const bytes = await read(file, 0, size)
  const label = await pictureLabel(bytes)
  return {
    ...(label === undefined ? {} : { label }),
    generated: saysGenerated(bytes),
    // A picture names no place in its file, so all of it is looked at: every byte beside the label's.
    media() {
      const changed = (bytes[0] === 0x89 ? pngXmp : bytes[0] === 0xff ? jpegXmp : webpXmp)(bytes)
      if (changed.some(([, end]) => end > size)) throw new Error('a picture that is cut off')
      return [...changed, [size, size] as Span].map(([from], i): Span => [changed[i - 1]?.[1] ?? 0, from])
    },
    write: async (value) => [await labelledPicture(bytes, value)],
  }
}
