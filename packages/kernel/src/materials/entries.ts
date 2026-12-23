/** What the index of a 素材库 is told of files and materials, whatever brought them in. */
import { basename } from 'node:path'
import type { MediaKind } from '@picreation/plugin-api'
import { MATERIAL_FORMATS, MOST_SIMILAR } from '../shared/materials'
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

/**
 * Finds anew the files of materials that look like `file`, of which there are none while it is no material's. Each keeps
 * only the nearest: the frames of a shot are all alike, and every pair of ten thousand would be gigabytes.
 */
export function relate(index: MaterialsIndex, file: number): void {
  index.run('DELETE FROM near WHERE file = $file OR other = $file', { file })
  const look = index.get<Look>(
    `SELECT look_high AS high, look_low AS low FROM file JOIN item ON item.file = file.key
      WHERE file.key = ? AND look_high IS NOT NULL`,
    file,
  )
  if (!look) return
  // Of those as near, the ones that came last, so that no few are in the lists of all.
  index.run(
    `INSERT INTO near SELECT $file, ${APART} AS distance, file.key FROM file JOIN item ON item.file = file.key
      WHERE file.key <> $file AND file.look_high IS NOT NULL AND ${APART} <= ${ALIKE}
      ORDER BY distance, file.key DESC LIMIT ${MOST_SIMILAR}`,
    { file, ...look },
  )
  // It joins the list of each of them that has room, or one farther away, which then leaves.
  index.run(
    `INSERT INTO near SELECT other, distance, file FROM near AS found WHERE file = ? AND (
      SELECT count(*) FROM near WHERE file = found.other AND distance <= found.distance
    ) < ${MOST_SIMILAR}`,
    file,
  )
  for (const joined of index.all<{ file: number }>('SELECT file FROM near WHERE other = ?', file))
    index.run(
      `DELETE FROM near WHERE file = $file AND (distance, other) = (
        SELECT distance, other FROM near WHERE file = $file ORDER BY distance, other LIMIT 1 OFFSET ${MOST_SIMILAR}
      )`,
      joined,
    )
}

/** Sorts all names anew when the app's ICU is not the one that did: with a character it puts elsewhere, all later ones move. */
export function sortNames(index: MaterialsIndex): void {
  const icu = Number(process.versions.icu)
  if (index.meta('icu') === icu) return
  index.transaction(() => {
    for (const table of ['item', 'result']) index.run(`UPDATE ${table} SET by_name = sort_key(name)`)
    index.setMeta('icu', icu)
  })
}

/** Has searches find the materials `items`, by key, by what is said of them now, and lists sort them by their names. */
export function describe(index: MaterialsIndex, items: number[]): void {
  index.run('UPDATE item SET by_name = sort_key(name) WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(items))
  for (const item of items) index.run('INSERT OR REPLACE INTO item_text (rowid, text) VALUES (?, ?)', item, textOf(index, item))
}
