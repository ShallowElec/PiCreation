/**
 * The folders the kernel makes for a call it hands to a plugin's process, such as a run, an edit or an export, all under
 * one root, so a plugin's permission flags can let it read and write them and nothing else of the system's temporary
 * folder, where an install stages a plugin and a Python environment is built.
 */
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const REQUESTS_DIR = join(tmpdir(), 'picreation-requests')

/** A new empty folder for one call, its name starting with `kind`. */
export async function requestFolder(kind: string): Promise<string> {
  await mkdir(REQUESTS_DIR, { recursive: true })
  return mkdtemp(join(REQUESTS_DIR, `${kind}-`))
}
