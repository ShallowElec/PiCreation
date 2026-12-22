/** Everything read from the index of a 素材库: what a search finds, what a page shows of materials, and how it stands. */
import { posix } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import type { MediaKind } from '@picreation/plugin-api'
import type { Recipe } from '../shared/image'
import {
  ASPECTS,
  MATERIAL_FACETS,
  type Aspect,
  type FileState,
  type LinkedFolder,
  type MaterialCollection,
  type MaterialDetail,
  type MaterialFacet,
  type MaterialPlace,
  type MaterialProblem,
  type MaterialRights,
  type MaterialSearch,
  type MaterialSource,
  type MaterialsPage,
  type MaterialsState,
  type MaterialTile,
  type SavedSearch,
} from '../shared/materials'
import { hexOf, oklabOf, type Oklab } from './colour'
import type { MaterialsIndex } from './indexFile'

/** How many bits two looks may differ in and still be marked 相似, and be found by 找相似, where any two differ in about 32. */
export const ALIKE = 8
const FOUND_ALIKE = 16
/** How far a colour may be from the one asked, its lightness counted half: a dark red is still red, an orange is not. */
const NEAR_COLOUR = 0.1
/** How many of those that look like a material its page is given. */
const ALIKE_SHOWN = 24

const live = 'item.deleted IS NULL AND item.gone IS NULL'

/** Whether `file` can be read now: the library keeps it, or it is in a linked folder that is there. */
export const READABLE = `(EXISTS (SELECT 1 FROM item WHERE item.file = file.key AND item.kept = 1) OR EXISTS (
  SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND place.state = 'ready' AND NOT folder.missing
))`

/** What is in each live 合集 `inside.top`, in it itself or in one inside it. A deleted one took those in it along. */
const HELD = `WITH RECURSIVE inside (top, key) AS (
  SELECT key, key FROM collection WHERE deleted IS NULL
  UNION SELECT inside.top, child.key FROM inside JOIN collection AS child ON child.parent = inside.key AND child.deleted IS NULL
) SELECT member.item, member.added, inside.top FROM inside JOIN member ON member.collection = inside.key`

/** Kept by the library itself, not in a linked folder alone, and in no 合集: what is still to be sorted. */
const UNSORTED = `item.kept = 1 AND NOT EXISTS (
  SELECT 1 FROM member JOIN collection ON collection.key = member.collection AND collection.deleted IS NULL WHERE member.item = item.key
)`

const FACETS: Record<MaterialFacet, string> = {
  kind: 'item.kind',
  shape: `CASE WHEN file.width >= 2 * file.height THEN 'wide' WHEN file.width > 1.1 * file.height THEN 'landscape'
    WHEN file.height > 1.1 * file.width THEN 'portrait' WHEN file.width IS NOT NULL THEN 'square' END`,
  size: `CASE WHEN max(file.width, file.height) < 1000 THEN 'small' WHEN max(file.width, file.height) < 2000 THEN 'medium'
    WHEN max(file.width, file.height) < 4000 THEN 'large' WHEN file.width IS NOT NULL THEN 'huge' END`,
  format: 'file.format',
  licence: 'coalesce(item.licence, file.licence)',
  // Half a second over still counts: engines round a length up to whole frames.
  length: `CASE WHEN file.duration <= 5.5 THEN 's5' WHEN file.duration <= 15.5 THEN 's15' WHEN file.duration <= 60.5 THEN 's60'
    WHEN file.duration IS NOT NULL THEN 'longer' END`,
}

const FROM = 'item JOIN file ON file.key = item.file'

/** Text as searches compare it: full-width letters as the plain ones, and all in lower case. */
export const folded = (text: string): string => text.normalize('NFKC').toLowerCase()

/** What a search asks but for its facets: the tables and conditions, their parameters, and how close a match is. */
interface Asked {
  from: string
  where: string[]
  params: Record<string, SQLInputValue>
  closeness: string[]
}

/**
 * A condition for each word of `text`: it is in what `item_text` has of the item, or in the name of a 合集 the item is in.
 * Those names are looked through here, so that renaming a 合集 rewrites nothing of what is in it.
 */
function inText(index: MaterialsIndex, text: string, params: Asked['params']): string[] {
  const words = new Set(folded(text).split(/[\s\p{Cc}]+/u))
  words.delete('')
  if (words.size === 0) return []
  const collections = index.all<{ key: number; name: string }>('SELECT key, name FROM collection WHERE deleted IS NULL')
  return [...words].map((word, n) => {
    // Trigrams find three characters and more; fewer are looked for in all of the text.
    const long = [...word].length >= 3
    params[`word${n}`] = long ? `"${word.replaceAll('"', '""')}"` : `%${word.replace(/[\\%_]/g, '\\$&')}%`
    const said = `item.key IN (SELECT rowid FROM item_text WHERE ${long ? `item_text MATCH $word${n}` : `text LIKE $word${n} ESCAPE '\\'`})`
    const named = collections.filter((collection) => folded(collection.name).includes(word)).map((collection) => collection.key)
    if (named.length === 0) return said
    params[`named${n}`] = JSON.stringify(named)
    return `(${said} OR item.key IN (SELECT item FROM (${HELD}) WHERE top IN (SELECT value FROM json_each($named${n}))))`
  })
}

function asked(index: MaterialsIndex, query: SavedSearch): Asked {
  const params: Asked['params'] = {}
  const where = [query.in === 'bin' ? 'item.deleted IS NOT NULL AND item.gone IS NULL' : live]
  const closeness: string[] = []
  let from = FROM
  if (query.in === 'unsorted') where.push(UNSORTED)
  if (typeof query.in === 'object' && 'collection' in query.in) {
    where.push(`item.key IN (SELECT item FROM (${HELD}) WHERE top = (SELECT key FROM collection WHERE id = $collection))`)
    params['collection'] = query.in.collection
  }
  if (typeof query.in === 'object' && 'folder' in query.in) {
    where.push('EXISTS (SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND folder.id = $folder)')
    params['folder'] = query.in.folder
  }
  where.push(...inText(index, query.text, params))
  if (query.like) {
    const { like } = query
    const look =
      'look' in like ? like.look : index.get<{ look: string | null }>(`SELECT file.look FROM ${FROM} WHERE item.id = ?`, like.id)?.look
    // One that is gone, or not read yet, is like nothing.
    where.push('file.look IS NOT NULL', `hamming(file.look, $look) <= ${look ? FOUND_ALIKE : -1}`)
    params['look'] = look ?? '0'.repeat(16)
    if ('id' in like) {
      where.push('item.id <> $like')
      params['like'] = like.id
    }
    closeness.push('hamming(file.look, $look)')
  }
  if (query.colour) {
    const apart = 'sqrt((l - $l) * (l - $l) / 4 + (a - $a) * (a - $a) + (b - $b) * (b - $b))'
    // Of two as near, the one with more of the colour.
    from += ` JOIN (SELECT file, min(${apart} + ${NEAR_COLOUR} * (1 - share)) AS apart FROM colour WHERE ${apart} <= ${NEAR_COLOUR}
      GROUP BY file) AS hue ON hue.file = file.key`
    Object.assign(params, oklabOf(query.colour))
    closeness.push('hue.apart')
  }
  if (query.since !== undefined) {
    where.push('item.added >= $since')
    params['since'] = query.since
  }
  if (query.until !== undefined) {
    where.push('item.added < $until')
    params['until'] = query.until
  }
  return { from, where, params, closeness }
}

const facetsAsked = (query: SavedSearch) => MATERIAL_FACETS.filter((facet) => query.facets[facet]?.length)

/** `of` narrowed to the values asked for each facet. */
function narrowed(of: Asked, query: SavedSearch): Asked {
  const facets = facetsAsked(query)
  return {
    ...of,
    where: [...of.where, ...facets.map((facet) => `${FACETS[facet]} IN (SELECT value FROM json_each($${facet}))`)],
    params: { ...of.params, ...Object.fromEntries(facets.map((facet) => [facet, JSON.stringify(query.facets[facet])])) },
  }
}

const byName = new Intl.Collator('zh-CN', { numeric: true })

/** The keys of the materials `query` finds, in its order, from `offset` on. */
function found(index: MaterialsIndex, of: Asked, query: MaterialSearch): number[] {
  const { from, where, params, closeness } = narrowed(of, query)
  const matching = `FROM ${from} WHERE ${where.join(' AND ')}`
  const { offset, limit, order = closeness.length > 0 ? 'closest' : 'newest' } = query
  if (order === 'name') {
    // SQLite would sort Chinese by its code points; people look for it by its sound.
    const names = index.all<{ key: number; name: string }>(`SELECT item.key, item.name ${matching}`, params)
    names.sort((a, b) => byName.compare(a.name, b.name) || b.key - a.key)
    return names.slice(offset, offset + limit).map((row) => row.key)
  }
  const newest = query.in === 'bin' ? 'item.deleted DESC' : 'item.added DESC'
  const orders = { newest: [newest], oldest: ['item.added'], bytes: ['file.bytes DESC'], closest: [...closeness, newest] }
  const last = order === 'oldest' ? 'item.key' : 'item.key DESC'
  return index
    .all<{ key: number }>(`SELECT item.key ${matching} ORDER BY ${[...orders[order], last].join(', ')} LIMIT $limit OFFSET $offset`, {
      ...params,
      limit,
      offset,
    })
    .map((row) => row.key)
}

/** The materials `query` finds. A facet's counts leave out what is asked of that facet itself, as the 模型库's do. */
export function search(index: MaterialsIndex, query: MaterialSearch): MaterialsPage {
  const of = asked(index, query)
  const groups = index.all<Record<MaterialFacet, string | null> & { count: number }>(
    `SELECT ${MATERIAL_FACETS.map((facet) => `${FACETS[facet]} AS "${facet}"`).join(', ')}, count(*) AS count
      FROM ${of.from} WHERE ${of.where.join(' AND ')} GROUP BY ${MATERIAL_FACETS.map((_, n) => n + 1).join(', ')}`,
    of.params,
  )
  const filters = facetsAsked(query)
  const facets = Object.fromEntries(MATERIAL_FACETS.map((facet) => [facet, {}])) as MaterialsPage['facets']
  let total = 0
  for (const group of groups) {
    const failed = filters.filter((facet) => !query.facets[facet]!.includes(group[facet] ?? ''))
    if (failed.length === 0) total += group.count
    for (const facet of MATERIAL_FACETS) {
      const value = group[facet]
      if (value !== null && failed.every((f) => f === facet)) facets[facet][value] = (facets[facet][value] ?? 0) + group.count
    }
  }
  return { tiles: total === 0 ? [] : tiles(index, found(index, of, query)), total, facets }
}

/** `values` without those the index has none of. */
const known = <T extends object>(values: T) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as { [K in keyof T]?: NonNullable<T[K]> }

interface TileRow {
  id: string
  kind: MediaKind
  name: string
  kept: number
  away: number
  hash: string
  state: FileState
  reason: string | null
  width: number | null
  height: number | null
  duration: number | null
  wave: Uint8Array | null
  similar: number
}

/** The tiles of the materials of `keys`, in that order. */
function tiles(index: MaterialsIndex, keys: number[]): MaterialTile[] {
  const rows = index.all<TileRow>(
    `SELECT tile.id, tile.kind, tile.name, tile.kept, file.hash, file.state, file.reason, file.width, file.height, file.duration, file.wave,
      (SELECT count(*) FROM near JOIN item ON item.file = near.other AND ${live} WHERE near.file = file.key) AS similar,
      tile.kept = 0 AND NOT EXISTS (
        SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND NOT folder.missing
      ) AS away
      FROM json_each(?) AS asked JOIN item AS tile ON tile.key = asked.value JOIN file ON file.key = tile.file ORDER BY asked.key`,
    JSON.stringify(keys),
  )
  return rows.map(({ kept, away, reason, width, height, duration, wave, ...row }) => ({
    ...row,
    ...known({ reason, width, height, duration, wave: wave && [...wave] }),
    ...(kept ? {} : { linked: true as const }),
    ...(away ? { away: true as const } : {}),
  }))
}

/** What a material was made with: what it was kept with wins over what its file says. */
const madeOf = (recipe: string | null, embedded: string | null): MaterialDetail['made'] =>
  recipe !== null
    ? { prompt: (JSON.parse(recipe) as Recipe).prompt }
    : embedded !== null
      ? (JSON.parse(embedded) as Required<MaterialDetail>['made'])
      : undefined

interface DetailRow {
  key: number
  file: number
  format: string
  bytes: number
  note: string
  aspects: string
  author: string | null
  licence: string | null
  rights: string | null
  recipe: string | null
  embedded: string | null
  added: number
  deleted: number | null
}

/** Everything of the materials `ids`, of those that are there. */
export function details(index: MaterialsIndex, ids: string[]): MaterialDetail[] {
  const rows = index.all<DetailRow>(
    `SELECT item.key, item.file, file.format, file.bytes, item.note, item.aspects, coalesce(item.author, file.author) AS author,
      coalesce(item.licence, file.licence) AS licence, file.rights, item.recipe, file.recipe AS embedded, item.added, item.deleted
      FROM json_each(?) AS asked JOIN item ON item.id = asked.value JOIN file ON file.key = item.file ORDER BY asked.key`,
    JSON.stringify(ids),
  )
  const shown = tiles(
    index,
    rows.map((row) => row.key),
  )
  return rows.map(({ key, file, format, bytes, note, aspects, author, licence, rights, recipe, embedded, added, deleted }, n) => {
    const made = madeOf(recipe, embedded)
    return {
      ...shown[n]!,
      format,
      bytes,
      added,
      note,
      aspects: JSON.parse(aspects) as Aspect[],
      ...known({ deleted, author, licence }),
      ...(rights === null ? {} : { rights: JSON.parse(rights) as MaterialRights }),
      ...(made ? { made } : {}),
      ...(recipe === null ? {} : { recipe: JSON.parse(recipe) as Recipe }),
      colours: index
        .all<Oklab & { share: number }>('SELECT l, a, b, share FROM colour WHERE file = ? ORDER BY rank', file)
        .map(({ share, ...colour }) => ({ hex: hexOf(colour), share })),
      sources: index
        .all<MaterialSource & { from: string | null }>(
          'SELECT how, at, name, page, title, author, licence, origin AS "from" FROM source WHERE item = ? ORDER BY at DESC, key DESC',
          key,
        )
        .map(({ how, at, ...said }) => ({ how, at, ...known(said) })),
      places: index.all<MaterialPlace>(
        'SELECT folder.id AS folder, place.path FROM place JOIN folder ON folder.key = place.folder WHERE place.file = ? ORDER BY place.key',
        file,
      ),
      collections: index
        .all<{ id: string }>(
          'SELECT id FROM collection JOIN member ON member.collection = collection.key WHERE member.item = ? AND deleted IS NULL ORDER BY key',
          key,
        )
        .map((row) => row.id),
      alike: tiles(
        index,
        index
          .all<{ key: number }>(
            `SELECT item.key FROM near JOIN item ON item.file = near.other AND ${live} WHERE near.file = ? ORDER BY distance, item.key LIMIT ?`,
            file,
            ALIKE_SHOWN,
          )
          .map((row) => row.key),
      ),
    }
  })
}

/** What a search of the material `key` looks in, but for the names of its 合集. */
export function textOf(index: MaterialsIndex, key: number): string {
  const item = index.get<{
    name: string
    note: string
    aspects: string
    author: string | null
    said: string | null
    recipe: string | null
    embedded: string | null
  }>(
    `SELECT item.name, item.note, item.aspects, item.author, file.author AS said, item.recipe, file.recipe AS embedded
      FROM ${FROM} WHERE item.key = ?`,
    key,
  )
  if (!item) return ''
  const sources = index.all<Record<'name' | 'page' | 'title' | 'author', string | null>>(
    'SELECT DISTINCT name, page, title, author FROM source WHERE item = ?',
    key,
  )
  const places = index.all<{ path: string }>('SELECT place.path FROM place JOIN item ON item.file = place.file WHERE item.key = ?', key)
  return folded(
    [
      item.name,
      item.note,
      ...(JSON.parse(item.aspects) as Aspect[]).map((aspect) => ASPECTS[aspect]),
      item.author ?? item.said,
      madeOf(item.recipe, item.embedded)?.prompt,
      ...sources.flatMap((source) => [source.name, source.page, source.title, source.author]),
      ...places.map((place) => place.path),
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

/** How many `query` finds. */
function countOf(index: MaterialsIndex, query: SavedSearch): number {
  const { from, where, params } = narrowed(asked(index, query), query)
  return index.get<{ count: number }>(`SELECT count(*) AS count FROM ${from} WHERE ${where.join(' AND ')}`, params)!.count
}

/** The 合集, and the searches kept among them, in the order they were made. */
function collections(index: MaterialsIndex): MaterialCollection[] {
  // A bare column comes from the row the one max() is of: the newest member that has a picture to show.
  const filled = index.all<{ key: number; count: number; newest: number | null; hash: string }>(
    `SELECT held.top AS key, count(DISTINCT item.key) AS count, file.hash,
      max(CASE WHEN item.kind <> 'audio' AND file.state = 'ready' THEN held.added END) AS newest
      FROM (${HELD}) AS held JOIN item ON item.key = held.item AND ${live} JOIN file ON file.key = item.file GROUP BY held.top`,
  )
  const members = new Map(filled.map((row) => [row.key, row]))
  const rows = index.all<{ key: number; id: string; name: string; parent: string | null; cover: string | null; query: string | null }>(
    `SELECT collection.key, collection.id, collection.name, above.id AS parent, file.hash AS cover, collection.query FROM collection
      LEFT JOIN collection AS above ON above.key = collection.parent
      LEFT JOIN item ON item.key = collection.cover AND ${live} LEFT JOIN file ON file.key = item.file
      WHERE collection.deleted IS NULL ORDER BY collection.key`,
  )
  return rows.map(({ key, id, name, parent, cover, query }) => {
    if (query !== null) {
      const searched = JSON.parse(query) as SavedSearch
      return { id, name, parent, cover: null, count: countOf(index, searched), query: searched }
    }
    const { count = 0, newest = null, hash = null } = members.get(key) ?? {}
    return { id, name, parent, cover: cover ?? (newest === null ? null : hash), count }
  })
}

/** The linked folders in the order they were linked. `isLooking` tells, by key, whether one is being looked through. */
const folders = (index: MaterialsIndex, isLooking: (key: number) => boolean): LinkedFolder[] =>
  index
    .all<Pick<LinkedFolder, 'id' | 'path' | 'count'> & { key: number; missing: number; reason: string | null }>(
      // The few in the 回收站 taken off, as asking each file whether it is there takes long in a large folder.
      `SELECT key, id, path, missing, reason, (SELECT count(DISTINCT file) FROM place WHERE place.folder = folder.key) - (
        SELECT count(*) FROM item WHERE deleted IS NOT NULL AND EXISTS (
          SELECT 1 FROM place WHERE place.folder = folder.key AND place.file = item.file
        )
      ) AS count FROM folder ORDER BY key`,
    )
    .map(({ key, missing, reason, ...folder }) => ({
      ...folder,
      ...(isLooking(key) ? { looking: true } : {}),
      ...(missing ? { missing: true } : {}),
      ...known({ reason }),
    }))

/** Why each file waits that is there: to be read, or in a linked folder to be told apart from the others first. */
const WAITING = `(SELECT reason FROM file WHERE state = 'waiting' AND ${READABLE} UNION ALL
  SELECT place.reason FROM place JOIN folder ON folder.key = place.folder WHERE place.state = 'waiting' AND NOT folder.missing)`

/** From the few files that failed on: SQLite would begin with every item. */
const FAILED = `FROM file CROSS JOIN item ON item.file = file.key AND ${live} WHERE file.state = 'failed'`

/** How the library stands, but for what the index does not know. */
export const stateOf = (index: MaterialsIndex, isLooking: (folder: number) => boolean): Omit<MaterialsState, 'revision' | 'restored'> => ({
  counts: index.get<MaterialsState['counts']>(
    `SELECT count(*) FILTER (WHERE ${live}) AS "all", count(*) FILTER (WHERE ${live} AND ${UNSORTED}) AS unsorted,
      count(*) FILTER (WHERE item.deleted IS NOT NULL AND item.gone IS NULL) AS bin FROM item`,
  )!,
  collections: collections(index),
  folders: folders(index, isLooking),
  left: index.get<{ count: number }>(`SELECT count(*) AS count FROM ${WAITING}`)!.count,
  held: index.all(`SELECT reason, count(*) AS count FROM ${WAITING} WHERE reason IS NOT NULL GROUP BY reason`),
  failed: index.get<{ count: number }>(`SELECT (SELECT count(*) ${FAILED}) + (SELECT count(*) FROM place WHERE state = 'failed') AS count`)!
    .count,
})

/** The files that could not be read, the newest first: those of materials, then those that linked folders have beside them. */
export const problems = (index: MaterialsIndex): MaterialProblem[] => [
  ...index.all<MaterialProblem>(`SELECT item.id, item.name, file.reason ${FAILED} ORDER BY item.key DESC`),
  ...index
    .all<MaterialPlace & { reason: string }>(
      `SELECT folder.id AS folder, place.path, place.reason FROM place JOIN folder ON folder.key = place.folder
        WHERE place.state = 'failed' ORDER BY place.key DESC`,
    )
    .map(({ reason, ...place }) => ({ name: posix.basename(place.path), reason, place })),
]
