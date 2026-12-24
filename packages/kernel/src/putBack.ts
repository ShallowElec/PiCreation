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
import { above, type Colour, keyOf, WHITE } from './keyGround'
import { setImmediate as turn } from 'node:timers/promises'
import { copied, inBands, isOutline, type Bitmap } from './edits'
import type { Box, Size } from './shared/steps'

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
/**
 * In levels: on the clear ground of a cut-out a model without transparency draws a thing over one even colour. What is
 * within the first of that colour is still ground, what is past the second shows whole, and between them it shows partly.
 */
const STANDS_OUT = [10, 40] as const
/**
 * What fades in from that colour, as a shadow, a light or a vignette, is ground too, and a thing begins with a jump: more
 * than `levels` over twice `reach`, so that a soft edge of four pixels still is one, and that `most` of all the change
 * over three times as far, as a steep shadow goes on changing.
 */
const JUMP = { levels: 30, reach: 3, most: 0.6, blur: 1 } as const
/** What goes on past the hole over more than this share of the clear ground, or of its edge, is a scene. */
const SCENE = { share: 0.5, along: 0.2 }
/** How far each side of a hole's edge tells a thing, which goes on past it, from a ground that fills the hole and ends there. */
const ENDS = [2, 8] as const

/**
 * With no hole, a changed place smaller than this share of the picture is a leaf or a glint drawn anew, unless it is the
 * largest; on a cut-out, clear ground that small past the hole is no ground to begin from.
 */
const LEAST = 0.001

/**
 * On a ground of a strong colour, its hue being more than `hue` levels: how `dark` a shadow on it gets and how `light`
 * it shines, 1 being the ground itself. Something below the light of a `spot` with less than `black` of the hue such a
 * shadow has is black itself, and so is what is shut in and below `pitch`. A thing may have the share `tint` of the hue
 * at its rim, and that of the `glow` the ground throws on it from `deep` pixels in, and still show whole; over `turns`
 * more it comes to show as much as it hides. Its `edge` is so wide. With the share `thrown` of its hue the ground lights
 * a thing further in. What one drawing left out may lie `aside` by so many pixels in another.
 */
const KEYED = {
  hue: 32,
  dark: 0.15,
  light: 1.15,
  spot: 0.7,
  pitch: 0.25,
  black: 0.65,
  tint: 0.1,
  glow: 0.35,
  turns: 0.3,
  deep: 12,
  edge: 5,
  thrown: 0.15,
  aside: 3,
}

/** A mask, 1 where it holds, or a number for each pixel. */
type Mask = Uint8Array
type Plane = Float32Array

/** The largest part of what was drawn that may be a thing taken for the ground: how much of the hole it is, and its colour. */
interface Doubt {
  share: number
  colour: Colour
  /** Whether it is so pale that the hue may be the ground's behind smoke or glass. */
  lit: boolean
  /** What was solid and came back as the ground, at the size the pictures are compared at. */
  gone: Mask
  /** Where it is on clear ground. */
  places: Mask
}

/** A part of this share of the hole that may be a thing taken for the ground is worth another drawing, or is kept `whole`. */
export const DOUBTFUL = 0.025

/** What a drawing on another ground makes sure of, or the lack of one makes necessary. */
export interface Sure {
  /** What came back as the ground there too (`Doubt.gone`): where both say so, it was left out. */
  gone?: Mask
  /** That what is pale has the ground's hue from the ground. */
  lit?: boolean
  /** That what is `DOUBTFUL` stays solid and as it was drawn: its tint may be a little wrong, but it is no hole. */
  whole?: boolean
  /** What is in doubt on the other ground too (`Doubt.places`): no thing is of either's colour, so that is a shadow, smoke or glass. */
  shades?: Mask
}

/** What came of putting a picture back, and for a cut-out whose ground was told, the `doubt` about that. */
export interface PutBack {
  bitmap: Bitmap
  doubt?: Doubt
}

/** How much of what a model drew over a cut-out shows, and `differs` from what shows there already; and the `ground` it drew it on, when that tells it by its colour. */
interface Standing {
  show: Plane
  differs: Plane
  ground?: Plane[]
  /** The colours of the thing itself: at its edge those further in, elsewhere without the ground that shows through. */
  inner?: Plane[]
  /** How many levels of the ground's hue are the thing's own. */
  hue?: Plane
  doubt: Doubt
}

/** Both pictures at the size they are compared at, their colours one plane each. */
interface Compared extends Size {
  /** How many pixels a length of one is. */
  unit: number
  /** As it shows on what it was laid on (`smaller`). */
  kept: Plane[]
  made: Plane[]
  /** How much of the kept picture shows; undefined when all of it does. */
  alpha: Plane | undefined
  /** How much of the made one shows, by a model that knows transparency; undefined when all of it does. */
  veil: Plane | undefined
  /** Where the kept picture shows anything: the colour of a pixel nobody sees says nothing. Undefined when all of it shows. */
  seen: Mask | undefined
}

/**
 * What of `made` goes back into `kept`, both of one size: the `hole` (white over black, where the picture was shown
 * painted over) and what changed beside it, or without one what changed at all, unless that is the picture as a whole,
 * which then stays as it was made. `within` holds it to the hole, as does a picture spoilt far beyond it, and a cut-out
 * but for its clear ground: nothing is lost where a thing drawn in the hole goes on over that. How much of `kept` shows
 * stays its own, but in what is taken it is the made picture's where that has clear places itself. Of one that has none
 * it goes by what stands out from the clear ground (`standing`), or else, inside the hole, by what is round it, and is
 * less than its own only with `erased`, where something was taken out, or where another drawing, on another ground than
 * the one this was laid `on`, makes `sure` that it is gone.
 */
export async function putBack(
  kept: Bitmap,
  made: Bitmap,
  hole: Bitmap | null,
  { within = false, erased = false, sure = {}, on = WHITE }: { within?: boolean; erased?: boolean; sure?: Sure; on?: Colour } = {},
): Promise<PutBack> {
  const c = await compared(kept, made, on)
  // Whatever holds any of the hole is of it, or one thinner than a pixel of these would be none.
  const white = hole && (await smaller(hole, c, [0]))[0]!
  const inside = white && where(white.length, (i) => white[i]! > 0)
  const stands = inside && !erased && !c.veil ? await standing(c, inside, on, sure) : undefined
  const show = inside && !erased ? (c.veil ?? stands?.show) : undefined
  // Told by its colour, the ground shows through smoke and glass too, of which a little is already something.
  const least = stands?.ground ? 32 : 128
  const clear = show && c.alpha && where(show.length, (i) => c.alpha![i]! < 128)

  const { ground, moved } = await differences(c, inside)
  // Of clear ground no colour says that it changed, only that something stands there now.
  if (clear)
    for (let i = 0; i < ground.length; i++) {
      if (!clear[i] && inside![i]) continue
      // The soft rim of something taken away goes with it.
      const rim = !!inside![i] && c.alpha![i]! >= 16 && !!stands && stands.differs[i]! >= 128
      ground[i] = clear[i] && (show[i]! >= least || rim) ? Infinity : 0
    }
  let area = await taken(c, ground, inside)
  const taking = sizeOf(area)
  if (!inside && (moved > MOVED || taking > MOST * area.length || !taking))
    return { bitmap: await mixed(kept, made, c, null, null, undefined) }

  const spoilt =
    !!inside &&
    ((taking > SPILT.times * sizeOf(inside) && taking > SPILT.share * area.length) || (!!clear && isScene(area, clear, inside, c)))
  if (spoilt) area = inside
  const edge = await fading(area, c)
  const held = inside && (within || spoilt || !!clear)
  const alpha = show
    ? {
        hole: where(area.length, (i) => !!area[i] || !!inside![i]),
        alpha: show,
        ground: stands?.ground,
        inner: stands?.inner,
        hue: stands?.hue,
      }
    : await shown(c, inside)
  if (held) {
    const deep = await depth(inside, c)
    for (let i = 0; i < edge.length; i++)
      if (edge[i] && (spoilt || !clear?.[i])) edge[i] = Math.min(edge[i]!, smooth(deep[i]! / (WITHIN * c.unit)))
    await turn()
  }
  if (stands) {
    // Glass or a soft shadow of one's own came back laid on the ground: taken so, it would be laid on it twice.
    const own = c.alpha!
    for (let i = 0; i < edge.length; i++) if (own[i]! > 0 && own[i]! < 240) edge[i]! *= stands.differs[i]! / 255
  }
  const tone = await correction(c, area, held ? MOVED : undefined)
  if (clear) {
    // A thing on clear ground has no light round it to go on from, only what the model moved of a figure beside it.
    let [all, bare] = [0, 0]
    for (let i = 0; i < area.length; i++) {
      if (!area[i] || (clear[i] ? show[i]! < least : !inside![i])) continue
      all++
      if (clear[i]) bare++
    }
    for (const plane of tone.planes) for (let i = 0; i < plane.length; i++) plane[i]! *= 1 - bare / Math.max(1, all)
  }
  return {
    bitmap: await mixed(kept, made, c, edge, tone, alpha, !erased && !c.veil && !stands?.ground),
    ...(stands ? { doubt: stands.doubt } : {}),
  }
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
  return mixed(page, made, c, await fading(fresh, c), await correction(c, fresh), await shown(c, fresh))
}

/** 0 to 1 with no corner at either end. */
const smooth = (t: number) => {
  const v = Math.max(0, Math.min(1, t))
  return v * v * (3 - 2 * v)
}

/** 1 in `area`, and out from it less and less, to 0 at `SOFT`. */
async function fading(area: Mask, c: Compared): Promise<Plane> {
  const edge = await distance(area, c, SOFT * c.unit)
  for (let i = 0; i < edge.length; i++) edge[i] = edge[i] === Infinity ? 0 : smooth(1 - edge[i]! / (SOFT * c.unit))
  await turn()
  return edge
}

/** The mask of `length` pixels that is 1 where `holds`. */
function where(length: number, holds: (i: number) => boolean): Mask {
  const mask = new Uint8Array(length)
  for (let i = 0; i < length; i++) if (holds(i)) mask[i] = 1
  return mask
}
function sizeOf(mask: Mask): number {
  let sum = 0
  for (let i = 0; i < mask.length; i++) sum += mask[i]!
  return sum
}

/** The box that holds all of `mask` and `by` pixels round it, as far as the picture goes; null for an empty one. */
function boxOf(mask: Mask, { width, height }: Size, by: number): Box | null {
  let [left, right, top, bottom] = [width, -1, -1, -1]
  for (let y = 0; y < height; y++) {
    const row = mask.subarray(y * width, (y + 1) * width)
    const first = row.indexOf(1)
    if (first < 0) continue
    left = Math.min(left, first)
    right = Math.max(right, row.lastIndexOf(1))
    if (top < 0) top = y
    bottom = y
  }
  if (top < 0) return null
  const [x, y] = [Math.max(0, left - by), Math.max(0, top - by)]
  return { x, y, width: Math.min(width, right + by + 1) - x, height: Math.min(height, bottom + by + 1) - y }
}

async function compared(kept: Bitmap, made: Bitmap, on: Colour = WHITE): Promise<Compared> {
  if (made.width !== kept.width || made.height !== kept.height)
    throw new Error(`引擎画出的图是 ${made.width}×${made.height}，要的是 ${kept.width}×${kept.height}`)
  const scale = Math.min(1, Math.sqrt(MEGAPIXEL / (kept.width * kept.height)))
  const size = { width: Math.round(kept.width * scale), height: Math.round(kept.height * scale) }
  const [r, g, b, a] = await smaller(kept, size, [0, 1, 2, 3], on)
  const [red, green, blue, veil] = await smaller(made, size, [0, 1, 2, 3])
  const seen = a!.includes(0) ? where(a!.length, (i) => a![i]! > 0) : undefined
  const alpha = a!.some((v) => v < 255) ? a : undefined
  return {
    ...size,
    unit: Math.sqrt((size.width * size.height) / MEGAPIXEL),
    kept: [r!, g!, b!],
    made: [red!, green!, blue!],
    alpha,
    veil: veil!.some((v) => v < 240) ? veil : undefined,
    seen,
  }
}

/**
 * The `channels` of `b` at `size`, no larger than its own, each pixel the mean of those it stands for. Colours are as
 * they show on what a model that knows no transparency got the picture on (`BackendCatalog.plainInputs`), white if not told: by the
 * colours in the file every half-clear pixel would seem changed.
 */
export async function smaller(b: Bitmap, size: Size, channels: number[], on: Colour = WHITE): Promise<Plane[]> {
  const { data } = b
  const planes = channels.map(() => new Float32Array(size.width * size.height))
  const across = Int32Array.from({ length: b.width }, (_, x) => Math.floor((x * size.width) / b.width))
  const down = Int32Array.from({ length: b.height }, (_, y) => Math.floor((y * size.height) / b.height))
  await inBands(b.height, b.width, (first, end) => {
    for (let y = first; y < end; y++) {
      const row = down[y]! * size.width
      for (let x = 0, from = y * b.width * 4; x < b.width; x++, from += 4) {
        const alpha = data[from + 3]!
        for (let n = 0; n < channels.length; n++) {
          const channel = channels[n]!
          const v = data[from + channel]!
          planes[n]![row + across[x]!]! += channel === 3 || alpha === 255 ? v : on[channel]! + ((v - on[channel]!) * alpha) / 255
        }
      }
    }
  })
  const [wide, tall] = [new Uint32Array(size.width), new Uint32Array(size.height)]
  for (const x of across) wide[x]!++
  for (const y of down) tall[y]!++
  await inBands(size.height, size.width, (first, end) => {
    for (const plane of planes)
      for (let y = first, i = first * size.width; y < end; y++) for (let x = 0; x < size.width; x++, i++) plane[i]! /= wide[x]! * tall[y]!
  })
  return planes
}

/** `plane` blurred by a Gaussian of `sigma`, mirrored at its edges. */
async function blur(plane: Plane, { width, height }: Size, sigma: number): Promise<Plane> {
  const reach = Math.ceil(4 * Math.max(sigma, 0.3))
  const kernel = Float32Array.from({ length: reach + 1 }, (_, i) => Math.exp((-i * i) / (2 * Math.max(sigma, 0.3) ** 2)))
  const sum = kernel.reduce((s, k, i) => s + (i ? 2 * k : k), 0)
  for (let i = 0; i <= reach; i++) kernel[i]! /= sum
  const mirrored = (i: number, n: number) => {
    if (n === 1) return 0
    const at = Math.abs(i) % (2 * n - 2)
    return at < n ? at : 2 * n - 2 - at
  }
  // Each pixel is the sum of some twenty, so the bands are the narrower.
  const length = 4 * width
  const rows = new Float32Array(plane.length)
  const line = new Float32Array(width + 2 * reach)
  await inBands(height, length, (first, end) => {
    for (let y = first; y < end; y++) {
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
  })
  const out = new Float32Array(plane.length)
  await inBands(height, length, (first, end) => {
    for (let y = first; y < end; y++) {
      const row = y * width
      const into = out.subarray(row, row + width)
      const line = (i: number) => mirrored(y + i, height) * width
      const share = (i: number) => kernel[Math.abs(i)]!
      // Four rows at a time, as what is summed is then read and written once for them; rounded as if it were each time.
      let i = -reach
      for (; i + 3 <= reach; i += 4) {
        const [r0, r1, r2, r3] = [line(i), line(i + 1), line(i + 2), line(i + 3)]
        const [k0, k1, k2, k3] = [share(i), share(i + 1), share(i + 2), share(i + 3)]
        for (let x = 0; x < width; x++) {
          const two = Math.fround(Math.fround(into[x]! + rows[r0 + x]! * k0) + rows[r1 + x]! * k1)
          into[x] = Math.fround(two + rows[r2 + x]! * k2) + rows[r3 + x]! * k3
        }
      }
      for (; i <= reach; i++) {
        const [r, k] = [line(i), share(i)]
        for (let x = 0; x < width; x++) into[x]! += rows[r + x]! * k
      }
    }
  })
  return out
}

/** `planes` blurred, each pixel counting by its `weight` when there is one. */
async function blurred(planes: Plane[], size: Size, sigma: number, weight?: Mask): Promise<Plane[]> {
  const share = weight && (await blur(Float32Array.from(weight), size, sigma))
  const out: Plane[] = []
  for (const plane of planes) {
    const own = weight ? new Float32Array(plane.length) : plane
    if (weight) for (let i = 0; i < own.length; i++) own[i] = plane[i]! * weight[i]!
    const sum = await blur(own, size, sigma)
    if (share) for (let i = 0; i < sum.length; i++) sum[i]! /= Math.max(share[i]!, 1e-6)
    out.push(sum)
  }
  return out
}

/** How far each pixel is from the nearest of `mask`, 0 inside it; infinitely far for what is more than `reach` away. */
async function distance(mask: Mask, size: Size, reach: number): Promise<Plane> {
  const d = new Float32Array(mask.length).fill(Infinity)
  const box = boxOf(mask, size, Math.ceil(reach))
  if (box) await measure(mask, 1, box, size.width, d)
  return d
}

/** How far each pixel of `mask` is from the nearest outside it, and 0 there; infinitely far when the mask is all there is. */
async function depth(mask: Mask, size: Size): Promise<Plane> {
  const d = new Float32Array(mask.length)
  // From inside it, one of the pixels right round it is nearer than any beyond.
  const box = boxOf(mask, size, 1)
  if (box) await measure(mask, 0, box, size.width, d)
  return d
}

/** Writes into `d` how far each pixel in `box` is from the nearest there where `mask` is `to`. */
async function measure(mask: Mask, to: 0 | 1, box: Box, width: number, d: Plane): Promise<void> {
  // Along the columns the nearest is found going down and up again, over whole rows, as memory is read fastest.
  await inBands(box.height, box.width, (first, end) => {
    for (let y = first; y < end; y++) {
      const row = (box.y + y) * width
      for (let i = row + box.x; i < row + box.x + box.width; i++) d[i] = mask[i] === to ? 0 : y ? d[i - width]! + 1 : Infinity
    }
  })
  await inBands(box.height, box.width, (first, end) => {
    for (let y = Math.max(1, first); y < end; y++) {
      const row = (box.y + box.height - 1 - y) * width
      for (let i = row + box.x; i < row + box.x + box.width; i++) d[i] = Math.min(d[i]!, d[i + width]! + 1)
    }
  })
  // Then along the rows, as the lower envelope of parabolas (Felzenszwalb and Huttenlocher).
  const n = box.width
  const f = new Float32Array(n)
  const from = new Int32Array(n)
  const until = new Float64Array(n + 1)
  await inBands(box.height, n, (first, end) => {
    for (let y = first; y < end; y++) {
      const row = (box.y + y) * width + box.x
      let last = -1
      for (let q = 0; q < n; q++) {
        f[q] = d[row + q]! * d[row + q]!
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
      if (last < 0) continue
      until[last + 1] = Infinity
      for (let q = 0, k = 0; q < n; q++) {
        while (until[k + 1]! < q) k++
        const p = from[k]!
        d[row + q] = Math.sqrt(Math.fround((q - p) * (q - p) + f[p]!))
      }
    }
  })
}

/** `mask` with all that is within `by` pixels of it. */
export async function wider(mask: Uint8Array, by: number, size: Size): Promise<Uint8Array> {
  const away = await distance(mask, size, by)
  return where(away.length, (i) => away[i]! <= by)
}
async function narrower(mask: Mask, by: number, size: Size): Promise<Mask> {
  const deep = await depth(mask, size)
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
  const away = hole && (await distance(hole, c, 4 * unit))
  const most = Math.ceil(width / step) * Math.ceil(height / step)
  const [moves, at] = [new Float64Array(most), new Int32Array(most)]
  let [moving, still] = [0, 0]
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = y * width + x
      if (seen && !seen[i]) continue
      let move = 0
      for (let n = 0; n < 3; n++) move = Math.max(move, Math.abs(after[n]![i]! - before[n]![i]!))
      moves[moving++] = move
      if (!away || away[i]! > 4 * unit) at[still++] = i
    }
  }
  await turn()
  const fit = await drift(at.subarray(0, still), before, after, width)
  const ground = new Float32Array(width * height)
  const [r, g, b] = after as [Plane, Plane, Plane]
  await inBands(height, width, (first, end) => {
    for (let n = 0; n < 3; n++) {
      const [made, kept] = [after[n]!, before[n]!]
      const f = fit[n]!
      for (let y = first; y < end; y++) {
        const v = y / width
        for (let x = 0, i = y * width; x < width; x++, i++) {
          if (seen && !seen[i]) continue
          const u = x / width
          // In the order of the terms (`termsAt`).
          const off = made[i]! - kept[i]! + f[0]! + u * f[1]! + v * f[2]! + u * u * f[3]! + u * v * f[4]! + v * v * f[5]!
          ground[i] = Math.max(ground[i]!, Math.abs(off + (r[i]! / 255) * f[6]! + (g[i]! / 255) * f[7]! + (b[i]! / 255) * f[8]!))
        }
      }
    }
  })
  return { ground, moved: median(moves.subarray(0, moving)) }
}

const median = (values: Float64Array) => values.sort()[values.length >> 1] ?? 0

/**
 * What brings the colours `after` back to those `before`, for each colour the factors of the terms: fitted to the pixels
 * `at`, ten times over to what followed the time before, so what was drawn anew does not count. None when next to
 * nothing follows.
 */
async function drift(at: Int32Array, before: Plane[], after: Plane[], width: number): Promise<Float64Array[]> {
  const known = new Float64Array(at.length * TERMS)
  const off = [0, 1, 2].map((n) => Float64Array.from(at, (i) => before[n]![i]! - after[n]![i]!))
  for (const [s, i] of at.entries()) {
    const terms = known.subarray(s * TERMS, (s + 1) * TERMS)
    termsAt(terms, (i % width) / width, Math.floor(i / width) / width, after[0]![i]!, after[1]![i]!, after[2]![i]!)
  }
  let fit: Float64Array[] = off.map((o) => Float64Array.of(median(o.slice()), ...Array.from({ length: TERMS - 1 }, () => 0)))
  await turn()
  for (let round = 0; round < 10; round++) {
    const limit = round ? FOLLOWS : 2 * FOLLOWS
    const squares = Array.from({ length: TERMS }, () => new Float64Array(TERMS))
    const sums = [0, 1, 2].map(() => new Float64Array(TERMS))
    let following = 0
    for (let s = 0; s < at.length; s++) {
      const from = s * TERMS
      let follows = true
      for (let n = 0; n < 3 && follows; n++) {
        const factors = fit[n]!
        let v = -off[n]![s]!
        for (let t = 0; t < TERMS; t++) v += known[from + t]! * factors[t]!
        follows = Math.abs(v) < limit
      }
      if (!follows) continue
      following++
      for (let t = 0; t < TERMS; t++) {
        const term = known[from + t]!
        const products = squares[t]!
        for (let u = 0; u <= t; u++) products[u]! += term * known[from + u]!
        for (let n = 0; n < 3; n++) sums[n]![t]! += term * off[n]![s]!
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

/** Whether what was taken past the `hole` of a cut-out is no thing but a scene: it fills much of the `clear` ground, or runs along its edges. */
function isScene(area: Mask, clear: Mask, hole: Mask, { width, height }: Size): boolean {
  let [all, taken, rim, along] = [0, 0, 0, 0]
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (!clear[i] || hole[i]) continue
      const last = x === 0 || y === 0 || x === width - 1 || y === height - 1
      all++
      if (last) rim++
      if (!area[i]) continue
      taken++
      if (last) along++
    }
  }
  return taken > SCENE.share * all || along > SCENE.along * rim
}

/**
 * What is taken of the made picture, by how much each pixel's `ground` differs: whole, with the gaps in it closed and
 * nothing left out inside it. With a hole, that and what hangs together with it.
 */
async function taken(c: Compared, ground: Plane, hole: Mask | null): Promise<Mask> {
  const { unit } = c
  const differs = where(ground.length, (i) => ground[i]! > DIFFERS)
  const joined = (mask: Mask) => (hole ? where(mask.length, (i) => !!mask[i] || !!hole[i]) : mask)
  let area = await narrower(differs, SPECK * unit, c)
  area = joined(await wider(area, SPECK * unit, c))
  area = await wider(area, GAP * unit, c)
  area = joined(await narrower(area, GAP * unit, c))
  await turn()
  area = hole ? reached(area, hole, c) : largest(area, c)
  await turn()
  const box = boxOf(area, c, 1)
  if (!box) return area
  // What cannot be reached from the border of that box without crossing it is inside it.
  const bare = new Uint8Array(area.length)
  const border = new Uint8Array(area.length)
  for (let y = box.y; y < box.y + box.height; y++) {
    const row = y * c.width
    for (let i = row + box.x; i < row + box.x + box.width; i++) bare[i] = area[i] ? 0 : 1
    if (y === box.y || y === box.y + box.height - 1) border.fill(1, row + box.x, row + box.x + box.width)
    border[row + box.x] = border[row + box.x + box.width - 1] = 1
  }
  await turn()
  const outside = reached(bare, border, c, 4)
  await turn()
  for (let i = 0; i < area.length; i++) if (bare[i] && !outside[i]) area[i] = 1
  await turn()
  return wider(area, RIM * unit, c)
}

/** What of `mask` hangs together with what `from` marks of it, across corners too with 8 neighbours. */
function reached(mask: Mask, from: Mask, size: Size, neighbours: 4 | 8 = 8): Mask {
  const of = new Int32Array(mask.length)
  const waiting = new Int32Array(mask.length)
  let left = 0
  for (let i = 0; i < mask.length; i++) {
    if (!from[i] || !mask[i]) continue
    of[i] = 1
    waiting[left++] = i
  }
  follow(mask, of, 1, waiting, left, size, neighbours)
  return Uint8Array.from(of)
}

/** `mask` without those parts of it that are not `enough` to be a thing, but the largest one. */
function largest(mask: Mask, size: Size, enough = LEAST * mask.length): Mask {
  const of = new Int32Array(mask.length)
  const waiting = new Int32Array(mask.length)
  const sizes = [0]
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || of[i]) continue
    of[i] = sizes.length
    waiting[0] = i
    sizes.push(follow(mask, of, sizes.length, waiting, 1, size, 8))
  }
  const most = sizes.reduce((a, b) => Math.max(a, b), 0)
  return where(mask.length, (i) => !!of[i] && sizes[of[i]!]! >= Math.min(enough, most))
}

/** Marks in `of` as `part` all of `mask` that hangs together with the `left` first pixels `waiting`; how many there are. */
function follow(
  mask: Mask,
  of: Int32Array,
  part: number,
  waiting: Int32Array,
  left: number,
  { width, height }: Size,
  neighbours: 4 | 8,
): number {
  let count = 0
  const step = (j: number) => {
    if (!mask[j] || of[j]) return
    of[j] = part
    waiting[left++] = j
  }
  while (left) {
    const i = waiting[--left]!
    count++
    const x = i % width
    const [up, down, before, after] = [i >= width, i < width * (height - 1), x > 0, x < width - 1]
    if (up) step(i - width)
    if (down) step(i + width)
    if (before) step(i - 1)
    if (after) step(i + 1)
    if (neighbours === 4) continue
    if (up && before) step(i - width - 1)
    if (up && after) step(i - width + 1)
    if (down && before) step(i + width - 1)
    if (down && after) step(i + width + 1)
  }
  return count
}

/** Numbers on a grid each cell of which stands for `cell` pixels each way. */
interface Grid extends Size {
  cell: number
  planes: Plane[]
}

/**
 * What is added to what is taken so that its light and colour go on from the ground's: how they differ just outside it,
 * carried through it. What differs by more than `most` levels there was changed too, as a saucer that took its cup's new
 * colour, and says nothing of the light.
 */
async function correction(c: Compared, area: Mask, most = Infinity): Promise<Grid> {
  const { width, height, unit, seen } = c
  const away = await distance(area, c, BAND[1] * unit)
  // As nothing finer than the blur comes along, a coarser grid does, down to a blur of three cells.
  const cell = Math.max(1, Math.floor((TONE * unit) / 3))
  const grid = { width: Math.ceil(width / cell), height: Math.ceil(height / cell) }
  const count = new Float32Array(grid.width * grid.height)
  const sums = [0, 1, 2].map(() => new Float32Array(count.length))
  for (let y = 0, i = 0; y < height; y++) {
    const row = Math.floor(y / cell) * grid.width
    for (let x = 0; x < width; x++, i++) {
      if (away[i]! <= BAND[0] * unit || away[i]! > BAND[1] * unit || (seen && !seen[i])) continue
      let move = 0
      for (let n = 0; n < 3; n++) move = Math.max(move, Math.abs(c.kept[n]![i]! - c.made[n]![i]!))
      if (move > most) continue
      const g = row + Math.floor(x / cell)
      count[g]!++
      for (let n = 0; n < 3; n++) sums[n]![g]! += c.kept[n]![i]! - c.made[n]![i]!
    }
  }
  await turn()
  if (!count.some(Boolean)) return { ...grid, cell, planes: sums }
  const share = await blur(count, grid, (TONE * unit) / cell)
  const known = where(count.length, (i) => !!count[i])
  const planes: Plane[] = []
  for (const sum of sums) {
    const tone = (await blur(sum, grid, (TONE * unit) / cell)).map((v, i) => (known[i] ? v / Math.max(share[i]!, 1e-6) : 0))
    planes.push(await blur(await spread(tone, known, grid), grid, (EVEN * unit) / cell))
  }
  return { ...grid, cell, planes }
}

/** `plane` where it is `known`, carried smoothly over the rest: averaged down by halves until nothing is unknown, then filled up again. */
async function spread(plane: Plane, known: Mask, { width, height }: Size): Promise<Plane> {
  if (!known.includes(0) || !known.includes(1)) return plane
  const half = { width: (width + 1) >> 1, height: (height + 1) >> 1 }
  const sum = new Float32Array(half.width * half.height)
  const count = new Float32Array(sum.length)
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (!known[i]) continue
      const at = (y >> 1) * half.width + (x >> 1)
      sum[at]! += plane[i]!
      count[at]!++
    }
  }
  await turn()
  const small = await spread(
    sum.map((v, i) => v / Math.max(count[i]!, 1)),
    where(count.length, (i) => !!count[i]),
    half,
  )
  const filled = new Float32Array(plane)
  const [across, down] = [between(width, 1, 2, half.width), between(height, 1, 2, half.height)]
  await inBands(height, width, (first, end) => {
    for (let y = first, i = first * width; y < end; y++)
      for (let x = 0; x < width; x++, i++) if (!known[i]) filled[i] = read(small, half.width, across, x, down, y)
  })
  return filled
}

/** Between which two cells of a grid each pixel of a line lies, and how far on the way from the middle of the one to that of the other. */
interface Between {
  from: Int32Array
  to: Int32Array
  part: Float64Array
}

/** That for `length` pixels each `scale` wide on a line of `cells`, each `cell` long. */
function between(length: number, scale: number, cell: number, cells: number): Between {
  const [from, to, part] = [new Int32Array(length), new Int32Array(length), new Float64Array(length)]
  for (let i = 0; i < length; i++) {
    const at = Math.max(0, Math.min(cells - 1, ((i + 0.5) * scale - 0.5 + 0.5) / cell - 0.5))
    from[i] = Math.floor(at)
    to[i] = Math.min(cells - 1, from[i]! + 1)
    part[i] = at - from[i]!
  }
  return { from, to, part }
}

/** `plane`, rows of `width` cells, at pixel `x`, `y`. */
function read(plane: Plane, width: number, across: Between, x: number, down: Between, y: number): number {
  const [x0, x1, tx] = [across.from[x]!, across.to[x]!, across.part[x]!]
  const [y0, y1, ty] = [down.from[y]! * width, down.to[y]! * width, down.part[y]!]
  const top = plane[y0 + x0]! * (1 - tx) + plane[y0 + x1]! * tx
  const bottom = plane[y1 + x0]! * (1 - tx) + plane[y1 + x1]! * tx
  return top * (1 - ty) + bottom * ty
}

/** What of the `clear` ground is reached from the places in `from` without a jump in `off`, how far each is off its colour, and is no thing. */
async function fadingFrom(from: Mask, clear: Mask, off: Plane[], c: Compared): Promise<Mask> {
  const { width, height, unit } = c
  const even = await blurred(off, c, JUMP.blur * unit, clear)
  const reach = Math.max(2, Math.round(JUMP.reach * unit))
  const flat = new Uint8Array(clear.length)
  /** The clear pixel `by` from `i` along a row or a column, `at` its place on that line of `length`, or the farthest before it: a figure may stand there. */
  const along = (i: number, by: number, at: number, length: number, stride: number) => {
    let far = Math.max(0, Math.min(length - 1, at + by)) - at
    while (far && !clear[i + far * stride]) far -= Math.sign(far)
    return i + far * stride
  }
  const jumps = (i: number, at: number, length: number, stride: number) => {
    const [a, b] = [along(i, -reach, at, length, stride), along(i, reach, at, length, stride)]
    const [start, end] = [along(i, -3 * reach, at, length, stride), along(i, 3 * reach, at, length, stride)]
    return even.some((plane) => {
      const step = Math.abs(plane[b]! - plane[a]!)
      // Told from one side alone, twice as much of it is all.
      const all = Math.abs(plane[end]! - plane[start]!) * (start === i || end === i ? 2 : 1)
      return step >= JUMP.levels && step >= JUMP.most * all
    })
  }
  await inBands(height, 4 * width, (first, end) => {
    for (let y = first, i = first * width; y < end; y++)
      for (let x = 0; x < width; x++, i++) if (clear[i] && !jumps(i, x, width, 1) && !jumps(i, y, height, width)) flat[i] = 1
  })
  await turn()
  const fades = reached(flat, from, c, 4)
  // Through a gleam on its edge or a shadow of its own colour a thing is reached too: a good part of its outline is a jump all the same.
  const far = where(fades.length, (i) => !!fades[i] && off.some((plane) => Math.abs(plane[i]!) >= (STANDS_OUT[0] + STANDS_OUT[1]) / 2))
  const of = new Int32Array(far.length)
  const waiting = new Int32Array(far.length)
  const parts = [{ jumps: 0, fading: 0 }]
  for (let i = 0; i < far.length; i++) {
    if (!far[i] || of[i]) continue
    of[i] = parts.length
    waiting[0] = i
    follow(far, of, parts.length, waiting, 1, c, 4)
    parts.push({ jumps: 0, fading: 0 })
  }
  await turn()
  const offBy = (i: number) => Math.max(...even.map((plane) => Math.abs(plane[i]!)))
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (!far[i]) continue
      const outline = parts[of[i]!]!
      for (const [by, at, length, stride] of [
        [-1, x, width, 1],
        [1, x, width, 1],
        [-1, y, height, width],
        [1, y, height, width],
      ] as const) {
        const beside = along(i, by, at, length, stride)
        if (far[beside]) continue
        if (flat[beside]) outline.fading++
        // Past the other side of what stands before it, a light has the thing, which is no outline of its own.
        else if (offBy(along(i, by * 3 * reach, at, length, stride)) < offBy(i) - JUMP.levels / 2) outline.jumps++
      }
    }
  }
  await turn()
  // Reached again without going through a thing, or the white band of a hat with a pale edge would be ground.
  const open = where(flat.length, (i) => !!flat[i] && (!far[i] || parts[of[i]!]!.jumps <= parts[of[i]!]!.fading / 4))
  return reached(open, from, c, 4)
}

/**
 * How much of what a model without transparency drew in the `hole` of a cut-out shows, going by the colour it gave the
 * clear ground; undefined when that is no even colour, or the hole got a ground of its own, as nothing tells the thing
 * asked for from the scene round it. A place of that colour shut in by what it drew, as the band of a hat, is part of the
 * thing. The kept picture is then compared as it shows on that colour too.
 */
async function standing(c: Compared, hole: Mask, on: Colour, sure: Sure): Promise<Standing | undefined> {
  const { width, height, made, kept, alpha } = c
  if (!alpha) return undefined
  const clear = where(alpha.length, (i) => alpha[i]! < 16)
  const at: number[] = []
  for (let i = 0; i < clear.length; i++) if (clear[i]) at.push(i)
  if (!at.length) return undefined
  // Some thousands tell the middle one as well as all of them, which would take long to sort.
  const some = at.filter((_, s) => s % Math.ceil(at.length / 2 ** 14) === 0)
  const ground = made.map((plane) => median(Float64Array.from(some, (i) => plane[i]!)))
  await turn()
  // How far each pixel is off that colour, past what the kept picture has there: a soft edge or a shadow shows on it already.
  const off = made.map((plane, n) => plane.map((v, i) => v - kept[n]![i]! + (1 - alpha[i]! / 255) * (on[n]! - ground[n]!)))
  await turn()
  const [least, most] = STANDS_OUT
  const apart = (i: number, from?: Plane[]) => Math.max(...off.map((plane, n) => Math.abs(plane[i]! - (from?.[n]![i] ?? 0))))
  const rebased = () => {
    for (const [n, plane] of kept.entries())
      for (let i = 0; i < plane.length; i++) plane[i]! -= (1 - alpha[i]! / 255) * (on[n]! - ground[n]!)
  }
  if (above(keyOf(on), ...on) > 0 && above(keyOf(on), ground[0]!, ground[1]!, ground[2]!) > KEYED.hue) {
    rebased()
    return keyed(c, hole, off, ground, keyOf(on), sure)
  }
  const rim = (i: number) => !hole[i] || i < width || i >= width * (height - 1) || i % width === 0 || i % width === width - 1
  const faint = where(clear.length, (i) => !!clear[i] && rim(i) && apart(i) <= least)
  // A dark eye on black ground is no ground to begin from, or it would never be shut in by the head round it.
  const wide = largest(faint, c)
  const fades = await fadingFrom(
    where(faint.length, (i) => !!wide[i] || (!!faint[i] && !!hole[i])),
    clear,
    off,
    c,
  )
  if (2 * sizeOf(fades) < at.length) return undefined
  const near = await Promise.all(off.map((plane) => spread(plane, fades, c)))
  const show = new Float32Array(alpha.length)
  for (let i = 0; i < show.length; i++) if (!fades[i]) show[i] = 255 * smooth((apart(i, near) - least) / (most - least))
  await turn()
  const [out, deep] = [await distance(hole, c, ENDS[1] * c.unit), await depth(hole, c)]
  const covered = (d: Plane) => {
    let [all, stands] = [0, 0]
    for (const i of at) {
      if (d[i]! <= ENDS[0] * c.unit || d[i]! > ENDS[1] * c.unit) continue
      all++
      if (show[i]! >= 128) stands++
    }
    return stands / Math.max(1, all)
  }
  const inside = covered(deep)
  if (inside > 0.5 && covered(out) < inside / 2) return undefined
  const open = where(show.length, (i) => !!clear[i] && show[i]! < 128)
  const before = reached(clear, fades, c, 4)
  await turn()
  const now = reached(open, fades, c, 4)
  for (let i = 0; i < show.length; i++) if (open[i] && before[i] && !now[i]) show[i] = 255
  rebased()
  return {
    show,
    differs: show,
    doubt: { share: 0, colour: WHITE, lit: false, gone: new Uint8Array(show.length), places: new Uint8Array(show.length) },
  }
}

/**
 * The same for clear ground of a strong colour, the channel `key` above the others, which tells it from any thing: what is
 * that colour, or that and darker, is ground or a shadow on it, and what has some of its hue lets it through, as hair,
 * smoke and glass do. So ground shows between the legs of a thing, and where something solid was taken away.
 */
async function keyed(c: Compared, hole: Mask, off: Plane[], ground: number[], key: number, sure: Sure): Promise<Standing | undefined> {
  const { made } = c
  const alpha = c.alpha!
  const [least, most] = STANDS_OUT
  const plain = largest(
    where(alpha.length, (i) => alpha[i]! < 16 && off.every((plane) => Math.abs(plane[i]!) <= least)),
    c,
  )
  const near = await Promise.all(off.map((plane) => spread(plane, plain, c)))
  const local = near.map((plane, n) => plane.map((v) => ground[n]! + v))
  const [show, differs] = [new Float32Array(alpha.length), new Float32Array(alpha.length)]
  const [stands, through, light] = [new Float32Array(alpha.length), new Float32Array(alpha.length), new Float32Array(alpha.length)]
  let [all, bare] = [0, 0]
  await inBands(c.height, c.width, (first, end) => {
    for (let i = first * c.width; i < end * c.width; i++) {
      const [r, g, b] = [made[0]![i]!, made[1]![i]!, made[2]![i]!]
      const [gr, gg, gb] = [local[0]![i]!, local[1]![i]!, local[2]![i]!]
      const level = (r * gr + g * gg + b * gb) / (gr * gr + gg * gg + gb * gb)
      const lit = Math.max(KEYED.dark, Math.min(KEYED.light, level))
      const apart = Math.max(Math.abs(r - lit * gr), Math.abs(g - lit * gg), Math.abs(b - lit * gb))
      light[i] = lit
      through[i] = Math.max(0, above(key, r, g, b)) / Math.max(1, above(key, gr, gg, gb))
      // As dark as a shadow may be black fur or an eye, which has less of the hue than a shadow that dark.
      const black = lit < KEYED.spot && through[i]! < KEYED.black * Math.max(level, 0.05)
      stands[i] = black ? 1 : smooth((apart - least) / (most - least))
      if (alpha[i]! >= 16) continue
      all++
      if (apart <= least) bare++
    }
  })
  if (2 * bare < all) return undefined
  const hue = (i: number, of: Plane[]) => above(key, of[0]![i]!, of[1]![i]!, of[2]![i]!)
  // What was solid and goes on into the ground as if it were that.
  const joined = reached(
    where(alpha.length, (i) => !!plain[i] || (!!hole[i] && stands[i]! < 0.5)),
    plain,
    c,
    4,
  )
  const gone = where(alpha.length, (i) => !!joined[i] && alpha[i]! >= 240)
  await turn()
  const aside = sure.gone && (await distance(sure.gone, c, KEYED.aside * c.unit))
  const goes = where(alpha.length, (i) => !!gone[i] && !!aside && aside[i]! <= KEYED.aside * c.unit)
  const beside = await distance(goes, c, KEYED.edge * c.unit)
  const may = where(alpha.length, (i) => alpha[i]! < 240 || (!!hole[i] && beside[i]! <= KEYED.edge * c.unit))
  const open = where(alpha.length, (i) => (alpha[i]! < 240 && stands[i]! < 0.5) || !!goes[i])
  const wide = largest(open, c)
  await turn()
  // A black nose has no hue to go by, but is shut in by the head round it.
  for (let i = 0; i < open.length; i++) if (open[i] && !wide[i] && light[i]! < KEYED.pitch) [stands[i], through[i]] = [1, 0]
  const lets = reached(
    where(alpha.length, (i) => through[i]! > KEYED.glow),
    wide,
    c,
  )
  const away = await distance(wide, c, KEYED.deep * c.unit)
  // On its edge a red thing and green ground make a brown that is neither: how much of each tells the colour further in.
  const whole = (i: number) => (alpha[i]! >= 240 && !goes[i]) || !lets[i]
  const deep = where(alpha.length, (i) => away[i]! > KEYED.edge * c.unit)
  const core = where(alpha.length, (i) => stands[i]! === 1 && !!deep[i] && (whole(i) || through[i]! <= KEYED.glow))
  const solid = sizeOf(core) ? await Promise.all(made.map((plane) => spread(plane, core, c))) : undefined
  const inner = made.map((plane) => Float32Array.from(plane))
  await turn()
  await inBands(c.height, c.width, (first, end) => {
    for (let i = first * c.width; i < end * c.width; i++) {
      const own = alpha[i]!
      if (own >= 240) differs[i] = 255
      else {
        const moved = Math.max(...off.map((plane, n) => Math.abs(plane[i]! - near[n]![i]! * (1 - own / 255))))
        // With what was taken away goes its rim, however close to the ground's colour it is.
        differs[i] = own >= 16 && beside[i]! <= KEYED.edge * c.unit ? 255 : 255 * smooth((moved - least) / (most - least))
      }
      if (!may[i]) {
        show[i] = 255
        continue
      }
      // Shut in by the thing round it, what has the hue is light the ground throws on it, and no gap.
      const tint = KEYED.tint + (KEYED.glow - KEYED.tint) * smooth(Math.min(1, away[i]! / (KEYED.deep * c.unit)))
      // Past that it is let through as it is, as thin smoke would be dark if it were taken for more.
      let part = lets[i] ? Math.max(1 - through[i]!, Math.min(1, 1 - ((through[i]! - tint) * (tint + KEYED.turns)) / KEYED.turns)) : 1
      const rim = solid && away[i]! <= KEYED.edge * c.unit
      if (rim) {
        let [dot, length] = [0, 0]
        for (let n = 0; n < 3; n++) {
          const over = solid[n]![i]! - local[n]![i]!
          dot += (made[n]![i]! - local[n]![i]!) * over
          length += over * over
        }
        part = Math.min(part, Math.max(0, dot / Math.max(1, length)))
      }
      // No thing is of a colour past black or white, which too small a share would make it.
      for (let n = 0; n < 3; n++) {
        const [m, g] = [made[n]![i]!, local[n]![i]!]
        part = Math.max(part, m > g ? (m - g) / Math.max(1, 255 - g) : (g - m) / Math.max(1, g))
      }
      part = Math.min(1, part)
      show[i] = 255 * stands[i]! * part
      for (const [n, plane] of inner.entries())
        plane[i] = rim ? solid[n]![i]! : (made[n]![i]! - (1 - part) * local[n]![i]!) / Math.max(part, 0.05)
    }
  })
  // A little of the hue on something whole is light the ground throws on it, more is its own; its edge has what is further in.
  const known = where(alpha.length, (i) => !!deep[i] && whole(i))
  const its = Float32Array.from(known, (holds, i) => {
    const [has, thrown] = [holds ? Math.max(0, hue(i, made)) : 0, KEYED.thrown * hue(i, local)]
    return has - Math.min(has, Math.max(0, Math.min(thrown, (3 * thrown - has) / 2)))
  })
  const carried = sizeOf(known) ? await spread(its, known, c) : its
  for (let i = 0; i < its.length; i++) {
    if (!deep[i]) its[i] = carried[i]!
    if (sure.lit && alpha[i]! < 240) its[i] = 0
  }
  // What has much of the hue on clear ground may be a thing let through, a shadow of its colour too: only another ground tells.
  const clear = where(alpha.length, (i) => alpha[i]! < 16)
  const flat = (i: number) => made.every((plane, n) => Math.abs(plane[i]! - local[n]![i]!) <= least)
  // Not on its edge, which has some of the hue round every thing.
  const maybe = where(alpha.length, (i) => !!clear[i] && !!hole[i] && !!deep[i] && !flat(i) && through[i]! > KEYED.glow)
  const dark = where(alpha.length, (i) => !!clear[i] && !!hole[i] && !flat(i) && stands[i]! < 0.5)
  const came = (i: number) =>
    !!hole[i] && !gone[i] && (alpha[i]! < 240 ? alpha[i]! < 16 && stands[i]! >= 0.5 : off.some((plane) => Math.abs(plane[i]!) > most))
  const part = [where(gone.length, (i) => !!gone[i] && !goes[i]), largest(maybe, c, Infinity), largest(dark, c, Infinity)].reduce((a, b) =>
    sizeOf(a) > sizeOf(b) ? a : b,
  )
  const isPale = (of: readonly number[]) => Math.min(...of) > Math.max(...of) / 2
  const colour = sizeOf(part) ? made.map((plane) => plane.reduce((sum, v, i) => (part[i] ? sum + v : sum), 0) / sizeOf(part)) : ground
  // Where nothing came but what is like the ground, that may be a thing of its very colour.
  const none = sizeOf(where(alpha.length, (i) => came(i))) < LEAST * sizeOf(hole)
  const enough = DOUBTFUL * sizeOf(hole)
  const places = largest(
    where(alpha.length, (i) => !!maybe[i] || !!dark[i]),
    c,
    enough,
  )
  const doubt = {
    share: none ? 1 : sizeOf(part) / sizeOf(hole),
    colour: [colour[0]!, colour[1]!, colour[2]!] as const,
    lit: isPale(colour),
    gone,
    places,
  }
  if (sure.whole) {
    const shade = sure.shades && (await distance(sure.shades, c, KEYED.aside * c.unit))
    const things = largest(
      where(alpha.length, (i) => !!places[i] && !(shade && shade[i]! <= KEYED.aside * c.unit)),
      c,
      enough,
    )
    const off = await distance(things, c, KEYED.edge * c.unit)
    const held = sizeOf(things) >= enough
    for (let i = 0; held && i < off.length; i++) {
      if (off[i]! > KEYED.edge * c.unit || alpha[i]! >= 240 || !hole[i] || plain[i]) continue
      show[i] = 255
      its[i] = Math.max(0, hue(i, made))
      for (const [n, plane] of inner.entries()) plane[i] = made[n]![i]!
    }
  }
  return { show, differs, ground: local, inner, hue: its, doubt }
}

/** How much of the picture shows inside the `hole`, going by what is round it; undefined when all of it does or there is no hole. */
async function shown(c: Compared, hole: Mask | null): Promise<{ hole: Mask; alpha: Plane } | undefined> {
  if (!hole || !c.alpha) return undefined
  // Just outside it, as its tone is read, but off its edge, where what was marked may still show a little.
  const away = await distance(hole, c, BAND[1] * c.unit)
  const { alpha } = c
  const known = where(away.length, (i) => away[i]! > 2 * c.unit && away[i]! <= BAND[1] * c.unit)
  const filled = await spread(alpha, known, c)
  let [clear, solid, partly] = [0, 0, 0]
  for (let i = 0; i < known.length; i++) {
    if (!known[i]) continue
    if (alpha[i]! < 16) clear++
    else if (alpha[i]! < 240) partly++
    else solid++
  }
  // Cut at half where an outline goes on through the hole, as in `shaped`: a soft one would show the ground as a veil.
  if (!isOutline(clear, solid, partly)) return { hole, alpha: filled }
  const half = filled.map((v) => (v < 128 ? 0 : 255))
  return { hole, alpha: await blur(half, c, 1) }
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
  shows?: { hole: Mask; alpha: Plane; ground?: Plane[] | undefined; inner?: Plane[] | undefined; hue?: Plane | undefined },
  least = false,
): Promise<Bitmap> {
  const { width, height } = kept
  const { data } = await copied(kept)
  const ground = shows?.ground
  const key = ground ? keyOf(ground.map((plane) => plane[0]!)) : 0
  const pixel = [0, 0, 0]
  const [sx, sy] = [c.width / width, c.height / height]
  const [across, down] = [between(width, sx, 1, c.width), between(height, sy, 1, c.height)]
  const [far, deep] = tone ? [between(width, sx, tone.cell, tone.width), between(height, sy, tone.cell, tone.height)] : [across, down]
  // Nothing changes outside the box of what is taken, which in a large photo is most of it.
  const box = edge
    ? boxOf(
        where(edge.length, (i) => edge[i]! > 0),
        c,
        1,
      )
    : { x: 0, y: 0, width: c.width, height: c.height }
  if (!box) return { width, height, data }
  const [left, right] = [Math.floor(box.x / sx), Math.min(width, Math.ceil((box.x + box.width) / sx))]
  const [top, bottom] = [Math.floor(box.y / sy), Math.min(height, Math.ceil((box.y + box.height) / sy))]
  await inBands(bottom - top, right - left, (first, end) => {
    for (let y = top + first; y < top + end; y++) {
      const row = Math.floor((y + 0.5) * sy) * c.width
      for (let x = left; x < right; x++) {
        const e = edge ? read(edge, c.width, across, x, down, y) : 1
        if (e === 0) continue
        const i = (y * width + x) * 4
        const own = kept.data[i + 3]!
        const filled = shows?.hole[row + Math.floor((x + 0.5) * sx)] ? read(shows.alpha, c.width, across, x, down, y) : own
        const all = own * (1 - e) + (least ? Math.max(own, filled) : filled) * e
        // Each colour counts by how much of it shows, or the one a see-through pixel has in the file would be a dark rim.
        const share = all > 0 ? 1 - (own * (1 - e)) / all : e
        if (shows && ground) {
          // Out goes the ground that shows through, and of what is left the hue it threw on the thing, but what was there before.
          const through = Math.min(0.95, 1 - filled / 255)
          for (let n = 0; n < 3; n++) {
            const clean = (made.data[i + n]! - through * read(ground[n]!, c.width, across, x, down, y)) / (1 - through)
            // The less of the thing there is, the less its colour can be told from what is left.
            pixel[n] = clean + (read(shows.inner![n]!, c.width, across, x, down, y) - clean) * smooth(Math.min(1, 2 * through))
          }
          const had = Math.max(
            read(shows.hue!, c.width, across, x, down, y),
            own < 240 ? 0 : above(key, kept.data[i]!, kept.data[i + 1]!, kept.data[i + 2]!),
          )
          pixel[key]! -= Math.max(0, above(key, pixel[0]!, pixel[1]!, pixel[2]!) - had)
        } else for (let n = 0; n < 3; n++) pixel[n] = made.data[i + n]!
        for (let n = 0; n < 3; n++) {
          const drawn = pixel[n]! + (tone ? read(tone.planes[n]!, tone.width, far, x, deep, y) : 0)
          data[i + n] = Math.max(0, Math.min(255, Math.round(kept.data[i + n]! * (1 - share) + drawn * share)))
        }
        data[i + 3] = Math.round(all)
      }
    }
  })
  return { width, height, data }
}
