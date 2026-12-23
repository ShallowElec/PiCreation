/**
 * A trash folder: what is moved into it sits in a batch folder named after the moment it was moved, and is removed for
 * good once it has been there 30 days. The project library keeps one for projects, each project one for unused files.
 */
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

const KEPT_MS = 30 * 24 * 60 * 60 * 1000

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** yyyymmddHHMMss in UTC, so a batch name means one moment wherever the clock's zone moves. */
const stampOf = (date: Date) => date.toISOString().replace(/\D/g, '').slice(0, 14)
const timeOf = (s: string) =>
  Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14))

/**
 * A free name for a new batch in `trash`, made if it is not there: `<prefix><yyyymmddHHMMss>`, with `-<n>` when one of
 * that name was made in the same second. The batch folder itself is left to the caller.
 */
export async function newBatch(trash: string, prefix: string): Promise<string> {
  await mkdir(trash, { recursive: true })
  const taken = new Set(await readdir(trash))
  const first = `${prefix}${stampOf(new Date())}`
  let batch = first
  for (let n = 2; taken.has(batch); n++) batch = `${first}-${n}`
  return batch
}

/**
 * Removes the batches of `trash` older than 30 days; `stampIn` reads a batch's stamp from its name, and a name it reads
 * none from is left alone. What cannot be removed now is reported and tried again next time. Answers those removed.
 */
export async function emptyTrash(
  trash: string,
  stampIn: (batch: string) => string | undefined,
  warn: (message: string) => void,
): Promise<string[]> {
  const batches = await readdir(trash).catch((error: unknown) => {
    if (!gone(error)) warn(`could not read the trash ${trash}: ${messageOf(error)}`)
    return []
  })
  const before = Date.now() - KEPT_MS
  const removed: string[] = []
  await Promise.all(
    batches.map(async (batch) => {
      const stamp = stampIn(batch)
      if (stamp === undefined || timeOf(stamp) >= before) return
      await rm(join(trash, batch), { recursive: true, force: true }).then(
        () => void removed.push(batch),
        (error: unknown) => warn(`could not remove ${batch} from the trash ${trash}: ${messageOf(error)}`),
      )
    }),
  )
  return removed
}
