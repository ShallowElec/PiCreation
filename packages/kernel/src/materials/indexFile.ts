/**
 * The index of a 素材库: one SQLite file beside the files it lists, which the process that opens it alone writes. What a
 * person sorted is in it and nowhere else, so a copy is kept beside it, and takes its place when it cannot be read.
 */
import { copyFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { backup, DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { KernelError } from '../shared/rpc'

const INDEX = 'index.sqlite'
const COPY = 'index.backup.sqlite'
/** An index that could not be read, kept until the next one for whoever may still get something out of it. */
const BROKEN = 'index.broken.sqlite'
/** SQLite keeps the last writes and a lock beside the file. */
const PARTS = ['', '-wal', '-shm']
/** How many statements are kept ready: searches differ in their words and filters, so there is no end to theirs. */
const PREPARED = 200

/** What makes the tables, a step per version: an index of version n still needs the steps from n on. */
const VERSIONS = [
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

  -- Files of materials that look alike, each pair both ways round.
  CREATE TABLE near (
    file INTEGER NOT NULL REFERENCES file (key) ON DELETE CASCADE,
    other INTEGER NOT NULL REFERENCES file (key) ON DELETE CASCADE,
    distance INTEGER NOT NULL,
    PRIMARY KEY (file, other)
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
    -- The card's name.
    name TEXT NOT NULL,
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

/** SQLITE_CORRUPT and SQLITE_NOTADB: the file is no index, however often it is read. */
const isBroken = (error: unknown) => [11, 26].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)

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

/** What `MaterialsIndex.open` opened: the index left there, a new one, or one in the place of an index it could not read. */
export type Opened = { index: MaterialsIndex; was: 'kept' | 'new' | 'lost' } | { index: MaterialsIndex; was: 'copied'; from: number }

export class MaterialsIndex {
  readonly #dir: string
  readonly #db: DatabaseSync
  readonly #prepared = new Map<string, StatementSync>()
  #broken = false

  private constructor(dir: string, db: DatabaseSync) {
    this.#dir = dir
    this.#db = db
    this.setMeta('open', 1)
  }

  /**
   * Opens the index in `dir`, or makes it. One that cannot be read is set aside, and the copy of it, made at `from`, takes
   * its place, else a new, empty one. Refuses, touching nothing, one a newer app has written.
   */
  static async open(dir: string): Promise<Opened> {
    const path = join(dir, INDEX)
    const kept = await MaterialsIndex.#load(dir)
    if (kept) return { index: kept, was: 'kept' }
    const lost = await statOf(path)
    for (const part of PARTS) {
      await rm(join(dir, BROKEN) + part, { force: true })
      if (await statOf(path + part)) await rename(path + part, join(dir, BROKEN) + part)
    }
    const copy = await statOf(join(dir, COPY))
    if (copy) {
      await copyFile(join(dir, COPY), path)
      const copied = await MaterialsIndex.#load(dir)
      if (copied) return { index: copied, was: 'copied', from: copy.mtimeMs }
      await rm(path, { force: true })
    }
    return { index: new MaterialsIndex(dir, MaterialsIndex.#upgraded(new DatabaseSync(path))), was: lost || copy ? 'lost' : 'new' }
  }

  /** The index in `dir`; null when there is none, or none that can be read. */
  static async #load(dir: string): Promise<MaterialsIndex | null> {
    const path = join(dir, INDEX)
    if (!(await statOf(path))?.size) return null
    const db = new DatabaseSync(path)
    try {
      MaterialsIndex.#upgraded(db)
      // Reading all of it takes a while in a large library, so only when the kernel ended without closing it.
      const open = db.prepare("SELECT value FROM meta WHERE name = 'open'").get()
      const whole = !open || db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'] === 'ok'
      if (whole) return new MaterialsIndex(dir, db)
    } catch (error) {
      if (!isBroken(error)) {
        db.close()
        throw error
      }
    }
    db.close()
    return null
  }

  static #upgraded(db: DatabaseSync): DatabaseSync {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (version > VERSIONS.length) throw new KernelError('unavailable', '素材库由更新版本的 PiCreation 写入：更新 PiCreation 后再打开')
    // A write waits for the disk only when the log is folded in: a power cut may lose the last seconds, never the index.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL')
    for (const [step, sql] of VERSIONS.entries()) if (step >= version) db.exec(`BEGIN; ${sql}; PRAGMA user_version = ${step + 1}; COMMIT`)
    db.function('hamming', { deterministic: true }, hamming as (...halves: SQLOutputValue[]) => number)
    return db
  }

  #statement(sql: string): StatementSync {
    const statement = this.#prepared.get(sql) ?? this.#db.prepare(sql)
    // Put last again, so that the one dropped is the one not used for the longest.
    this.#prepared.delete(sql)
    this.#prepared.set(sql, statement)
    if (this.#prepared.size > PREPARED) this.#prepared.delete(this.#prepared.keys().next().value!)
    return statement
  }

  /** Has an index found broken while in use looked through, and replaced, when it is next opened. */
  #watched<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      this.#broken ||= isBroken(error)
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
  }

  meta(name: string): number | null {
    return this.get<{ value: number }>('SELECT value FROM meta WHERE name = ?', name)?.value ?? null
  }

  setMeta(name: string, value: number | null): void {
    if (value === null) this.run('DELETE FROM meta WHERE name = ?', name)
    else this.run('INSERT INTO meta VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value', name, value)
  }

  /** When the copy was last made; null for none. */
  async copied(): Promise<number | null> {
    return (await statOf(join(this.#dir, COPY)))?.mtimeMs ?? null
  }

  /** Makes the copy anew, while the index stays in use; the one before stands until the new one is whole. */
  async copy(): Promise<void> {
    const temp = join(this.#dir, `${COPY}.tmp`)
    await rm(temp, { force: true })
    await backup(this.#db, temp)
    await rename(temp, join(this.#dir, COPY))
  }

  close(): void {
    try {
      if (!this.#broken) this.setMeta('open', null)
    } finally {
      this.#db.close()
    }
  }
}
