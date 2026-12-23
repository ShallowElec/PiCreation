import { mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { thumbnail } from './codec'
import { writeAtomic } from './project'
import type { ThumbWidth } from './shared/thumbs'
import { liesTurned } from './upright'

/**
 * Small WebPs of pictures, kept in `dir` as `<width>/<id>.webp` and made on first use: ids are hashes, so one is never
 * stale and serves every project. A photo stored on its side is kept as `<id>.upright.webp`, for one made before
 * thumbnails were turned may lie there under its id. The function answers null when there is no file at `path` and none of
 * its pictures was kept.
 */
export function thumbnails(dir: string): (id: string, path: string, width: ThumbWidth) => Promise<Uint8Array | null> {
  return async (id, path, width) => {
    const named = (turned: boolean) => join(dir, String(width), `${id}${turned ? '.upright' : ''}.webp`)
    const away = await stat(path).then(
      () => null,
      (error: NodeJS.ErrnoException) => error,
    )
    const file = named(await liesTurned(path))
    // Nobody can tell how one lies that is away, but only one on its side has the first of the two.
    for (const one of away ? [named(true), named(false)] : [file]) {
      const kept = await readFile(one).catch(() => null)
      if (kept) return kept
    }
    if (away?.code === 'ENOENT') return null
    if (away) throw away
    const made = await thumbnail(path, width)
    await mkdir(dirname(file), { recursive: true })
    await writeAtomic(file, made)
    return made
  }
}
