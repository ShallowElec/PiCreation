/**
 * The AI label of a JPEG, in the segment that holds its XMP. The layout is that of ITU-T T.81, annex B, and of Adobe's
 * XMP specification, part 3 (2020, §1.1.3).
 */
import { encoder, joined, latin1, packetWith, viewOf } from './aiLabelXmp'

/** What starts the payload of a JPEG APP1 segment that holds XMP. */
const JPEG_XMP = 'http://ns.adobe.com/xap/1.0/\0'

export function jpeg(bytes: Uint8Array, label: string): Uint8Array {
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
