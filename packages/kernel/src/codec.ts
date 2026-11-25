/** Picture files in and out of raw pixels, and thumbnails, by sharp (libvips). */
import sharp, { type Sharp } from 'sharp'
import type { Bitmap, Codec } from './edits'
import type { ThumbWidth } from './shared/thumbs'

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

/**
 * A WebP of a picture file `width` pixels wide, or as wide as the picture when it is narrower; WebP keeps the alpha of a
 * cut-out, which a JPEG would fill.
 */
export async function thumbnail(path: string, width: ThumbWidth): Promise<Uint8Array> {
  return new Uint8Array(await sharp(path).resize({ width, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer())
}
