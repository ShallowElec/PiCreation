/**
 * 素材库 of one person: the files they keep, in `blobs/` under the SHA-256 of their bytes; those of the folders they linked
 * and what their projects made, each where it lies; what they and the files say of them, in the index; and the small
 * pictures made of them, in `derived/`. It never asks who is calling: a kernel on a computer opens the one of the person
 * at it.
 */
import { randomUUID } from 'node:crypto'
import { constants, copyFile, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import { setImmediate as nextTurn } from 'node:timers/promises'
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
import { because, isFull, messageOf, NO_ROOM } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { THUMB_WIDTHS, type ThumbWidth } from '../shared/thumbs'
import { thumbnails } from '../thumbs'
import { isBroken } from '../materials-indexer/whole'
import type { Oklab } from './colour'
import { describe, dropUnused, enterFile, nameAfter, relate, sortNames, type FileBytes } from './entries'
import { LinkedFolders } from './folders'
import { halvesOf, MaterialsIndex, type Opened } from './indexFile'
import { countOf, details, problems, READABLE, savedSearches, search, stateOf } from './queries'
import { ProjectResults, type ListedProject } from './results'
import { formatAt } from './sniff'
import { keptOf } from './text'

/** How long what was deleted stays in the 回收站. */
const DELETED_KEPT_MS = 30 * 24 * 60 * 60 * 1000
/** How many are deleted for good before the kernel sees to anything else. */
const DELETED_AT_ONCE = 500
/** How long after the last copy of the index was tried the next is, when something was done by hand since. */
const COPY_EVERY_MS = 60 * 60 * 1000
/** How long nothing may have changed when kept searches are counted, and how long one who asks waits for that. */
const SETTLED_MS = 1000
const COUNTED_WITHIN_MS = 10_000
/** How long one who asks to see a file waits for it to be read, or for a wider picture of it than was made then. */
const SEEN_WITHIN_MS = 10_000
/** How many wait at once: a browser opens six connections to a kernel, and its calls and events need some of them. */
const ASKING = 3

/** What a material brought in without a name is called. */
const UNNAMED: Record<MediaKind, string> = { image: '图片', video: '视频', audio: '声音' }
const FOUND_AGAIN = '找回的素材'

/** What the bytes of a file say. */
export interface FileFacts {
  /** Of a format that may hold either, whether it is a video or a sound. */
  kind?: MediaKind
  width?: number
  height?: number
  /** Seconds. */
  duration?: number
  /** Of what can be seen: 64 bits as 16 hex digits, few of which differ between pictures that look alike. */
  look?: string
  /** Up to five, the largest share first. */
  colours?: (Oklab & { share: number })[]
  /** Of a sound: up to 200 peaks over its length, 0 to 255 for the loudest. */
  wave?: Uint8Array
  author?: string
  licence?: string
  rights?: MaterialRights
}

/** Reads the files of some formats outside this process, so that a large or a broken one holds up nothing here. */
export interface MaterialsIndexer {
  formats: readonly string[]
  /** How many files it is given at a time. */
  atOnce: number
  /** How wide the small picture is at most that it makes of a file when nobody says how wide. */
  width: ThumbWidth
  /**
   * What the file at `path` says, a small WebP of what can be seen of it, `width` wide at most, written to `small`, if that
   * is named. Rejects as `unavailable` with why none of its files can be read now, else with why this one cannot be, in
   * words for the person.
   */
  read(path: string, small?: string, width?: ThumbWidth): Promise<FileFacts>
}

interface MaterialsOptions {
  /** The library's own folder. */
  dir: string
  /** The app's folder, whose files are nobody's to find in a folder they link. */
  own: string
  /** Who reads the files; between them, they know every format. */
  indexers: readonly MaterialsIndexer[]
  /** Works out, outside this process, the SHA-256 of a file in a linked folder (`IndexerProcess.hash`). */
  hash(path: string, bytes: number): Promise<string>
  /** Whether the index at `path` is whole, or a copy of it that is made at `to` first; outside this process, too. */
  whole(path: string, to?: string): Promise<boolean>
  /** The projects the person sees (`Projects.list`), of which their own are looked through for what they made. */
  projects(): Promise<ListedProject[]>
  /** What the picture at `path`, of media type `type`, was made with, as its file says; null when it does not. */
  made?(path: string, type: string): Promise<MaterialDetail['made'] | null>
  /** Deletes what the app keeps elsewhere that it made from the files `hashes`, which nothing here points to any more. */
  dropped(hashes: string[]): Promise<void>
  /** Hears that the library changed, which `state` then tells. */
  changed(): void
  warn(message: string): void
}

/** What was said of a file when it was brought in; one with no `how` was brought in by no one. */
type Said = Partial<Omit<Extract<MaterialEntry, { upload: string }>, 'upload'>>

/** The files one indexer reads. */
interface Queue {
  indexer: MaterialsIndexer
  /** Those it is reading, by hash. */
  reading: Set<string>
  /** Those someone asked to see before they were read, by hash, the last asked for at the end. */
  wanted: string[]
  /** Why it could read none of them when it last tried. */
  held: string | null
}

/** Whether a file could not be read for what is wrong with the computer now, not with the file. */
const isHeldUp = (error: unknown) => ['unavailable', 'ENOSPC'].includes((error as { code?: string }).code ?? '')

export class Materials {
  readonly folders: LinkedFolders
  readonly results: ProjectResults
  readonly #o: MaterialsOptions
  readonly #blobs: string
  readonly #derived: string
  readonly #incoming: string
  readonly #thumbnail: ReturnType<typeof thumbnails>
  #opened: MaterialsIndex | null = null
  /** Whether it was opened and not closed since, though its index may not be open. */
  #isWanted = false
  /** Why no index is open. */
  #why = new KernelError('unavailable', '素材库未打开')
  // Counted from the time on, so that a page never takes a number of an earlier kernel's for one of this one's.
  #revision = Date.now()
  /** When it last changed, by a clock that nobody sets. */
  #changedAt = 0
  #restored: MaterialsState['restored']
  /** Settles when what adds or deletes files is done: two at once could delete a file the other counts on. */
  #busy: Promise<unknown> = Promise.resolve()
  /** One for each indexer, so that pictures go on while a video takes its minutes. */
  readonly #queues: Queue[]
  /** What answers each who waits to see a file, with its hash, the longest waiting first. */
  readonly #asking = new Map<() => void, string>()
  /** The wider pictures that are being made, and those that cannot be, by where they go. */
  readonly #widened = new Map<string, Promise<Uint8Array | null>>()
  /** What was in the index when is in its copy, when the next may be made, the wait for that, and the one being made. */
  #copied = 0
  #copyAfter = 0
  #copyTimer: NodeJS.Timeout | undefined
  #copying: Promise<void> = Promise.resolve()
  /** The keys of the materials that are being deleted for good, whose files may be gone already. */
  #forgetting = new Set<number>()
  #counting: Promise<Record<string, number>> | undefined

  constructor(options: MaterialsOptions) {
    this.#o = options
    this.#blobs = join(options.dir, 'blobs')
    this.#derived = join(options.dir, 'derived')
    this.#incoming = join(options.dir, 'incoming')
    this.#thumbnail = thumbnails(this.#derived)
    this.#queues = options.indexers.map((indexer) => ({ indexer, reading: new Set(), wanted: [], held: null }))
    const heard = {
      index: () => this.#index,
      changed: (byHand = false) => {
        this.#changed(byHand)
        this.read(false)
      },
      dropped: (hashes: string[]) => void this.#serially(() => this.#dropMade(hashes)),
      warn: options.warn,
    }
    this.folders = new LinkedFolders({
      ...heard,
      own: options.own,
      hash: options.hash,
      reasonOf: (error, path) => this.#refusal(error, path),
    })
    this.results = new ProjectResults({ ...heard, projects: options.projects, moves: join(options.dir, 'moves.json') })
  }

  /** Opens the library, or makes it. One that does not open keeps nothing else from working: its calls say why. */
  async open(): Promise<void> {
    this.#isWanted = true
    await this.#serially(async () => {
      if (this.#opened || !this.#isWanted) return
      await this.#takeUp(async () => {
        // What was still being brought in when the kernel ended, its page sends again.
        await rm(this.#incoming, { recursive: true, force: true })
        for (const folder of [this.#blobs, this.#incoming]) await mkdir(folder, { recursive: true })
        await this.folders.open()
        return MaterialsIndex.open(this.#o.dir, { whole: this.#o.whole, damaged: () => void this.#verify() })
      })
    })
    if (this.#opened?.isDoubted) void this.#verify()
    else await this.#begin()
  }

  /** Goes on with the index that `open` opens. One in the place of another is told which files there are. */
  async #takeUp(open: () => Promise<Opened>): Promise<void> {
    try {
      const opened = await open()
      this.#opened = opened.index
      sortNames(opened.index)
      this.#copied = (await opened.index.copied()) ?? 0
      this.#copyAfter = this.#copied + COPY_EVERY_MS
      await this.results.open()
      if (opened.was === 'kept') return
      const found = await this.#reconcile(true)
      if (opened.was !== 'new' || found > 0) this.#restored = { from: opened.was === 'copied' ? opened.from : null, found }
    } catch (error) {
      // One that turned out to be damaged is being replaced by now.
      if (isBroken(error) && this.#opened) return
      this.#o.warn(`could not open the library in ${this.#o.dir}: ${messageOf(error)}`)
      this.#why = isFull(error)
        ? new KernelError('unavailable', NO_ROOM, { cause: error })
        : error instanceof KernelError
          ? error
          : because('无法打开素材库', error)
      this.#shut()
    }
  }

  /** Catches up with what happened while the index was not open. What cannot be done now keeps nothing else from working. */
  async #begin(): Promise<void> {
    if (!this.#opened) return
    try {
      // What files waited for may be there now.
      this.#index.run("UPDATE file SET reason = NULL WHERE state = 'waiting'")
      // Whoever never opened 素材库 has no project read for it.
      if (this.#index.get('SELECT 1 FROM project')) void this.results.look()
      this.#planCopy()
      this.read()
      this.folders.lookAnew()
      await this.#expire()
    } catch (error) {
      if (this.#opened) this.#o.warn(`could not catch up with what changed while the library was closed: ${messageOf(error)}`)
    }
  }

  /**
   * Looks through an index that may be damaged, while it answers what it can. A damaged one gives way to its copy; one that
   * is whole, but was not closed, may lack the files that were brought in last.
   */
  async #verify(): Promise<void> {
    const index = this.#opened
    if (!index) return
    try {
      // When the process for it does not start, nobody can tell: the next time the library is opened tries again.
      const whole = await index.verify().catch((error: unknown) => {
        if (this.#opened === index) this.#o.warn(`could not look through the index of the library: ${messageOf(error)}`)
      })
      await this.#serially(async () => {
        if (this.#opened !== index) return
        if (whole === false) {
          // Windows moves no file that is open.
          await this.#copying
          return this.#takeUp(() => index.replace())
        }
        const found = await this.#reconcile(false)
        if (found > 0) this.#restored = { found }
      })
    } catch (error) {
      if (this.#opened) this.#o.warn(`could not look for files that the library does not list: ${messageOf(error)}`)
    }
    await this.#begin()
    if (this.#opened) this.#changed(false)
  }

  /**
   * Waits for what adds or deletes files and closes the index, then has `stop` end what `hash` and `whole` still do: a copy
   * that is being made is thrown away, as the one before it is good.
   */
  async close(stop?: () => Promise<void>): Promise<void> {
    this.#isWanted = false
    await this.#serially(async () => this.#shut())
    await stop?.()
    await this.#copying
  }

  #shut(): void {
    clearTimeout(this.#copyTimer)
    this.#copyTimer = undefined
    this.folders.close()
    this.results.close()
    const index = this.#opened
    this.#opened = null
    this.#answer()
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
    this.#changedAt = performance.now()
    if (byHand) {
      this.#index.setMeta('touched', Date.now())
      this.#planCopy()
    }
    this.#o.changed()
  }

  #planCopy(): void {
    // One that may be damaged is copied once it is known to be whole.
    if (this.#copyTimer || this.#index.isDoubted || (this.#index.meta('touched') ?? 0) <= this.#copied) return
    const copy = () => {
      this.#copying = this.#copy()
    }
    this.#copyTimer = setTimeout(copy, Math.max(0, this.#copyAfter - Date.now())).unref()
  }

  async #copy(): Promise<void> {
    const began = Date.now()
    this.#copyAfter = began + COPY_EVERY_MS
    try {
      // What is done while it is made may miss it, so counts as done since.
      if (await this.#index.copy()) this.#copied = began
      else void this.#verify()
    } catch (error) {
      if (this.#opened) this.#o.warn(`could not copy the index of the library: ${messageOf(error)}`)
    }
    this.#copyTimer = undefined
    if (this.#opened) this.#planCopy()
  }

  state(): MaterialsState {
    return {
      revision: this.#revision,
      ...(this.#restored && { restored: this.#restored }),
      ...(this.results.isLooking && { looking: true as const }),
      ...stateOf(this.#index, (folder) => this.folders.isLooking(folder)),
    }
  }

  /** Catches up with what changed without anyone telling the library, then answers how it stands. */
  async refresh(): Promise<MaterialsState> {
    // There may be room on the disk by now.
    if (this.#isWanted && !this.#opened && isFull(this.#why)) await this.open()
    await this.#expire()
    this.folders.look()
    void this.results.look()
    this.read()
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

  /** The file of `hash` and the media type it is served as; null when no material has it, or its folder is away. */
  async file(hash: string): Promise<{ path: string; type: string } | null> {
    const file = this.#index.get<{ format: string }>('SELECT format FROM file WHERE hash = ?', hash)
    const path = file ? await this.#where(hash, file.format) : null
    return path === null ? null : { path, type: MATERIAL_FORMATS[file!.format]!.type }
  }

  /** Whether the library keeps the file `hash` itself. */
  #keeps(hash: string): boolean {
    return this.#index.get('SELECT 1 FROM item JOIN file ON file.key = item.file WHERE hash = ? AND kept = 1', hash) !== undefined
  }

  /** Where the bytes of the file `hash` are: in `blobs/`, or in a linked folder or a project as long as they are there. */
  async #where(hash: string, format: string): Promise<string | null> {
    if (this.#keeps(hash)) return this.#blob(hash, format)
    return (await this.folders.where(hash)) ?? this.results.where(hash)
  }

  /**
   * A WebP of what can be seen of the file `hash`, `width` pixels wide at most. One that is not read yet is read next, and
   * waited for a while; null when that was not enough, for a sound, and for a file that cannot be read. `lasting` is false
   * for one smaller than it could be, which has to do while the folder of its file is away or a wider one is being made.
   */
  async thumbnail(hash: string, width: ThumbWidth): Promise<{ bytes: Uint8Array; lasting: boolean } | null> {
    const file = this.#index.get<{ kind: MediaKind; format: string; state: FileState }>(
      'SELECT kind, format, state FROM file WHERE hash = ?',
      hash,
    )
    if (!file || file.kind === 'audio' || file.state === 'failed') return null
    const queue = this.#queueOf(file.format)
    const small = this.#small(hash, queue.indexer.width)
    const shown = async () => {
      if (width > queue.indexer.width) {
        const { promise: late, resolve } = Promise.withResolvers<null>()
        const timer = setTimeout(resolve, SEEN_WITHIN_MS, null)
        const wide = await Promise.race([this.#widerOf(hash, file.format, width), late]).finally(() => clearTimeout(timer))
        if (wide) return { bytes: wide, lasting: true }
      }
      const bytes = await this.#thumbnail(hash, small, Math.min(width, queue.indexer.width) as ThumbWidth)
      return bytes && { bytes, lasting: width <= queue.indexer.width }
    }
    if (file.state === 'ready') {
      const there = await shown()
      if (there) return there
      // Someone cleared `derived/` away.
      this.#index.run("UPDATE file SET state = 'waiting' WHERE hash = ?", hash)
    }
    if ((await this.#where(hash, file.format)) === null) return null
    await this.#readNext(queue, hash)
    return this.#opened?.get("SELECT 1 FROM file WHERE hash = ? AND state = 'ready'", hash) ? shown() : null
  }

  /**
   * A picture of the file `hash` that is wider than the one made when it was read: made from the file by its reader the
   * first time, once for all who ask meanwhile; null when there is none now. Of a file that it cannot be made from, it is
   * not tried again until the library is next opened.
   */
  #widerOf(hash: string, format: string, width: ThumbWidth): Promise<Uint8Array | null> {
    const place = this.#small(hash, width)
    const making = this.#widened.get(place) ?? this.#widen(place, hash, format, width)
    this.#widened.set(place, making)
    return making
  }

  async #widen(place: string, hash: string, format: string, width: ThumbWidth): Promise<Uint8Array | null> {
    const wide = join(this.#incoming, `${randomUUID()}.webp`)
    let path: string | null = null
    let isHopeless = false
    try {
      // One made before is there even when the file is not.
      const kept = await readFile(place).catch(() => null)
      path = kept ? null : await this.#where(hash, format)
      if (path === null) return kept
      await this.#queueOf(format).indexer.read(path, wide, width)
      return await this.#serially(async () => {
        // Closed or deleted for good meanwhile.
        if (!this.#opened?.get('SELECT 1 FROM file WHERE hash = ?', hash)) return null
        await this.#moveTo(place, wide)
        return readFile(place)
      })
    } catch (error) {
      if (isHeldUp(error)) return null
      this.#o.warn(`could not make a picture ${width} wide of ${path} for the library: ${messageOf(error)}`)
      isHopeless = (await this.#where(hash, format)) === path
      return null
    } finally {
      await rm(wide, { force: true })
      if (!isHopeless) this.#widened.delete(place)
    }
  }

  /** Moves a small picture that is whole now to its place in `derived/`. */
  async #moveTo(place: string, small: string): Promise<void> {
    await mkdir(dirname(place), { recursive: true })
    await rename(small, place)
  }

  /** Has `hash` read before all others of its queue, and waits until it was: not for long, nor when others came after it. */
  #readNext(queue: Queue, hash: string): Promise<void> {
    queue.wanted.push(hash)
    this.read(false)
    if (queue.held !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const answer = () => {
        clearTimeout(timer)
        this.#asking.delete(answer)
        resolve()
      }
      const timer = setTimeout(answer, SEEN_WITHIN_MS)
      this.#asking.set(answer, hash)
      if (this.#asking.size > ASKING) this.#asking.keys().next().value!()
    })
  }

  /** Answers those who wait to see `hash`, or everyone. */
  #answer(hash?: string): void {
    for (const [answer, asked] of this.#asking) if (hash === undefined || asked === hash) answer()
  }

  /** The look of a picture that `upload` took, to search for its like; the file is not kept. */
  async look(upload: string): Promise<string> {
    const file = uploadPath(this.#incoming, upload)
    try {
      const format = (await formatAt(file)) ?? ''
      if (MATERIAL_FORMATS[format]?.kind !== 'image') throw new KernelError('refused', '只能用图片找相似')
      const { look } = await this.#queueOf(format).indexer.read(file)
      if (look === undefined) throw new KernelError('refused', '这张图片只有一种颜色，找不了相似')
      return look
    } catch (error) {
      throw new KernelError(error instanceof KernelError ? error.code : 'refused', this.#refusal(error, file))
    } finally {
      await rm(file, { force: true })
    }
  }

  /** Why the file at `path` could not be taken or read, in words for the person. The log tells what those leave out. */
  #refusal(error: unknown, path: string): string {
    const { code, cause } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') return '文件已经不在了，请重新添加'
    if (code === 'EACCES' || code === 'EPERM') return '没有读取这个文件的权限'
    if (isFull(error)) return NO_ROOM
    const known = error instanceof KernelError
    if (!known || cause) this.#o.warn(`could not read ${path} for the library: ${messageOf(cause ?? error)}`)
    return known ? error.message : '读取时出错'
  }

  /** Takes the bytes of a file that `add` is to keep; answers the id it names them by. */
  async upload(body: AsyncIterable<Uint8Array>): Promise<string> {
    if (!this.#opened) throw this.#why
    return receiveUpload(this.#incoming, body).catch((error: NodeJS.ErrnoException) => {
      if (isFull(error)) throw new KernelError('unavailable', NO_ROOM, { cause: error })
      throw error
    })
  }

  /** Keeps files, in the 合集 `collection` if one is named, and answers what became of each. */
  async add(entries: MaterialEntry[], collection?: string): Promise<AddedMaterial[]> {
    const into = collection === undefined ? [] : this.#holders([collection])
    const added: AddedMaterial[] = []
    for (const entry of entries) {
      try {
        added.push(await this.#take(entry, into))
      } catch (error) {
        const file = 'upload' in entry ? (entry.name ?? entry.upload) : 'path' in entry ? entry.path : entry.result
        added.push({ reason: this.#refusal(error, file) })
        continue
      }
      this.#changed(true)
      this.read(false)
    }
    return added
  }

  #blob(hash: string, format: string): string {
    return join(this.#blobs, `${hash}.${format}`)
  }

  #small(hash: string, width: ThumbWidth): string {
    return join(this.#derived, String(width), `${hash}.webp`)
  }

  async #take(entry: MaterialEntry, into: number[]): Promise<AddedMaterial> {
    const file = uploadPath(this.#incoming, 'upload' in entry ? entry.upload : randomUUID())
    try {
      const { path = file, said } = await this.#given(entry)
      if ((await stat(path)).isDirectory()) throw new KernelError('refused', '不能添加文件夹')
      const format = await formatAt(path)
      if (format === null) throw new KernelError('refused', '不支持这种文件：素材库只收图片、视频和声音')
      // A copy of its own, so that what is hashed is what is kept, whatever becomes of the person's file meanwhile. Where
      // the disk can, it shares the original's space.
      if (path !== file) await copyFile(path, file, constants.COPYFILE_FICLONE)
      const hash = await sha256Of(file)
      return await this.#serially(async () => {
        const index = this.#index
        const { size: bytes } = await stat(file)
        const blob = this.#blob(hash, format)
        // Over the same bytes, if they are there already.
        await rename(file, blob)
        try {
          return index.transaction(() => this.#enter({ hash, format, bytes }, said, into, Date.now()))
        } catch (error) {
          if (!this.#keeps(hash)) await rm(blob, { force: true })
          throw error
        }
      })
    } finally {
      await rm(file, { force: true })
    }
  }

  /** What is said of the file `entry` names, and where it is, but for one that was sent here. */
  async #given(entry: MaterialEntry): Promise<{ path?: string; said: Said }> {
    if ('upload' in entry) return { said: entry }
    if ('path' in entry) return { path: entry.path, said: { name: basename(entry.path), ...entry } }
    const found = await this.results.find(entry.result)
    if (!found) throw new KernelError('not-found', '这个结果已经不在项目里了')
    const { path, ...said } = found
    return { path, said: { how: 'result', ...said } }
  }

  /** Enters a file the library holds. One that is there already keeps what was said of it, and gains only what was not. */
  #enter(blob: FileBytes, said: Said, into: number[], now: number): AddedMaterial {
    const index = this.#index
    const file = enterFile(index, blob, now)
    const there = index.get<{ key: number; id: string; deleted: number | null; gone: number | null }>(
      'SELECT key, id, deleted, gone FROM item WHERE file = ?',
      file.key,
    )
    const id = there?.id ?? randomUUID()
    const { how, name = null, page = null, title = null, author = null, licence = null, from = null, project } = said
    const called = (name && nameAfter(name)) || title || UNNAMED[file.kind]
    const item =
      there?.key ??
      index.run('INSERT INTO item (id, kind, file, kept, name, added) VALUES (?, ?, ?, 1, ?, ?)', id, file.kind, file.key, called, now)
    index.run(
      `UPDATE item SET kept = 1, deleted = NULL, gone = NULL, added = iif(gone IS NULL, added, ?), name = iif(name = '', ?, name),
        note = iif(note = '', ?, note), author = coalesce(author, ?), licence = coalesce(licence, ?), recipe = coalesce(recipe, ?)
        WHERE key = ?`,
      now,
      called,
      said.note ?? '',
      author,
      licence,
      said.recipe ? JSON.stringify(said.recipe) : null,
      item,
    )
    if (how !== undefined) {
      const source = {
        ...{ item, how: from === null ? how : 'frame', at: now, name, page, title, author, licence, origin: from },
        ...{ project: project?.key ?? null, project_name: project?.name ?? null, node: project?.node ?? null },
      }
      // The same way again says nothing new but when.
      const again = index.get(
        `UPDATE source SET at = $at WHERE item = $item AND how = $how AND name IS $name AND page IS $page AND title IS $title
          AND author IS $author AND licence IS $licence AND origin IS $origin AND project IS $project
          AND project_name IS $project_name AND node IS $node RETURNING key`,
        source,
      )
      if (!again)
        index.run(
          `INSERT INTO source (item, how, at, name, page, title, author, licence, origin, project, project_name, node)
            VALUES ($item, $how, $at, $name, $page, $title, $author, $licence, $origin, $project, $project_name, $node)`,
          source,
        )
    }
    this.#put([item], into)
    describe(index, [item])
    // Its file may have been read before, for something else that points to it.
    if (!there) relate(index, file.key)
    return { id, was: !there || there.gone !== null ? 'new' : there.deleted === null ? 'there' : 'bin' }
  }

  #put(items: number[], into: number[]): void {
    for (const item of items)
      for (const collection of into)
        this.#index.run('INSERT INTO member VALUES (?, ?, ?) ON CONFLICT DO NOTHING', collection, item, Date.now())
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
      if (name !== undefined) index.run('UPDATE item SET name = ?, named = 1 WHERE key IN (SELECT value FROM json_each(?))', name, list)
      if (note !== undefined) index.run('UPDATE item SET note = ? WHERE key IN (SELECT value FROM json_each(?))', note, list)
      for (const item of aspects ? items : []) {
        const kept = JSON.parse(index.get<{ aspects: string }>('SELECT aspects FROM item WHERE key = ?', item)!.aspects) as Aspect[]
        const marks = [...new Set([...kept, ...(aspects?.add ?? [])])].filter((aspect) => !aspects?.remove?.includes(aspect))
        index.run('UPDATE item SET aspects = ? WHERE key = ?', JSON.stringify(marks), item)
      }
      describe(index, items)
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

  /** Takes materials back out of the 回收站. Of those that were deleted for good it says so, once the others are back. */
  restore(ids: string[]): void {
    const back = this.#index.all(
      `UPDATE item SET deleted = NULL WHERE id IN (SELECT value FROM json_each(?)) AND key NOT IN (SELECT value FROM json_each(?))
        RETURNING key`,
      JSON.stringify(ids),
      JSON.stringify([...this.#forgetting]),
    )
    if (back.length > 0) this.#changed(true)
    const gone = new Set(ids).size - back.length
    if (gone > 0) throw new KernelError('not-found', `${back.length > 0 ? `${gone} 个素材` : ''}已彻底删除，无法恢复`)
  }

  /**
   * Deletes for good what is in the 回收站, or those of `ids` that are. What is put there from now on stays there, and so
   * does one whose file cannot be deleted now, as a program has it open, which is told once the others are.
   */
  async empty(ids?: string[]): Promise<void> {
    const { last } = this.#index.get<{ last: number | null }>('SELECT max(deleted) AS last FROM item')!
    const { held } = await this.#serially(() =>
      ids === undefined
        ? this.#forget('item.deleted <= $last', { last })
        : this.#forget('item.deleted <= $last AND item.id IN (SELECT value FROM json_each($ids))', { last, ids: JSON.stringify(ids) }),
    )
    this.#changed(true)
    const [first] = held
    if (first) throw because(`「${first.name}」${held.length > 1 ? `等 ${held.length} 个素材` : ''}没有删除`, first.error)
  }

  /**
   * Deletes for good what has been in the 回收站 its time, with the 合集 deleted as long ago, and what no linked folder has
   * had for as long, but for that of which the person said something: a drive may be away for longer than that.
   */
  #expire(): Promise<void> {
    return this.#serially(async () => {
      const before = Date.now() - DELETED_KEPT_MS
      this.#index.run('DELETE FROM collection WHERE deleted < ?', before)
      const thrown = await this.#forget('item.deleted < $before', { before })
      const isPlain = "note = '' AND aspects = '[]' AND NOT named AND NOT EXISTS (SELECT 1 FROM member WHERE member.item = item.key)"
      const lost = await this.#forget(`item.gone < $before AND ${isPlain}`, { before })
      for (const { error } of [...thrown.held, ...lost.held])
        this.#o.warn(`could not delete a file of the library, which stays in the bin: ${messageOf(error)}`)
      if (thrown.gone + lost.gone > 0) this.#changed(false)
    })
  }

  /**
   * Deletes for good the materials of which the condition `which` is true, with the files the library keeps of them, and
   * answers how many, and those it could not, with why; the files in linked folders stay, and
   * stay out. The files go first: cut off in between, it leaves a material in the 回收站 that can be deleted again, and
   * no file that nothing lists.
   */
  async #forget(
    which: string,
    params: Record<string, SQLInputValue>,
  ): Promise<{ gone: number; held: { item: number; name: string; error: unknown }[] }> {
    const index = this.#index
    const held: { item: number; name: string; error: unknown }[] = []
    for (let gone = 0; ;) {
      // Asked again for each few, as some may have been taken back meanwhile.
      const found = index.all<{ item: number; name: string; file: number; hash: string; format: string; kept: number }>(
        `SELECT item.key AS item, name, file.key AS file, hash, format, kept FROM item JOIN file ON file.key = item.file
          WHERE (${which}) AND item.key NOT IN (SELECT value FROM json_each($held)) LIMIT ${DELETED_AT_ONCE}`,
        { ...params, held: JSON.stringify(held.map(({ item }) => item)) },
      )
      if (found.length === 0) return { gone, held }
      this.#forgetting = new Set(found.map((row) => row.item))
      try {
        const some: typeof found = []
        for (const row of found)
          try {
            if (row.kept) await rm(this.#blob(row.hash, row.format), { force: true })
            some.push(row)
          } catch (error) {
            held.push({ item: row.item, name: row.name, error })
          }
        gone += some.length
        const items = some.map((row) => row.item)
        const unused = index.transaction(() => {
          const files = some.map((row) => row.file)
          this.folders.forget(files)
          index.run('DELETE FROM item_text WHERE rowid IN (SELECT value FROM json_each(?))', JSON.stringify(items))
          index.run('DELETE FROM item WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(items))
          for (const file of files) relate(index, file)
          return dropUnused(index, files)
        })
        await this.#dropMade(unused)
      } finally {
        this.#forgetting.clear()
      }
    }
  }

  /** Deletes what was made from files that nothing points to any more. What stays, as a program has it open, is logged. */
  async #dropMade(hashes: string[]): Promise<void> {
    if (!hashes.length) return
    const tried = (deleting: Promise<void>) =>
      deleting.catch((error: unknown) => this.#o.warn(`could not delete what was made from files of the library: ${messageOf(error)}`))
    for (const hash of hashes) for (const width of THUMB_WIDTHS) await tried(rm(this.#small(hash, width), { force: true }))
    await tried(this.#o.dropped(hashes))
  }

  /**
   * Takes in the files that the index does not list, and answers how many: a copy may be older than they are, and an end
   * that did not close the index may have come before they were entered. Drops the materials in the 回收站 whose files are
   * gone, whose deletion was cut off, and in a `copied` index all of them, as they were deleted for good since.
   */
  async #reconcile(copied: boolean): Promise<number> {
    const index = this.#index
    const formats = new Map<string, string>()
    for (const name of await readdir(this.#blobs)) {
      const [, hash, format] = /^([0-9a-f]{64})\.([a-z0-9]+)$/.exec(name) ?? []
      if (hash && format && Object.hasOwn(MATERIAL_FORMATS, format)) formats.set(hash, format)
    }
    const listed = index.all<{ key: number; hash: string; deleted: number | null }>(
      'SELECT item.key, hash, deleted FROM item JOIN file ON file.key = item.file WHERE kept = 1',
    )
    const gone = listed.filter(({ hash, deleted }) => !formats.delete(hash) && (copied || deleted !== null))
    await this.#forget('item.key IN (SELECT value FROM json_each($gone))', { gone: JSON.stringify(gone.map((item) => item.key)) })
    for (const [hash, format] of formats) {
      const { size, mtimeMs } = await stat(this.#blob(hash, format))
      index.transaction(() => this.#enter({ hash, format, bytes: size }, { name: FOUND_AGAIN }, [], Math.round(mtimeMs)))
    }
    return formats.size
  }

  /** How many each kept search finds, by its id, worked out once for all who ask meanwhile. */
  countSaved(): Promise<Record<string, number>> {
    return (this.#counting ??= this.#countSaved().finally(() => (this.#counting = undefined)))
  }

  async #countSaved(): Promise<Record<string, number>> {
    const last = performance.now() + COUNTED_WITHIN_MS
    // Each count takes as long as the search, and while a folder is read something changes all the time.
    for (let left: number; (left = Math.min(this.#changedAt + SETTLED_MS, last) - performance.now()) > 0;)
      await new Promise((resolve) => setTimeout(resolve, left))
    const counts: Record<string, number> = {}
    for (const [id, query] of savedSearches(this.#index)) {
      counts[id] = countOf(this.#index, query)
      await nextTurn()
    }
    return counts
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

  /** Has the files that failed read again, or those of the materials and results `ids` alone. */
  retry(ids?: string[]): void {
    const again = (table: string, file: string) =>
      this.#index.run(
        `UPDATE ${table} SET state = 'waiting', reason = NULL WHERE state = 'failed' AND ($ids IS NULL OR ${file} IN (
          SELECT file FROM item WHERE id IN (SELECT value FROM json_each($ids))
          UNION ALL SELECT file FROM result WHERE id IN (SELECT value FROM json_each($ids))
        ))`,
        { ids: ids === undefined ? null : JSON.stringify(ids) },
      )
    again('file', 'key')
    again('place', 'file')
    this.#changed(false)
    this.folders.look()
    this.read()
  }

  #queueOf(format: string): Queue {
    return this.#queues.find((queue) => queue.indexer.formats.includes(format))!
  }

  /**
   * Has the files not read yet read. Those that had to wait for something are tried again too, as it may be there now,
   * unless `held` is false: what they wait for may be a download that fails every time.
   */
  read(held = true): void {
    for (const queue of this.#queues)
      // Those that came meanwhile wait for the same.
      if (!held && queue.held !== null) this.#hold(queue, queue.held)
      else
        for (let n = queue.reading.size; n < queue.indexer.atOnce; n++)
          this.#readAll(queue).catch((error: unknown) => this.#o.warn(`stopped reading the files of the library: ${messageOf(error)}`))
  }

  /** Notes what the files of `queue` wait for, or that they only wait for their turn. */
  #hold(queue: Queue, reason: string | null): void {
    queue.held = reason
    this.#opened?.run(
      `UPDATE file SET reason = $reason
        WHERE state = 'waiting' AND format IN (SELECT value FROM json_each($formats)) AND reason IS NOT $reason`,
      { reason, formats: JSON.stringify(queue.indexer.formats) },
    )
  }

  /** Reads the files of `queue` one after the other until none waits. */
  async #readAll(queue: Queue): Promise<void> {
    for (let file; (file = this.#nextOf(queue));) {
      queue.reading.add(file.hash)
      try {
        await this.#readOne(queue.indexer, file.hash, file.format)
        if (queue.held !== null) this.#hold(queue, null)
      } catch (error) {
        const reason = this.#refusal(error, file.hash)
        // Closing it ends what is being read, which is read again when it is next opened.
        if (!this.#opened || reason === queue.held) return
        // Nothing is wrong with the files: they wait, and tell for what.
        this.#answer()
        this.#hold(queue, reason)
        this.#changed(false)
        throw error
      } finally {
        queue.reading.delete(file.hash)
      }
    }
  }

  /** Which file of `queue` is read next, of those that are there to be read. */
  #nextOf({ indexer, reading, wanted }: Queue): { hash: string; format: string } | undefined {
    const next = `FROM file WHERE state = 'waiting' AND hash NOT IN (SELECT value FROM json_each($reading)) AND ${READABLE}`
    const params = { reading: JSON.stringify([...reading]) }
    // What someone looks at now comes first, then what they looked at before.
    while (wanted.length > 0) {
      const file = this.#opened?.get<{ hash: string; format: string }>(`SELECT hash, format ${next} AND hash = $hash`, {
        ...params,
        hash: wanted.pop()!,
      })
      if (file) return file
    }
    // Then the newest. Each format is asked for its own, as only within one does the index have them in this order.
    return this.#opened?.get(
      `SELECT file.hash, file.format FROM json_each($formats) AS asked
        JOIN file ON file.key = (SELECT key ${next} AND format = asked.value ORDER BY added DESC, key DESC LIMIT 1)
        ORDER BY file.added DESC, file.key DESC LIMIT 1`,
      { ...params, formats: JSON.stringify(indexer.formats) },
    )
  }

  async #readOne(indexer: MaterialsIndexer, hash: string, format: string): Promise<void> {
    const path = await this.#where(hash, format)
    // Its folder has heard that it is not what it was, and finds out what it is now.
    if (path === null) return
    // Moved into place once whole, and cleared away with all that is still being brought in if the kernel ends before.
    const small = join(this.#incoming, `${randomUUID()}.webp`)
    try {
      const facts = await indexer.read(path, small)
      const made = (await this.#o.made?.(path, MATERIAL_FORMATS[format]!.type)) ?? null
      // Written over while it was read, it may have said something else.
      if ((await this.#where(hash, format)) !== path) return
      await this.#serially(async () => {
        // Closed or deleted for good meanwhile; a library that was closed has the file read again.
        if (!this.#opened?.get('SELECT 1 FROM file WHERE hash = ?', hash)) return
        if (facts.width !== undefined) await this.#moveTo(this.#small(hash, indexer.width), small)
        this.#learn(hash, facts, made)
      })
    } catch (error) {
      // Whatever is wrong with this one, or if it was deleted meanwhile, those behind it are read all the same.
      if (isHeldUp(error)) throw error
      if ((await this.#where(hash, format)) === path)
        this.#opened?.run("UPDATE file SET state = 'failed', reason = ? WHERE hash = ?", this.#refusal(error, path), hash)
    } finally {
      await rm(small, { force: true })
    }
    this.#answer(hash)
    if (this.#opened) this.#changed(false)
  }

  /** Enters what the file `hash` was found to say. */
  #learn(
    hash: string,
    { kind, width, height, duration, look, colours = [], wave, author, licence, rights }: FileFacts,
    made: MaterialDetail['made'] | null,
  ): void {
    const index = this.#index
    const halves = look === undefined ? null : halvesOf(look)
    index.transaction(() => {
      const file = index.get<{ key: number }>(
        `UPDATE file SET state = 'ready', reason = NULL, kind = coalesce($kind, kind), width = $width, height = $height,
          duration = $duration, look_high = $high, look_low = $low, wave = $wave, author = $author, licence = $licence,
          rights = $rights, recipe = $recipe WHERE hash = $hash RETURNING key`,
        {
          hash,
          kind: kind ?? null,
          width: width ?? null,
          height: height ?? null,
          duration: duration ?? null,
          high: halves?.high ?? null,
          low: halves?.low ?? null,
          wave: wave ?? null,
          author: author ?? null,
          licence: licence ?? null,
          rights: rights ? JSON.stringify(rights) : null,
          recipe: made ? JSON.stringify({ ...made, prompt: keptOf(made.prompt) }) : null,
        },
      )!
      index.run('DELETE FROM colour WHERE file = ?', file.key)
      for (const [rank, { l, a, b, share }] of colours.entries())
        index.run('INSERT INTO colour (file, rank, l, a, b, share) VALUES (?, ?, ?, ?, ?, ?)', file.key, rank, l, a, b, share)
      relate(index, file.key)
      const items = index.all<{ key: number }>(
        'UPDATE item SET kind = coalesce(?, kind) WHERE file = ? RETURNING key',
        kind ?? null,
        file.key,
      )
      describe(
        index,
        items.map((item) => item.key),
      )
    })
  }
}
