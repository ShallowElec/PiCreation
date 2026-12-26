/**
 * Which files of a project's assets/ are in use. Unknown fields are searched too, so the params of a plugin's node
 * type and formats yet to come are covered. Studio text is not permission to include a file in an export.
 */
import { studioDataSchema } from '@picreation/plugin-api'
import { ASSET_ID, MESH_ID, SOURCE_ID } from './shared/mediaId'
import { studioSchema } from './shared/studio'

/** A file of a project's assets/ folder. */
export interface AssetFile {
  name: string
  bytes: number
  /** When it was last written, in ms. */
  modified: number
}

/** A temporary file this old is left over from a write that never finished, since a write takes seconds at most. */
const STALE_TEMP_MS = 60 * 60 * 1000

/** Every asset id in `values`, except text in validated studio settings and analysis. */
export function referencedAssets(values: unknown[]): Set<string> {
  const found = new Set<string>()
  const stack = [...values]
  while (stack.length) {
    const value = stack.pop()
    if (typeof value === 'string') {
      if (SOURCE_ID.test(value)) found.add(value)
    } else if (typeof value === 'object' && value !== null) {
      // Only previews link models. Keep a recognizable link even when its card is damaged, never a name or prompt.
      if ('asset' in value && 'mesh' in value && typeof value.mesh === 'string' && MESH_ID.test(value.mesh)) found.add(value.mesh)
      if ('studioData' in value && studioDataSchema.safeParse(value.studioData).success) {
        for (const [key, v] of Object.entries(value)) if (key !== 'studioData') stack.push(v)
        continue
      }
      // A studio spec refers to media by index. Its lettering can come straight from OCR.
      if ('spec' in value && 'media' in value && studioSchema.safeParse(value).success) {
        stack.push(value.media)
        continue
      }
      if ('creation' in value && value.creation && typeof value.creation === 'object' && 'studio' in value.creation) {
        const studio = studioSchema.safeParse(value.creation.studio)
        if (studio.success) {
          stack.push(studio.data.media)
          for (const [key, v] of Object.entries(value.creation)) if (key !== 'studio') stack.push(v)
          for (const [key, v] of Object.entries(value)) if (key !== 'creation' && key !== 'prompt' && key !== 'negative') stack.push(v)
          continue
        }
      }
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
