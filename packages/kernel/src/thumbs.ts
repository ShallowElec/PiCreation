import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { thumbnail } from './codec'
import { writeAtomic } from './project'

/**
 * Small JPEGs of pictures, kept in `dir` and made on first use: ids are hashes, so one is never stale and serves every
 * project. The function answers null when there is no file at `path`.
 */
export function thumbnails(dir: string): (id: string, path: string) => Promise<Uint8Array | null> {
  return async (id, path) => {
    const file = join(dir, `${id}.jpg`)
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
    const made = await thumbnail(path)
    await mkdir(dir, { recursive: true })
    await writeAtomic(file, made)
    return made
  }
}
