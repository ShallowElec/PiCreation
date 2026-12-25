/**
 * The pixel work of the redraw service (redraw.ts) on raw bitmaps: padding to the engine's grid, crop and paste,
 * masks grown and blurred, the tone match and the blend that put what the engine drew back into the picture. Decoding,
 * encoding and resizing are passed in as a codec (sharp's, in codec.ts), so the pixel work is tested on plain arrays.
 */
import { setImmediate as turn } from 'node:timers/promises'
import type { Box, Size } from './shared/steps'

/** Raw pixels, four bytes each in R, G, B, A order. */
export interface Bitmap {
  width: number
  height: number
  data: Uint8Array
}

export interface Codec {
  /** Decodes a picture file as it shows: a camera held upright stores its pictures on their side, with how to turn them. */
  read(path: string): Promise<Bitmap>
  /** Encodes as PNG. */
  encode(bitmap: Bitmap): Promise<Uint8Array>
  /** Resizes with the best quality there is. */
  resize(bitmap: Bitmap, width: number, height: number): Promise<Bitmap>
}

/** `b` at the top left of a picture of `size`, the rest filled by stretching its right and bottom edges. */
export function padded(b: Bitmap, size: Size): Bitmap {
  if (b.width === size.width && b.height === size.height) return b
  const data = new Uint8Array(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) {
    const from = Math.min(b.height - 1, y) * b.width * 4
    for (let x = 0; x < size.width; x++) {
      const at = from + Math.min(b.width - 1, x) * 4
      data.set(b.data.subarray(at, at + 4), (y * size.width + x) * 4)
    }
  }
  return { ...size, data }
}

/** The top-left `size` of `b`: a padded picture cut back. */
export function cut(b: Bitmap, size: Size): Bitmap {
  if (b.width === size.width && b.height === size.height) return b
  const data = new Uint8Array(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) data.set(b.data.subarray(y * b.width * 4, (y * b.width + size.width) * 4), y * size.width * 4)
  return { width: size.width, height: size.height, data }
}

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))

/**
 * Goes over `count` lines of `length` pixels in bands of an eighth of a megapixel, with a turn for whatever else waits after
 * each: the kernel does this work on its one thread, where all of a photo at once would hold up everything for seconds.
 */
export async function inBands(count: number, length: number, work: (from: number, to: number) => void): Promise<void> {
  const band = Math.ceil(2 ** 17 / length)
  for (let at = 0; at < count; at += band) {
    work(at, Math.min(count, at + band))
    await turn()
  }
}

/**
 * `drawn` where `mask` is white and `kept` where it is black, mixed between. The engine only tells white from black,
 * so this is what makes a soft edge soft, and keeps the untouched area exactly as it was.
 */
export async function blend(kept: Bitmap, drawn: Bitmap, mask: Bitmap): Promise<Bitmap> {
  if (drawn.width !== kept.width || drawn.height !== kept.height) {
    throw new Error(`引擎画出的图是 ${drawn.width}×${drawn.height}，要的是 ${kept.width}×${kept.height}`)
  }
  const data = new Uint8Array(kept.data)
  await inBands(kept.height, kept.width, (from, to) => {
    for (let i = from * kept.width * 4; i < to * kept.width * 4; i += 4) {
      const m = (mask.data[i] ?? 0) / 255
      if (m === 0) continue
      const old = (kept.data[i + 3] ?? 0) * (1 - m)
      const alpha = old + (drawn.data[i + 3] ?? 0) * m
      // Each colour counts by how much of it shows, or the one a see-through pixel has in the file would be a dark rim.
      const share = alpha > 0 ? old / alpha : 1 - m
      for (let c = i; c < i + 3; c++) data[c] = Math.round((kept.data[c] ?? 0) * share + (drawn.data[c] ?? 0) * (1 - share))
      data[i + 3] = Math.round(alpha)
    }
  })
  return { ...kept, data }
}

/** The side of a cell of the grid a picture's tone is measured on: some 24 × 24 cells, whatever the picture's shape. */
export const toneCell = ({ width, height }: Size) => Math.max(8, Math.round(Math.sqrt(width * height) / 24))

/**
 * `drawn` with its tone moved onto `kept`'s. A redraw comes back a few levels lighter or darker than the picture even
 * where the mask kept it (the VAE's round trip), and what it draws new follows that tone, so blending it into the exact
 * picture leaves a step at the seam that a feather cannot hide. The offset is measured on a coarse grid where the mask
 * keeps the picture, spread smoothly over the cells it redraws, and added to all of the redraw. `channels` are those
 * moved: with the alpha (3) among them, what is drawn lets the ground through as what is round it does. A kept pixel
 * counts by how much of it shows: an engine that reads colours alone was given white where the picture is see-through,
 * not the colours its file has there.
 */
export async function matchTone(kept: Bitmap, drawn: Bitmap, mask: Bitmap, channels = [0, 1, 2]): Promise<Bitmap> {
  const data = new Uint8Array(drawn.data)
  for (const c of channels) await matchChannel(kept, drawn, mask, c, data)
  return { ...drawn, data }
}

async function matchChannel(kept: Bitmap, drawn: Bitmap, mask: Bitmap, c: number, into: Uint8Array): Promise<void> {
  const { width: w, height: h } = kept
  const cell = toneCell(kept)
  const [gw, gh] = [Math.ceil(w / cell), Math.ceil(h / cell)]
  const sum = new Float64Array(gw * gh)
  const weight = new Float64Array(gw * gh)
  const area = new Float64Array(gw * gh)
  await inBands(h, w, (from, to) => {
    for (let y = from; y < to; y++) {
      const cells = Math.floor(y / cell) * gw
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        const g = cells + Math.floor(x / cell)
        const k = (1 - (mask.data[i] ?? 0) / 255) * (c < 3 ? (kept.data[i + 3] ?? 0) / 255 : 1)
        area[g] = (area[g] ?? 0) + 1
        weight[g] = (weight[g] ?? 0) + k
        sum[g] = (sum[g] ?? 0) + k * ((kept.data[i + c] ?? 0) - (drawn.data[i + c] ?? 0))
      }
    }
  })
  // A cell mostly kept knows its offset; the others take the average of their neighbours until it settles, which
  // carries the offsets along the seam smoothly into the redrawn area.
  const known = Array.from(weight, (k, g) => k > 0 && k >= 0.5 * (area[g] ?? 0))
  const cells = known.filter(Boolean).length
  if (!cells) return
  const offset = sum.map((s, g) => (known[g] ? s / (weight[g] ?? 1) : 0))
  const mean = offset.reduce((a, b) => a + b, 0) / cells
  for (let g = 0; g < gw * gh; g++) if (!known[g]) offset[g] = mean
  for (let round = 0; round < 4 * (gw + gh); round++) {
    for (let g = 0; g < gw * gh; g++) {
      if (known[g]) continue
      // Beyond the picture's edge a cell is its own neighbour.
      const gx = g % gw
      const across = (offset[gx > 0 ? g - 1 : g] ?? 0) + (offset[gx < gw - 1 ? g + 1 : g] ?? 0)
      const down = (offset[g >= gw ? g - gw : g] ?? 0) + (offset[g + gw < gw * gh ? g + gw : g] ?? 0)
      offset[g] = (across + down) / 4
    }
  }
  // Between cell centres the offset is interpolated, so it has no edges of its own.
  await inBands(h, w, (from, to) => {
    for (let y = from; y < to; y++) {
      const fy = Math.max(0, Math.min(gh - 1, y / cell - 0.5))
      const ty = fy - Math.floor(fy)
      const upper = Math.floor(fy) * gw
      const lower = Math.min(gh - 1, Math.floor(fy) + 1) * gw
      for (let x = 0; x < w; x++) {
        const fx = Math.max(0, Math.min(gw - 1, x / cell - 0.5))
        const x0 = Math.floor(fx)
        const tx = fx - x0
        const x1 = Math.min(gw - 1, x0 + 1)
        const top = (offset[upper + x0] ?? 0) * (1 - tx) + (offset[upper + x1] ?? 0) * tx
        const bottom = (offset[lower + x0] ?? 0) * (1 - tx) + (offset[lower + x1] ?? 0) * tx
        const i = (y * w + x) * 4 + c
        into[i] = clamp((drawn.data[i] ?? 0) + top * (1 - ty) + bottom * ty)
      }
    }
  })
}

/** `b` with pixels of its own to write on. */
export async function copied(b: Bitmap): Promise<Bitmap> {
  const data = new Uint8Array(b.data.length)
  await inBands(b.height, b.width, (from, to) => data.set(b.data.subarray(from * b.width * 4, to * b.width * 4), from * b.width * 4))
  return { ...b, data }
}

/** The pixels of `b` inside `box`. */
export function crop(b: Bitmap, box: Box): Bitmap {
  const data = new Uint8Array(box.width * box.height * 4)
  for (let y = 0; y < box.height; y++) {
    const from = ((box.y + y) * b.width + box.x) * 4
    data.set(b.data.subarray(from, from + box.width * 4), y * box.width * 4)
  }
  return { width: box.width, height: box.height, data }
}

/**
 * Puts `b` into `into` at `at`, in place. Its first `fade.left` columns and `fade.top` rows fade in linearly over what
 * is there, so a tile drawn over the edge of its neighbours leaves no seam.
 */
export function paste(into: Bitmap, b: Bitmap, at: { x: number; y: number }, fade: { left: number; top: number }): void {
  const ramp = (i: number, over: number) => (i < over ? (i + 0.5) / over : 1)
  for (let y = 0; y < b.height; y++) {
    const row = ((at.y + y) * into.width + at.x) * 4
    const wy = ramp(y, fade.top)
    // Mixed pixel by pixel only where it fades in; the rest of the row is copied whole.
    const mixed = wy < 1 ? b.width : Math.min(b.width, fade.left)
    for (let x = 0; x < mixed; x++) {
      const w = Math.min(wy, ramp(x, fade.left))
      for (let c = 0; c < 4; c++) {
        const [i, j] = [row + x * 4 + c, (y * b.width + x) * 4 + c]
        into.data[i] = clamp((into.data[i] ?? 0) * (1 - w) + (b.data[j] ?? 0) * w)
      }
    }
    into.data.set(b.data.subarray((y * b.width + mixed) * 4, (y + 1) * b.width * 4), row + mixed * 4)
  }
}

/** `mask` in black and white alone: white wherever it is not black, or at least `least`. */
export async function solid(mask: Bitmap, least = 1): Promise<Bitmap> {
  const data = new Uint8Array(mask.data.length)
  await inBands(mask.height, mask.width, (from, to) => {
    for (let i = from * mask.width * 4; i < to * mask.width * 4; i += 4) {
      data[i] = data[i + 1] = data[i + 2] = (mask.data[i] ?? 0) >= least ? 255 : 0
      data[i + 3] = 255
    }
  })
  return { ...mask, data }
}

/** `b`'s alpha as a gray picture of its own. */
export async function shapeOf(b: Bitmap): Promise<Bitmap> {
  const data = new Uint8Array(b.data.length)
  await inBands(b.height, b.width, (from, to) => {
    for (let i = from * b.width * 4; i < to * b.width * 4; i += 4) {
      data[i] = data[i + 1] = data[i + 2] = b.data[i + 3] ?? 0
      data[i + 3] = 255
    }
  })
  return { ...b, data }
}

/**
 * `b` with nothing see-through: there the nearest colours of what shows go on. On any other ground a model that fills in
 * across the outline of a cut-out draws a rim of that ground along it.
 */
export async function spread(b: Bitmap): Promise<Bitmap> {
  const { width: w, height: h } = b
  const data = new Uint8Array(b.data)
  const away = new Uint32Array(w * h)
  const take = (i: number, from: number) => {
    const further = (away[from] ?? 0) + 1
    if (further >= (away[i] ?? 0)) return
    away[i] = further
    for (let c = 0; c < 3; c++) data[i * 4 + c] = data[from * 4 + c] ?? 0
  }
  // Once down and once up the picture, each pixel from the two just gone over, brings every colour as far as it goes.
  await inBands(h, w, (from, to) => {
    for (let i = from * w; i < to * w; i++) {
      away[i] = (b.data[i * 4 + 3] ?? 0) < 128 ? w + h : 0
      data[i * 4 + 3] = 255
      if (i % w > 0) take(i, i - 1)
      if (i >= w) take(i, i - w)
    }
  })
  await inBands(h, w, (from, to) => {
    for (let i = (h - from) * w - 1; i >= (h - to) * w; i--) {
      if (i % w < w - 1) take(i, i + 1)
      if (i + w < w * h) take(i, i + w)
    }
  })
  return { ...b, data }
}

/** `b` with the alpha gray picture `shape` shows, cut at half, as a soft one would let the ground show as a veil. */
export async function shaped(b: Bitmap, shape: Bitmap): Promise<Bitmap> {
  const half = new Uint8Array(shape.data.length)
  await inBands(b.height, b.width, (from, to) => {
    for (let i = from * b.width * 4; i < to * b.width * 4; i += 4) half[i] = (shape.data[i] ?? 0) < 128 ? 0 : 255
  })
  const edge = await blurred({ ...shape, data: half }, 1)
  const data = new Uint8Array(b.data)
  await inBands(b.height, b.width, (from, to) => {
    for (let i = from * b.width * 4; i < to * b.width * 4; i += 4) data[i + 3] = edge.data[i] ?? 0
  })
  return { ...b, data }
}

/**
 * Whether the outline of a cut-out runs into what `gone` marks of `b`: within `reach` pixels round it some of `b` is
 * see-through and some is not, with little between the two, which smoke or a veil has.
 */
export async function outlined(b: Bitmap, gone: Bitmap, reach: number): Promise<boolean> {
  let [clear, solid, between] = [0, 0, 0]
  const count = (near: (i: number) => boolean) =>
    inBands(b.height, b.width, (from, to) => {
      for (let i = from * b.width * 4; i < to * b.width * 4; i += 4) {
        if (gone.data[i] || !near(i)) continue
        const alpha = b.data[i + 3] ?? 0
        if (alpha < 16) clear++
        else if (alpha > 239) solid++
        else between++
      }
    })
  // Most pictures have nothing see-through, which is quicker to tell than what is near.
  await count(() => true)
  if (clear === 0 || solid === 0) return false
  ;[clear, solid, between] = [0, 0, 0]
  const ring = await grown(gone, reach)
  await count((i) => !!ring.data[i])
  return isOutline(clear, solid, between)
}

/** Whether some pixels of which `clear` are see-through and `solid` are not lie on an outline, with few `between` the two. */
export const isOutline = (clear: number, solid: number, between: number): boolean => clear > 0 && solid > 0 && 4 * between < clear + solid

/** `mask`, a gray one, with `filter` run over each of its rows, then over each of its columns. */
async function separable(mask: Bitmap, filter: (line: Float32Array) => Float32Array): Promise<Bitmap> {
  const { width: w, height: h } = mask
  const v = new Float32Array(w * h)
  const row = new Float32Array(w)
  await inBands(h, w, (from, to) => {
    for (let y = from; y < to; y++) {
      for (let x = 0; x < w; x++) row[x] = mask.data[(y * w + x) * 4] ?? 0
      v.set(filter(row), y * w)
    }
  })
  const data = new Uint8Array(w * h * 4)
  const column = new Float32Array(h)
  await inBands(w, h, (from, to) => {
    for (let x = from; x < to; x++) {
      for (let y = 0; y < h; y++) column[y] = v[y * w + x] ?? 0
      const out = filter(column)
      for (let y = 0; y < h; y++) {
        const i = (y * w + x) * 4
        data[i] = data[i + 1] = data[i + 2] = clamp(out[y] ?? 0)
        data[i + 3] = 255
      }
    }
  })
  return { width: w, height: h, data }
}

/** `mask` with its white grown by `r` pixels each way: the most within a square of 2r + 1 around each pixel. */
export function grown(mask: Bitmap, r: number): Promise<Bitmap> {
  // A sliding window's maximum, kept as a queue of the positions that may still become it: linear in the line's length
  // whatever `r` is.
  const most = (line: Float32Array) => {
    const out = new Float32Array(line.length)
    const queue = new Int32Array(line.length)
    let [head, tail] = [0, 0]
    for (let i = 0; i < line.length + r; i++) {
      if (i < line.length) {
        while (tail > head && (line[queue[tail - 1] ?? 0] ?? 0) <= (line[i] ?? 0)) tail--
        queue[tail++] = i
      }
      const at = i - r
      if (at < 0) continue
      while ((queue[head] ?? 0) < at - r) head++
      out[at] = line[queue[head] ?? 0] ?? 0
    }
    return out
  }
  return separable(mask, most)
}

/** `mask` blurred over about `r` pixels each way: a box of half that, twice, which is a smooth tent. */
export async function blurred(mask: Bitmap, r: number): Promise<Bitmap> {
  const half = Math.ceil(r / 2)
  if (half === 0) return mask
  const mean = (line: Float32Array) => {
    const out = new Float32Array(line.length)
    // Past its ends a line goes on as its end pixel, so a mask that reaches the edge stays white up to it.
    const at = (i: number) => line[Math.max(0, Math.min(line.length - 1, i))] ?? 0
    let sum = 0
    for (let i = -half; i <= half; i++) sum += at(i)
    for (let i = 0; i < line.length; i++) {
      out[i] = sum / (2 * half + 1)
      sum += at(i + half + 1) - at(i - half)
    }
    return out
  }
  return separable(mask, (line) => mean(mean(line)))
}
