/**
 * The free space a server keeps on its disk, where everyone's projects are saved: below it the gateway, the worker and
 * the projects' kernels take on nothing large.
 */
import { statfs } from 'node:fs/promises'

/** What whoever asks for something large hears then. */
export const DISK_FULL = '服务器磁盘空间不足'

/** What a person hears when a file cannot be written as the disk is full, on any computer. */
export const NO_ROOM = '磁盘空间不足，腾出空间后重试'

/**
 * Whether that is what `error` says, or its cause: a file's, or SQLite's (SQLITE_FULL, and SQLITE_IOERR_SHMSIZE where there
 * is no room for the memory that those who have the database open share).
 */
export const isFull = (error: unknown): boolean =>
  error instanceof Error &&
  ((error as NodeJS.ErrnoException).code === 'ENOSPC' ||
    [13, 4874].includes((error as { errcode?: number }).errcode ?? 0) ||
    isFull(error.cause))

/** What a person hears of `error`: that sentence for a full disk, as the system's own names a file, else what it says. */
export const reasonOf = (error: unknown): string => (isFull(error) ? NO_ROOM : error instanceof Error ? error.message : String(error))

/** Whether the disk `dir` is on has fewer than `floor` bytes free, or would with `bytes` more on it; never without a floor (0). */
export async function belowFloor(dir: string, floor: number, bytes = 0): Promise<boolean> {
  if (!floor) return false
  const { bavail, bsize } = await statfs(dir)
  return bavail * bsize - bytes < floor
}
