/** What the pixels of a picture say: how large it is, which pictures look like it, and its colours. */
import { loadSharp } from '../loadSharp.ts'
import { oklab, type Oklab } from '../materials/colour.ts'

/** The small picture that is kept, and that everything here is worked out from, so that a file is decoded once. */
const SMALL = { width: 512, height: 4096 }

/** How far apart, in Oklab, colours may be and still be told as one. */
const ONE_COLOUR = 0.06
const COLOURS = 5
/** Of a picture's colours, one with a smaller share than this is a speck. */
const SPECK = 0.005

/** The low frequencies of 32 samples: a row for each, by which one takes 32 samples to 8 numbers. */
const WAVES = Array.from({ length: 8 }, (_, wave) => Array.from({ length: 32 }, (_, at) => Math.cos(((2 * at + 1) * wave * Math.PI) / 64)))

/**
 * What a picture looks like in 64 bits, as 16 hex digits: for each of its 8 × 8 lowest frequencies, whether it is stronger
 * than the middle one. Scaling, another format or a new contrast change few of them. `grey` is the picture at 32 × 32;
 * undefined for one that is all but a single tone, whose bits would be chance.
 */
function lookOf(grey: Uint8Array): string | undefined {
  const mean = grey.reduce((sum, value) => sum + value, 0) / grey.length
  if (grey.reduce((sum, value) => sum + (value - mean) ** 2, 0) / grey.length < 4) return undefined
  const strengths = WAVES.flatMap((down) =>
    WAVES.map((across) =>
      down.reduce((sum, weight, y) => sum + weight * across.reduce((row, by, x) => row + by * (grey[y * 32 + x] ?? 0), 0), 0),
    ),
  )
  const sorted = strengths.toSorted((a, b) => a - b)
  const middle = (sorted[31]! + sorted[32]!) / 2
  const bits = strengths.map((strength) => (strength > middle ? '1' : '0')).join('')
  return BigInt(`0b${bits}`).toString(16).padStart(16, '0')
}

interface Cluster extends Oklab {
  count: number
}

const apart = (one: Oklab, other: Oklab) => (one.l - other.l) ** 2 + (one.a - other.a) ** 2 + (one.b - other.b) ** 2

/**
 * Up to five colours of a picture of RGBA pixels, the largest share first. Near colours are gathered first; then, again
 * and again, the two whose joining changes the picture least become one, a strong colour counting for more than a dull one,
 * so that a red umbrella in a grey street is among them.
 */
function coloursOf(pixels: Uint8Array): (Oklab & { share: number })[] {
  const cells = new Map<string, Cluster>()
  let all = 0
  for (let at = 0; at < pixels.length; at += 4) {
    if (pixels[at + 3]! < 128) continue
    all++
    const { l, a, b } = oklab(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!)
    const key = [l, a, b].map((value) => Math.round(value / ONE_COLOUR)).join()
    const cell = cells.get(key) ?? { l: 0, a: 0, b: 0, count: 0 }
    cells.set(key, { l: cell.l + l, a: cell.a + a, b: cell.b + b, count: cell.count + 1 })
  }
  const clusters = [...cells.values()].map(({ l, a, b, count }) => ({ l: l / count, a: a / count, b: b / count, count }))
  const weight = ({ a, b, count }: Cluster) => count * (1 + 15 * Math.hypot(a, b))
  for (;;) {
    let least: { cost: number; one: number; other: number } | undefined
    for (const [one, first] of clusters.entries())
      for (let other = one + 1; other < clusters.length; other++) {
        const second = clusters[other]!
        const distance = apart(first, second)
        if (clusters.length <= COLOURS && distance > ONE_COLOUR ** 2) continue
        const cost = (distance * weight(first) * weight(second)) / (weight(first) + weight(second))
        if (!least || cost < least.cost) least = { cost, one, other }
      }
    if (!least) break
    const [second] = clusters.splice(least.other, 1)
    const first = clusters[least.one]!
    const count = first.count + second!.count
    const mixed = (part: 'l' | 'a' | 'b') => (first[part] * first.count + second![part] * second!.count) / count
    clusters[least.one] = { l: mixed('l'), a: mixed('a'), b: mixed('b'), count }
  }
  return clusters
    .map(({ count, ...colour }) => ({ ...colour, share: count / all }))
    .filter(({ share }) => share >= SPECK)
    .toSorted((one, other) => other.share - one.share)
}

/** Reads the picture at `path`, as it shows, and writes a small WebP of it to `small`, if that is named. */
export async function readPicture(path: string, small?: string) {
  const sharp = await loadSharp()
  // What a browser shows of a picture cut off in transfer is worth having, too.
  const picture = sharp(path, { failOn: 'none' })
  const { autoOrient, xmpAsString: xmp, iptc } = await picture.metadata()
  const { data, info } = await picture
    .autoOrient()
    .resize({ ...SMALL, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const shown = () => sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
  if (small !== undefined) await shown().webp({ quality: 80 }).toFile(small)
  const grey = await shown().flatten({ background: '#fff' }).resize(32, 32, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer()
  // The nearest pixel rather than a mix of several, which would find colours that are nowhere in the picture.
  const few = await shown().resize(96, 96, { fit: 'inside', withoutEnlargement: true, kernel: 'nearest' }).raw().toBuffer()
  const { width, height } = autoOrient
  return { width, height, look: lookOf(grey), colours: coloursOf(few), xmp, iptc }
}
