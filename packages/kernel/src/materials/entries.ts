/** What the index of a 素材库 is told of files and materials, whatever brought them in. */
import { basename } from 'node:path'
import type { MediaKind } from '@picreation/plugin-api'
import { MATERIAL_FORMATS } from '../shared/materials'
import type { Look, MaterialsIndex } from './indexFile'
import { ALIKE, APART, textOf } from './queries'

export interface FileBytes {
  hash: string
  format: string
  bytes: number
  /** What is known of it before it is read, so that pages have its place ready. */
  kind?: MediaKind
  width?: number
  height?: number
  /** Seconds. */
  duration?: number
}

/** What a material is called after its file: without the extension, as its format is shown beside it. */
export const nameAfter = (file: string): string => basename(file).replace(/\.(3gp|[a-z][a-z0-9]{1,4})$/i, '')

/** Enters a file, to be read; one that is known stays as it is. */
export function enterFile(index: MaterialsIndex, file: FileBytes, added: number): { key: number; kind: MediaKind } {
  const { hash, format, bytes, kind = MATERIAL_FORMATS[format]!.kind, width = null, height = null, duration = null } = file
  index.run(
    `INSERT INTO file (hash, kind, format, bytes, added, width, height, duration) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    hash,
    kind,
    format,
    bytes,
    added,
    width,
    height,
    duration,
  )
  return index.get<{ key: number; kind: MediaKind }>('SELECT key, kind FROM file WHERE hash = ?', hash)!
}

/** Drops those of `files` that nothing points to any more, and answers their hashes. */
export function dropUnused(index: MaterialsIndex, files: number[]): string[] {
  return index
    .all<{ hash: string }>(
      `DELETE FROM file WHERE key IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM item WHERE item.file = file.key)
        AND NOT EXISTS (SELECT 1 FROM place WHERE place.file = file.key)
        AND NOT EXISTS (SELECT 1 FROM result WHERE result.file = file.key) RETURNING hash`,
      JSON.stringify(files),
    )
    .map((row) => row.hash)
}

/** Finds anew the files of materials that look like `file`, of which there are none while it is no material's. */
export function relate(index: MaterialsIndex, file: number): void {
  index.run('DELETE FROM near WHERE file = $file OR other = $file', { file })
  const look = index.get<Look>(
    `SELECT look_high AS high, look_low AS low FROM file JOIN item ON item.file = file.key
      WHERE file.key = ? AND look_high IS NOT NULL`,
    file,
  )
  if (!look) return
  const alike = index.all<{ other: number; distance: number }>(
    `SELECT file.key AS other, ${APART} AS distance FROM file JOIN item ON item.file = file.key
      WHERE file.key <> $file AND file.look_high IS NOT NULL AND ${APART} <= ${ALIKE}`,
    { file, ...look },
  )
  for (const { other, distance } of alike)
    index.run('INSERT INTO near VALUES ($file, $other, $distance), ($other, $file, $distance)', { file, other, distance })
}

/** Has searches find the materials `items`, by key, by what is said of them now. */
export function describe(index: MaterialsIndex, items: number[]): void {
  for (const item of items) index.run('INSERT OR REPLACE INTO item_text (rowid, text) VALUES (?, ?)', item, textOf(index, item))
}
