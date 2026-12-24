/**
 * Which file a picture is handed on as. A camera stores a photo as its sensor lay and tags it with how to turn it. A page
 * turns a JPEG or a PNG by that, and its card has the size it shows at, but many an engine reads the pixels alone and
 * would work on another picture than the person sees. So whatever hands a picture to an engine, a plugin or an agent takes
 * the file from here. A WebP no page turns, so one is stored upright when it is brought in.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { loadSharp } from './loadSharp'
import { writeAtomic } from './project'
import { isPictureAsset } from './shared/image'
import { MEDIA_ID } from './shared/mediaId'
import { NO_ROOM } from './shared/reason'
import { KernelError } from './shared/rpc'

/** Whether each picture is tagged to be turned or mirrored, by its file as it was when that was read. */
const lying = new Map<string, boolean>()

/** `file` as it is now, for what is known of it to be read again once other bytes lie there; null when it is gone. */
const asItIs = (file: string) =>
  stat(file).then(
    ({ size, mtimeMs }) => `${file} ${size} ${mtimeMs}`,
    () => null,
  )

/** Whether the picture `file` is tagged to be turned or mirrored. */
export async function liesTurned(file: string): Promise<boolean> {
  const as = await asItIs(file)
  if (as === null) return false
  const known = lying.get(as)
  if (known !== undefined) return known
  // One that is no picture is for whoever reads it next to say so.
  const image = (await loadSharp())(file)
  const meta = await image.metadata().catch(() => null)
  // Nor is that remembered: it may only be out of reach for a moment.
  if (!meta) return false
  const isTurned = (meta.orientation ?? 1) > 1
  lying.set(as, isTurned)
  return isTurned
}

const DAMAGED = '图片已损坏，无法读取'

/** The picture of `bytes` turned as its tag says, and with all else it holds. */
async function turned(bytes: Uint8Array): Promise<Uint8Array> {
  // What a page shows of a photo cut off in transfer is worth handing on, too.
  const image = (await loadSharp())(bytes, { failOn: 'none' })
  const { format, space, xmpAsString: xmp } = await image.metadata()
  image.autoOrient().keepMetadata()
  // In its own colour space, as sharp would make 16 bits eight and gray three colours. One made for print it takes to RGB
  // first in any case, and from there not back to the inks it had.
  if (space === 'cmyk') image.withIccProfile('srgb')
  else image.toColourspace(space)
  // sharp sets the tag in the EXIF to upright, not the one an editor may have put into the XMP.
  if (xmp) image.withXmp(xmp.replace(/(?<=tiff:Orientation(?:=["']|>))\d/g, '1'))
  if (format === 'jpeg') image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
  if (format === 'webp') image.webp(Buffer.from(bytes).includes('VP8L') ? { lossless: true } : { quality: 95 })
  return image.toBuffer().catch((error: unknown) => {
    throw new KernelError('refused', DAMAGED, { cause: error })
  })
}

/** Refuses a picture that is cut off or cannot be read: it would show in part or not at all, and no engine takes it. */
async function refuseDamaged(bytes: Uint8Array): Promise<void> {
  const sharp = await loadSharp()
  // One pixel of it takes reading the whole file, and never holds it all unpacked.
  await sharp(bytes, { failOn: 'truncated', limitInputPixels: false, sequentialRead: true })
    .resize(1, 1, { fit: 'fill' })
    .raw()
    .toBuffer()
    .catch((error: unknown) => {
      throw new KernelError('refused', DAMAGED, { cause: error })
    })
}

/**
 * The bytes to store for a picture that a person brings into a project: as they came, or, for a WebP that lies otherwise
 * than it shows, turned. An animated one stays as it is, for only its first frame would be left. One that is damaged is
 * refused.
 */
export async function asBroughtIn(bytes: Uint8Array): Promise<Uint8Array> {
  await refuseDamaged(bytes)
  if (Buffer.from(bytes.subarray(8, 12)).toString('latin1') !== 'WEBP') return bytes
  // One that cannot be read is for whoever shows it to say so.
  const image = (await loadSharp())(bytes)
  const meta = await image.metadata().catch(() => null)
  return (meta?.orientation ?? 1) > 1 && (meta?.pages ?? 1) === 1 ? turned(bytes) : bytes
}

/**
 * Answers for a file which one to hand on: itself, or, for one of a project's pictures that lies otherwise than it shows,
 * a copy that is upright. That is made on first use and kept in `dir` under the picture's id, so all runs share it. It is
 * made only of the bytes the id is the hash of: a file that is still on its way here, or another picture under that name,
 * is handed on as it is.
 */
export function uprightCopies(dir: string): (file: string) => Promise<string> {
  /** The files whose bytes have been compared with their names, each as it was then. */
  const compared = new Set<string>()
  /** Copies are made one after another, for turning one large photo takes close to 1 GB. */
  let last: Promise<unknown> = Promise.resolve()
  return async (file) => {
    const id = basename(file)
    if (!MEDIA_ID.test(id) || !isPictureAsset(id) || !(await liesTurned(file))) return file
    // Not the picture's own name, by which a copy that comes back here would be taken for it.
    const copy = join(dir, id.replace('.', '.upright.'))
    const as = await asItIs(file)
    const isThere = () =>
      stat(copy).then(
        () => true,
        () => false,
      )
    if (as !== null && compared.has(as) && (await isThere())) return copy
    const made = last.then(async () => {
      const bytes = await readFile(file)
      if (!id.startsWith(createHash('sha256').update(bytes).digest('hex'))) return file
      if (as !== null) compared.add(as)
      if (await isThere()) return copy
      const upright = await turned(bytes)
      try {
        await mkdir(dir, { recursive: true })
        await writeAtomic(copy, upright)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new KernelError('unavailable', NO_ROOM, { cause: error })
        throw error
      }
      return copy
    })
    last = made.catch(() => undefined)
    return made
  }
}
