/**
 * The pixel work of the basic steps, on raw bitmaps: the sizes each step makes, an extended picture and the mask of its
 * new border, and crop, turn, mirror and tone. Decoding and encoding are the app's (`ctx.image`), so this is plain
 * arithmetic on arrays.
 */
import type { Bitmap } from '@picreation/plugin-api'

export interface Size {
  width: number
  height: number
}

export interface Box extends Size {
  x: number
  y: number
}

/** Pixels added on each side. */
export interface Pad {
  left: number
  top: number
  right: number
  bottom: number
}

/** The part of a picture kept, as shares of its width and height. */
interface Crop {
  x: number
  y: number
  w: number
  h: number
}

export interface Adjust {
  crop: Crop | null
  /** Clockwise, in degrees. */
  rotate: 0 | 90 | 180 | 270
  flip: boolean
  /** -1–1 each; 0 leaves the picture as it is. */
  brightness: number
  contrast: number
  saturation: number
}

/** The engine draws at sizes that are multiples of 16. */
const up16 = (n: number) => Math.max(16, Math.ceil(n / 16) * 16)

/** The size an upscale by `factor` makes, exactly. */
export const upscaled = (factor: number, input: Size): Size => ({
  width: Math.max(1, Math.round(input.width * factor)),
  height: Math.max(1, Math.round(input.height * factor)),
})

/**
 * The size an extension by `pad` makes: out to the engine's grid of 16 on the right and bottom, as when the engine drew
 * the whole picture, so the user gets at least the border they dragged.
 */
export const extended = (pad: Pad, input: Size): Size => ({
  width: up16(input.width + pad.left + pad.right),
  height: up16(input.height + pad.top + pad.bottom),
})

/** The pixels a crop keeps of a picture of `input`'s size: at least one, and never past its edges. */
function cropBox(c: Crop, input: Size): Size & { x: number; y: number } {
  const x = Math.min(input.width - 1, Math.round(c.x * input.width))
  const y = Math.min(input.height - 1, Math.round(c.y * input.height))
  const width = Math.max(1, Math.min(input.width - x, Math.round(c.w * input.width)))
  const height = Math.max(1, Math.min(input.height - y, Math.round(c.h * input.height)))
  return { x, y, width, height }
}

/** The size an adjustment makes: the crop's, turned when it turns a quarter. */
export function adjusted(e: Pick<Adjust, 'crop' | 'rotate'>, input: Size): Size {
  const { width, height } = e.crop ? cropBox(e.crop, input) : input
  return e.rotate === 90 || e.rotate === 270 ? { width: height, height: width } : { width, height }
}

/**
 * How far, in pixels, an extended picture's new area fades into the original, so the seam does not show: a share of
 * the picture's shorter side, since a fixed width that blends a small picture shows as a hard line on a large one. 6 %:
 * at 3 % the band still showed as a faint change of texture once the picture was upscaled afterwards.
 */
export const feather = (input: Size): number => Math.max(32, Math.round(0.06 * Math.min(input.width, input.height)))

const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))

/**
 * `input` placed `pad.left`, `pad.top` into a picture of `size`, the new area filled by stretching the edge pixels
 * outward: enough for the engine, which draws that area anew, to see which colours meet it.
 */
export function extend(input: Bitmap, pad: Pad, size: Size): Bitmap {
  return remap(input, size.width, size.height, (x, y) => [
    Math.max(0, Math.min(input.width - 1, x - pad.left)),
    Math.max(0, Math.min(input.height - 1, y - pad.top)),
  ])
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

/**
 * The box of what `seam` does not leave black, without drawing it: the new area and the fade into the picture. That is
 * the region a redraw through the mask draws, so a plan can price it. Null when nothing was extended.
 */
export function seamBox(input: Size, pad: Pad, size: Size, feather: number): Box | null {
  const right = size.width - pad.left - input.width
  const bottom = size.height - pad.top - input.height
  // How far into the picture the fade is still above black once rounded to a byte.
  let reach = 0
  while (reach < feather && clamp(255 * (1 - reach / feather)) > 0) reach++
  // What stays black: the picture, less the fade along each extended edge. All around it is redrawn.
  const left = pad.left + (pad.left > 0 ? reach : 0)
  const top = pad.top + (pad.top > 0 ? reach : 0)
  const end = { x: pad.left + input.width - (right > 0 ? reach : 0), y: pad.top + input.height - (bottom > 0 ? reach : 0) }
  if (left >= end.x || top >= end.y) return { x: 0, y: 0, ...size }
  const across = left > 0 || end.x < size.width
  const down = top > 0 || end.y < size.height
  if (!across && !down) return null
  // A strip on the left or right spans the full height, one on the top or bottom the full width.
  const x = down || left > 0 ? 0 : end.x
  const y = across || top > 0 ? 0 : end.y
  const x2 = down || end.x < size.width ? size.width : left
  const y2 = across || end.y < size.height ? size.height : top
  return { x, y, width: x2 - x, height: y2 - y }
}

/** A mask read from any picture: its red channel (white strokes on transparent read as white), opaque gray. */
export function gray(b: Bitmap): Bitmap {
  const data = new Uint8Array(b.data.length)
  for (let i = 0; i < data.length; i += 4) {
    data.fill(b.data[i] ?? 0, i, i + 3)
    data[i + 3] = 255
  }
  return { ...b, data }
}

/** Crops, turns, mirrors and tones, in that order. */
export function adjust(input: Bitmap, e: Adjust): Bitmap {
  let b = input
  if (e.crop) {
    const box = cropBox(e.crop, input)
    b = remap(input, box.width, box.height, (x, y) => [box.x + x, box.y + y])
  }
  if (e.rotate) b = turn(b, e.rotate)
  if (e.flip) b = remap(b, b.width, b.height, (x, y) => [b.width - 1 - x, y])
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

/** Turns clockwise. */
function turn(b: Bitmap, degrees: 90 | 180 | 270): Bitmap {
  const { width: w, height: h } = b
  if (degrees === 180) return remap(b, w, h, (x, y) => [w - 1 - x, h - 1 - y])
  if (degrees === 90) return remap(b, h, w, (x, y) => [y, h - 1 - x])
  return remap(b, h, w, (x, y) => [w - 1 - y, x])
}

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
