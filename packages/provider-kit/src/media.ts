/**
 * What a file is, told by its first bytes, and a picture's size from its header: providers often send neither, and
 * the app needs both to show a result.
 */

import { open } from 'node:fs/promises'

const ascii = (bytes: Uint8Array, at: number, text: string) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0))

/** The media type of a picture, video or sound the providers send, or undefined for anything else. */
export function sniff(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 'PNG')) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp'
  if (ascii(bytes, 0, 'GIF8')) return 'image/gif'
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WAVE')) return 'audio/wav'
  // An MP3 starts with its tags, or with a frame header: eleven set bits, then layer III (AAC's ADTS has layer 0).
  if (ascii(bytes, 0, 'ID3') || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2)) return 'audio/mpeg'
  if (ascii(bytes, 0, 'OggS')) return 'audio/ogg'
  if (ascii(bytes, 0, 'fLaC')) return 'audio/flac'
  if (ascii(bytes, 4, 'ftypM4A')) return 'audio/mp4'
  if (ascii(bytes, 4, 'ftypqt')) return 'video/quicktime'
  if (ascii(bytes, 4, 'ftyp')) return 'video/mp4'
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm'
  return undefined
}

/** A video edit can also take a picture, such as a mask. Use the same headers as the upload, not file names. */
export async function countInputPictures(media: readonly string[]): Promise<number> {
  if (!media.length) return 0
  const header = Buffer.alloc(12)
  let count = 0
  for (const path of media) {
    const file = await open(path, 'r')
    try {
      const { bytesRead } = await file.read(header, 0, header.length, 0)
      if (sniff(header.subarray(0, bytesRead))?.startsWith('image/')) count++
    } finally {
      await file.close()
    }
  }
  return count
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/mp4': 'm4a',
}

export const extension = (mime: string): string => EXTENSIONS[mime] ?? 'bin'

/** A PNG's, JPEG's or WebP's size in pixels, read from its header. */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = sniff(bytes)
  if (type === 'image/png' && bytes.length >= 24) return { width: view.getUint32(16), height: view.getUint32(20) }
  if (type === 'image/webp' && bytes.length >= 30) {
    if (ascii(bytes, 12, 'VP8 ')) return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    if (ascii(bytes, 12, 'VP8L')) {
      const bits = view.getUint32(21, true)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (ascii(bytes, 12, 'VP8X')) {
      const u24 = (at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16)
      return { width: u24(24) + 1, height: u24(27) + 1 }
    }
  }
  if (type === 'image/jpeg') {
    // Walk the segments to the frame header; SOF markers are C0–CF except C4 (Huffman), C8 and CC (arithmetic coding).
    for (let at = 2; at + 9 < bytes.length;) {
      if (bytes[at] !== 0xff) return undefined
      const marker = bytes[at + 1] ?? 0
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
      at += 2 + view.getUint16(at + 2)
    }
  }
  return undefined
}
