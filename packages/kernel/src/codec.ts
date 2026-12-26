/** Picture files in and out of raw pixels, and thumbnails, by sharp (libvips). */
import type { Sharp } from 'sharp'
import type { Bitmap, Codec } from './edits'
import { loadSharp } from './loadSharp'
import type { ThumbWidth } from './shared/thumbs'

const raw = async ({ width, height, data }: Bitmap) => (await loadSharp())(data, { raw: { width, height, channels: 4 } })

/** Every picture as sRGB with alpha, so gray or alpha-less files give the four bytes a pixel the edits expect. */
async function pixels(image: Sharp): Promise<Bitmap> {
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, data: new Uint8Array(data.buffer, data.byteOffset, data.length) }
}

/** Writes `bitmap` to `path`, in the format its extension names, such as .png or .webp. */
export async function writePicture(bitmap: Bitmap, path: string): Promise<void> {
  await (await raw(bitmap)).toFile(path)
}

export const codec: Codec & { write: typeof writePicture } = {
  read: async (path) => pixels((await loadSharp())(path).autoOrient()),
  encode: async (bitmap) => new Uint8Array(await (await raw(bitmap)).png().toBuffer()),
  resize: async (bitmap, width, height) => pixels((await raw(bitmap)).resize(width, height, { fit: 'fill', kernel: 'lanczos3' })),
  write: writePicture,
}

/** A picture file's size as it shows, turned as its EXIF says. */
export async function pictureSize(path: string): Promise<{ width: number; height: number }> {
  const sharp = await loadSharp()
  const { width, height } = (await sharp(path).metadata()).autoOrient
  return { width, height }
}

/**
 * The mask or depth map in picture file `path` as a gray PNG of `width` × `height`, white where it selects or is nearest:
 * what a backend answers may be in colour, carry alpha, or come at the size its model works at. Transparency counts as
 * black.
 */
export async function grayMask(path: string, width: number, height: number): Promise<Uint8Array> {
  const sharp = await loadSharp()
  const gray = sharp(path).flatten({ background: '#000' }).resize(width, height, { fit: 'fill' }).toColourspace('b-w')
  return new Uint8Array(await gray.png().toBuffer())
}

/**
 * A PNG of picture file `path` as it shows, turned as its EXIF says and on white where it is see-through, for a program
 * that reads its colours alone; null for an upright and opaque file the decoder can read directly.
 */
export async function plainPicture(path: string, acceptsWebp = true): Promise<Uint8Array | null> {
  const sharp = await loadSharp()
  const { format, hasAlpha, orientation = 1 } = await sharp(path).metadata()
  if (!hasAlpha && orientation === 1 && (acceptsWebp || format !== 'webp')) return null
  const plain = sharp(path).autoOrient().flatten({ background: '#fff' }).toColourspace('srgb')
  return new Uint8Array(await plain.png().toBuffer())
}

/** How long the sides of a WebP may be. */
const WEBP_SIDE = 16_383

/**
 * A WebP of a picture file as it shows, `width` pixels wide, or as wide as the picture when it is narrower, or narrower
 * still when it would be too tall; WebP keeps the alpha of a cut-out, which a JPEG would fill.
 */
export async function thumbnail(path: string, width: ThumbWidth): Promise<Uint8Array> {
  const image = (await loadSharp())(path).autoOrient().resize({ width, height: WEBP_SIDE, fit: 'inside', withoutEnlargement: true })
  return new Uint8Array(await image.webp({ quality: 80 }).toBuffer())
}
