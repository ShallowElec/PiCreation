/** Picture files in and out of raw pixels, and thumbnails, by sharp (libvips). */
import sharp, { type Sharp } from 'sharp'
import type { Bitmap, Codec } from './edits'

const raw = ({ width, height, data }: Bitmap) => sharp(data, { raw: { width, height, channels: 4 } })

/** Every picture as sRGB with alpha, so gray or alpha-less files give the four bytes a pixel the edits expect. */
async function pixels(image: Sharp): Promise<Bitmap> {
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.length) }
}

export const codec: Codec = {
  read: (path) => pixels(sharp(path)),
  encode: async (bitmap) => new Uint8Array(await raw(bitmap).png().toBuffer()),
  resize: (bitmap, width, height) => pixels(raw(bitmap).resize(width, height, { fit: 'fill', kernel: 'lanczos3' })),
}

/** Width, in pixels, of the small JPEGs pictures are shown with when they are small on screen. */
const THUMB_WIDTH = 384

/** A small JPEG of a picture file; one narrower than a thumbnail keeps its size. */
export async function thumbnail(path: string): Promise<Uint8Array> {
  return new Uint8Array(await sharp(path).resize({ width: THUMB_WIDTH, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer())
}
