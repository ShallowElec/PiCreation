/**
 * Running one edit step on a picture, and the pixel work on raw bitmaps: crop, turn, tone, padding, masks, blending.
 * What the engine draws goes through the redraw service (redraw.ts), which composites with the helpers here. Decoding,
 * encoding and resizing are passed in as a codec (sharp's, in codec.ts), so the pixel work is tested on plain arrays.
 */
import type { Redrawn, RedrawSpec } from './redraw'
import { cropBox, outputSize, type Box, type Edit, type Size } from './shared/steps'

/** Raw pixels, four bytes each in R, G, B, A order. */
export interface Bitmap {
  width: number
  height: number
  data: Uint8Array
}

export interface Codec {
  /** Decodes a picture file. */
  read(path: string): Promise<Bitmap>
  /** Encodes as PNG. */
  encode(bitmap: Bitmap): Promise<Uint8Array>
  /** Resizes with the best quality there is. */
  resize(bitmap: Bitmap, width: number, height: number): Promise<Bitmap>
}

interface EditTools {
  codec: Codec
  /** Decodes one of the project's assets, such as an inpaint mask. */
  asset(id: string): Promise<Bitmap>
  /** The redraw service, drawing with the model of the step's picture. */
  redraw(spec: RedrawSpec): Promise<Redrawn[]>
  /** What to draw when the step does not say: the picture's own description. */
  prompt: string
}

/**
 * How far, in pixels, an extended picture's new area fades into the original, so the seam does not show: a share of
 * the picture's shorter side, since a fixed width that blends a small picture shows as a hard line on a large one. 6 %:
 * at 3 % the band still showed as a faint change of texture once the picture was upscaled afterwards.
 */
export const feather = (input: Size): number => Math.max(32, Math.round(0.06 * Math.min(input.width, input.height)))

/** A step that has the engine redraw its picture. */
export type Redraw = Exclude<Edit, { kind: 'adjust' }>

/**
 * What the engine call of `step` asks for, `prompt` being the picture's own description, and whether a mask limits it:
 * an upscale redraws all of its picture, the others only what their mask lets through.
 */
export function engineAsk(step: Redraw, prompt: string): { prompt: string; strength: number; seed: number | null; masked: boolean } {
  switch (step.kind) {
    case 'upscale':
      return { prompt: prompt || DETAIL, strength: step.strength, seed: step.seed, masked: false }
    case 'inpaint':
      return { prompt: step.prompt || prompt, strength: step.strength, seed: step.seed, masked: true }
    case 'outpaint':
      return { prompt: step.prompt || prompt, strength: 1, seed: step.seed, masked: true }
  }
}

/** Whether a step has the engine draw: an upscale that adds no detail only resizes. */
export const draws = (step: Redraw): boolean => step.kind !== 'upscale' || step.strength > 0

/**
 * Where a step that draws has the engine draw on its output-sized picture, white over black: the painted area of an
 * inpaint, the new border of an extension, or null for all of an upscale.
 */
export async function stepMask(step: Redraw, input: Size, tools: Pick<EditTools, 'codec' | 'asset'>): Promise<Bitmap | null> {
  switch (step.kind) {
    case 'upscale':
      return null
    case 'inpaint':
      if (!step.mask) throw new Error('尚未涂抹需要重绘的区域')
      return sized(tools.codec, gray(await tools.asset(step.mask)), input)
    case 'outpaint':
      return seam(input, step.pad, outputSize(step, input), feather(input))
  }
}

/** Runs one step on `input`. */
export async function runEdit(step: Edit, input: Bitmap, tools: EditTools): Promise<Redrawn> {
  if (step.kind === 'adjust') return { bitmap: adjust(input, step) }
  const canvas = outputSize(step, input)
  const picture = step.kind === 'outpaint' ? extend(input, step.pad, canvas) : await sized(tools.codec, input, canvas)
  if (!draws(step)) return { bitmap: picture }
  const { masked: _, ...ask } = engineAsk(step, tools.prompt)
  const [drawn] = await tools.redraw({ input: picture, mask: await stepMask(step, input, tools), ...ask })
  if (!drawn) throw new Error('重绘没有画出图片')
  return drawn
}

/**
 * What an upscale that adds detail asks for when the picture has no description of its own (an imported one): only
 * sharper detail, nothing new.
 */
const DETAIL = 'high quality, sharp focus, fine detail'

/** `b` at the top left of a picture of `size`, the rest filled by stretching its right and bottom edges. */
export const padded = (b: Bitmap, size: Size): Bitmap =>
  b.width === size.width && b.height === size.height ? b : extend(b, { left: 0, top: 0, right: 0, bottom: 0 }, size)

/** The top-left `size` of `b`: a padded picture cut back. */
export function cut(b: Bitmap, size: Size): Bitmap {
  if (b.width === size.width && b.height === size.height) return b
  const data = new Uint8Array(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) data.set(b.data.subarray(y * b.width * 4, (y * b.width + size.width) * 4), y * size.width * 4)
  return { width: size.width, height: size.height, data }
}

const sized = async (codec: Codec, b: Bitmap, size: Size) =>
  b.width === size.width && b.height === size.height ? b : codec.resize(b, size.width, size.height)

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))

/** A mask read from any picture: its red channel (white strokes on transparent read as white), opaque gray. */
function gray(b: Bitmap): Bitmap {
  const data = new Uint8Array(b.data.length)
  for (let i = 0; i < data.length; i += 4) {
    data.fill(b.data[i] ?? 0, i, i + 3)
    data[i + 3] = 255
  }
  return { ...b, data }
}

/**
 * `drawn` where `mask` is white and `kept` where it is black, mixed between. The engine only tells white from black,
 * so this is what makes a soft edge soft, and keeps the untouched area exactly as it was.
 */
export function blend(kept: Bitmap, drawn: Bitmap, mask: Bitmap): Bitmap {
  if (drawn.width !== kept.width || drawn.height !== kept.height) {
    throw new Error(`引擎画出的图是 ${drawn.width}×${drawn.height}，要的是 ${kept.width}×${kept.height}`)
  }
  const data = new Uint8Array(kept.data.length)
  for (let i = 0; i < data.length; i++) {
    const m = (mask.data[i - (i % 4)] ?? 0) / 255
    data[i] = clamp((kept.data[i] ?? 0) * (1 - m) + (drawn.data[i] ?? 0) * m)
  }
  return { ...kept, data }
}

/**
 * `drawn` with its tone moved onto `kept`'s. A redraw comes back a few levels lighter or darker than the picture even
 * where the mask kept it (the VAE's round trip), and what it draws new follows that tone, so blending it into the exact
 * picture leaves a step at the seam that a feather cannot hide. The offset is measured on a coarse grid where the mask
 * keeps the picture, spread smoothly over the cells it redraws, and added to all of the redraw.
 */
export function matchTone(kept: Bitmap, drawn: Bitmap, mask: Bitmap): Bitmap {
  const { width: w, height: h } = kept
  const cell = Math.max(8, Math.round(Math.min(w, h) / 24))
  const [gw, gh] = [Math.ceil(w / cell), Math.ceil(h / cell)]
  const sum = new Float64Array(gw * gh * 3)
  const weight = new Float64Array(gw * gh)
  const area = new Float64Array(gw * gh)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const g = Math.floor(y / cell) * gw + Math.floor(x / cell)
      const k = 1 - (mask.data[i] ?? 0) / 255
      area[g] = (area[g] ?? 0) + 1
      weight[g] = (weight[g] ?? 0) + k
      for (let c = 0; c < 3; c++) sum[g * 3 + c] = (sum[g * 3 + c] ?? 0) + k * ((kept.data[i + c] ?? 0) - (drawn.data[i + c] ?? 0))
    }
  }
  // A cell mostly kept knows its offset; the others take the average of their neighbours until it settles, which
  // carries the offsets along the seam smoothly into the redrawn area.
  const known = Array.from(weight, (k, g) => k >= 0.5 * (area[g] ?? 1))
  if (!known.includes(true)) return drawn
  const offset = new Float64Array(gw * gh * 3)
  const mean = [0, 0, 0]
  let cells = 0
  for (let g = 0; g < gw * gh; g++) {
    if (!known[g]) continue
    cells++
    for (let c = 0; c < 3; c++) {
      offset[g * 3 + c] = (sum[g * 3 + c] ?? 0) / (weight[g] ?? 1)
      mean[c] = (mean[c] ?? 0) + (offset[g * 3 + c] ?? 0)
    }
  }
  for (let g = 0; g < gw * gh; g++) if (!known[g]) for (let c = 0; c < 3; c++) offset[g * 3 + c] = (mean[c] ?? 0) / cells
  for (let round = 0; round < 4 * (gw + gh); round++) {
    for (let g = 0; g < gw * gh; g++) {
      if (known[g]) continue
      const [gx, gy] = [g % gw, Math.floor(g / gw)]
      const near = [gx > 0 ? g - 1 : -1, gx < gw - 1 ? g + 1 : -1, gy > 0 ? g - gw : -1, gy < gh - 1 ? g + gw : -1].filter((n) => n >= 0)
      for (let c = 0; c < 3; c++) offset[g * 3 + c] = near.reduce((s, n) => s + (offset[n * 3 + c] ?? 0), 0) / near.length
    }
  }
  // Between cell centres the offset is interpolated, so it has no edges of its own.
  const data = new Uint8Array(drawn.data)
  for (let y = 0; y < h; y++) {
    const fy = Math.max(0, Math.min(gh - 1, y / cell - 0.5))
    const [y0, ty] = [Math.floor(fy), fy - Math.floor(fy)]
    const y1 = Math.min(gh - 1, y0 + 1)
    for (let x = 0; x < w; x++) {
      const fx = Math.max(0, Math.min(gw - 1, x / cell - 0.5))
      const [x0, tx] = [Math.floor(fx), fx - Math.floor(fx)]
      const x1 = Math.min(gw - 1, x0 + 1)
      const i = (y * w + x) * 4
      for (let c = 0; c < 3; c++) {
        const at = (gx: number, gy: number) => offset[(gy * gw + gx) * 3 + c] ?? 0
        const top = at(x0, y0) * (1 - tx) + at(x1, y0) * tx
        const bottom = at(x0, y1) * (1 - tx) + at(x1, y1) * tx
        data[i + c] = clamp((drawn.data[i + c] ?? 0) + top * (1 - ty) + bottom * ty)
      }
    }
  }
  return { ...drawn, data }
}

type Pad = Extract<Edit, { kind: 'outpaint' }>['pad']

/**
 * `input` placed `pad.left`, `pad.top` into a picture of `size`, the new area filled by stretching the edge pixels
 * outward: enough for the engine, which draws that area anew, to see which colours meet it.
 */
export function extend(input: Bitmap, pad: Pad, size: Size): Bitmap {
  const data = new Uint8Array(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) {
    const sy = Math.max(0, Math.min(input.height - 1, y - pad.top))
    for (let x = 0; x < size.width; x++) {
      const sx = Math.max(0, Math.min(input.width - 1, x - pad.left))
      const from = (sy * input.width + sx) * 4
      data.set(input.data.subarray(from, from + 4), (y * size.width + x) * 4)
    }
  }
  return { ...size, data }
}

/**
 * The mask of an extended picture: white over the new area, fading to black `feather` pixels into the original from
 * each edge that was extended.
 */
export function seam(input: Size, pad: Pad, size: Size, feather: number): Bitmap {
  const right = size.width - pad.left - input.width
  const bottom = size.height - pad.top - input.height
  const data = new Uint8Array(size.width * size.height * 4)
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const [ix, iy] = [x - pad.left, y - pad.top]
      let v = 255
      if (ix >= 0 && iy >= 0 && ix < input.width && iy < input.height) {
        const d = Math.min(
          pad.left > 0 ? ix : Infinity,
          pad.top > 0 ? iy : Infinity,
          right > 0 ? input.width - 1 - ix : Infinity,
          bottom > 0 ? input.height - 1 - iy : Infinity,
        )
        v = clamp(255 * Math.max(0, 1 - d / feather))
      }
      const i = (y * size.width + x) * 4
      data.fill(v, i, i + 3)
      data[i + 3] = 255
    }
  }
  return { ...size, data }
}

type Adjust = Extract<Edit, { kind: 'adjust' }>

/** Crops, turns, mirrors and tones, in that order. */
export function adjust(input: Bitmap, e: Omit<Adjust, 'kind'>): Bitmap {
  let b = e.crop ? crop(input, cropBox(e.crop, input)) : input
  if (e.rotate) b = turn(b, e.rotate)
  if (e.flip) b = mirror(b)
  return e.brightness || e.contrast || e.saturation ? tone(b, e) : b
}

/** Picks pixels by where they land: `at(x, y)` is the source pixel of output pixel x, y. */
function remap(b: Bitmap, width: number, height: number, at: (x: number, y: number) => [number, number]): Bitmap {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [sx, sy] = at(x, y)
      const from = (sy * b.width + sx) * 4
      data.set(b.data.subarray(from, from + 4), (y * width + x) * 4)
    }
  }
  return { width, height, data }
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

/** A mask's red channel as numbers, and back to an opaque gray mask. */
const values = (mask: Bitmap) => Float32Array.from({ length: mask.width * mask.height }, (_, i) => mask.data[i * 4] ?? 0)
function grayOf(v: Float32Array, size: Size): Bitmap {
  const data = new Uint8Array(v.length * 4)
  for (let i = 0; i < v.length; i++) {
    data.fill(clamp(v[i] ?? 0), i * 4, i * 4 + 3)
    data[i * 4 + 3] = 255
  }
  return { width: size.width, height: size.height, data }
}

/** Runs `filter` over each row of a `size` grid of values, then over each column. */
function separable(v: Float32Array, size: Size, filter: (line: Float32Array) => Float32Array): Float32Array {
  const { width: w, height: h } = size
  for (let y = 0; y < h; y++) v.set(filter(v.subarray(y * w, (y + 1) * w)), y * w)
  const column = new Float32Array(h)
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) column[y] = v[y * w + x] ?? 0
    filter(column).forEach((value, y) => (v[y * w + x] = value))
  }
  return v
}

/** `mask` with its white grown by `r` pixels each way: the most within a square of 2r + 1 around each pixel. */
export function grown(mask: Bitmap, r: number): Bitmap {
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
  return grayOf(separable(values(mask), mask, most), mask)
}

/** `mask` blurred over about `r` pixels each way: a box of half that, twice, which is a smooth tent. */
export function blurred(mask: Bitmap, r: number): Bitmap {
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
  return grayOf(
    separable(values(mask), mask, (line) => mean(mean(line))),
    mask,
  )
}

/** Turns clockwise. */
function turn(b: Bitmap, degrees: 90 | 180 | 270): Bitmap {
  const { width: w, height: h } = b
  if (degrees === 180) return remap(b, w, h, (x, y) => [w - 1 - x, h - 1 - y])
  if (degrees === 90) return remap(b, h, w, (x, y) => [y, h - 1 - x])
  return remap(b, h, w, (x, y) => [w - 1 - y, x])
}

const mirror = (b: Bitmap) => remap(b, b.width, b.height, (x, y) => [b.width - 1 - x, y])

/**
 * Saturation moves each colour from its luma (-1 is gray, 1 twice as far), contrast from mid-gray (-1 is flat, 1
 * twice as steep), and brightness adds up to half the range either way.
 */
function tone(b: Bitmap, e: Pick<Adjust, 'brightness' | 'contrast' | 'saturation'>): Bitmap {
  const data = new Uint8Array(b.data)
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, bl] = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0]
    const luma = 0.299 * r + 0.587 * g + 0.114 * bl
    for (let k = 0; k < 3; k++) {
      const c = luma + ((data[i + k] ?? 0) - luma) * (1 + e.saturation)
      data[i + k] = clamp((c - 128) * (1 + e.contrast) + 128 + 128 * e.brightness)
    }
  }
  return { ...b, data }
}
