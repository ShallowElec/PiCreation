/** What the pixels of a picture say: how large it is, which pictures look like it, and its colours. */
import { readFile } from 'node:fs/promises'
import { loadSharp } from '../loadSharp.ts'
import { oklab, type Oklab } from '../materials/colour.ts'
import { withProfile, type Original } from './container.ts'

/** How high the small picture is at most, that of a long screenshot for one: a WebP ends at 16383. */
const HEIGHT = 4096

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
  /** What joining it with another changes the picture by, for how far apart they are: a strong colour counts for more. */
  weight: number
}

const apart = (one: Oklab, other: Oklab) => (one.l - other.l) ** 2 + (one.a - other.a) ** 2 + (one.b - other.b) ** 2

/** The colour that `count` pixels have between them, whose sum is `l`, `a`, `b`. */
const cluster = (l: number, a: number, b: number, count: number): Cluster => ({
  l: l / count,
  a: a / count,
  b: b / count,
  count,
  weight: count + 15 * Math.hypot(a, b),
})

/**
 * Up to five colours of a picture of RGBA pixels, the largest share first. Near colours are gathered first; then, again
 * and again, the two whose joining changes the picture least become one, so that a red umbrella in a grey street is among
 * them.
 */
function coloursOf(pixels: Uint8Array): (Oklab & { share: number })[] {
  const cells = new Map<string, Oklab & { count: number }>()
  let all = 0
  for (let at = 0; at < pixels.length; at += 4) {
    if (pixels[at + 3]! < 128) continue
    all++
    const { l, a, b } = oklab(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!)
    const key = [l, a, b].map((value) => Math.round(value / ONE_COLOUR)).join()
    const cell = cells.get(key) ?? { l: 0, a: 0, b: 0, count: 0 }
    cells.set(key, { l: cell.l + l, a: cell.a + a, b: cell.b + b, count: cell.count + 1 })
  }
  const clusters = [...cells.values()].map(({ l, a, b, count }) => cluster(l, a, b, count))
  for (;;) {
    let least: { cost: number; one: number; other: number } | undefined
    for (const [one, first] of clusters.entries())
      for (let other = one + 1; other < clusters.length; other++) {
        const second = clusters[other]!
        const distance = apart(first, second)
        if (clusters.length <= COLOURS && distance > ONE_COLOUR ** 2) continue
        const cost = (distance * first.weight * second.weight) / (first.weight + second.weight)
        if (!least || cost < least.cost) least = { cost, one, other }
      }
    if (!least) break
    const [second] = clusters.splice(least.other, 1)
    const first = clusters[least.one]!
    const sum = (part: 'l' | 'a' | 'b') => first[part] * first.count + second![part] * second!.count
    clusters[least.one] = cluster(sum('l'), sum('a'), sum('b'), first.count + second!.count)
  }
  return clusters
    .map(({ l, a, b, count }) => ({ l, a, b, share: count / all }))
    .filter(({ share }) => share >= SPECK)
    .toSorted((one, other) => other.share - one.share)
}

/**
 * Reads the picture at `path` as it shows, with the size and the colour profile of the `original` FFmpeg decoded it from,
 * if there is one. Everything is worked out from a small one of it, `width` pixels wide at most, so that it is decoded
 * once; that is written to `small` as a WebP, if that is named.
 */
export async function readPicture(path: string, width: number, small?: string, original?: Original) {
  const sharp = await loadSharp()
  // What a browser shows of a picture cut off in transfer is worth having, too.
  const options = { failOn: 'none' } as const
  const { autoOrient, icc, xmpAsString: xmp, iptc, ...lying } = await sharp(path, options).metadata()
  // FFmpeg has turned what it decoded, and what tag it leaves in depends on its version.
  const size = original ? (original.size ?? lying) : autoOrient
  const scale = Math.min(1, width / size.width, HEIGHT / size.height)
  // sharp takes a profile only from a file.
  const image = sharp(original?.icc && !icc ? withProfile(await readFile(path), original.icc) : path, options)
  const { data, info } = await (original ? image : image.autoOrient())
    .resize(Math.max(1, Math.round(size.width * scale)), Math.max(1, Math.round(size.height * scale)), { fit: 'fill' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const shown = () => sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
  // At the usual effort it takes over twice the time, to come out as large.
  if (small !== undefined) await shown().webp({ quality: 80, effort: 2 }).toFile(small)
  const grey = await shown().flatten({ background: '#fff' }).resize(32, 32, { fit: 'fill' }).toColourspace('b-w').raw().toBuffer()
  // The nearest pixel rather than a mix of several, which would find colours that are nowhere in the picture.
  const few = await shown().resize(96, 96, { fit: 'inside', withoutEnlargement: true, kernel: 'nearest' }).raw().toBuffer()
  return { width: size.width, height: size.height, look: lookOf(grey), colours: coloursOf(few), xmp, iptc }
}
