/**
 * The label in a file's metadata that says a model made it, which China's GB 45438—2025 asks for: its value (annex E),
 * and how a picture carries it, for the kernel and for the page, which draws some pictures anew. It is written as XMP
 * (TC260-PG-20259A), without encoding the picture again: `aiLabelPng.ts`, `aiLabelJpeg.ts` and `aiLabelWebp.ts` know
 * where each keeps it. What a video or a sound carries is in `label/`.
 */
import { jpeg } from './aiLabelJpeg'
import { inflated, png, pngTexts } from './aiLabelPng'
import { webp } from './aiLabelWebp'
import { encoder, joined } from './aiLabelXmp'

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

/** The most of a file read as one label. */
const LONGEST = 64 * 1024
/** How soon after the word `AIGC` a value begins, past the attributes of an XML element, and how many such places are read. */
const NEAR = 512
const TRIES = 64

const unescaped = (xml: string) =>
  xml
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

/** What may stand between the word `AIGC` and its value: a sign or two, after the attributes of an XML element. */
const BETWEEN = /^(?:\s[^<>{]*(?=>))?[>\0"'=:\s]*/

/** The places right after `word` in `bytes`. */
function* after(bytes: Uint8Array, word: string): Generator<number> {
  const letters = encoder.encode(word)
  for (let at = bytes.indexOf(letters[0]!); at >= 0; at = bytes.indexOf(letters[0]!, at + 1))
    if (letters.every((letter, i) => bytes[at + i] === letter)) yield at + letters.length
}

/** The label in `bytes`, as JSON after the word `AIGC`. */
function labelIn(bytes: Uint8Array): string | undefined {
  let tries = 0
  for (const at of after(bytes, 'AIGC')) {
    if (!bytes.subarray(at, at + NEAR).includes(0x7b)) continue
    const label = labelAt(unescaped(utf8.decode(bytes.subarray(at, at + LONGEST))).replace(BETWEEN, ''))
    if (label !== undefined) return label
    // A file of nothing but this word would keep the app busy for seconds.
    if (++tries === TRIES) return undefined
  }
  return undefined
}

/**
 * The comment in a picture's EXIF, as UTF-8, when it is in UTF-16. How it begins tells the byte order: with a mark, or
 * with a sign such as `{`, which has its zero before or after it.
 */
function exifComment(bytes: Uint8Array): Uint8Array {
  const { value: at } = after(bytes, 'UNICODE\0').next()
  if (at === undefined) return new Uint8Array()
  const text = bytes.subarray(at, at + LONGEST)
  return encoder.encode(new TextDecoder(text[0] === 0 || text[0] === 0xfe ? 'utf-16be' : 'utf-16le').decode(text))
}

/**
 * The label the picture file `bytes` carries, of any format, wherever its platform put it: platforms write it into XMP,
 * as a property or an attribute, into a PNG's text and into EXIF. A PNG may have the text compressed, EXIF in UTF-16.
 */
export async function pictureLabel(bytes: Uint8Array): Promise<string | undefined> {
  const label = labelIn(bytes) ?? labelIn(exifComment(bytes))
  if (label !== undefined || bytes[0] !== 0x89) return label
  for (const { keyword, text, packed } of pngTexts(bytes)) {
    // Text that does not unpack says nothing, and the picture is still fine.
    const plain = packed ? await inflated(text).catch(() => undefined) : undefined
    const inside = plain && labelIn(joined(encoder.encode(keyword), plain))
    if (inside !== undefined) return inside
  }
  return undefined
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
