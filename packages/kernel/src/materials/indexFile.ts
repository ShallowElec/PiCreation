/**
 * The index of a 素材库: one SQLite file beside the files it lists, which the process that opens it alone writes. What a
 * person sorted is in it and nowhere else, so a copy is kept beside it, and takes its place when it is damaged.
 */
import { existsSync, renameSync, rmSync } from 'node:fs'
import { copyFile, rename, rm, stat, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { isBroken } from '../materials-indexer/whole'
import { isFull, NO_ROOM } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { sortKey } from './text'

const INDEX = 'index.sqlite'
const COPY = 'index.backup.sqlite'
/** A damaged index, kept until the next one for whoever may still get something out of it. */
const BROKEN = 'index.broken.sqlite'
/** The index as it was before the app last upgraded it. */
const BEFORE = 'index.before.sqlite'
/** SQLite keeps the last writes and a lock beside the file, or what it is about to write over. */
const PARTS = ['', '-wal', '-shm', '-journal']
/** How many statements are kept ready: searches differ in their words and filters, so there is no end to theirs. */
const PREPARED = 200

/** What makes the tables, a step per version: an index of version n still needs the steps from n on. */
export const VERSIONS: readonly string[] = [
  `
  -- What the bytes of a file say, whoever points to it. A row nothing points to goes, with the small pictures made of it.
  CREATE TABLE file (
    key INTEGER PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    format TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    -- When what brought it in counts as added, as the newest are read first.
    added INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'waiting',
    reason TEXT,
    width INTEGER,
    height INTEGER,
    duration REAL,
    -- 64 bits in two halves, few of which differ between pictures that look alike.
    look_high INTEGER,
    look_low INTEGER,
    wave BLOB,
    author TEXT,
    licence TEXT,
    -- As JSON: the other rights the file states, and the recipe in it.
    rights TEXT,
    recipe TEXT
  ) STRICT;
  CREATE INDEX file_state ON file (state);
  CREATE INDEX file_waiting ON file (format, added) WHERE state = 'waiting';
  -- All that is read of the others when a file that was read is compared with each.
  CREATE INDEX file_look ON file (look_high, look_low) WHERE look_high IS NOT NULL;

  -- Up to five colours of a file, in Oklab, with the share of the picture each has.
  CREATE TABLE colour (
    file INTEGER NOT NULL REFERENCES file (key) ON DELETE CASCADE,
    rank INTEGER NOT NULL,
    l REAL NOT NULL,
    a REAL NOT NULL,
    b REAL NOT NULL,
    share REAL NOT NULL,
    PRIMARY KEY (file, rank)
  ) STRICT, WITHOUT ROWID;

  -- The files of materials that look most like each.
  CREATE TABLE near (
    file INTEGER NOT NULL REFERENCES file (key) ON DELETE CASCADE,
    distance INTEGER NOT NULL,
    other INTEGER NOT NULL REFERENCES file (key) ON DELETE CASCADE,
    PRIMARY KEY (file, distance, other)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX near_other ON near (other);

  -- What a person keeps. The author and licence are as a person or a page said them, and win over the file's.
  CREATE TABLE item (
    key INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    file INTEGER UNIQUE REFERENCES file (key),
    -- Whether blobs/ holds its file; one of a linked folder alone stays where it is.
    kept INTEGER NOT NULL,
    -- When the last linked folder that had its file lost it. The item is hidden from then on, and still there with all
    -- that was said of it when the file turns up again, whose name it then takes if its own is empty.
    gone INTEGER,
    name TEXT NOT NULL,
    -- Whether the person gave it that name, rather than its file.
    named INTEGER NOT NULL DEFAULT 0,
    -- What it is sorted by among names (\`sortKey\`).
    by_name TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    aspects TEXT NOT NULL DEFAULT '[]',
    author TEXT,
    licence TEXT,
    recipe TEXT,
    added INTEGER NOT NULL,
    deleted INTEGER
  ) STRICT;
  CREATE INDEX item_added ON item (added);
  CREATE INDEX item_deleted ON item (deleted) WHERE deleted IS NOT NULL;

  -- One row for each way an item was brought in.
  CREATE TABLE source (
    key INTEGER PRIMARY KEY,
    item INTEGER NOT NULL REFERENCES item (key) ON DELETE CASCADE,
    how TEXT NOT NULL,
    at INTEGER NOT NULL,
    name TEXT,
    page TEXT,
    title TEXT,
    author TEXT,
    licence TEXT,
    -- The project it was made in, by the key the project list gives it, its name then, and its card there.
    project TEXT,
    project_name TEXT,
    node TEXT,
    -- The item it is a frame of, by id, which stays known when that one is gone.
    origin TEXT
  ) STRICT;
  CREATE INDEX source_item ON source (item);

  -- 合集, and the searches kept among them, which have a query and no members.
  CREATE TABLE collection (
    key INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    parent INTEGER REFERENCES collection (key) ON DELETE SET NULL,
    cover INTEGER REFERENCES item (key) ON DELETE SET NULL,
    query TEXT,
    added INTEGER NOT NULL,
    deleted INTEGER
  ) STRICT;
  CREATE TABLE member (
    collection INTEGER NOT NULL REFERENCES collection (key) ON DELETE CASCADE,
    item INTEGER NOT NULL REFERENCES item (key) ON DELETE CASCADE,
    added INTEGER NOT NULL,
    PRIMARY KEY (collection, item)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX member_item ON member (item);

  -- Linked folders, the only absolute paths here.
  CREATE TABLE folder (
    key INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL UNIQUE,
    added INTEGER NOT NULL,
    -- The drive it is on, by the system's number.
    device TEXT,
    -- When it was last looked through.
    looked INTEGER,
    missing INTEGER NOT NULL DEFAULT 0,
    reason TEXT
  ) STRICT;
  -- The files in them, by their path there, with /. A file is 'waiting' to be hashed, 'ready' once its file here is known,
  -- 'failed', still 'changing', or 'out', as the person took it out of the library.
  CREATE TABLE place (
    key INTEGER PRIMARY KEY,
    folder INTEGER NOT NULL REFERENCES folder (key) ON DELETE CASCADE,
    path TEXT NOT NULL,
    -- As the disk told: its number there, which it keeps when it is moved, its size, and when it was written.
    inode TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    modified REAL NOT NULL,
    -- When it counts as added.
    added INTEGER NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    file INTEGER REFERENCES file (key),
    UNIQUE (folder, path)
  ) STRICT;
  CREATE INDEX place_file ON place (file);
  CREATE INDEX place_folder ON place (folder, file);
  CREATE INDEX place_inode ON place (inode);
  CREATE INDEX place_state ON place (state);
  CREATE INDEX place_waiting ON place (bytes >= 67108864, added) WHERE state = 'waiting';
  -- The bytes a person took out of the library, which their folder must not bring back, wherever in it they turn up.
  CREATE TABLE removed (
    folder INTEGER NOT NULL REFERENCES folder (key) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    PRIMARY KEY (folder, hash)
  ) STRICT, WITHOUT ROWID;

  -- What the person's projects made, read again from a project whenever its file was written since.
  CREATE TABLE project (
    key INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    modified REAL NOT NULL,
    -- Whether it was found since the library was opened, as where it is is not kept here.
    there INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE result (
    key INTEGER PRIMARY KEY,
    -- The project's id, the card's and the asset's, with / between them.
    id TEXT NOT NULL UNIQUE,
    project INTEGER NOT NULL REFERENCES project (key) ON DELETE CASCADE,
    node TEXT NOT NULL,
    asset TEXT NOT NULL,
    kind TEXT NOT NULL,
    file INTEGER NOT NULL REFERENCES file (key),
    -- The card's name, and what that is sorted by.
    name TEXT NOT NULL,
    by_name TEXT NOT NULL,
    recipe TEXT NOT NULL,
    model TEXT,
    seed INTEGER,
    liked INTEGER NOT NULL,
    added INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX result_project ON result (project);
  CREATE INDEX result_file ON result (file);

  -- What a search looks in, folded as its words are (\`folded\`), by the key of the item or result.
  CREATE VIRTUAL TABLE item_text USING fts5 (text, tokenize = 'trigram');
  CREATE VIRTUAL TABLE result_text USING fts5 (text, tokenize = 'trigram');

  CREATE TABLE meta (name TEXT PRIMARY KEY, value) WITHOUT ROWID;
  `,
]

type Params = SQLInputValue[] | [Record<string, SQLInputValue>]

const statOf = (path: string) =>
  stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })

/** A look as the index holds it. */
export interface Look {
  high: number
  low: number
}

/** `look`, 16 hex digits, as the index holds it: comparing numbers takes a quarter of the time comparing text does. */
export const halvesOf = (look: string): Look => ({ high: parseInt(look.slice(0, 8), 16), low: parseInt(look.slice(8), 16) })

/** How many of their 64 bits two looks differ in. */
function hamming(high: number, low: number, otherHigh: number, otherLow: number): number {
  let distance = 0
  for (let bits = high ^ otherHigh; bits !== 0; bits &= bits - 1) distance++
  for (let bits = low ^ otherLow; bits !== 0; bits &= bits - 1) distance++
  return distance
}

/** Takes `db` from `version` to the last of `versions`: through every step, or none. */
function upgrade(db: DatabaseSync, version: number, versions: readonly string[]): void {
  if (version === versions.length) return
  // A step that makes a table anew drops the old one, which would take along all that points into it. That can be turned
  // off only outside a transaction.
  db.exec('PRAGMA foreign_keys = OFF; BEGIN')
  try {
    for (const step of versions.slice(version)) db.exec(step)
    const torn = db.prepare('PRAGMA foreign_key_check').get()
    if (torn) throw new Error(`the upgrade would leave rows of ${String(torn['table'])} that point to nothing`)
    db.exec(`PRAGMA user_version = ${versions.length}; COMMIT`)
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  db.exec('PRAGMA foreign_keys = ON')
}

/** What `MaterialsIndex.open` opened: the index left there, a new one, or one in the place of an index that is damaged. */
export type Opened = { index: MaterialsIndex; was: 'kept' | 'new' | 'lost' } | { index: MaterialsIndex; was: 'copied'; from: number }

interface IndexOptions {
  /** Whether the index at `path` is whole, or a copy of it that is made at `to` first; worked out outside this process. */
  whole(path: string, to?: string): Promise<boolean>
  /** Hears that a statement failed because the index is damaged. */
  damaged(): void
  /** The steps to go through, for a test of one that is not among `VERSIONS`. */
  versions?: readonly string[]
}

export class MaterialsIndex {
  readonly #dir: string
  readonly #db: DatabaseSync
  readonly #o: IndexOptions
  readonly #prepared = new Map<string, StatementSync>()
  /** Whether it may be damaged, as nobody closed it when the kernel last ended, or surely is, as a statement failed for that. */
  #doubt: 'unsure' | 'failed' | null

  private constructor(dir: string, db: DatabaseSync, options: IndexOptions) {
    this.#dir = dir
    this.#db = db
    this.#o = options
    this.#doubt = this.meta('open') === null ? null : 'unsure'
    this.setMeta('open', 1)
  }

  /**
   * Opens the index in `dir`, or makes it. One that cannot be read is set aside, and the copy of it, made at `from`, takes
   * its place, else a new, empty one. Refuses, touching nothing, one a newer app has written.
   */
  static async open(dir: string, options: IndexOptions): Promise<Opened> {
    const kept = (await statOf(join(dir, INDEX)))?.size ? await MaterialsIndex.#load(dir, options) : null
    return kept ? { index: kept, was: 'kept' } : MaterialsIndex.#replace(dir, options)
  }

  /** The index in `dir`, made or upgraded to what this app writes; null when what is there cannot be read. */
  static async #load(dir: string, options: IndexOptions): Promise<MaterialsIndex | null> {
    const { versions = VERSIONS } = options
    const db = new DatabaseSync(join(dir, INDEX))
    try {
      const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (version > versions.length) throw new KernelError('unavailable', '素材库由更新版本的 PiCreation 写入：更新 PiCreation 后再打开')
      if (version > 0 && version < versions.length) {
        await rm(join(dir, BEFORE), { force: true })
        await backup(db, join(dir, BEFORE))
      }
      // A write waits for the disk only when the log is folded in: a power cut may lose the last seconds, never the index.
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
      upgrade(db, version, versions)
      db.function('hamming', { deterministic: true }, hamming as (...halves: SQLOutputValue[]) => number)
      db.function('sort_key', { deterministic: true }, sortKey as (...name: SQLOutputValue[]) => string)
      return new MaterialsIndex(dir, db, options)
    } catch (error) {
      db.close()
      if (isBroken(error)) return null
      throw error
    }
  }

  /** Sets aside the index in `dir`, if there is one, and opens its copy in its place, else a new one. */
  static async #replace(dir: string, options: IndexOptions, inUse?: MaterialsIndex): Promise<Opened> {
    const [path, copy, next] = [join(dir, INDEX), join(dir, COPY), join(dir, `${INDEX}.tmp`)]
    const made = await statOf(copy)
    // It was whole when it was made, which has to do when nobody can tell now.
    const whole = made && (await options.whole(copy).catch(() => null))
    const isGood = made !== null && whole !== false
    if (isGood) await copyFile(copy, next)
    // Without a pause from here on: whoever asks finds the damaged one, or the one in its place.
    if (inUse) inUse.#db.close()
    const lost = existsSync(path)
    for (const part of PARTS) {
      rmSync(join(dir, BROKEN) + part, { force: true })
      if (existsSync(path + part)) renameSync(path + part, join(dir, BROKEN) + part)
    }
    if (isGood) {
      renameSync(next, path)
      const index = await MaterialsIndex.#load(dir, options)
      if (index) {
        // It says nobody closed it, as it was copied while it was open.
        if (whole) index.#doubt = null
        return { index, was: 'copied', from: made.mtimeMs }
      }
      rmSync(path, { force: true })
    }
    return { index: (await MaterialsIndex.#load(dir, options))!, was: lost || made ? 'lost' : 'new' }
  }

  /** Closes this index, which is damaged, and opens what takes its place. */
  replace(): Promise<Opened> {
    return MaterialsIndex.#replace(this.#dir, this.#o, this)
  }

  /** Whether it may be damaged. */
  get isDoubted(): boolean {
    return this.#doubt !== null
  }

  /** Whether it is whole, looked through from end to end while it stays in use. */
  async verify(): Promise<boolean> {
    const whole = await this.#o.whole(join(this.#dir, INDEX))
    // A statement that failed all the same knows better: it is looked through again when it is next opened.
    if (whole && this.#doubt === 'unsure') this.#doubt = null
    return whole
  }

  #statement(sql: string): StatementSync {
    const statement = this.#prepared.get(sql) ?? this.#db.prepare(sql)
    // Put last again, so that the one dropped is the one not used for the longest.
    this.#prepared.delete(sql)
    this.#prepared.set(sql, statement)
    if (this.#prepared.size > PREPARED) this.#prepared.delete(this.#prepared.keys().next().value!)
    return statement
  }

  #watched<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      // Said already, by a statement within this work.
      if (error instanceof KernelError) throw error
      if (isBroken(error)) {
        if (this.#doubt !== 'failed') {
          this.#doubt = 'failed'
          this.#o.damaged()
        }
        throw new KernelError('unavailable', '素材库正在恢复，请稍候', { cause: error })
      }
      // Nothing is wrong with what was to be written.
      if (isFull(error)) throw new KernelError('unavailable', NO_ROOM, { cause: error })
      throw error
    }
  }

  all<T>(sql: string, ...params: Params): T[] {
    return this.#watched((): unknown[] => this.#statement(sql).all(...(params as SQLInputValue[]))) as T[]
  }

  get<T>(sql: string, ...params: Params): T | undefined {
    return this.#watched((): unknown => this.#statement(sql).get(...(params as SQLInputValue[]))) as T | undefined
  }

  /** Runs a statement that writes; answers the key of the row an INSERT made. */
  run(sql: string, ...params: Params): number {
    return this.#watched(() => Number(this.#statement(sql).run(...(params as SQLInputValue[])).lastInsertRowid))
  }

  /** Does `work` whole or not at all; within another, as a part of it. */
  transaction<T>(work: () => T): T {
    if (this.#db.isTransaction) return work()
    return this.#watched(() => {
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const done = work()
        this.#db.exec('COMMIT')
        return done
      } catch (error) {
        // SQLite has rolled back by itself where the disk is full, for one.
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
        throw error
      }
    })
  }

  meta(name: string): number | null {
    return this.get<{ value: number }>('SELECT value FROM meta WHERE name = ?', name)?.value ?? null
  }

  setMeta(name: string, value: number | null): void {
    if (value === null) this.run('DELETE FROM meta WHERE name = ?', name)
    else this.run('INSERT INTO meta VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', name, value)
  }

  /** What was in it when is in the copy; null for none. */
  async copied(): Promise<number | null> {
    return (await statOf(join(this.#dir, COPY)))?.mtimeMs ?? null
  }

  /**
   * Makes the copy anew, while the index stays in use, and answers whether it did: the one before stands until the new one
   * is known to be whole, which it is not when the index may be damaged.
   */
  async copy(): Promise<boolean> {
    if (this.isDoubted) return false
    const next = join(this.#dir, `${COPY}.tmp`)
    // Whoever makes it may be ended at any moment, and so may the kernel.
    const clear = async () => {
      for (const part of PARTS) await rm(next + part, { force: true })
    }
    const began = new Date()
    try {
      await clear()
      if (!(await this.#o.whole(join(this.#dir, INDEX), next))) {
        this.#doubt ??= 'unsure'
        return false
      }
      // What was changed while it was made may not be in it.
      await utimes(next, began, began)
      await rename(next, join(this.#dir, COPY))
      return true
    } finally {
      await clear()
    }
  }

  close(): void {
    try {
      if (!this.isDoubted) this.setMeta('open', null)
    } finally {
      this.#db.close()
    }
  }
}
