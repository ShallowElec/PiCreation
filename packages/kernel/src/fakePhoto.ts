/** For tests: a photo stored as a camera that was held some way stores it, and what a program sees that only reads pixels. */
import sharp, { type Sharp } from 'sharp'

const COLOURS: Record<string, [number, number, number]> = { R: [255, 0, 0], G: [0, 255, 0], B: [0, 0, 255], W: [255, 255, 255] }

/** The corners of the photo as stored, row by row, for the EXIF orientations 1 to 8. */
const STORED = ['RGBW', 'GRWB', 'WBGR', 'BWRG', 'RBGW', 'GWRB', 'WGBR', 'BRWG']

/** A photo that shows red and green above blue and white, 40×20, stored turned or mirrored with the tag `orientation`. */
export function photo(orientation: number): Sharp {
  const corners = STORED[orientation - 1] ?? ''
  const [width, height] = orientation > 4 ? [20, 40] : [40, 20]
  const pixels = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const corner = corners[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)]
      pixels.set(COLOURS[corner ?? ''] ?? [], (y * width + x) * 3)
    }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).withMetadata({ orientation })
}

/** The size and the corners of picture `file` as its pixels lie, and the tag it carries, 1 for upright. */
export async function lies(file: string | Uint8Array): Promise<{ size: string; corners: string; tag: number }> {
  const { orientation = 1 } = await sharp(file).metadata()
  const { data, info } = await sharp(file).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  const at = (x: number, y: number) => {
    const bright = [...data.subarray((y * info.width + x) * 3).subarray(0, 3)].map((value) => (value > 127 ? 255 : 0))
    return Object.keys(COLOURS).find((name) => COLOURS[name]?.every((value, i) => value === bright[i])) ?? '?'
  }
  const [right, bottom] = [info.width - 3, info.height - 3]
  return { size: `${info.width}×${info.height}`, corners: at(2, 2) + at(right, 2) + at(2, bottom) + at(right, bottom), tag: orientation }
}

/** What `lies` says of the photo standing upright. */
export const UPRIGHT = { size: '40×20', corners: 'RGBW', tag: 1 }
