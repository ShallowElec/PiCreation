/** Everything read from the index of a 素材库: what a search finds, what a page shows of what is in it, and how it stands. */
import { posix } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import type { MediaKind } from '@picreation/plugin-api'
import { migrateCreation } from '../shared/creationMigration'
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
import { halvesOf, type Look, type MaterialsIndex } from './indexFile'
import { folded, keptOf } from './text'

/** How many bits two looks may differ in and still be marked 相似, and be found by 找相似, where any two differ in about 32. */
export const ALIKE = 8
const FOUND_ALIKE = 16
/** How many bits the look of `file` differs in from the one of `$high` and `$low`. */
export const APART = 'hamming(file.look_high, file.look_low, $high, $low)'
/** How far a colour may be from the one asked, its lightness counted half: a dark red is still red, an orange is not. */
const NEAR_COLOUR = 0.1
/** How many of those that look like a material its page is given. */
const ALIKE_SHOWN = 24

const live = 'item.deleted IS NULL AND item.gone IS NULL'

/** Whether `file` was liked on any of the cards that have it. */
const LIKED = 'EXISTS (SELECT 1 FROM result WHERE result.file = file.key AND result.liked)'

/** Whether `file` can be read now: the library keeps it, or it is in a linked folder or a project that is there. */
export const READABLE = `(EXISTS (SELECT 1 FROM item WHERE item.file = file.key AND item.kept = 1) OR EXISTS (
  SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND place.state = 'ready' AND NOT folder.missing
) OR EXISTS (SELECT 1 FROM result JOIN project ON project.key = result.project WHERE result.file = file.key AND project.there))`

/** What is in each live 合集 `inside.top`, in it itself or in one inside it. A deleted one took those in it along. */
const HELD = `WITH RECURSIVE inside (top, key) AS (
  SELECT key, key FROM collection WHERE deleted IS NULL
  UNION SELECT inside.top, child.key FROM inside JOIN collection AS child ON child.parent = inside.key AND child.deleted IS NULL
) SELECT member.item, member.added, inside.top FROM inside JOIN member ON member.collection = inside.key`

/** Kept by the library itself, not in a linked folder alone, and in no 合集: what is still to be sorted. */
const UNSORTED = `item.kept = 1 AND NOT EXISTS (
  SELECT 1 FROM member JOIN collection ON collection.key = member.collection AND collection.deleted IS NULL WHERE member.item = item.key
)`

const FACETS: Record<Exclude<MaterialFacet, 'liked'>, string> = {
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

/** What a search asks but for its facets: the tables and conditions, their parameters, and how close a match is. */
interface Asked {
  from: string
  where: string[]
  params: Record<string, SQLInputValue>
  closeness: string[]
  /** What to count and to filter by. */
  facets: Record<MaterialFacet, string>
}

/**
 * What a search goes through as `item`, and how it finds what has its words, as the keys, `by`, of those whose text fits
 * conditions on that. The text of one leaves out the names of what holds it, so that renaming a 合集 rewrites nothing of
 * what is in it: `held` answers the rows of the texts of what those named hold.
 */
const MATERIALS = {
  from: 'item JOIN file ON file.key = item.file',
  liked: 'NULL',
  by: 'item.key',
  said: (fits: string) => `SELECT rowid AS key FROM item_text WHERE ${fits}`,
  names: 'SELECT key, name FROM collection WHERE deleted IS NULL',
  held: (keys: string) => `SELECT item FROM (${HELD}) WHERE top IN ${keys}`,
}
/** Each file once, for the first card that has it: a card that was copied with what it made shows nothing new. */
const RESULTS: typeof MATERIALS = {
  from: `(SELECT key, id, kind, file, name, by_name, NULL AS licence, added FROM result
    WHERE NOT EXISTS (SELECT 1 FROM result AS copy WHERE copy.file = result.file AND copy.key < result.key)
  ) AS item JOIN file ON file.key = item.file`,
  liked: `iif(${LIKED}, 'liked', NULL)`,
  by: 'file.key',
  said: (fits) => `SELECT file AS key FROM result WHERE key IN (SELECT rowid FROM result_text WHERE ${fits})`,
  names: 'SELECT key, name FROM project',
  held: (keys) => `SELECT key FROM result WHERE project IN ${keys}`,
}

/** The keys, as JSON, of what has every word of `text` in what is said of it or in the names of what holds it; null for no words. */
function inText(index: MaterialsIndex, text: string, { said, names, held }: typeof MATERIALS): string | null {
  const words = new Set(folded(text).split(/[\s\p{Cc}]+/u))
  words.delete('')
  if (words.size === 0) return null
  const holders = index.all<{ key: number; name: string }>(names).map(({ key, name }) => ({ key, name: folded(name) }))
  const params: Asked['params'] = {}
  const phrases: string[] = []
  const fits: string[] = []
  for (const [n, word] of [...words].entries()) {
    const named = holders.filter((holder) => holder.name.includes(word)).map((holder) => holder.key)
    // Trigrams find three characters and more. All other words are looked for at once, in what those leave.
    if (named.length === 0 && [...word].length >= 3) {
      phrases.push(`"${word.replaceAll('"', '""')}"`)
      continue
    }
    params[`word${n}`] = `%${word.replace(/[\\%_]/g, '\\$&')}%`
    let fit = `text LIKE $word${n} ESCAPE '\\'`
    if (named.length > 0) {
      params[`named${n}`] = JSON.stringify(named)
      fit = `(${fit} OR rowid IN (${held(`(SELECT value FROM json_each($named${n}))`)}))`
    }
    fits.push(fit)
  }
  if (phrases.length > 0) {
    params['phrases'] = phrases.join(' AND ')
    fits.unshift('text MATCH $phrases')
  }
  // By itself, as a page of what is found and the counts of each facet both ask for it.
  return index.get<{ keys: string }>(`SELECT json_group_array(key) AS keys FROM (${said(fits.join(' AND '))})`, params)!.keys
}

function asked(index: MaterialsIndex, query: SavedSearch): Asked {
  const params: Asked['params'] = {}
  const list = query.in === 'results' ? RESULTS : MATERIALS
  const where = [list === RESULTS ? 'TRUE' : query.in === 'bin' ? 'item.deleted IS NOT NULL AND item.gone IS NULL' : live]
  const closeness: string[] = []
  let { from } = list
  if (query.in === 'unsorted') where.push(UNSORTED)
  if (typeof query.in === 'object' && 'collection' in query.in) {
    where.push(`item.key IN (SELECT item FROM (${HELD}) WHERE top = (SELECT key FROM collection WHERE id = $collection))`)
    params['collection'] = query.in.collection
  }
  if (typeof query.in === 'object' && 'folder' in query.in) {
    where.push('EXISTS (SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND folder.id = $folder)')
    params['folder'] = query.in.folder
  }
  const having = inText(index, query.text, list)
  if (having !== null) {
    where.push(`${list.by} IN (SELECT value FROM json_each($having))`)
    params['having'] = having
  }
  if (query.like) {
    const { like } = query
    const look =
      'look' in like
        ? halvesOf(like.look)
        : index.get<Look>(
            `SELECT look_high AS high, look_low AS low FROM file WHERE look_high IS NOT NULL
              AND key IN (SELECT file FROM item WHERE id = $id UNION ALL SELECT file FROM result WHERE id = $id)`,
            { id: like.id },
          )
    // One that is gone, or not read yet, is like nothing.
    where.push('file.look_high IS NOT NULL', `${APART} <= ${look ? FOUND_ALIKE : -1}`)
    Object.assign(params, look ?? { high: 0, low: 0 })
    if ('id' in like) {
      where.push('item.id <> $like')
      params['like'] = like.id
    }
    closeness.push(APART)
  }
  if (query.colour) {
    const apart = 'sqrt((l - $l) * (l - $l) / 4 + (a - $a) * (a - $a) + (b - $b) * (b - $b))'
    // Most are too far off one way alone, which is told in a fraction of the time. Of two as near, the one with more of it.
    from += ` JOIN (SELECT file, min(${apart} + ${NEAR_COLOUR} * (1 - share)) AS apart FROM colour
      WHERE abs(a - $a) <= ${NEAR_COLOUR} AND abs(b - $b) <= ${NEAR_COLOUR} AND ${apart} <= ${NEAR_COLOUR}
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
  return { from, where, params, closeness, facets: { ...FACETS, liked: list.liked } }
}

const facetsAsked = (query: SavedSearch) => MATERIAL_FACETS.filter((facet) => query.facets[facet]?.length)

/** `of` narrowed to the values asked for each facet. */
function narrowed(of: Asked, query: SavedSearch): Asked {
  const facets = facetsAsked(query)
  return {
    ...of,
    where: [...of.where, ...facets.map((facet) => `${of.facets[facet]} IN (SELECT value FROM json_each($${facet}))`)],
    params: { ...of.params, ...Object.fromEntries(facets.map((facet) => [facet, JSON.stringify(query.facets[facet])])) },
  }
}

/** The keys of the materials `query` finds, in its order, from `offset` on. */
function found(index: MaterialsIndex, of: Asked, query: MaterialSearch): number[] {
  const { from, where, params, closeness } = narrowed(of, query)
  const matching = `FROM ${from} WHERE ${where.join(' AND ')}`
  const { offset, limit, order = closeness.length > 0 ? 'closest' : 'newest' } = query
  const newest = query.in === 'bin' ? 'item.deleted DESC' : 'item.added DESC'
  const orders = {
    newest: [newest],
    oldest: ['item.added'],
    name: ['item.by_name'],
    bytes: ['file.bytes DESC'],
    closest: [...closeness, newest],
  }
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
  // As one text for all facets, which is sorted in two thirds of the time that a column for each takes.
  const groups = index.all<{ values: string; count: number }>(
    `SELECT json_array(${MATERIAL_FACETS.map((facet) => of.facets[facet]).join(', ')}) AS "values", count(*) AS count
      FROM ${of.from} WHERE ${of.where.join(' AND ')} GROUP BY 1`,
    of.params,
  )
  const filters = facetsAsked(query)
  const facets = Object.fromEntries(MATERIAL_FACETS.map((facet) => [facet, {}])) as MaterialsPage['facets']
  let total = 0
  for (const { values, count } of groups) {
    const each = JSON.parse(values) as (string | null)[]
    const group = Object.fromEntries(MATERIAL_FACETS.map((facet, n) => [facet, each[n]!])) as Record<MaterialFacet, string | null>
    const failed = filters.filter((facet) => !query.facets[facet]!.includes(group[facet] ?? ''))
    if (failed.length === 0) total += count
    for (const facet of MATERIAL_FACETS) {
      const value = group[facet]
      if (value !== null && failed.every((f) => f === facet)) facets[facet][value] = (facets[facet][value] ?? 0) + count
    }
  }
  return { tiles: total === 0 ? [] : tiles(index, query.in === 'results' ? 'result' : 'item', found(index, of, query)), total, facets }
}

/** `values` without those the index has none of. */
const known = <T extends object>(values: T) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null)) as { [K in keyof T]?: NonNullable<T[K]> }

interface TileRow {
  id: string
  kind: MediaKind
  name: string
  linked: number
  away: number
  liked: number
  hash: string
  state: FileState
  reason: string | null
  width: number | null
  height: number | null
  duration: number | null
  wave: Uint8Array | null
  similar: number
}

/** What the tile of a material shows of it, and that of a result, whose file is in its project. */
const SHOWN = {
  item: `tile.kept = 0 AS linked, tile.kept = 0 AND NOT EXISTS (
      SELECT 1 FROM place JOIN folder ON folder.key = place.folder WHERE place.file = file.key AND NOT folder.missing
    ) AS away, 0 AS liked, (SELECT count(*) FROM near JOIN item ON item.file = near.other AND ${live} WHERE near.file = file.key) AS similar`,
  result: `0 AS linked, 0 AS away, ${LIKED} AS liked, 0 AS similar`,
}

/** The tiles of the materials or results of `keys`, in that order. */
function tiles(index: MaterialsIndex, of: keyof typeof SHOWN, keys: number[]): MaterialTile[] {
  const rows = index.all<TileRow>(
    `SELECT tile.id, tile.kind, tile.name, ${SHOWN[of]}, file.hash, file.state, file.reason, file.width, file.height, file.duration, file.wave
      FROM json_each(?) AS asked JOIN ${of} AS tile ON tile.key = asked.value JOIN file ON file.key = tile.file ORDER BY asked.key`,
    JSON.stringify(keys),
  )
  return rows.map(({ linked, away, liked, reason, width, height, duration, wave, ...row }) => ({
    ...row,
    ...known({ reason, width, height, duration, wave: wave && [...wave] }),
    ...(linked ? { linked: true as const } : {}),
    ...(away ? { away: true as const } : {}),
    ...(liked ? { liked: true as const } : {}),
  }))
}

/** An indexed result or material can outlive the project that originally held its design. */
export const indexedRecipe = (text: string): Recipe => migrateCreation(JSON.parse(text)) as Recipe

/** What a material was made with: what it was kept with wins over what its file says. */
const madeOf = (recipe: Recipe | null, embedded: string | null): MaterialDetail['made'] =>
  recipe !== null ? { prompt: recipe.prompt } : embedded !== null ? (JSON.parse(embedded) as Required<MaterialDetail>['made']) : undefined

/** What a page shows of a material and of a result alike, beside its tile. */
interface Said {
  key: number
  file: number
  format: string
  bytes: number
  author: string | null
  licence: string | null
  rights: string | null
  recipe: string | null
  embedded: string | null
  added: number
}
const FILE_SAID = 'file.key AS file, file.format, file.bytes, file.rights, file.recipe AS embedded'

function saidOf(index: MaterialsIndex, { file, format, bytes, author, licence, rights, recipe, embedded, added }: Said) {
  const saved = recipe === null ? null : indexedRecipe(recipe)
  const made = madeOf(saved, embedded)
  return {
    format,
    bytes,
    added,
    ...known({ author, licence }),
    ...(rights === null ? {} : { rights: JSON.parse(rights) as MaterialRights }),
    ...(made ? { made } : {}),
    ...(saved === null ? {} : { recipe: saved }),
    colours: index
      .all<Oklab & { share: number }>('SELECT l, a, b, share FROM colour WHERE file = ? ORDER BY rank', file)
      .map(({ share, ...colour }) => ({ hex: hexOf(colour), share })),
  }
}

type SourceRow = Omit<MaterialSource, 'project'> & Record<'from' | 'project' | 'project_name' | 'node', string | null>

function materialDetails(index: MaterialsIndex, ids: string[]): MaterialDetail[] {
  const rows = index.all<Said & { note: string; aspects: string; deleted: number | null }>(
    `SELECT item.key, ${FILE_SAID}, coalesce(item.author, file.author) AS author, coalesce(item.licence, file.licence) AS licence,
      item.recipe, item.added, item.note, item.aspects, item.deleted
      FROM json_each(?) AS asked JOIN item ON item.id = asked.value JOIN file ON file.key = item.file ORDER BY asked.key`,
    JSON.stringify(ids),
  )
  const shown = tiles(
    index,
    'item',
    rows.map((row) => row.key),
  )
  return rows.map((row, n) => ({
    ...shown[n]!,
    ...saidOf(index, row),
    ...known({ deleted: row.deleted }),
    note: row.note,
    aspects: JSON.parse(row.aspects) as Aspect[],
    sources: index
      .all<SourceRow>(
        `SELECT how, at, name, page, title, author, licence, origin AS "from", project, project_name, node FROM source WHERE item = ?
          ORDER BY at DESC, key DESC`,
        row.key,
      )
      .map(({ how, at, project, project_name, node, ...said }) => ({
        how,
        at,
        ...known(said),
        ...(project === null ? {} : { project: { key: project, name: project_name!, node: node! } }),
      })),
    places: index.all<MaterialPlace>(
      'SELECT folder.id AS folder, place.path FROM place JOIN folder ON folder.key = place.folder WHERE place.file = ? ORDER BY place.key',
      row.file,
    ),
    collections: index
      .all<{ id: string }>(
        'SELECT id FROM collection JOIN member ON member.collection = collection.key WHERE member.item = ? AND deleted IS NULL ORDER BY key',
        row.key,
      )
      .map((collection) => collection.id),
    alike: tiles(
      index,
      'item',
      index
        .all<{ key: number }>(
          `SELECT item.key FROM near JOIN item ON item.file = near.other AND ${live} WHERE near.file = ? ORDER BY distance, item.key LIMIT ?`,
          row.file,
          ALIKE_SHOWN,
        )
        .map((other) => other.key),
    ),
  }))
}

interface ResultRow extends Said {
  node: string
  asset: string
  model: string | null
  seed: number | null
  project: string
  project_name: string
  material: string | null
}

function resultDetails(index: MaterialsIndex, ids: string[]): MaterialDetail[] {
  const rows = index.all<ResultRow>(
    `SELECT result.key, ${FILE_SAID}, file.author, file.licence, result.recipe, result.added, result.node, result.asset, result.model,
      result.seed, project.id AS project, project.name AS project_name, item.id AS material
      FROM json_each(?) AS asked JOIN result ON result.id = asked.value JOIN file ON file.key = result.file
      JOIN project ON project.key = result.project LEFT JOIN item ON item.file = file.key AND ${live} ORDER BY asked.key`,
    JSON.stringify(ids),
  )
  const shown = tiles(
    index,
    'result',
    rows.map((row) => row.key),
  )
  return rows.map((row, n) => ({
    ...shown[n]!,
    ...saidOf(index, row),
    ...{ note: '', aspects: [], sources: [], places: [], collections: [], alike: [] },
    result: {
      project: { key: row.project, name: row.project_name, node: row.node },
      asset: row.asset,
      ...known({ model: row.model, seed: row.seed, material: row.material }),
    },
  }))
}

/** Everything of the materials and results `ids`, of those that are there. */
export function details(index: MaterialsIndex, ids: string[]): MaterialDetail[] {
  const found = new Map([...materialDetails(index, ids), ...resultDetails(index, ids)].map((detail) => [detail.id, detail]))
  return ids.flatMap((id) => found.get(id) ?? [])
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
      FROM item JOIN file ON file.key = item.file WHERE item.key = ?`,
    key,
  )
  if (!item) return ''
  const made = madeOf(item.recipe === null ? null : (JSON.parse(item.recipe) as Recipe), item.embedded)
  const sources = index.all<Record<'name' | 'page' | 'title' | 'author' | 'project_name', string | null>>(
    'SELECT DISTINCT name, page, title, author, project_name FROM source WHERE item = ?',
    key,
  )
  const places = index.all<{ path: string }>('SELECT place.path FROM place JOIN item ON item.file = place.file WHERE item.key = ?', key)
  return folded(
    [
      item.name,
      item.note,
      ...(JSON.parse(item.aspects) as Aspect[]).map((aspect) => ASPECTS[aspect]),
      item.author ?? item.said,
      made && keptOf(made.prompt),
      ...sources.flatMap((source) => [source.name, source.page, source.title, source.author, source.project_name]),
      ...places.map((place) => place.path),
    ]
      .filter(Boolean)
      .join('\n'),
  )
}

/** What each search kept among the 合集 searches, by its id. */
export const savedSearches = (index: MaterialsIndex): Map<string, SavedSearch> =>
  new Map(
    index
      .all<{ id: string; query: string }>('SELECT id, query FROM collection WHERE query IS NOT NULL AND deleted IS NULL')
      .map(({ id, query }) => [id, JSON.parse(query) as SavedSearch]),
  )

/** How many `query` finds. */
export function countOf(index: MaterialsIndex, query: SavedSearch): number {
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
    if (query !== null) return { id, name, parent, cover: null, query: JSON.parse(query) as SavedSearch }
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

/**
 * The materials whose files failed, and the results of whom none is a material. From the few such files on: SQLite would
 * begin with every item.
 */
const FAILED = `(SELECT item.id, item.name, file.reason, file.added FROM file CROSS JOIN item ON item.file = file.key AND ${live}
  WHERE file.state = 'failed' UNION ALL
  SELECT result.id, result.name, file.reason, file.added FROM file
    CROSS JOIN result ON result.key = (SELECT min(key) FROM result WHERE result.file = file.key)
    WHERE file.state = 'failed' AND NOT EXISTS (SELECT 1 FROM item WHERE item.file = file.key AND ${live}))`

/** How the library stands, but for what the index does not know. */
export const stateOf = (
  index: MaterialsIndex,
  isLooking: (folder: number) => boolean,
): Omit<MaterialsState, 'revision' | 'restored' | 'looking'> => ({
  counts: index.get<MaterialsState['counts']>(
    `SELECT count(*) FILTER (WHERE ${live}) AS "all", count(*) FILTER (WHERE ${live} AND ${UNSORTED}) AS unsorted,
      count(*) FILTER (WHERE item.deleted IS NOT NULL AND item.gone IS NULL) AS bin,
      (SELECT count(DISTINCT file) FROM result) AS results FROM item`,
  )!,
  collections: collections(index),
  folders: folders(index, isLooking),
  left: index.get<{ count: number }>(`SELECT count(*) AS count FROM ${WAITING}`)!.count,
  held: index.all(`SELECT reason, count(*) AS count FROM ${WAITING} WHERE reason IS NOT NULL GROUP BY reason`),
  failed: index.get<{ count: number }>(
    `SELECT (SELECT count(*) FROM ${FAILED}) + (SELECT count(*) FROM place WHERE state = 'failed') AS count`,
  )!.count,
})

/** The files that could not be read, the newest first: those of materials and results, then those only linked folders have. */
export const problems = (index: MaterialsIndex): MaterialProblem[] => [
  ...index.all<MaterialProblem>(`SELECT id, name, reason FROM ${FAILED} ORDER BY added DESC`),
  ...index
    .all<MaterialPlace & { reason: string }>(
      `SELECT folder.id AS folder, place.path, place.reason FROM place JOIN folder ON folder.key = place.folder
        WHERE place.state = 'failed' ORDER BY place.key DESC`,
    )
    .map(({ reason, ...place }) => ({ name: posix.basename(place.path), reason, place })),
]
