/**
 * What of a picture that a model made anew from words goes back into the picture it was given. Such a model draws the
 * whole picture again: what was asked for, at times well past the place it was shown, and everything else a little
 * paler, greyer or a hair's breadth aside. So what differs once that drift is out is what was asked for, and only that
 * goes back, in the model's own colours; the rest stays exactly as it was.
 *
 * The steps and their figures are those the pictures of a comparison were judged with (FLUX.2 klein 4B, 2026-12-22).
 * Lengths are pixels of a picture of a megapixel, about the most such a model draws. A larger one is compared at that
 * size, which loses nothing the model drew, and only mixed at its own.
 */
import { setImmediate as turn } from 'node:timers/promises'
import { inBands, isOutline, type Bitmap } from './edits'
import type { Size } from './shared/steps'

const MEGAPIXEL = 2 ** 20

/** In levels of 255: a place this close to the fitted drift is ground, which only drifted. One further off was drawn anew and must not bend the fit. */
const FOLLOWS = 8
/**
 * In levels: colours of the ground that vary by no more say nothing of how a colour drifts. On a plain sky, whose colour
 * its place alone tells, the fit would otherwise be free to take any colour for the sky's, and a thing put there for ground.
 */
const STEADY = 4
/** In levels: what differs by more, once the drift is out, has changed. The ground of the pictures judged differs by 1.4 to 2.8. */
const DIFFERS = 7
/** The blur before two pictures are compared, as such a model draws grain and leaves anew by a pixel or two. */
const DETAIL = 3
/** A changed place no disc of this radius fits into is noise. */
const SPECK = 2
/** Changed places up to twice this apart are one, as steam torn into wisps or the slats of a bench are. */
const GAP = 12
/** What is taken is this much wider than what differs, as the blur hides the last pixels of an edge. */
const RIM = 4
/** Where the difference in tone is read that what is taken is corrected by: this far outside it. */
const BAND = [4, 28] as const
/** The blurs of that difference, before and after it is carried inside: only light and colour come along, never a texture. */
const TONE = 12
const EVEN = 8
/** What is taken fades out over this much, outwards, where both pictures show the same ground. */
const SOFT = 24
/** What is held within the hole fades out over this much, inwards. */
const WITHIN = 6
/**
 * With a hole, a change of more than this many times the hole and more than this share of the picture is no thing that
 * reaches out of it but a picture spoilt all over, as one in a hundred is: only the hole is taken of it. Things reach up
 * to 3.8 times their hole and 0.37 of the picture; a small hole may well get one of many times its size.
 */
const SPILT = { times: 6, share: 0.45 }
/** In levels: with no hole, a picture half of which moved by more was changed as a whole. One thing changed gives 9 to 22, night or snow 51 to 170. */
const MOVED = 33
/** So was one of which more than this share changed. One thing takes up to 0.29, a change of the whole 0.41 to 1. */
const MOST = 0.6
/** With no hole, a changed place smaller than this share of the picture is a leaf or a glint drawn anew, unless it is the largest. */
const LEAST = 0.001

/** A mask, 1 where it holds, or a number for each pixel. */
type Mask = Uint8Array
type Plane = Float32Array

/** Both pictures at the size they are compared at, their colours one plane each. */
interface Compared extends Size {
  /** How many pixels a length of one is. */
  unit: number
  /** As it shows on white (`smaller`). */
  kept: Plane[]
  made: Plane[]
  /** How much of the kept picture shows; undefined when all of it does. */
  alpha: Plane | undefined
  /** Where the kept picture shows anything: the colour of a pixel nobody sees says nothing. Undefined when all of it shows. */
  seen: Mask | undefined
}

export interface PutBack {
  bitmap: Bitmap
  /** Set when the picture was spoilt far beyond the hole, so only the hole was taken: worth a word, and another seed. */
  astray?: true
}

/**
 * What of `made` goes back into `kept`, both of one size: the `hole` (white over black, where the picture was shown
 * painted over) and what changed beside it, or without one what changed at all, unless that is the picture as a whole,
 * which then stays as it was made. `within` holds it to the hole, as does a picture spoilt far beyond it. How much of
 * `kept` shows stays its own, but inside the hole goes by what is round it, and is less than its own only with `erased`,
 * where something was taken out.
 */
export async function putBack(kept: Bitmap, made: Bitmap, hole: Bitmap | null, { within = false, erased = false } = {}): Promise<PutBack> {
  const c = await compared(kept, made)
  // Whatever holds any of the hole is of it, or one thinner than a pixel of these would be none.
  const white = hole && (await smaller(hole, c, [0]))[0]!
  const inside = white && where(white.length, (i) => white[i]! > 0)
  const alpha = await shown(c, inside)

  const { ground, moved } = await differences(c, inside)
  let area = await taken(c, ground, inside)
  const taking = sizeOf(area)
  if (!inside && (moved > MOVED || taking > MOST * area.length || !taking)) return { bitmap: await mixed(kept, made, c, null, null, alpha) }

  const astray = !!inside && taking > SPILT.times * sizeOf(inside) && taking > SPILT.share * area.length
  if (astray) area = inside
  const edge = distance(area, c).map((d) => smooth(1 - d / (SOFT * c.unit)))
  if (inside && (within || astray)) {
    const deep = distance(opposite(inside), c)
    for (let i = 0; i < edge.length; i++) edge[i] = Math.min(edge[i]!, smooth(deep[i]! / (WITHIN * c.unit)))
  }
  await turn()
  return { bitmap: await mixed(kept, made, c, edge, await correction(c, area), alpha, !erased), ...(astray ? { astray } : {}) }
}

/**
 * A picture made wider: `page` holds the old one where `margin` is black, and `made` is that page as the model filled
 * it. The old picture stays as it was but for a soft edge along the margin, whose light and colour go on from its own.
 */
export async function widened(page: Bitmap, made: Bitmap, margin: Bitmap): Promise<Bitmap> {
  const c = await compared(page, made)
  // Whatever holds any of the margin is margin, as what the page has there is only the colour that marks it.
  const [white] = await smaller(margin, c, [0])
  const fresh = where(white!.length, (i) => white![i]! > 0)
  const edge = distance(fresh, c).map((d) => smooth(1 - d / (SOFT * c.unit)))
  await turn()
  return mixed(page, made, c, edge, await correction(c, fresh), await shown(c, fresh))
}

/** 0 to 1 with no corner at either end. */
const smooth = (t: number) => {
  const v = Math.max(0, Math.min(1, t))
  return v * v * (3 - 2 * v)
}

/** The mask of `length` pixels that is 1 where `holds`. */
function where(length: number, holds: (i: number) => boolean): Mask {
  const mask = new Uint8Array(length)
  for (let i = 0; i < length; i++) if (holds(i)) mask[i] = 1
  return mask
}
const opposite = (mask: Mask): Mask => where(mask.length, (i) => !mask[i])
const sizeOf = (mask: Mask) => mask.reduce((sum, v) => sum + v, 0)

async function compared(kept: Bitmap, made: Bitmap): Promise<Compared> {
  if (made.width !== kept.width || made.height !== kept.height)
    throw new Error(`引擎画出的图是 ${made.width}×${made.height}，要的是 ${kept.width}×${kept.height}`)
  const scale = Math.min(1, Math.sqrt(MEGAPIXEL / (kept.width * kept.height)))
  const size = { width: Math.round(kept.width * scale), height: Math.round(kept.height * scale) }
  const [r, g, b, a] = await smaller(kept, size, [0, 1, 2, 3])
  const drawn = await smaller(made, size, [0, 1, 2])
  const seen = a!.some((v) => v === 0) ? where(a!.length, (i) => a![i]! > 0) : undefined
  const alpha = a!.some((v) => v < 255) ? a : undefined
  return { ...size, unit: Math.sqrt((size.width * size.height) / MEGAPIXEL), kept: [r!, g!, b!], made: drawn, alpha, seen }
}

/**
 * The `channels` of `b` at `size`, no larger than its own, each pixel the mean of those it stands for. Colours are as
 * they show on white, where a model that knows no transparency gets the picture (`BackendCatalog.plainInputs`): by the
 * colours in the file every half-clear pixel would seem changed.
 */
export async function smaller(b: Bitmap, size: Size, channels: number[]): Promise<Plane[]> {
  const planes = channels.map(() => new Float32Array(size.width * size.height))
  const shows = (from: number, channel: number) => {
    const v = b.data[from + channel]!
    const alpha = b.data[from + 3]!
    return channel === 3 || alpha === 255 ? v : 255 - ((255 - v) * alpha) / 255
  }
  if (b.width === size.width && b.height === size.height) {
    for (const [n, c] of channels.entries()) for (let i = 0; i < planes[n]!.length; i++) planes[n]![i] = shows(i * 4, c)
    return planes
  }
  const counts = new Float32Array(size.width * size.height)
  const across = Int32Array.from({ length: b.width }, (_, x) => Math.floor((x * size.width) / b.width))
  await inBands(b.height, b.width, (first, end) => {
    for (let y = first; y < end; y++) {
      const row = Math.floor((y * size.height) / b.height) * size.width
      for (let x = 0; x < b.width; x++) {
        const at = row + across[x]!
        const from = (y * b.width + x) * 4
        counts[at]!++
        for (let n = 0; n < channels.length; n++) planes[n]![at]! += shows(from, channels[n]!)
      }
    }
  })
  for (const p of planes) for (let i = 0; i < p.length; i++) p[i]! /= counts[i]!
  return planes
}

/** `plane` blurred by a Gaussian of `sigma`, mirrored at its edges. */
function blur(plane: Plane, { width, height }: Size, sigma: number): Plane {
  const reach = Math.ceil(4 * Math.max(sigma, 0.3))
  const kernel = Float32Array.from({ length: reach + 1 }, (_, i) => Math.exp((-i * i) / (2 * Math.max(sigma, 0.3) ** 2)))
  const sum = kernel.reduce((s, k, i) => s + (i ? 2 * k : k), 0)
  for (let i = 0; i <= reach; i++) kernel[i]! /= sum
  const mirrored = (i: number, n: number) => {
    if (n === 1) return 0
    const at = Math.abs(i) % (2 * n - 2)
    return at < n ? at : 2 * n - 2 - at
  }
  const rows = new Float32Array(plane.length)
  const line = new Float32Array(width + 2 * reach)
  for (let y = 0; y < height; y++) {
    const row = y * width
    line.set(plane.subarray(row, row + width), reach)
    for (let i = 1; i <= reach; i++) {
      line[reach - i] = plane[row + mirrored(-i, width)]!
      line[reach + width - 1 + i] = plane[row + mirrored(width - 1 + i, width)]!
    }
    for (let x = 0; x < width; x++) {
      const at = x + reach
      let v = line[at]! * kernel[0]!
      for (let i = 1; i <= reach; i++) v += (line[at - i]! + line[at + i]!) * kernel[i]!
      rows[row + x] = v
    }
  }
  const out = new Float32Array(plane.length)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let i = -reach; i <= reach; i++) {
      const from = mirrored(y + i, height) * width
      const k = kernel[Math.abs(i)]!
      for (let x = 0; x < width; x++) out[row + x]! += rows[from + x]! * k
    }
  }
  return out
}

/** `planes` blurred, each pixel counting by its `weight` when there is one. */
async function blurred(planes: Plane[], size: Size, sigma: number, weight?: Mask | Plane): Promise<Plane[]> {
  const share = weight && blur(Float32Array.from(weight), size, sigma)
  const out: Plane[] = []
  for (const plane of planes) {
    const sum = blur(weight ? plane.map((v, i) => v * weight[i]!) : plane, size, sigma)
    if (share) for (let i = 0; i < sum.length; i++) sum[i]! /= Math.max(share[i]!, 1e-6)
    out.push(sum)
    await turn()
  }
  return out
}

/** How far each pixel is from the nearest of `mask`: 0 inside it, infinitely far when it is empty. */
function distance(mask: Mask, { width, height }: Size): Plane {
  // The lower envelope of parabolas (Felzenszwalb and Huttenlocher), along columns and then rows.
  const d = new Float32Array(mask.length)
  for (let i = 0; i < d.length; i++) if (!mask[i]) d[i] = Infinity
  const longest = Math.max(width, height)
  const f = new Float32Array(longest)
  const from = new Int32Array(longest)
  const until = new Float64Array(longest + 1)
  const along = (start: number, step: number, n: number) => {
    let last = -1
    for (let q = 0; q < n; q++) {
      f[q] = d[start + q * step]!
      if (f[q] === Infinity) continue
      let at = -Infinity
      while (last >= 0) {
        const p = from[last]!
        at = (f[q]! + q * q - f[p]! - p * p) / (2 * (q - p))
        if (at > until[last]!) break
        last--
        at = -Infinity
      }
      from[++last] = q
      until[last] = at
    }
    if (last < 0) return
    until[last + 1] = Infinity
    for (let q = 0, k = 0; q < n; q++) {
      while (until[k + 1]! < q) k++
      const p = from[k]!
      d[start + q * step] = (q - p) ** 2 + f[p]!
    }
  }
  for (let x = 0; x < width; x++) along(x, width, height)
  for (let y = 0; y < height; y++) along(y * width, 1, width)
  return d.map(Math.sqrt)
}

/** `mask` with all that is within `by` pixels of it. */
export function wider(mask: Uint8Array, by: number, size: Size): Uint8Array {
  const away = distance(mask, size)
  return where(away.length, (i) => away[i]! <= by)
}
function narrower(mask: Mask, by: number, size: Size): Mask {
  const deep = distance(opposite(mask), size)
  return where(deep.length, (i) => deep[i]! > by)
}

/** The colours of a pixel and its place as the drift is fitted to them: a linear change of colour and a gently curved surface. */
const TERMS = 9
function termsAt(into: Float64Array, x: number, y: number, r: number, g: number, b: number): void {
  into[0] = 1
  into[1] = x
  into[2] = y
  into[3] = x * x
  into[4] = x * y
  into[5] = y * y
  into[6] = r / 255
  into[7] = g / 255
  into[8] = b / 255
}

/**
 * By how much each pixel differs beyond the drift of the ground, the most of its three colours, and by how much half
 * of the picture moved, drift and all.
 */
async function differences(c: Compared, hole: Mask | null): Promise<{ ground: Plane; moved: number }> {
  const { width, height, unit, seen } = c
  const before = await blurred(c.kept, c, DETAIL * unit, seen)
  const after = await blurred(c.made, c, DETAIL * unit, seen)
  // Every fourth pixel each way tells the drift as well as all of them.
  const step = Math.max(1, Math.round(4 * unit))
  const away = hole && distance(hole, c)
  const moves: number[] = []
  const at: number[] = []
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = y * width + x
      if (seen && !seen[i]) continue
      moves.push(Math.max(...[0, 1, 2].map((n) => Math.abs(after[n]![i]! - before[n]![i]!))))
      if (!away || away[i]! > 4 * unit) at.push(i)
    }
  }
  await turn()
  const fit = await drift(at, before, after, width)
  const ground = new Float32Array(width * height)
  const terms = new Float64Array(TERMS)
  for (let i = 0; i < ground.length; i++) {
    if (seen && !seen[i]) continue
    termsAt(terms, (i % width) / width, Math.floor(i / width) / width, after[0]![i]!, after[1]![i]!, after[2]![i]!)
    let most = 0
    for (let n = 0; n < 3; n++) {
      let off = after[n]![i]! - before[n]![i]!
      for (let t = 0; t < TERMS; t++) off += terms[t]! * fit[n]![t]!
      most = Math.max(most, Math.abs(off))
    }
    ground[i] = most
  }
  await turn()
  return { ground, moved: median(moves) }
}

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0

/**
 * What brings the colours `after` back to those `before`, for each colour the factors of the terms: fitted to the pixels
 * `at`, ten times over to what followed the time before, so what was drawn anew does not count. None when next to
 * nothing follows.
 */
async function drift(at: number[], before: Plane[], after: Plane[], width: number): Promise<Float64Array[]> {
  const known = new Float64Array(at.length * TERMS)
  const off = [0, 1, 2].map((n) => Float64Array.from(at, (i) => before[n]![i]! - after[n]![i]!))
  for (const [s, i] of at.entries()) {
    const terms = known.subarray(s * TERMS, (s + 1) * TERMS)
    termsAt(terms, (i % width) / width, Math.floor(i / width) / width, after[0]![i]!, after[1]![i]!, after[2]![i]!)
  }
  let fit: Float64Array[] = off.map((o) => Float64Array.of(median([...o]), ...Array.from({ length: TERMS - 1 }, () => 0)))
  for (let round = 0; round < 10; round++) {
    const limit = round ? FOLLOWS : 2 * FOLLOWS
    const squares = Array.from({ length: TERMS }, () => new Float64Array(TERMS))
    const sums = [0, 1, 2].map(() => new Float64Array(TERMS))
    let following = 0
    for (let s = 0; s < at.length; s++) {
      const terms = known.subarray(s * TERMS, (s + 1) * TERMS)
      const follows = fit.every((factors, n) => {
        let v = -off[n]![s]!
        for (let t = 0; t < TERMS; t++) v += terms[t]! * factors[t]!
        return Math.abs(v) < limit
      })
      if (!follows) continue
      following++
      for (let t = 0; t < TERMS; t++) {
        for (let u = 0; u <= t; u++) squares[t]![u]! += terms[t]! * terms[u]!
        for (let n = 0; n < 3; n++) sums[n]![t]! += terms[t]! * off[n]![s]!
      }
    }
    if (following < 100) return fit.map(() => new Float64Array(TERMS))
    // The rest is so little that it only decides where terms are the same, as in a picture one pixel high.
    for (let t = 0; t < TERMS; t++) squares[t]![t]! += following * (t < 6 ? 1e-9 : (STEADY / 255) ** 2)
    fit = solved(squares, sums)
    await turn()
  }
  return fit
}

/** The solutions of `a` x = `b` for each of the `b`s, `a` being symmetric and given by its lower half (Cholesky). */
function solved(a: Float64Array[], b: Float64Array[]): Float64Array[] {
  const n = a.length
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let v = a[i]![j]!
      for (let k = 0; k < j; k++) v -= a[i]![k]! * a[j]![k]!
      a[i]![j] = i === j ? Math.sqrt(v) : v / a[j]![j]!
    }
  }
  return b.map((sums) => {
    const x = Float64Array.from(sums)
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < i; k++) x[i]! -= a[i]![k]! * x[k]!
      x[i]! /= a[i]![i]!
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let k = i + 1; k < n; k++) x[i]! -= a[k]![i]! * x[k]!
      x[i]! /= a[i]![i]!
    }
    return x
  })
}

/**
 * What is taken of the made picture, by how much each pixel's `ground` differs: whole, with the gaps in it closed and
 * nothing left out inside it. With a hole, that and what hangs together with it.
 */
async function taken(c: Compared, ground: Plane, hole: Mask | null): Promise<Mask> {
  const { unit } = c
  const differs = where(ground.length, (i) => ground[i]! > DIFFERS)
  const joined = (mask: Mask) => (hole ? where(mask.length, (i) => !!mask[i] || !!hole[i]) : mask)
  let area = narrower(differs, SPECK * unit, c)
  await turn()
  area = joined(wider(area, SPECK * unit, c))
  await turn()
  area = wider(area, GAP * unit, c)
  await turn()
  area = joined(narrower(area, GAP * unit, c))
  await turn()
  const parts = partsOf(area, c, 8)
  if (hole) {
    const touching = new Uint8Array(parts.sizes.length)
    for (let i = 0; i < hole.length; i++) if (hole[i]) touching[parts.of[i]!] = 1
    area = where(area.length, (i) => !!touching[parts.of[i]!])
  } else {
    const least = Math.min(LEAST * area.length, Math.max(...parts.sizes))
    area = where(area.length, (i) => !!parts.of[i] && parts.sizes[parts.of[i]!]! >= least)
  }
  await turn()
  // What cannot be reached from the picture's border without crossing it is inside it.
  const rest = partsOf(opposite(area), c, 4)
  const outside = new Uint8Array(rest.sizes.length)
  for (let x = 0; x < c.width; x++) outside[rest.of[x]!] = outside[rest.of[(c.height - 1) * c.width + x]!] = 1
  for (let y = 0; y < c.height; y++) outside[rest.of[y * c.width]!] = outside[rest.of[(y + 1) * c.width - 1]!] = 1
  await turn()
  return wider(
    where(area.length, (i) => !!area[i] || !outside[rest.of[i]!]),
    RIM * unit,
    c,
  )
}

/** The parts of `mask` that hang together, across corners too with 8 neighbours: of which each pixel is, 0 for none, and their sizes. */
function partsOf(mask: Mask, { width, height }: Size, neighbours: 4 | 8): { of: Int32Array; sizes: number[] } {
  const of = new Int32Array(mask.length)
  const sizes = [0]
  const waiting = new Int32Array(mask.length)
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || of[start]) continue
    const part = sizes.length
    let [count, left] = [0, 1]
    waiting[0] = start
    of[start] = part
    while (left) {
      const i = waiting[--left]!
      count++
      const x = i % width
      const y = (i - x) / width
      for (let dy = y > 0 ? -1 : 0; dy <= (y < height - 1 ? 1 : 0); dy++) {
        for (let dx = x > 0 ? -1 : 0; dx <= (x < width - 1 ? 1 : 0); dx++) {
          if (neighbours === 4 && dx && dy) continue
          const j = i + dy * width + dx
          if (!mask[j] || of[j]) continue
          of[j] = part
          waiting[left++] = j
        }
      }
    }
    sizes.push(count)
  }
  return { of, sizes }
}

/** Numbers on a grid each cell of which stands for `cell` pixels each way. */
interface Grid extends Size {
  cell: number
  planes: Plane[]
}

/** What is added to what is taken so that its light and colour go on from the ground's: how they differ just outside it, carried through it. */
async function correction(c: Compared, area: Mask): Promise<Grid> {
  const { width, height, unit, seen } = c
  const away = distance(area, c)
  // As nothing finer than the blur comes along, a coarser grid does, down to a blur of three cells.
  const cell = Math.max(1, Math.floor((TONE * unit) / 3))
  const grid = { width: Math.ceil(width / cell), height: Math.ceil(height / cell) }
  const count = new Float32Array(grid.width * grid.height)
  const sums = [0, 1, 2].map(() => new Float32Array(count.length))
  for (let i = 0; i < area.length; i++) {
    if (away[i]! <= BAND[0] * unit || away[i]! > BAND[1] * unit || (seen && !seen[i])) continue
    const g = Math.floor(Math.floor(i / width) / cell) * grid.width + Math.floor((i % width) / cell)
    count[g]!++
    for (let n = 0; n < 3; n++) sums[n]![g]! += c.kept[n]![i]! - c.made[n]![i]!
  }
  await turn()
  if (!count.some(Boolean)) return { ...grid, cell, planes: sums }
  const share = blur(count, grid, (TONE * unit) / cell)
  const known = where(count.length, (i) => !!count[i])
  const planes = sums.map((sum) => {
    const tone = blur(sum, grid, (TONE * unit) / cell).map((v, i) => (known[i] ? v / Math.max(share[i]!, 1e-6) : 0))
    return blur(spread(tone, known, grid), grid, (EVEN * unit) / cell)
  })
  await turn()
  return { ...grid, cell, planes }
}

/** `plane` where it is `known`, carried smoothly over the rest: averaged down by halves until nothing is unknown, then filled up again. */
function spread(plane: Plane, known: Mask, { width, height }: Size): Plane {
  if (known.every(Boolean) || !known.some(Boolean)) return plane
  const half = { width: (width + 1) >> 1, height: (height + 1) >> 1 }
  const sum = new Float32Array(half.width * half.height)
  const count = new Float32Array(sum.length)
  for (let i = 0; i < plane.length; i++) {
    if (!known[i]) continue
    const at = (Math.floor(i / width) >> 1) * half.width + ((i % width) >> 1)
    sum[at]! += plane[i]!
    count[at]!++
  }
  const small = spread(
    sum.map((v, i) => v / Math.max(count[i]!, 1)),
    where(count.length, (i) => !!count[i]),
    half,
  )
  const at = sampler({ ...half, cell: 2, planes: [small] })
  return plane.map((v, i) => (known[i] ? v : at(0, i % width, Math.floor(i / width))))
}

/** Reads a plane of `grid` at a pixel, between the middles of its cells. */
function sampler({ width, height, cell, planes }: Grid): (plane: number, x: number, y: number) => number {
  return (n, x, y) => {
    const plane = planes[n]!
    const gx = Math.max(0, Math.min(width - 1, (x + 0.5) / cell - 0.5))
    const gy = Math.max(0, Math.min(height - 1, (y + 0.5) / cell - 0.5))
    const [x0, y0] = [Math.floor(gx), Math.floor(gy)]
    const [x1, y1] = [Math.min(width - 1, x0 + 1), Math.min(height - 1, y0 + 1)]
    const [tx, ty] = [gx - x0, gy - y0]
    const top = plane[y0 * width + x0]! * (1 - tx) + plane[y0 * width + x1]! * tx
    const bottom = plane[y1 * width + x0]! * (1 - tx) + plane[y1 * width + x1]! * tx
    return top * (1 - ty) + bottom * ty
  }
}

/** How much of the picture shows inside the `hole`, going by what is round it; undefined when all of it does or there is no hole. */
async function shown(c: Compared, hole: Mask | null): Promise<{ hole: Mask; alpha: Plane } | undefined> {
  if (!hole || !c.alpha) return undefined
  // Just outside it, as its tone is read, but off its edge, where what was marked may still show a little.
  const away = distance(hole, c)
  const { alpha } = c
  const known = where(away.length, (i) => away[i]! > 2 * c.unit && away[i]! <= BAND[1] * c.unit)
  const filled = spread(alpha, known, c)
  await turn()
  const some = (from: number, to: number) => known.reduce((sum, k, i) => sum + (k && alpha[i]! >= from && alpha[i]! < to ? 1 : 0), 0)
  // Cut at half where an outline goes on through the hole, as in `shaped`: a soft one would show the ground as a veil.
  const cut = isOutline(some(0, 16), some(240, 256), some(16, 240))
  const half = filled.map((v) => (v < 128 ? 0 : 255))
  return { hole, alpha: cut ? blur(half, c, 1) : filled }
}

/**
 * `kept` with as much of `made`, corrected, as `edge` says, each at the size compared; all of it without an edge. In the
 * hole of `shows` its alpha is how much of the made picture shows, or with `least` no less than of the kept one.
 */
async function mixed(
  kept: Bitmap,
  made: Bitmap,
  c: Compared,
  edge: Plane | null,
  tone: Grid | null,
  shows?: { hole: Mask; alpha: Plane },
  least = false,
): Promise<Bitmap> {
  const { width, height } = kept
  const data = new Uint8Array(kept.data)
  const soft = edge && sampler({ ...c, cell: 1, planes: [edge] })
  const off = tone && sampler(tone)
  const alpha = shows && sampler({ ...c, cell: 1, planes: [shows.alpha] })
  const [sx, sy] = [c.width / width, c.height / height]
  await inBands(height, width, (from, to) => {
    for (let y = from; y < to; y++) {
      const cy = (y + 0.5) * sy - 0.5
      for (let x = 0; x < width; x++) {
        const cx = (x + 0.5) * sx - 0.5
        const e = soft ? soft(0, cx, cy) : 1
        if (e === 0) continue
        const i = (y * width + x) * 4
        const own = kept.data[i + 3]!
        const filled = alpha && shows.hole[Math.floor((y + 0.5) * sy) * c.width + Math.floor((x + 0.5) * sx)] ? alpha(0, cx, cy) : own
        const all = own * (1 - e) + (least ? Math.max(own, filled) : filled) * e
        // Each colour counts by how much of it shows, or the one a see-through pixel has in the file would be a dark rim.
        const share = all > 0 ? 1 - (own * (1 - e)) / all : e
        for (let n = 0; n < 3; n++) {
          const drawn = made.data[i + n]! + (off ? off(n, cx, cy) : 0)
          data[i + n] = Math.max(0, Math.min(255, Math.round(kept.data[i + n]! * (1 - share) + drawn * share)))
        }
        data[i + 3] = Math.round(all)
      }
    }
  })
  return { width, height, data }
}
