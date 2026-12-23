/** Looks through the index of a 素材库, which takes seconds in a large one, while the kernel goes on using it. */
import { backup, DatabaseSync } from 'node:sqlite'

/** SQLITE_CORRUPT and SQLITE_NOTADB, or an error with one as its cause: the file is no index, however often it is read. */
export const isBroken = (error: unknown): boolean =>
  error instanceof Error && ([11, 26].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff) || isBroken(error.cause))

/** Copies the index at `path` to `to`, as it is at one moment. */
async function copy(path: string, to: string): Promise<void> {
  const index = new DatabaseSync(path, { readOnly: true })
  try {
    // Without a transaction it would begin anew whenever the kernel writes to it.
    index.exec('BEGIN; SELECT 1 FROM meta')
    await backup(index, to)
  } finally {
    index.close()
  }
}

/** Whether the index at `path` is whole, or, if `to` is named, a copy of it that is made there first. */
export async function isWhole(path: string, to?: string): Promise<boolean> {
  try {
    if (to !== undefined) await copy(path, to)
    const index = new DatabaseSync(to ?? path, { readOnly: to === undefined })
    try {
      // Without a log, all of the copy is in one file, which waits for the disk.
      if (to !== undefined) index.exec('PRAGMA journal_mode = DELETE')
      // `quick_check` takes as long, nearly all of it for the texts, and passes a page that a power cut left as it was before.
      return index.prepare('PRAGMA integrity_check(1)').get()?.['integrity_check'] === 'ok'
    } finally {
      index.close()
    }
  } catch (error) {
    if (isBroken(error)) return false
    throw error
  }
}
