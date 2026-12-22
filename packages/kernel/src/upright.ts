/**
 * Which file a picture is handed on as. A camera stores a photo as its sensor lay and tags it with how to turn it. A page
 * turns it, and its card has the size it shows at, but many an engine reads the pixels alone and would work on another
 * picture than the person sees. So whatever hands a picture to an engine, a plugin or an agent takes the file from here.
 */
import { mkdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { loadSharp } from './loadSharp'
import { writeAtomic } from './project'
import { isPictureAsset, MEDIA_ID } from './shared/image'

/** Whether the file of each picture lies otherwise than it shows, by the picture's id, which is the file's hash. */
const lying = new Map<string, boolean>()

/** Whether picture `id`, the file at `path`, is tagged to be turned or mirrored. */
export async function liesTurned(id: string, path: string): Promise<boolean> {
  const known = lying.get(id)
  if (known !== undefined) return known
  const image = (await loadSharp())(path)
  // One that is not there, or no picture, is for whoever reads it next to say so.
  const meta = await image.metadata().catch(() => null)
  if (!meta) return false
  const turned = (meta.orientation ?? 1) > 1
  lying.set(id, turned)
  return turned
}

/** Writes the picture `file` to `copy` turned as its tag says, and with all else it holds. */
async function turn(file: string, copy: string): Promise<void> {
  // What a page shows of a photo cut off in transfer is worth handing on, too.
  const image = (await loadSharp())(file, { failOn: 'none' })
  const { format, space, xmpAsString: xmp } = await image.metadata()
  // In its own colour space, as sharp would make 16 bits eight and gray three colours.
  image.autoOrient().keepMetadata().toColourspace(space)
  // sharp sets the tag in the EXIF to upright, not the one an editor may have put into the XMP.
  if (xmp) image.withXmp(xmp.replace(/(?<=tiff:Orientation(?:=["']|>))\d/g, '1'))
  if (format === 'jpeg') image.jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
  if (format === 'webp') image.webp({ quality: 95 })
  await writeAtomic(copy, await image.toBuffer())
}

/**
 * Answers for a file which one to hand on: itself, or, for one of a project's pictures that lies otherwise than it shows,
 * a copy that is upright. That is made on first use and kept in `dir` under the picture's id, so all runs share it.
 */
export function uprightCopies(dir: string): (file: string) => Promise<string> {
  const making = new Map<string, Promise<void>>()
  return async (file) => {
    const id = basename(file)
    if (!MEDIA_ID.test(id) || !isPictureAsset(id) || !(await liesTurned(id, file))) return file
    // Not the picture's own name, by which a copy that comes back here would be taken for it.
    const copy = join(dir, id.replace('.', '.upright.'))
    if (await stat(copy).catch(() => null)) return copy
    const made = making.get(id) ?? mkdir(dir, { recursive: true }).then(() => turn(file, copy))
    making.set(id, made)
    await made.finally(() => making.delete(id))
    return copy
  }
}
