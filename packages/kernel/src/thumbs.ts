import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { thumbnail } from './codec'
import { writeAtomic } from './project'
import type { ThumbWidth } from './shared/thumbs'
import { liesTurned } from './upright'

/**
 * Small WebPs of pictures, kept in `dir` as `<width>/<id>.webp` and made on first use: ids are hashes, so one is never
 * stale and serves every project. A photo stored on its side is kept as `<id>.upright.webp`, for one made before
 * thumbnails were turned may lie there under its id. The function answers null when there is no file at `path`.
 */
export function thumbnails(dir: string): (id: string, path: string, width: ThumbWidth) => Promise<Uint8Array | null> {
  return async (id, path, width) => {
    const file = join(dir, String(width), `${id}${(await liesTurned(id, path)) ? '.upright' : ''}.webp`)
    const kept = await readFile(file).catch(() => null)
    if (kept) return kept
    const there = await stat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      },
    )
    if (!there) return null
    const made = await thumbnail(path, width)
    await mkdir(dirname(file), { recursive: true })
    await writeAtomic(file, made)
    return made
  }
}
