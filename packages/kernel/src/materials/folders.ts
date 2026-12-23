/**
 * The folders linked to a 素材库. What is in them is listed where it lies, and never copied, moved, renamed or written to.
 * A folder is looked through when the library opens and whenever a page shows it; in between, the system tells what
 * changes, where it can. A file found is hashed, and is known by its bytes from then on, as those the library keeps are.
 */
import { randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { access, lstat, opendir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, posix, sep } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { unreadable } from '../files'
import { inside } from '../jail'
import { EMPTY_FOLDERS, PROJECT_FILE } from '../project'
import { MATERIAL_FORMATS } from '../shared/materials'
import { KernelError } from '../shared/rpc'
import { describe, dropUnused, enterFile, nameAfter, relate, type FileBytes } from './entries'
import type { MaterialsIndex } from './indexFile'
import { formatAt } from './sniff'

/** How long a file must have been left alone to be taken: one still being written would be read for nothing. */
const SETTLED_MS = 1500
/** How many files are looked at before the index hears of them, and how many of its rows are gone through in one go. */
const BATCH = 100
const PAGE = 1000
/** How many folders are watched at most: the system has only so many watches for all that the person runs. */
const WATCHED = 10_000
/** Whether the system tells of everything in a folder and in those inside it at once. */
const DEEP = process.platform === 'darwin' || process.platform === 'win32'

const EXTENSIONS = new Set([
  ...Object.keys(MATERIAL_FORMATS),
  ...['jpeg', 'jpe', 'jfif', 'tiff', 'heif', 'hif', 'm4v', '3gp', 'm4b', 'oga', 'opus', 'aif', 'aifc'],
])
/** Folders nobody looks for pictures in: hidden ones, and what a system or a program keeps for itself. */
const PASSED =
  /^\.|^(\$RECYCLE\.BIN|System Volume Information|lost\+found)$|\.(app|photoslibrary|aplibrary|lrdata|fcpbundle|imovielibrary)$/i

interface Folder {
  key: number
  path: string
  device: string | null
  looked: number | null
  missing: number
}

/** A file as the disk tells of it, without opening it. */
interface Sighting {
  /** From its folder, with `/`. */
  path: string
  inode: string
  bytes: number
  /** In ms since the epoch. */
  modified: number
}

/** One look at a folder: at which paths in it, '' being all of it, and what was there. */
interface Look {
  folder: Folder
  at: string[]
  /** The files and folders seen. */
  seen: Set<string>
  /** What could not be opened, so that nobody knows what is in it. */
  unread: string[]
  /** How many files and folders were not found by the names they are listed under. */
  unnamed: number
}

/** A file in a folder as the index has it, with the folder's path. */
interface Place extends Sighting {
  key: number
  folder: number
  root: string
}

interface LinkedFoldersOptions {
  /** The index; throws when the library is not open. */
  index(): MaterialsIndex
  /** The app's own folder, in which nothing is looked for. */
  own: string
  /** The SHA-256 of the file at `path`, of that many bytes. Rejects as `unavailable` when none can be worked out now. */
  hash(path: string, bytes: number): Promise<string>
  /** Why a file could not be read, in words for the person. */
  reasonOf(error: unknown, path: string): string
  /** Hears that something changed, `byHand` or on the disk, and that there may be files to read. */
  changed(byHand: boolean): void
  /** Hears which files, by hash, nothing points to any more. */
  dropped(hashes: string[]): void
  warn(message: string): void
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? ''
const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(codeOf(error))
const isLocked = (error: unknown) => ['EACCES', 'EPERM'].includes(codeOf(error))

/** Whether a file of that name is looked at. What is in it is only known once it is opened. */
const isTaken = (path: string) => !posix.basename(path).startsWith('.') && EXTENSIONS.has(posix.extname(path).slice(1).toLowerCase())

/** What is at `path` in the folder `root`: a file, or null for a folder and for nothing. */
async function sightingOf(root: string, path: string): Promise<Sighting | null> {
  const there = await stat(join(root, path), { bigint: true }).catch((error: unknown) => {
    if (isGone(error)) return null
    throw error
  })
  // No pipe either: opening it would wait for ever.
  if (!there?.isFile()) return null
  return { path, inode: String(there.ino), bytes: Number(there.size), modified: Number(there.mtimeNs) / 1e6 }
}

const isAsBefore = (now: Sighting | null, before: Sighting) => now?.bytes === before.bytes && now.modified === before.modified
const isRecent = (file: Sighting) => Math.abs(Date.now() - file.modified) < SETTLED_MS

/** Whether nothing is in the folder at `path`. */
async function isEmpty(path: string): Promise<boolean> {
  for await (const _ of await opendir(path)) return false
  return true
}

/**
 * Whether the name of what is at `path` was in no encoding known here, as those in an old Chinese ZIP are on Linux: it is
 * read with this sign in the place of what it says, and names nothing.
 */
const isGarbled = (path: string) => posix.basename(path).includes('\ufffd')

/** Whether `path` is `at`, or in the folder `at`. */
const isAt = (path: string, at: string) => at === '' || path === at || path.startsWith(`${at}/`)

export class LinkedFolders {
  readonly #o: LinkedFoldersOptions
  #own = ''
  #closed = false
  /** What is to be looked at next, by folder: paths in it, or '' for all of it. */
  #heard = new Map<number, Set<string>>()
  /** What is being looked at, in the same way. */
  #at = new Map<number, Set<string>>()
  #timer: NodeJS.Timeout | undefined
  /** Settles when all that was to be looked at was. */
  #looking: Promise<void> = Promise.resolve()
  /** By folder, then by the folder in it that each watches. */
  readonly #watchers = new Map<number, Map<string, FSWatcher>>()
  /** The folders of which the system did not want to tell all. */
  readonly #unwatched = new Set<number>()
  /** Whether large files are being hashed, and whether others are. */
  readonly #hashing = new Set<boolean>()

  constructor(options: LinkedFoldersOptions) {
    this.#o = options
  }

  async open(): Promise<void> {
    this.#closed = false
    this.#own = await realpath(this.#o.own)
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#unwatchAll()
  }

  /**
   * Looks through every folder of an index that was just opened, also of those that are being looked through: it may be
   * another than when that began.
   */
  lookAnew(): void {
    this.#unwatchAll()
    for (const { key } of this.#o.index().all<{ key: number }>('SELECT key FROM folder')) this.look(key)
  }

  /** Whether the folder `key` is being looked through, or about to be. */
  isLooking(key: number): boolean {
    return [this.#heard, this.#at].some((paths) => paths.get(key)?.has(''))
  }

  /** Looks through every folder for what changed without a word, and tries again what had to wait; or through one, anew. */
  look(only?: number): void {
    const index = this.#o.index()
    index.run("UPDATE place SET reason = NULL WHERE state = 'waiting' AND reason IS NOT NULL")
    const all = index.all<{ key: number }>('SELECT key FROM folder').map((folder) => folder.key)
    for (const key of only === undefined ? all.filter((key) => !this.isLooking(key)) : [only]) {
      this.#heard.set(key, new Set(['']))
      this.#unwatched.delete(key)
    }
    this.#lookNow()
  }

  /** Links the folder at `path`, and answers its id; one that is linked stays as it is. */
  async link(path: string): Promise<string> {
    const at = await this.#folderAt(path)
    const index = this.#o.index()
    const there = index.get<{ id: string }>('SELECT id FROM folder WHERE path = ?', at)
    if (there) return there.id
    const id = randomUUID()
    this.look(index.run('INSERT INTO folder (id, path, added) VALUES (?, ?, ?)', id, at, Date.now()))
    this.#o.changed(true)
    return id
  }

  /** Points the folder `id` at where it is now. What is there as it was is known without being read again. */
  async relocate(id: string, path: string): Promise<void> {
    const at = await this.#folderAt(path)
    const index = this.#o.index()
    const key = this.#keyOf(id)
    if (index.get('SELECT 1 FROM folder WHERE path = ? AND key <> ?', at, key)) throw new KernelError('refused', '这个文件夹已经链接了')
    index.run('UPDATE folder SET path = ?, device = NULL, missing = 0, reason = NULL WHERE key = ?', at, key)
    this.#unwatch(key)
    this.look(key)
    this.#o.changed(true)
  }

  /** Forgets the folder `id`, and what the person took out of it: linked again, it has everything back. */
  unlink(id: string): void {
    const index = this.#o.index()
    const key = this.#keyOf(id)
    this.#unwatch(key)
    index.transaction(() => {
      const files = index.all<{ file: number }>('SELECT DISTINCT file FROM place WHERE folder = ? AND file IS NOT NULL', key)
      index.run('DELETE FROM folder WHERE key = ?', key)
      const gone = this.#tidy(files.map((row) => row.file))
      index.run('UPDATE item SET deleted = NULL WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(gone))
    })
    this.#o.changed(true)
  }

  /** Has `files` that the person deleted for good stay out of the library, though their folders still have them. */
  forget(files: number[]): void {
    const index = this.#o.index()
    const keys = JSON.stringify(files)
    index.run(
      `INSERT INTO removed SELECT folder, hash FROM place JOIN file ON file.key = place.file
        WHERE file.key IN (SELECT value FROM json_each(?)) ON CONFLICT DO NOTHING`,
      keys,
    )
    index.run("UPDATE place SET state = 'out', reason = NULL, file = NULL WHERE file IN (SELECT value FROM json_each(?))", keys)
  }

  /** Where the file `hash` lies in a folder that is there; null when it is nowhere, or no longer what it was. */
  async where(hash: string): Promise<string | null> {
    const places = this.#o.index().all<Place>(
      `SELECT place.*, folder.path AS root FROM place JOIN file ON file.key = place.file JOIN folder ON folder.key = place.folder
        WHERE file.hash = ? AND place.state = 'ready' AND NOT folder.missing`,
      hash,
    )
    for (const place of places) {
      if (isAsBefore(await sightingOf(place.root, place.path).catch(() => null), place)) return join(place.root, place.path)
      this.#unsettled(place)
    }
    return null
  }

  #keyOf(id: string): number {
    const folder = this.#o.index().get<{ key: number }>('SELECT key FROM folder WHERE id = ?', id)
    if (!folder) throw new KernelError('not-found', '文件夹已经取消链接了，刷新后重试')
    return folder.key
  }

  /** The folder at `path`, its links followed, if it can be linked. */
  async #folderAt(path: string): Promise<string> {
    const at = await realpath(path).catch(unreadable)
    await isEmpty(at).catch(unreadable)
    if (inside(this.#own, at)) throw new KernelError('refused', '这是 PiCreation 自己的文件夹，请换一个文件夹')
    return at
  }

  /** Whether a folder is still linked, and where it was when it began to be looked at. */
  #isLinked({ key, path }: Folder): boolean {
    return this.#o.index().get('SELECT 1 FROM folder WHERE key = ? AND path = ?', key, path) !== undefined
  }

  /** Has `path` of a folder looked at in a moment, once what happens there has happened. */
  #hear(folder: number, path: string): void {
    if (this.#closed) return
    this.#heard.set(folder, (this.#heard.get(folder) ?? new Set()).add(path))
    this.#timer ??= setTimeout(() => this.#lookNow(), SETTLED_MS)
  }

  #lookNow(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#looking = this.#looking.then(() => this.#lookAtAll())
  }

  async #lookAtAll(): Promise<void> {
    if (this.#closed || this.#heard.size === 0) return
    this.#at = this.#heard
    this.#heard = new Map()
    try {
      const looks: Look[] = []
      for (const [key, paths] of this.#at) {
        const folder = await this.#there(key)
        if (!folder) continue
        // Nobody told what changed in one that was away.
        const look: Look = { folder, at: folder.missing || paths.has('') ? [''] : [...paths], seen: new Set(), unread: [], unnamed: 0 }
        const began = Date.now()
        for (const at of look.at) await this.#walk(look, at)
        this.#conclude(look, began)
        looks.push(look)
      }
      // Only now is anything taken for gone: it may have been moved, and is known where it is now. In a folder that itself
      // went meanwhile, as when its drive is taken out, nothing was seen, and nothing is gone.
      for (const look of looks) if (await this.#there(look.folder.key)) await this.#leave(look)
    } catch (error) {
      if (!this.#closed) this.#o.warn(`stopped looking through linked folders: ${messageOf(error)}`)
    }
    const whole = [...this.#at.values()].some((paths) => paths.has(''))
    this.#at = new Map()
    if (this.#closed) return
    if (whole) this.#o.changed(false)
    this.#hashAll()
  }

  /** The folder `key`, as the index had it, if it is there now. Notes when it is gone, and when it is back. */
  async #there(key: number): Promise<Folder | null> {
    const folder = this.#o.index().get<Folder>('SELECT key, path, device, looked, missing FROM folder WHERE key = ?', key)
    if (!folder) return null
    let { device } = folder
    let reason: string | null = null
    try {
      const { dev } = await stat(folder.path, { bigint: true })
      // Where a drive was, the empty folder it was mounted on stays behind, on another one.
      if ((await isEmpty(folder.path)) && device !== null && device !== String(dev)) reason = '找不到这个文件夹'
      else device = String(dev)
    } catch (error) {
      reason = '打不开这个文件夹'
      if (isGone(error)) reason = '找不到这个文件夹'
      if (isLocked(error)) reason = '没有打开这个文件夹的权限'
      if (!folder.missing) this.#o.warn(`cannot open the linked folder ${folder.path}: ${messageOf(error)}`)
    }
    const missing = reason !== null
    if (missing) this.#unwatch(key)
    if (missing || folder.missing || device !== folder.device)
      this.#o
        .index()
        .run(
          'UPDATE folder SET device = ?, missing = ?, reason = ? WHERE key = ? AND path = ?',
          device,
          Number(missing),
          reason,
          key,
          folder.path,
        )
    if (missing !== Boolean(folder.missing)) this.#o.changed(false)
    return missing ? null : folder
  }

  /** Notes that a folder was looked through, and what is wrong with it. */
  #conclude({ folder: { key, path }, at, unread, unnamed }: Look, began: number): void {
    let reason = this.#unwatched.has(key) ? '不能实时更新，打开素材库时才更新' : null
    if (unread.length > 0) reason = `${unread.length} 项打不开`
    if (unnamed > 0) reason = `${unread.length > 0 ? `${reason}，` : ''}${unnamed} 个文件的名称无法读取`
    const index = this.#o.index()
    if (at[0] === '') index.run('UPDATE folder SET looked = ?, reason = ? WHERE key = ? AND path = ?', began, reason, key, path)
    else if (reason) index.run('UPDATE folder SET reason = ? WHERE key = ? AND path = ?', reason, key, path)
  }

  /** Whether files are looked for in the folder at `path`. */
  async #isEntered(root: string, path: string): Promise<boolean> {
    const at = join(root, path)
    if (PASSED.test(basename(at)) || inside(this.#own, at)) return false
    if (!EMPTY_FOLDERS.includes(basename(at))) return true
    // What a project holds goes by its hashes there, and is listed among the project's results.
    return access(join(dirname(at), PROJECT_FILE)).then(
      () => false,
      () => true,
    )
  }

  /** Looks at what is at `at` in a folder, and at all that is in it. */
  async #walk(look: Look, at: string): Promise<void> {
    const { folder, seen, unread } = look
    for (let above = posix.dirname(at); above !== '.'; above = posix.dirname(above))
      if (!(await this.#isEntered(folder.path, above))) return
    if (at !== '') {
      const there = await lstat(join(folder.path, at)).catch(() => null)
      if (!there?.isDirectory()) return this.#see(look, [at])
      if (!(await this.#isEntered(folder.path, at))) return
    }
    // Those in it follow as they are found.
    const folders = [at]
    for (const dir of folders) {
      if (this.#closed) return
      // Before it is read, so that nothing that comes meanwhile is missed.
      this.#watch(folder, dir)
      const files: string[] = []
      try {
        for await (const entry of await opendir(join(folder.path, dir))) {
          const path = posix.join(dir, entry.name)
          if (!entry.isDirectory()) files.push(path)
          else if (await this.#isEntered(folder.path, path)) folders.push(path)
        }
        seen.add(dir)
      } catch (error) {
        if (!isGone(error)) unread.push(dir)
        else if (isGarbled(dir)) look.unnamed++
      }
      await this.#see(look, files)
    }
  }

  /** Looks at the files `paths` of a folder, at those of them that a 素材库 may take. */
  async #see(look: Look, paths: string[]): Promise<void> {
    const { folder, seen, unread } = look
    const files = paths.filter(isTaken)
    for (let from = 0; from < files.length; from += BATCH) {
      const there: Sighting[] = []
      // One after the other: on a drive that is slow to answer, several at once would have the kernel's other files wait.
      for (const path of files.slice(from, from + BATCH))
        try {
          const file = await sightingOf(folder.path, path)
          if (!file && isGarbled(path)) look.unnamed++
          // An empty one is only begun, or nothing.
          if (!file || (file.bytes === 0 && !isRecent(file))) continue
          seen.add(path)
          there.push(file)
        } catch {
          unread.push(path)
        }
      this.#note(folder, there)
    }
  }

  /** Notes which of `files` are new or changed, to be hashed, unless the disk tells that one is the same as another. */
  #note(of: Folder, files: Sighting[]): void {
    const { key: folder, looked } = of
    const index = this.#o.index()
    let news = false
    index.transaction(() => {
      if (!this.#isLinked(of)) return
      for (const file of files) {
        const { path, inode, bytes, modified } = file
        const kept = index.get<Sighting & { key: number; state: string; file: number | null }>(
          'SELECT * FROM place WHERE folder = ? AND path = ?',
          folder,
          path,
        )
        // What the person took out stays out, whatever is written to it.
        if (kept?.state === 'out') continue
        if (kept && kept.state !== 'changing' && isAsBefore(file, kept)) {
          if (kept.inode !== inode) index.run('UPDATE place SET inode = ? WHERE key = ?', inode, kept.key)
          continue
        }
        if (isRecent(file)) {
          this.#unsettled({ folder, path })
          continue
        }
        // Moved or renamed, or there under two names. Drives that tell the time to the second number their files as they
        // please, and may give one the number that another had.
        const same =
          modified % 1000 === 0
            ? undefined
            : index.get<{ file: number }>(
                "SELECT file FROM place WHERE inode = ? AND bytes = ? AND modified = ? AND state = 'ready'",
                inode,
                bytes,
                modified,
              )
        index.run(
          `INSERT INTO place (folder, path, inode, bytes, modified, added, state, file)
            VALUES ($folder, $path, $inode, $bytes, $modified, $added, $state, $file)
            ON CONFLICT DO UPDATE SET inode = excluded.inode, bytes = excluded.bytes, modified = excluded.modified,
              state = excluded.state, reason = NULL, file = coalesce(excluded.file, file)`,
          {
            folder,
            path,
            inode,
            bytes,
            modified,
            // As old as it says, unless it was not there the last time.
            added: Math.round(Math.min(Date.now(), Math.max(modified, looked ?? 0))),
            state: same ? 'ready' : 'waiting',
            file: same?.file ?? null,
          },
        )
        if (same) this.#tidy([same.file, ...(kept?.file ? [kept.file] : [])])
        news = true
      }
    })
    if (!news) return
    this.#o.changed(false)
    this.#hashAll()
  }

  /** Leaves a file that is changing until it was left alone for a while. */
  #unsettled({ folder, path }: { folder: number; path: string }): void {
    this.#o.index().run("UPDATE place SET state = 'changing' WHERE folder = ? AND path = ? AND state <> 'out'", folder, path)
    this.#hear(folder, path)
  }

  /** Drops the places looked at where nothing was seen, and stops watching the folders that are gone. */
  async #leave({ folder, at, seen, unread }: Look): Promise<void> {
    const isLeft = (path: string) => !seen.has(path) && !unread.some((dir) => isAt(path, dir))
    for (const looked of at) {
      for (let after = '', more = true; more;) {
        if (!this.#isLinked(folder)) return
        // All that begins with the path looked at and goes on with a sign up to `/`, the one before `0`.
        const rows = this.#o.index().all<{ key: number; path: string; file: number | null }>(
          `SELECT key, path, file FROM place WHERE folder = $folder AND path >= $looked AND path < $end AND path > $after
            ORDER BY path LIMIT ${PAGE}`,
          { folder: folder.key, looked, end: looked === '' ? '\u{10ffff}' : `${looked}0`, after },
        )
        this.#drop(rows.filter((row) => isAt(row.path, looked) && isLeft(row.path)))
        after = rows.at(-1)?.path ?? ''
        more = rows.length === PAGE
        await nextTurn()
      }
      const watchers = this.#watchers.get(folder.key)
      for (const [dir, watcher] of watchers ?? [])
        if (isAt(dir, looked) && isLeft(dir)) {
          watcher.close()
          watchers!.delete(dir)
        }
    }
  }

  #drop(places: { key: number; path: string; file: number | null }[]): void {
    if (places.length === 0) return
    const index = this.#o.index()
    index.transaction(() => {
      index.run('DELETE FROM place WHERE key IN (SELECT value FROM json_each(?))', JSON.stringify(places.map((place) => place.key)))
      const files = places.flatMap((place) => place.file ?? [])
      for (const { path, file } of places) {
        if (file === null) continue
        // One called after its file goes by the name this has now, or by the one it has when it turns up again.
        const other = index.get<{ path: string }>('SELECT path FROM place WHERE file = ?', file)
        const name = other ? nameAfter(other.path) : ''
        index.run('UPDATE item SET name = ? WHERE file = ? AND kept = 0 AND name = ?', name, file, nameAfter(path))
      }
      this.#tidy(files)
    })
    this.#o.changed(false)
  }

  /**
   * After places of `files` changed or went: hides the materials that no folder has any more, and answers their keys. A
   * file moved elsewhere gets its own back, with all that was said of it, when it is found there.
   */
  #tidy(files: number[]): number[] {
    const index = this.#o.index()
    const keys = JSON.stringify(files)
    const gone = index.all<{ key: number }>(
      `UPDATE item SET gone = ? WHERE gone IS NULL AND kept = 0 AND file IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM place WHERE place.file = item.file) RETURNING key`,
      Date.now(),
      keys,
    )
    // The others are found by the names their files have now.
    const left = index.all<{ key: number }>('SELECT key FROM item WHERE gone IS NULL AND file IN (SELECT value FROM json_each(?))', keys)
    describe(
      index,
      left.map((item) => item.key),
    )
    this.#o.dropped(dropUnused(index, files))
    return gone.map((item) => item.key)
  }

  /** Has the system tell of changes in the folder `dir` of a folder, as long as it does. */
  #watch(folder: Folder, dir: string): void {
    const { key, path } = folder
    const watchers = this.#watchers.get(key) ?? new Map<string, FSWatcher>()
    // One that failed is not tried again before the folder is next looked through: it could fail every time.
    if (watchers.has(dir) || (DEEP && dir !== '') || this.#unwatched.has(key) || !this.#isLinked(folder)) return
    this.#watchers.set(key, watchers)
    const failed = (error: unknown) => {
      this.#o.warn(`cannot watch ${join(path, dir)}: ${messageOf(error)}`)
      this.#unwatched.add(key)
    }
    try {
      const watched = [...this.#watchers.values()].reduce((sum, each) => sum + each.size, 0)
      if (watched >= WATCHED) throw new Error(`more than ${WATCHED} folders`)
      const watcher = watch(join(path, dir), { recursive: DEEP }, (type, name) => {
        // By a garbled name nothing is found, so all that is beside it is looked at.
        if (name === null || (type === 'rename' && isGarbled(name))) this.#hear(key, dir)
        // Of a folder, some systems tell that it changed whenever something in it did, which they tell as well.
        else if (type === 'rename' || (isTaken(name) && !isGarbled(name))) this.#hear(key, posix.join(dir, name.split(sep).join('/')))
      })
      watchers.set(dir, watcher)
      watcher.on('error', (error) => {
        watcher.close()
        watchers.delete(dir)
        failed(error)
        // It may be the folder that is gone.
        this.#hear(key, dir)
      })
    } catch (error) {
      // That one is gone or locked shows when it is read, and is no reason to watch none of the others.
      if (!isGone(error) && !isLocked(error)) failed(error)
    }
  }

  #unwatchAll(): void {
    for (const key of [...this.#watchers.keys()]) this.#unwatch(key)
  }

  #unwatch(key: number): void {
    for (const watcher of this.#watchers.get(key)?.values() ?? []) watcher.close()
    this.#watchers.delete(key)
    this.#unwatched.delete(key)
  }

  /** Hashes the files that wait for it, a large one beside the others, so that a new picture does not wait for a film. */
  #hashAll(): void {
    for (const large of [false, true])
      if (!this.#hashing.has(large))
        this.#hashEach(large).catch((error: unknown) => {
          if (!this.#closed) this.#o.warn(`stopped hashing the files of linked folders: ${messageOf(error)}`)
        })
  }

  async #hashEach(large: boolean): Promise<void> {
    const next = () =>
      this.#o.index().get<Place>(
        `SELECT place.*, folder.path AS root FROM place JOIN folder ON folder.key = place.folder WHERE place.state = 'waiting'
          AND (place.bytes >= 67108864) = ? AND place.reason IS NULL AND NOT folder.missing ORDER BY place.added DESC LIMIT 1`,
        Number(large),
      )
    this.#hashing.add(large)
    try {
      for (let place = next(); place; place = next()) await this.#hashOne(place)
    } finally {
      this.#hashing.delete(large)
    }
  }

  async #hashOne(place: Place): Promise<void> {
    const at = join(place.root, place.path)
    try {
      const format = await formatAt(at)
      if (format === null) throw new KernelError('refused', '不支持这种文件')
      const hash = await this.#o.hash(at, place.bytes)
      if (isAsBefore(await sightingOf(place.root, place.path), place)) this.#enter(place, { hash, format, bytes: place.bytes })
      else this.#unsettled(place)
    } catch (error) {
      if (this.#closed) return
      if (error instanceof KernelError && error.code === 'unavailable') {
        // Nothing is wrong with the files: they wait, and tell for what.
        this.#o.index().run("UPDATE place SET reason = ? WHERE state = 'waiting'", error.message)
        this.#o.changed(false)
        throw error
      }
      // The file may be gone, or its drive with all the others, or a program lets no other near it while it writes.
      if (!(await this.#there(place.folder))) return
      const now = await sightingOf(place.root, place.path).catch(() => null)
      if (!isAsBefore(now, place) || codeOf(error) === 'EBUSY') return this.#unsettled(place)
      const reason = this.#o.reasonOf(error, at)
      this.#o.index().run("UPDATE place SET state = 'failed', reason = ? WHERE folder = ? AND path = ?", reason, place.folder, place.path)
      this.#o.changed(false)
    }
  }

  /** Gives the file hashed at a place its material. */
  #enter({ folder, path, bytes, modified }: Place, found: FileBytes): void {
    const index = this.#o.index()
    index.transaction(() => {
      const place = index.get<{ key: number; file: number | null; added: number }>(
        "SELECT key, file, added FROM place WHERE folder = ? AND path = ? AND state = 'waiting' AND bytes = ? AND modified = ?",
        folder,
        path,
        bytes,
        modified,
      )
      if (!place) return
      const before = place.file === null ? [] : [place.file]
      if (index.get('SELECT 1 FROM removed WHERE folder = ? AND hash = ?', folder, found.hash)) {
        index.run("UPDATE place SET state = 'out', file = NULL WHERE key = ?", place.key)
        this.#tidy(before)
        return
      }
      const file = enterFile(index, found, place.added)
      index.run("UPDATE place SET state = 'ready', file = ? WHERE key = ?", file.key, place.key)
      const name = nameAfter(path)
      const known =
        index.get("UPDATE item SET gone = NULL, name = iif(name = '', ?, name) WHERE file = ? RETURNING key", name, file.key) ??
        // The same picture, worked on: what the person said of it holds.
        index.get(
          `UPDATE item SET file = ?, kind = ? WHERE file = ? AND kept = 0 AND NOT EXISTS (SELECT 1 FROM place WHERE place.file = item.file)
            RETURNING key`,
          file.key,
          file.kind,
          place.file,
        )
      if (!known)
        index.run(
          'INSERT INTO item (id, kind, file, kept, name, added) VALUES (?, ?, ?, 0, ?, ?)',
          randomUUID(),
          file.kind,
          file.key,
          name,
          place.added,
        )
      relate(index, file.key)
      this.#tidy([file.key, ...before])
    })
    this.#o.changed(false)
  }
}
