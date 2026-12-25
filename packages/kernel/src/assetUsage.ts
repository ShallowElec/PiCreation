/**
 * Which files of a project's assets/ are in use. Any string that is an asset id, anywhere in what is looked at, counts
 * as a use: no schema is read, so the params of a plugin's node type and formats yet to come are covered too.
 */
import { ASSET_ID } from './shared/mediaId'

/** A file of a project's assets/ folder. */
export interface AssetFile {
  name: string
  bytes: number
  /** When it was last written, in ms. */
  modified: number
}

/** A temporary file this old is left over from a write that never finished, since a write takes seconds at most. */
const STALE_TEMP_MS = 60 * 60 * 1000

/** Every asset id that appears as a string anywhere in `values`. */
export function referencedAssets(values: unknown[]): Set<string> {
  const found = new Set<string>()
  const stack = [...values]
  while (stack.length) {
    const value = stack.pop()
    if (typeof value === 'string') {
      if (ASSET_ID.test(value)) found.add(value)
    } else if (typeof value === 'object' && value !== null) {
      // One by one: a long array spread into one call could pass the engine's limit on arguments.
      for (const v of Object.values(value)) stack.push(v)
    }
  }
  return found
}

/** The files of `files` nothing uses: assets whose id is not in `used`, and temporary files left over from a write. */
export function unusedFiles(files: AssetFile[], used: Set<string>, now: number): AssetFile[] {
  return files.filter((f) => (ASSET_ID.test(f.name) ? !used.has(f.name) : f.name.endsWith('.tmp') && now - f.modified > STALE_TEMP_MS))
}
