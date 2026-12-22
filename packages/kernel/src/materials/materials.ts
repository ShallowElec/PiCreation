/**
 * 素材库 of one person: the files they keep, in `blobs/` under the SHA-256 of their bytes; what they and the files say of
 * them, in the index; and the small pictures made of them, in `derived/`. It never asks who is calling: a kernel on a
 * computer opens the one of the person at it.
 */
import { randomUUID } from 'node:crypto'
import { constants, copyFile, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { MediaKind } from '@picreation/plugin-api'
import { receiveUpload, uploadPath } from '../bundle'
import { sha256Of } from '../download'
import {
  MATERIAL_FORMATS,
  type AddedMaterial,
  type Aspect,
  type CollectionChange,
  type FileState,
  type MaterialChange,
  type MaterialDetail,
  type MaterialEntry,
  type MaterialProblem,
  type MaterialRights,
  type MaterialSearch,
  type MaterialsPage,
  type MaterialsState,
} from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { THUMB_WIDTHS, type ThumbWidth } from '../shared/thumbs'
import { thumbnails } from '../thumbs'
import type { Oklab } from './colour'
import { MaterialsIndex } from './indexFile'
import { ALIKE, details, problems, search, stateOf, textOf } from './queries'
import { formatOf, HEAD_BYTES } from './sniff'

/** How long what was deleted stays in the 回收站. */
const DELETED_KEPT_MS = 30 * 24 * 60 * 60 * 1000
/** The width of the small picture made of each when it is read, which those narrower are made from. */
const SMALL_WIDTH = 512
/** How long after the last copy of the index the next is made, when something was done by hand since. */
const COPY_EVERY_MS = 60 * 60 * 1000

/** What a material brought in without a name is called. */
const UNNAMED: Record<MediaKind, string> = { image: '图片', video: '视频', audio: '声音' }
const FOUND_AGAIN = '找回的素材'

/** What the bytes of a file say. */
export interface FileFacts {
  width?: number
  height?: number
  /** Seconds. */
  duration?: number
  /** Of a picture: 64 bits as 16 hex digits, few of which differ between pictures that look alike. */
  look?: string
  /** Up to five, the largest share first. */
  colours?: (Oklab & { share: number })[]
  /** Of a sound: about 200 peaks over its length, 0 to 255. */
  wave?: Uint8Array
  author?: string
  licence?: string
  rights?: MaterialRights
}

/** Reads files outside this process, so that a large or a broken one holds up nothing here. */
export interface MaterialsIndexer {
  /**
   * What the file at `path` says, a small WebP of it written to `small`, if that is named. Rejects as `unavailable` when
   * nothing can be read now, and else with why this one cannot be, in words for the person.
   */
  read(path: string, small?: string): Promise<FileFacts>
}

interface MaterialsOptions {
  /** The library's own folder. */
  dir: string
  /** Reads pictures. */
  indexer: MaterialsIndexer
  /** Reads videos and sounds, which wait as long as there is none. */
  media?: MaterialsIndexer
  /** What the picture at `path`, of media type `type`, was made with, as its file says; null when it does not. */
  made?(path: string, type: string): Promise<MaterialDetail['made'] | null>
  /** Hears that the library changed, which `state` then tells. */
  changed(): void
  warn(message: string): void
}

/** An indexer, which files it reads, in SQL, and whether it is at one. */
interface Reader {
  indexer: MaterialsIndexer
  files: string
  busy: boolean
}

/** What was said of a file when it was brought in; one with no `how` was brought in by no one. */
type Said = Partial<Omit<MaterialEntry, 'upload' | 'path'>>

interface BlobFile {
  hash: string
  format: string
  bytes: number
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function headOf(path: string): Promise<Uint8Array> {
  const handle = await open(path)
  try {
    const head = new Uint8Array(HEAD_BYTES)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    return head.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

export class Materials {
  readonly #o: MaterialsOptions
  readonly #blobs: string
  readonly #derived: string
  readonly #incoming: string
  readonly #thumbnail: ReturnType<typeof thumbnails>
  #opened: MaterialsIndex | null = null
  /** Why no index is open. */
  #why = new KernelError('unavailable', '素材库未打开')
  // Counted from the time on, so that a page never takes a number of an earlier kernel's for one of this one's.
  #revision = Date.now()
  #restored: MaterialsState['restored']
  /** Settles when what adds or deletes files is done: two at once could delete a file the other counts on. */
  #busy: Promise<unknown> = Promise.resolve()
  /** One file at a time each, so that pictures go on while a video takes its minutes. */
  readonly #readers: Reader[]
  /** When the index was last copied, and the wait for the next copy. */
  #copied = 0
  #copyTimer: NodeJS.Timeout | undefined

  constructor(options: MaterialsOptions) {
    this.#o = options
    this.#blobs = join(options.dir, 'blobs')
    this.#derived = join(options.dir, 'derived')
    this.#incoming = join(options.dir, 'incoming')
    this.#thumbnail = thumbnails(this.#derived)
    this.#readers = [{ indexer: options.indexer, files: "kind = 'image'", busy: false }]
    if (options.media) this.#readers.push({ indexer: options.media, files: "kind <> 'image'", busy: false })
  }

  /** Opens the library, or makes it. One that does not open keeps nothing else from working: its calls say why. */
  async open(): Promise<void> {
    try {
      // What was still being brought in when the kernel ended, its page sends again.
      await rm(this.#incoming, { recursive: true, force: true })
      for (const folder of [this.#blobs, this.#incoming]) await mkdir(folder, { recursive: true })
      const opened = await MaterialsIndex.open(this.#o.dir)
      this.#opened = opened.index
      this.#copied = (await opened.index.copied()) ?? 0
      if (opened.was !== 'kept') {
        const found = await this.#reconcile()
        if (opened.was !== 'new' || found > 0) this.#restored = { from: opened.was === 'copied' ? opened.from : null, found }
      }
      await this.#expire()
      this.#planCopy()
      this.#read()
    } catch (error) {
      this.#o.warn(`could not open the library in ${this.#o.dir}: ${messageOf(error)}`)
      this.#why = error instanceof KernelError ? error : new KernelError('unavailable', `素材库打不开：${messageOf(error)}`)
      this.#shut()
    }
  }

  /** Waits for what adds or deletes files, then closes the index. */
  close(): Promise<void> {
    return this.#serially(async () => this.#shut())
  }

  #shut(): void {
    clearTimeout(this.#copyTimer)
    const index = this.#opened
    this.#opened = null
    try {
      index?.close()
    } catch (error) {
      this.#o.warn(`could not close the library in ${this.#o.dir}: ${messageOf(error)}`)
    }
  }

  get #index(): MaterialsIndex {
    if (!this.#opened) throw this.#why
    return this.#opened
  }

  #serially<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#busy.then(work)
    this.#busy = Promise.allSettled([run])
    return run
  }

  /** Notes a change. One a person made `byHand` is in no file and cannot be read again, so it has the index copied. */
  #changed(byHand: boolean): void {
    this.#revision++
    if (byHand) {
      this.#index.setMeta('touched', Date.now())
      this.#planCopy()
    }
    this.#o.changed()
  }

  #planCopy(): void {
    if (this.#copyTimer || (this.#index.meta('touched') ?? 0) <= this.#copied) return
    this.#copyTimer = setTimeout(() => void this.#copy(), Math.max(0, this.#copied + COPY_EVERY_MS - Date.now())).unref()
  }

  async #copy(): Promise<void> {
    // What is done while it is made may miss it, so counts as done since. One that fails is tried again in an hour.
    this.#copied = Date.now()
    await this.#serially(async () => this.#opened?.copy()).catch((error: unknown) =>
      this.#o.warn(`could not copy the index of the library: ${messageOf(error)}`),
    )
    this.#copyTimer = undefined
    if (this.#opened) this.#planCopy()
  }

  state(): MaterialsState {
    return { revision: this.#revision, ...(this.#restored && { restored: this.#restored }), ...stateOf(this.#index) }
  }

  /** Catches up with what changed without anyone telling the library, then answers how it stands. */
  async refresh(): Promise<MaterialsState> {
    await this.#expire()
    this.#read()
    return this.state()
  }

  search(query: MaterialSearch): MaterialsPage {
    return search(this.#index, query)
  }

  details(ids: string[]): MaterialDetail[] {
    return details(this.#index, ids)
  }

  problems(): MaterialProblem[] {
    return problems(this.#index)
  }

  /** The file of `hash` and the media type it is served as; null when no material has it. */
  file(hash: string): { path: string; type: string } | null {
    const file = this.#index.get<{ format: string }>(
      'SELECT format FROM file JOIN item ON item.file = file.key WHERE hash = ? AND kept = 1',
      hash,
    )
    return file ? { path: this.#blob(hash, file.format), type: MATERIAL_FORMATS[file.format]!.type } : null
  }

  /** A WebP of the picture `hash`, `width` pixels wide at most; null when there is none to show. */
  async thumbnail(hash: string, width: ThumbWidth): Promise<Uint8Array | null> {
    const read = this.#index.get<{ kind: MediaKind; state: FileState }>('SELECT kind, state FROM file WHERE hash = ?', hash)
    if (read?.kind !== 'image' || read.state === 'failed') return null
    const small = width < SMALL_WIDTH ? await this.#thumbnail(hash, this.#small(hash), width) : null
    const file = this.file(hash)
    if (small || !file) return small
    return this.#thumbnail(hash, file.path, width).catch((error: unknown) => {
      // One not read yet may turn out to be unreadable, which is told, with the reason, once it was read.
      if (read.state === 'waiting') return null
      throw error
    })
  }

  /** The look of a picture that `upload` took, to search for its like; the file is not kept. */
  async look(upload: string): Promise<string> {
    const file = uploadPath(this.#incoming, upload)
    try {
      if (MATERIAL_FORMATS[formatOf(await headOf(file)) ?? '']?.kind !== 'image') throw new KernelError('refused', '只能用图片找相似')
      const { look } = await this.#o.indexer.read(file)
      if (look === undefined) throw new KernelError('refused', '这张图片只有一种颜色，找不了相似')
      return look
    } catch (error) {
      throw error instanceof KernelError ? error : new KernelError('refused', this.#refusal(error))
    } finally {
      await rm(file, { force: true })
    }
  }

  /** Why a file could not be taken or read, in words for the person. What there are none for, the log tells. */
  #refusal(error: unknown): string {
    if (error instanceof KernelError) return error.message
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') return '文件已经不在了，请重新添加'
    if (code === 'EACCES' || code === 'EPERM') return '没有读取这个文件的权限'
    if (code === 'ENOSPC') return '磁盘空间不足，腾出空间后重试'
    this.#o.warn(`could not read a file for the library: ${messageOf(error)}`)
    return '读取时出错'
  }

  /** Takes the bytes of a file that `add` is to keep; answers the id it names them by. */
  async upload(body: AsyncIterable<Uint8Array>): Promise<string> {
    if (!this.#opened) throw this.#why
    return receiveUpload(this.#incoming, body)
  }

  /** Keeps files, in the 合集 `collection` if one is named, and answers what became of each. */
  async add(entries: MaterialEntry[], collection?: string): Promise<AddedMaterial[]> {
    const into = collection === undefined ? [] : this.#holders([collection])
    const added: AddedMaterial[] = []
    for (const entry of entries) {
      try {
        added.push(await this.#take(entry, into))
      } catch (error) {
        added.push({ reason: this.#refusal(error) })
        continue
      }
      this.#changed(true)
      this.#read()
    }
    return added
  }

  #blob(hash: string, format: string): string {
    return join(this.#blobs, `${hash}.${format}`)
  }

  #small(hash: string): string {
    return join(this.#derived, String(SMALL_WIDTH), `${hash}.webp`)
  }

  async #take(entry: MaterialEntry, into: number[]): Promise<AddedMaterial> {
    const file = uploadPath(this.#incoming, 'upload' in entry ? entry.upload : randomUUID())
    try {
      const given = 'path' in entry ? entry.path : file
      if ((await stat(given)).isDirectory()) throw new KernelError('refused', '不能添加文件夹')
      const format = formatOf(await headOf(given))
      if (format === null) throw new KernelError('refused', '不支持这种文件：素材库只收图片、视频和声音')
      // A copy of its own, so that what is hashed is what is kept, whatever becomes of the person's file meanwhile. Where
      // the disk can, it shares the original's space.
      if (given !== file) await copyFile(given, file, constants.COPYFILE_FICLONE)
      const hash = await sha256Of(file)
      const said = 'path' in entry ? { name: basename(entry.path), ...entry } : entry
      return await this.#serially(async () => {
        const index = this.#index
        const { size: bytes } = await stat(file)
        const blob = this.#blob(hash, format)
        // Over the same bytes, if they are there already.
        await rename(file, blob)
        try {
          return index.transaction(() => this.#enter({ hash, format, bytes }, said, into, Date.now()))
        } catch (error) {
          if (!this.file(hash)) await rm(blob, { force: true })
          throw error
        }
      })
    } finally {
      await rm(file, { force: true })
    }
  }

  /** Enters a file the library holds. One that is there already keeps what was said of it, and gains only what was not. */
  #enter({ hash, format, bytes }: BlobFile, said: Said, into: number[], now: number): AddedMaterial {
    const index = this.#index
    index.run(
      'INSERT INTO file (hash, kind, format, bytes) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
      hash,
      MATERIAL_FORMATS[format]!.kind,
      format,
      bytes,
    )
    const file = index.get<{ key: number; kind: MediaKind }>('SELECT key, kind FROM file WHERE hash = ?', hash)!
    const there = index.get<{ key: number; id: string; deleted: number | null }>(
      'SELECT key, id, deleted FROM item WHERE file = ?',
      file.key,
    )
    const id = there?.id ?? randomUUID()
    const { how, name = null, page = null, title = null, author = null, licence = null, from = null } = said
    // Without its extension, as its format is shown beside it.
    const called = (name && basename(name).replace(/\.[a-z][a-z0-9]{1,4}$/i, '')) || title || UNNAMED[file.kind]
    const item =
      there?.key ??
      index.run('INSERT INTO item (id, kind, file, kept, name, added) VALUES (?, ?, ?, 1, ?, ?)', id, file.kind, file.key, called, now)
    index.run(
      `UPDATE item SET kept = 1, deleted = NULL, note = CASE note WHEN '' THEN ? ELSE note END, author = coalesce(author, ?),
        licence = coalesce(licence, ?), recipe = coalesce(recipe, ?) WHERE key = ?`,
      said.note ?? '',
      author,
      licence,
      said.recipe ? JSON.stringify(said.recipe) : null,
      item,
    )
    if (how !== undefined) {
      const source = { item, how: from === null ? how : 'frame', at: now, name, page, title, author, licence, origin: from }
      // The same way again says nothing new but when.
      const again = index.get(
        `UPDATE source SET at = $at WHERE item = $item AND how = $how AND name IS $name AND page IS $page AND title IS $title
          AND author IS $author AND licence IS $licence AND origin IS $origin RETURNING key`,
        source,
      )
      if (!again)
        index.run(
          `INSERT INTO source (item, how, at, name, page, title, author, licence, origin)
            VALUES ($item, $how, $at, $name, $page, $title, $author, $licence, $origin)`,
          source,
        )
    }
    this.#put([item], into)
    this.#describe([item])
    // Its file may have been read before, for something else that points to it.
    if (!there) this.#relate(file.key)
    return { id, was: !there ? 'new' : there.deleted === null ? 'there' : 'bin' }
  }

  #put(items: number[], into: number[]): void {
    for (const item of items)
      for (const collection of into)
        this.#index.run('INSERT INTO member VALUES (?, ?, ?) ON CONFLICT DO NOTHING', collection, item, Date.now())
  }

  /** Finds anew the files of materials that look like `file`, of which there are none while it is no material's. */
  #relate(file: number): void {
    const index = this.#index
    index.run('DELETE FROM near WHERE file = $file OR other = $file', { file })
    const mine = index.get<{ look: string | null }>('SELECT look FROM file JOIN item ON item.file = file.key WHERE file.key = ?', file)
    if (!mine?.look) return
    const alike = index.all<{ other: number; distance: number }>(
      `SELECT file.key AS other, hamming(file.look, $look) AS distance FROM file JOIN item ON item.file = file.key
        WHERE file.key <> $file AND file.look IS NOT NULL AND hamming(file.look, $look) <= ${ALIKE}`,
      { file, look: mine.look },
    )
    for (const { other, distance } of alike)
      index.run('INSERT INTO near VALUES ($file, $other, $distance), ($other, $file, $distance)', { file, other, distance })
  }

  /** Has searches find `items` by what is said of them now. */
  #describe(items: number[]): void {
    const index = this.#index
    for (const item of items) index.run('INSERT OR REPLACE INTO item_text (rowid, text) VALUES (?, ?)', item, textOf(index, item))
  }

  /** The keys of the materials `ids`; refuses when one is gone, as what is asked would then be done by half. */
  #items(ids: string[]): number[] {
    const found = this.#index.all<{ key: number }>('SELECT key FROM item WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
    if (found.length < new Set(ids).size) throw new KernelError('not-found', '素材已经不在了，刷新后重试')
    return found.map((row) => row.key)
  }

  #collection(id: string) {
    const row = this.#index.get<{ key: number; name: string; parent: number | null; cover: number | null; query: string | null }>(
      'SELECT key, name, parent, cover, query FROM collection WHERE id = ? AND deleted IS NULL',
      id,
    )
    if (!row) throw new KernelError('not-found', '合集已经不在了，刷新后重试')
    return row
  }

  /** The keys of the 合集 `ids`, to put something in, which nothing can be in a kept search. */
  #holders(ids: string[]): number[] {
    return ids.map((id) => {
      const { key, query } = this.#collection(id)
      if (query !== null) throw new KernelError('refused', '保存的搜索里不能放素材或合集')
      return key
    })
  }

  /** The keys, as JSON, of the 合集 `key` and every one inside it, deleted ones too. */
  #inside(key: number): string {
    return this.#index.get<{ keys: string }>(
      `WITH RECURSIVE inside (key) AS (VALUES (?) UNION SELECT collection.key FROM inside JOIN collection ON collection.parent = inside.key)
        SELECT json_group_array(key) AS keys FROM inside`,
      key,
    )!.keys
  }

  change(ids: string[], { name, note, aspects, collections }: MaterialChange): void {
    const index = this.#index
    index.transaction(() => {
      const items = this.#items(ids)
      const list = JSON.stringify(items)
      if (name !== undefined) index.run('UPDATE item SET name = ? WHERE key IN (SELECT value FROM json_each(?))', name, list)
      if (note !== undefined) index.run('UPDATE item SET note = ? WHERE key IN (SELECT value FROM json_each(?))', note, list)
      for (const item of aspects ? items : []) {
        const kept = JSON.parse(index.get<{ aspects: string }>('SELECT aspects FROM item WHERE key = ?', item)!.aspects) as Aspect[]
        const marks = [...new Set([...kept, ...(aspects?.add ?? [])])].filter((aspect) => !aspects?.remove?.includes(aspect))
        index.run('UPDATE item SET aspects = ? WHERE key = ?', JSON.stringify(marks), item)
      }
      this.#describe(items)
      this.#put(items, this.#holders(collections?.add ?? []))
      for (const collection of this.#holders(collections?.remove ?? []))
        index.run('DELETE FROM member WHERE collection = ? AND item IN (SELECT value FROM json_each(?))', collection, list)
    })
    this.#changed(true)
  }

  /** Puts materials into the 回收站. */
  delete(ids: string[]): void {
    this.#index.run(
      'UPDATE item SET deleted = ? WHERE deleted IS NULL AND id IN (SELECT value FROM json_each(?))',
      Date.now(),
      JSON.stringify(ids),
    )
    this.#changed(true)
  }

  /** Takes materials back out of the 回收站. */
  restore(ids: string[]): void {
    this.#index.run('UPDATE item SET deleted = NULL WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
    this.#changed(true)
  }

  /** Deletes for good what is in the 回收站, or those of `ids` that are. */
  async empty(ids?: string[]): Promise<void> {
    const named = ids === undefined ? '' : 'AND id IN (SELECT value FROM json_each(?))'
    await this.#serially(() =>
      this.#forget(
        this.#index.all<{ key: number }>(
          `SELECT key FROM item WHERE deleted IS NOT NULL ${named}`,
          ...(ids === undefined ? [] : [JSON.stringify(ids)]),
        ),
      ),
    )
    this.#changed(true)
  }

  /** Deletes for good what has been in the 回收站 its time, and the 合集 deleted as long ago. */
  #expire(): Promise<void> {
    return this.#serially(async () => {
      const before = Date.now() - DELETED_KEPT_MS
      this.#index.run('DELETE FROM collection WHERE deleted < ?', before)
      const items = this.#index.all<{ key: number }>('SELECT key FROM item WHERE deleted < ?', before)
      if (items.length === 0) return
      await this.#forget(items)
      this.#changed(false)
    })
  }

  /**
   * Deletes `items` for good, with the files the library holds of them. The files go first: cut off in between, it leaves
   * a material in the 回收站 that can be deleted again, and no file that nothing lists.
   */
  async #forget(items: { key: number }[]): Promise<void> {
    if (items.length === 0) return
    const index = this.#index
    const keys = JSON.stringify(items.map((item) => item.key))
    const files = index.all<{ key: number; hash: string; format: string; kept: number }>(
      'SELECT file.key, hash, format, kept FROM item JOIN file ON file.key = item.file WHERE item.key IN (SELECT value FROM json_each(?))',
      keys,
    )
    for (const { hash, format, kept } of files) if (kept) await rm(this.#blob(hash, format), { force: true })
    const unused = index.transaction(() => {
      index.run('DELETE FROM item_text WHERE rowid IN (SELECT value FROM json_each(?))', keys)
      index.run('DELETE FROM item WHERE key IN (SELECT value FROM json_each(?))', keys)
      for (const { key } of files) this.#relate(key)
      return index.all<{ hash: string }>(
        `DELETE FROM file WHERE NOT EXISTS (SELECT 1 FROM item WHERE item.file = file.key)
          AND NOT EXISTS (SELECT 1 FROM place WHERE place.file = file.key)
          AND NOT EXISTS (SELECT 1 FROM result WHERE result.file = file.key) RETURNING hash`,
      )
    })
    for (const { hash } of unused)
      for (const width of THUMB_WIDTHS) await rm(join(this.#derived, String(width), `${hash}.webp`), { force: true })
  }

  /**
   * After another index took the place of a lost one: takes in the files it does not list, answering how many, and drops
   * the materials whose files were deleted for good after it was copied.
   */
  async #reconcile(): Promise<number> {
    const index = this.#index
    const formats = new Map<string, string>()
    for (const name of await readdir(this.#blobs)) {
      const [, hash, format] = /^([0-9a-f]{64})\.([a-z0-9]+)$/.exec(name) ?? []
      if (hash && format && Object.hasOwn(MATERIAL_FORMATS, format)) formats.set(hash, format)
    }
    const listed = index.all<{ key: number; hash: string }>(
      'SELECT item.key, hash FROM item JOIN file ON file.key = item.file WHERE kept = 1',
    )
    await this.#forget(listed.filter(({ hash }) => !formats.delete(hash)))
    for (const [hash, format] of formats) {
      const { size, mtimeMs } = await stat(this.#blob(hash, format))
      index.transaction(() => this.#enter({ hash, format, bytes: size }, { name: FOUND_AGAIN }, [], Math.round(mtimeMs)))
    }
    return formats.size
  }

  /** Makes or changes a 合集 or a kept search, and answers its id. */
  saveCollection({ id, name, parent, cover, query }: CollectionChange): string {
    const index = this.#index
    const kept = id === undefined ? null : this.#collection(id)
    const above = parent ? this.#holders([parent])[0]! : null
    const face = cover ? this.#items([cover])[0]! : null
    const saved = id ?? randomUUID()
    if (!kept) {
      if (name === undefined) throw new KernelError('invalid', '合集需要名称')
      index.run(
        'INSERT INTO collection (id, name, parent, cover, query, added) VALUES (?, ?, ?, ?, ?, ?)',
        saved,
        name,
        above,
        face,
        query ? JSON.stringify(query) : null,
        Date.now(),
      )
    } else {
      if (query && kept.query === null) throw new KernelError('refused', '合集不能改成保存的搜索')
      if (above !== null && (JSON.parse(this.#inside(kept.key)) as number[]).includes(above))
        throw new KernelError('refused', '合集不能放进自己里面')
      index.run(
        'UPDATE collection SET name = ?, parent = ?, cover = ?, query = ? WHERE key = ?',
        name ?? kept.name,
        parent === undefined ? kept.parent : above,
        cover === undefined ? kept.cover : face,
        query ? JSON.stringify(query) : kept.query,
        kept.key,
      )
    }
    this.#changed(true)
    return saved
  }

  /** Deletes a 合集 with those inside it, never what is in them. */
  deleteCollection(id: string): void {
    this.#index.run(
      'UPDATE collection SET deleted = ? WHERE deleted IS NULL AND key IN (SELECT value FROM json_each(?))',
      Date.now(),
      this.#inside(this.#collection(id).key),
    )
    this.#changed(true)
  }

  /** Brings back a deleted 合集 and those that were deleted with it. */
  restoreCollection(id: string): void {
    const index = this.#index
    const gone = index.get<{ key: number; deleted: number }>('SELECT key, deleted FROM collection WHERE id = ? AND deleted IS NOT NULL', id)
    if (!gone) return
    index.transaction(() => {
      index.run(
        'UPDATE collection SET deleted = NULL WHERE deleted = ? AND key IN (SELECT value FROM json_each(?))',
        gone.deleted,
        this.#inside(gone.key),
      )
      // Inside one that is still deleted, it would be back and nowhere to be seen.
      index.run(
        'UPDATE collection SET parent = NULL WHERE key = ? AND parent IN (SELECT key FROM collection WHERE deleted IS NOT NULL)',
        gone.key,
      )
    })
    this.#changed(true)
  }

  /** Has the files that failed read again, or those of the materials `ids` alone. */
  retry(ids?: string[]): void {
    this.#index.run(
      `UPDATE file SET state = 'waiting', reason = NULL
        WHERE state = 'failed' ${ids === undefined ? '' : 'AND key IN (SELECT file FROM item WHERE id IN (SELECT value FROM json_each(?)))'}`,
      ...(ids === undefined ? [] : [JSON.stringify(ids)]),
    )
    this.#changed(false)
    this.#read()
  }

  /** Has the files not read yet read. */
  #read(): void {
    for (const reader of this.#readers)
      if (!reader.busy)
        this.#readAll(reader).catch((error: unknown) => {
          // Closing it ends what is being read, which is read again when it is next opened.
          if (this.#opened) this.#o.warn(`stopped reading the files of the library: ${messageOf(error)}`)
        })
  }

  async #readAll(reader: Reader): Promise<void> {
    reader.busy = true
    try {
      while (this.#opened) {
        // What was just brought in comes before what has waited long.
        const file = this.#opened.get<{ hash: string; format: string }>(
          `SELECT hash, format FROM file WHERE state = 'waiting' AND ${reader.files} ORDER BY key DESC LIMIT 1`,
        )
        if (!file) return
        await this.#readOne(reader.indexer, file.hash, file.format)
      }
    } finally {
      reader.busy = false
    }
  }

  async #readOne(indexer: MaterialsIndexer, hash: string, format: string): Promise<void> {
    const path = this.#blob(hash, format)
    // Moved into place once whole, and cleared away with all that is still being brought in if the kernel ends before.
    const small = join(this.#incoming, `${randomUUID()}.webp`)
    try {
      const facts = await indexer.read(path, small)
      const made = (await this.#o.made?.(path, MATERIAL_FORMATS[format]!.type)) ?? null
      await this.#serially(async () => {
        // Closed or deleted for good meanwhile; a library that was closed has the file read again.
        if (!this.#opened?.get('SELECT 1 FROM file WHERE hash = ?', hash)) return
        await mkdir(dirname(this.#small(hash)), { recursive: true })
        await rename(small, this.#small(hash))
        this.#learn(hash, facts, made)
      })
    } catch (error) {
      // Whatever is wrong with this one, or if it was deleted meanwhile, those behind it are read all the same.
      if (error instanceof KernelError && error.code === 'unavailable') throw error
      this.#opened?.run("UPDATE file SET state = 'failed', reason = ? WHERE hash = ?", this.#refusal(error), hash)
    } finally {
      await rm(small, { force: true })
    }
    if (this.#opened) this.#changed(false)
  }

  /** Enters what the file `hash` was found to say. */
  #learn(
    hash: string,
    { width, height, duration, look, colours = [], wave, author, licence, rights }: FileFacts,
    made: MaterialDetail['made'] | null,
  ): void {
    const index = this.#index
    index.transaction(() => {
      const file = index.get<{ key: number }>(
        `UPDATE file SET state = 'ready', reason = NULL, width = $width, height = $height, duration = $duration, look = $look, wave = $wave,
          author = $author, licence = $licence, rights = $rights, recipe = $recipe WHERE hash = $hash RETURNING key`,
        {
          hash,
          width: width ?? null,
          height: height ?? null,
          duration: duration ?? null,
          look: look ?? null,
          wave: wave ?? null,
          author: author ?? null,
          licence: licence ?? null,
          rights: rights ? JSON.stringify(rights) : null,
          recipe: made ? JSON.stringify(made) : null,
        },
      )!
      index.run('DELETE FROM colour WHERE file = ?', file.key)
      for (const [rank, { l, a, b, share }] of colours.entries())
        index.run('INSERT INTO colour (file, rank, l, a, b, share) VALUES (?, ?, ?, ?, ?, ?)', file.key, rank, l, a, b, share)
      this.#relate(file.key)
      this.#describe(index.all<{ key: number }>('SELECT key FROM item WHERE file = ?', file.key).map((row) => row.key))
    })
  }
}
