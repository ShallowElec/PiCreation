/** Which of the formats 素材库 takes (`MATERIAL_FORMATS`) a file is, by its first bytes, as a name may say anything. */
import { open } from 'node:fs/promises'

/** How much of a file's start tells its format: an SVG may begin with comments and a list of entities. */
const HEAD_BYTES = 4096

const HEIC = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1']

/** A file of ISO boxes, by the brands its `ftyp` box names: the format it is written for first, then those it also is. */
function byBrand(text: string, length: number): string {
  const brands = [text.slice(8, 12), ...(text.slice(16, Math.max(16, length)).match(/.{4}/gs) ?? [])]
  // An AVIF may put the brand of all HEIF pictures first.
  if (brands.some((brand) => brand === 'avif' || brand === 'avis')) return 'avif'
  const [first = ''] = brands
  if (HEIC.includes(first)) return 'heic'
  if (first === 'qt  ') return 'mov'
  return first.startsWith('M4A') || first.startsWith('M4B') ? 'm4a' : 'mp4'
}

/** The format of the file at `path`; null when 素材库 takes none such. */
export async function formatAt(path: string): Promise<string | null> {
  const handle = await open(path)
  try {
    const head = new Uint8Array(HEAD_BYTES)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    return formatOf(head.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

/** The format of the file that begins with `head`. */
function formatOf(head: Uint8Array): string | null {
  // A character a byte, so that marks inside and outside ASCII are compared the same way.
  const text = Buffer.from(head).toString('latin1')
  const is = (mark: string, at = 0) => text.startsWith(mark, at)
  if (is('\x89PNG')) return 'png'
  if (is('\xff\xd8\xff')) return 'jpg'
  if (is('GIF8')) return 'gif'
  if (is('BM')) return 'bmp'
  if (is('II*\0') || is('MM\0*')) return 'tif'
  if (is('8BPS')) return 'psd'
  if (is('\xff\x0a') || is('\0\0\0\x0cJXL ')) return 'jxl'
  if (is('RIFF')) return ({ WEBP: 'webp', WAVE: 'wav', 'AVI ': 'avi' } as Record<string, string>)[text.slice(8, 12)] ?? null
  if (is('ftyp', 4)) return byBrand(text, Buffer.from(head).readUInt32BE(0))
  if (is('\x1a\x45\xdf\xa3')) return text.includes('webm') ? 'webm' : 'mkv'
  if (is('OggS')) return 'ogg'
  if (is('fLaC')) return 'flac'
  if (is('FORM') && (is('AIFF', 8) || is('AIFC', 8))) return 'aiff'
  if (is('ID3')) return 'mp3'
  // A frame of MPEG sound names its layer: the third is MP3's, and AAC has none.
  const [first = 0, second = 0] = head
  if (first === 0xff && (second & 0xf6) === 0xf0) return 'aac'
  if (first === 0xff && (second & 0xe6) === 0xe2) return 'mp3'
  return /^(\xef\xbb\xbf)?\s*<(\?xml|!--|!doctype\s+svg|svg)/i.test(text) && /<svg[\s>]/i.test(text) ? 'svg' : null
}
