/**
 * The gateway's files of accounts, devices and invites: each a JSON list readable by the server's user only, as it
 * names everyone who can sign in. The gateway is their only writer, so it keeps them in memory and writes them whole.
 */
import { readFile } from 'node:fs/promises'
import { writeAtomic } from '../project'

/** The entries kept under `key` in `file`; none when there is no file yet. */
export async function readList<T>(file: string, key: string): Promise<T[]> {
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  return text === null ? [] : ((JSON.parse(text) as Record<string, T[]>)[key] ?? [])
}

/** Writes `entries()` under `key` to `file` at each call, one write after another, so an older one never lands last. */
export function listWriter<T>(file: string, key: string, entries: () => T[]): () => Promise<void> {
  let saving = Promise.resolve()
  return () => {
    const write = () => writeAtomic(file, JSON.stringify({ [key]: entries() }, null, 2), 0o600)
    // One that failed was reported to its caller and does not stop the next.
    saving = saving.then(write, write)
    return saving
  }
}
