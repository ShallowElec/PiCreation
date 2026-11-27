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

/** Writes `bitmap` to `path`, in the format its extension names, such as .png or .webp. */
export async function writePicture(bitmap: Bitmap, path: string): Promise<void> {
  await raw(bitmap).toFile(path)
}

export const codec: Codec & { write: typeof writePicture } = {
  read: (path) => pixels(sharp(path)),
  encode: async (bitmap) => new Uint8Array(await raw(bitmap).png().toBuffer()),
  resize: (bitmap, width, height) => pixels(raw(bitmap).resize(width, height, { fit: 'fill', kernel: 'lanczos3' })),
  write: writePicture,
}

/** A picture file's size as it shows, turned as its EXIF says. */
export async function pictureSize(path: string): Promise<{ width: number; height: number }> {
  const { width, height } = (await sharp(path).metadata()).autoOrient
  return { width, height }
}

/**
 * The mask in picture file `path` as a gray PNG of `width` × `height`, white where it selects: what a backend answers
 * may be in colour, carry alpha, or come at the size its model works at. Transparency counts as not selected.
 */
export async function grayMask(path: string, width: number, height: number): Promise<Uint8Array> {
  const gray = sharp(path).flatten({ background: '#000' }).resize(width, height, { fit: 'fill' }).toColourspace('b-w')
  return new Uint8Array(await gray.png().toBuffer())
}

/**
 * A WebP of a picture file `width` pixels wide, or as wide as the picture when it is narrower; WebP keeps the alpha of a
 * cut-out, which a JPEG would fill.
 */
export async function thumbnail(path: string, width: ThumbWidth): Promise<Uint8Array> {
  return new Uint8Array(await sharp(path).resize({ width, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer())
}
