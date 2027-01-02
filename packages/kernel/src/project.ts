/**
 * A project is a folder: `project.json` holds the name and the document, `assets/` holds every picture, video,
 * sound and model under the hash of its bytes, so a file used twice is stored once and a file name can never point at the wrong
 * one. What a model made gets its AI label as it is stored, so every way a file leaves by has it. `trash/` holds the
 * files cleaned out of `assets/` as unused, in batches, for 30 days.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, renameSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { emptyDocument, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { referencedAssets, type AssetFile } from './assetUsage'
import { sha256Of } from './download'
import { fileSays, labelFile } from './label/file'
import { readMesh } from './mesh'
import { SOURCE_BYTES, SOURCE_TOO_LARGE, UNUSED_BATCH } from './shared/calls/assets'
import { ASSET_ID } from './shared/mediaId'
import { inWords } from './shared/reason'
import { KernelError } from './shared/rpc'
import { downgrade, FORMAT, migrate, type RawProject } from './formats'
import { emptyTrash, newBatch } from './trash'

/** The file in a project's folder that makes it one. */
export const PROJECT_FILE = 'project.json'
/** The folders a new project's folder holds, which an empty one holds empty: its assets and their trash. */
export const ASSETS = 'assets'
const TRASH = 'trash'
export const EMPTY_FOLDERS = [ASSETS, TRASH]

const point = z.object({ x: z.number(), y: z.number() })
const port = z.object({ node: z.string(), port: z.string() })
const fileSchema = z.object({
  version: z.literal(FORMAT),
  app: z.string().optional(),
  name: z.string(),
  document: z.object({
    nodes: z.record(
      z.string(),
      z.object({
        id: z.string(),
        type: z.string(),
        position: point,
        params: z.record(z.string(), z.json()),
        version: z.int().min(1).optional(),
        order: z.number().optional(),
      }),
    ),
    edges: z.record(z.string(), z.object({ id: z.string(), from: port, to: port })),
  }),
})

/** A project file brought up to the current format and checked; throws for a damaged one or one of a newer format. */
export const parseProjectFile = (raw: RawProject) => fileSchema.parse(migrate(raw))

/** Whether `text` is JSON for an object, not for a list, a string or a number. */
function isObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  } catch {
    return false
  }
}

/**
 * Why `text` cannot be kept as a workflow's JSON a recipe came from (`Recipe.source`), or null when it can: it is over
 * `SOURCE_BYTES`, or not a JSON object, which no workflow is. Whatever stores one checks it, a dropped file or a pack's.
 */
export function sourceProblem(text: string): string | null {
  if (Buffer.byteLength(text) > SOURCE_BYTES) return SOURCE_TOO_LARGE
  return isObject(text) ? null : '无法导入：工作流文件不是 JSON 对象'
}

/** The image format from the file's first bytes; anything else is not accepted as a picture. */
function extension(bytes: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b)
  const at = (offset: number, text: string) => [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0))
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'png'
  if (starts(0xff, 0xd8, 0xff)) return 'jpg'
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'webp'
  return null
}

/** The format of a picture, video or sound from its first 12 bytes; the ones a browser plays. */
function mediaExtension(bytes: Uint8Array): string | null {
  const at = (offset: number, text: string) => [...text].every((c, i) => bytes[offset + i] === c.charCodeAt(0))
  if (at(4, 'ftyp')) return 'mp4'
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm'
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'wav'
  if (at(0, 'ID3') || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return 'mp3'
  return extension(bytes)
}

/** An AI label, or what makes one of what tells a file apart (`aiLabel`). */
type Label = string | ((id: string) => string)

/** The type of the picture, video or sound `file` by how it starts, which its asset id ends in. */
async function typeOf(file: string): Promise<string> {
  const handle = await open(file)
  const head = new Uint8Array(12)
  try {
    await handle.read(head, 0, head.length, 0)
  } finally {
    await handle.close()
  }
  const ext = mediaExtension(head)
  if (!ext) throw new Error('引擎返回的文件格式无法打开')
  return ext
}

/** A file brought in by a paste or bundle must be the very model the preview names. */
export async function projectMesh(file: string, expected?: string): Promise<{ id: string; bytes: Buffer }> {
  const bytes = await readMesh(file)
  const id = `${createHash('sha256').update(bytes).digest('hex')}.glb`
  if (expected !== undefined && id !== expected) throw new KernelError('invalid', '三维模型已损坏：内容和名字对不上')
  return { id, bytes }
}

/** The asset id a workflow's JSON `text` is kept under (`Project.putSource`): the SHA-256 of its UTF-8 bytes. */
export const sourceId = (text: string): string => `${createHash('sha256').update(text).digest('hex')}.json`

/**
 * Writes through a temporary file, so a crash mid-write leaves the old file whole, and so does a power cut: the data is on
 * the disk before it takes the file's name. The temporary name is unique, so two writes of the same file at once cannot
 * trip over each other's temporary file.
 */
export async function writeAtomic(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, data, { flush: true, ...(mode === undefined ? {} : { mode }) })
    await rename(temp, path)
  } catch (error) {
    // On a full disk it would take the room that the next save needs.
    await rm(temp, { force: true })
    throw error
  }
}

/**
 * Why the text of a project's file cannot be used: `error`'s own words, such as of a newer format, or that it is damaged.
 */
export const unusable = (error: unknown): KernelError =>
  new KernelError('refused', inWords(error) ?? '项目文件已损坏，无法读取', { cause: error })

/**
 * The text of the project file in `dir`. Node names the path when the file cannot be opened but not when reading it
 * fails, as for EISDIR where project.json is a folder, so the file is named here then, as a failed save names it.
 */
export async function readProjectFile(dir: string): Promise<string> {
  const path = join(dir, PROJECT_FILE)
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    // The error itself, its code kept for whoever tells a missing project from one that cannot be read.
    if (error instanceof Error && !error.message.includes(path)) error.message = `${path}: ${error.message}`
    throw error
  }
}

async function readDown(dir: string, to: number) {
  const text = await readProjectFile(dir)
  const raw = JSON.parse(text) as RawProject
  const result = downgrade(raw, to)
  if (result.file === raw) return
  // A direct rollback can bypass the library's check of the original document.
  if (!fileSchema.safeParse({ ...raw, version: FORMAT }).success) throw new Error('项目文件已损坏，无法读取')
  return { text, from: raw.version, ...result }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

/** A second round trip must not overwrite the only copy that still has the original recipes and recognized text. */
async function backup(dir: string, version: number, text: string): Promise<void> {
  const base = join(dir, `project.v${version}`)
  // A check before rename can race another backup. The original stays in place until this copy is flushed.
  const save = (file: string) => writeFile(file, text, { flag: 'wx', mode: 0o600, flush: true })
  try {
    await save(`${base}.json`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    await save(`${base}.${randomUUID()}.json`)
  }
}

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

/** A damaged file can still have the name of the good copy being brought in. */
async function intact(path: string, id: string, size?: number): Promise<boolean> {
  try {
    const stored = await lstat(path)
    return stored.isFile() && (size === undefined || stored.size === size) && (await sha256Of(path)) === id.slice(0, 64)
  } catch (error) {
    if (gone(error)) return false
    throw error
  }
}

/** Whether there is a folder at `dir`. */
export const folderThere = (dir: string): Promise<boolean> =>
  stat(dir).then(
    (found) => found.isDirectory(),
    (error: unknown) => {
      if (gone(error)) return false
      throw error
    },
  )

/** Refuses the project folder `dir` when it is gone, before anything makes a new project in its place. */
export async function refuseMissing(dir: string): Promise<void> {
  if (!(await folderThere(dir))) throw new KernelError('not-found', `找不到文件夹「${basename(dir)}」`)
}

/** That the projects folder `folder` is gone. A drive's root has no name of its own. */
export const folderGone = (folder: string): string => `找不到项目文件夹「${basename(folder) || folder}」`

/**
 * Refuses the projects folder `folder` when it is gone, before a project is put in it. One a person chose went with its
 * disk: made again in its place, it and all in it would be hidden once the disk is back. Only `own`, the app's, is made.
 */
export async function refuseFolderGone(folder: string, own: string): Promise<void> {
  if (resolve(folder) === resolve(own) || (await folderThere(folder))) return
  throw new KernelError('folder-gone', folderGone(folder))
}

/** The names in a folder; none when it is not there. */
export const namesIn = (dir: string) =>
  readdir(dir).catch((error: unknown) => {
    if (gone(error)) return []
    throw error
  })

/** The batch of the trash of the project in `dir` that holds each asset there, by id; the newest when several do. */
async function trashedIn(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  for (const batch of (await namesIn(join(dir, TRASH))).sort()) {
    for (const name of await namesIn(join(dir, TRASH, batch))) if (ASSET_ID.test(name)) found.set(name, batch)
  }
  return found
}

export class Project {
  readonly dir: string
  name: string
  /** The document as it was opened; after that, the session's bus holds it. */
  readonly document: ProjectDocument
  /** The app version written into the file with every save. */
  readonly #app: string
  #saving: Promise<void> = Promise.resolve()
  /** The save that waits for the one under way: what it is to write, and when it did. */
  #next: { document: ProjectDocument; name: string; saved: Promise<void> } | undefined
  readonly #warn: (message: string) => void
  /** The batch of the trash that holds each asset there, by id. Only this object moves files in and out while it is open. */
  #trashed = new Map<string, string>()

  private constructor(dir: string, name: string, document: ProjectDocument, app: string, warn: (message: string) => void) {
    this.dir = dir
    this.name = name
    this.document = document
    this.#app = app
    this.#warn = warn
  }

  /**
   * Opens the project in `dir`, creating it with `name` when the folder has no project yet. A file of an older format
   * is brought up to date and saved, with the original kept beside it as project.v<old>.json; `app` is this app's
   * version, written into the file so a later reader can say who saved it. `warn` hears what could not be removed of
   * the trash, and why a file was kept without its AI label.
   */
  static async open(
    dir: string,
    name: string,
    app: string,
    warn: (message: string) => void = (message) => console.warn(`[project] ${message}`),
  ): Promise<Project> {
    await mkdir(join(dir, ASSETS), { recursive: true })
    let text: string
    try {
      text = await readProjectFile(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const project = new Project(dir, name, emptyDocument(), app, warn)
      await project.save(project.document)
      return project
    }
    let raw: RawProject
    let file: ReturnType<typeof parseProjectFile>
    try {
      raw = JSON.parse(text) as RawProject
      file = parseProjectFile(raw)
    } catch (error) {
      throw unusable(error)
    }
    const project = new Project(dir, file.name, file.document, app, warn)
    if (raw.version !== FORMAT) {
      await backup(dir, raw.version, text)
      await project.save(project.document)
    }
    await project.#openTrash()
    return project
  }

  /** The file of each asset of the project in `dir`, by id: in its assets, else in its own trash. */
  static async assetsIn(dir: string): Promise<Map<string, string>> {
    const found = new Map<string, string>()
    for (const [id, batch] of await trashedIn(dir)) found.set(id, join(dir, TRASH, batch, id))
    for (const name of await namesIn(join(dir, ASSETS))) if (ASSET_ID.test(name)) found.set(name, join(dir, ASSETS, name))
    return found
  }

  /**
   * Puts back every file of the trash the document uses, removes the batches older than 30 days, and notes where each
   * file left is. A file the document uses can be in the trash when an undo brought its picture back and nothing read
   * the file before the project closed, such as a video that plays only when hovered; it must not go with its batch.
   */
  async #openTrash(): Promise<void> {
    const used = referencedAssets([this.document])
    for (const [id, batch] of await trashedIn(this.dir)) {
      if (used.has(id)) await rename(join(this.dir, TRASH, batch, id), join(this.dir, ASSETS, id))
    }
    await emptyTrash(join(this.dir, TRASH), (batch) => UNUSED_BATCH.exec(batch)?.[1], this.#warn)
    this.#trashed = await trashedIn(this.dir)
  }

  /** Undefined if already compatible, an empty list for a lossless conversion. Nothing is written. */
  static async downgradeLoss(dir: string, to: number): Promise<string[] | undefined> {
    return (await readDown(dir, to))?.lost
  }

  /**
   * Takes the project in `dir` down to format `to` for an older app, keeping the newer file beside it as
   * project.v<format>.json; returns what it dropped.
   */
  static async downgrade(dir: string, to: number): Promise<string[]> {
    const result = await readDown(dir, to)
    if (!result) return []
    const { text, from, file, lost } = result
    await backup(dir, from, text)
    await writeAtomic(join(dir, PROJECT_FILE), JSON.stringify(file, null, 2))
    return lost
  }

  /**
   * Saves the document, which must not change after. Saves run one after another, so an older document never lands after
   * a newer one, and while one runs only the newest document waits: a save asked for meanwhile takes the place of the one
   * waiting, and both settle with that write, by when the file has the newer document. A failed save rejects its own
   * promise but does not stop the ones after it.
   */
  save(document: ProjectDocument): Promise<void> {
    if (this.#next) {
      Object.assign(this.#next, { document, name: this.name })
      return this.#next.saved
    }
    const saved: Promise<void> = this.#saving.then(() => {
      this.#next = undefined
      return writeAtomic(
        join(this.dir, PROJECT_FILE),
        JSON.stringify({ version: FORMAT, app: this.#app, name: next.name, document: next.document }, null, 2),
      )
    })
    const next = (this.#next = { document, name: this.name, saved })
    this.#saving = saved.catch(() => undefined)
    return saved
  }

  /** Settles once every save asked for so far has finished or failed. */
  saved(): Promise<void> {
    return this.#saving
  }

  /** Stores a picture and returns its asset id. */
  async putAsset(bytes: Uint8Array): Promise<string> {
    const ext = extension(bytes)
    if (!ext) throw new Error('not a PNG, JPEG or WebP picture')
    const id = `${createHash('sha256').update(bytes).digest('hex')}.${ext}`
    const path = join(this.dir, ASSETS, id)
    if (!(await exists(path))) await writeAtomic(path, bytes)
    return id
  }

  /** Store exactly the validated bytes, not a second read of a path an engine or another project supplied. */
  async putMesh(file: string, expected?: string): Promise<string> {
    const { id, bytes } = await projectMesh(file, expected)
    const path = this.assetPath(id)!
    if (path === file) return id
    if (!(await intact(path, id, bytes.length))) await writeAtomic(path, bytes)
    return id
  }

  /**
   * Stores a workflow's JSON a recipe came from (`Recipe.source`) as it came, and returns its asset id; refuses text
   * `sourceProblem` finds fault with.
   */
  async putSource(text: string): Promise<string> {
    const problem = sourceProblem(text)
    if (problem) throw new KernelError('invalid', problem)
    const id = sourceId(text)
    const path = join(this.dir, ASSETS, id)
    if (!(await exists(path))) await writeAtomic(path, text)
    return id
  }

  /**
   * Stores a copy of a picture, video or sound file a run made, read in pieces since a video can be large; returns its
   * asset id. The copy carries `label` when the file has no AI label: the one of what it was made from, or what makes a
   * new one of the start of the file's hash.
   */
  async putFile(file: string, label?: Label): Promise<string> {
    const ext = await typeOf(file)
    const temp = join(this.dir, ASSETS, `${randomUUID()}.tmp`)
    try {
      const labelled = label !== undefined && (await this.#labelled(file, temp, label))
      const id = `${await sha256Of(labelled ? temp : file)}.${ext}`
      const path = this.assetPath(id)!
      if (await intact(path, id)) {
        if (label !== undefined) await rm(temp, { force: true })
      } else {
        if (!labelled) await copyFile(file, temp)
        await rename(temp, path)
      }
      return id
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
  }

  /**
   * Whether `to` is now a copy of `file` with `label` in it. A file that has a label keeps that one, as its platform
   * wrote it, and a video or sound with content credentials stays as it came: they say as much, and any change breaks
   * their signature for good. One that takes no label was made all the same, and maybe paid for, so it is kept without;
   * the log says why.
   */
  async #labelled(file: string, to: string, label: Label): Promise<boolean> {
    const said = await fileSays(file)
    if (said.label !== undefined || said.credentials) return false
    try {
      await labelFile(file, to, typeof label === 'string' ? label : label((await sha256Of(file)).slice(0, 32)))
      return true
    } catch (error) {
      this.#warn(`kept a file without its AI label: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /**
   * Moves `file` in, a film that may be too large for the disk to hold twice; returns its asset id. When `signal` stops it
   * before, nothing of it is here.
   */
  async takeFile(file: string, signal: AbortSignal): Promise<string> {
    const ext = await typeOf(file)
    const id = `${await sha256Of(file, signal)}.${ext}`
    signal.throwIfAborted()
    const path = join(this.dir, ASSETS, id)
    if (await exists(path)) return id
    await rename(file, path).catch(async (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      // It is on another disk.
      const temp = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temp, createReadStream(file), { signal })
        await rename(temp, path)
      } finally {
        await rm(temp, { force: true })
      }
    })
    return id
  }

  /** Where a file is now, without a preview or inspection bringing it back from the trash. */
  peekAsset(id: string): string | null {
    if (!ASSET_ID.test(id)) return null
    const active = join(this.dir, ASSETS, id)
    if (existsSync(active)) return active
    const batch = this.#trashed.get(id)
    if (batch === undefined) return null
    const trashed = join(this.dir, TRASH, batch, id)
    return existsSync(trashed) ? trashed : null
  }

  /**
   * The file of an asset id, or null for anything that is not one; ids come from the page, so they are checked. A file
   * cleaned into the trash is moved back first: undo, redo or a paste can bring back a picture whose file nothing used
   * when it was cleaned, and every reader of a file asks here. The move is synchronous so that every caller, a run
   * building its request synchronously among them, gets a file that is there; it is one rename inside the folder.
   */
  assetPath(id: string): string | null {
    if (!ASSET_ID.test(id)) return null
    const path = join(this.dir, ASSETS, id)
    const batch = this.#trashed.get(id)
    if (batch !== undefined) {
      try {
        renameSync(join(this.dir, TRASH, batch, id), path)
      } catch (error) {
        // Gone from the trash some other way, such as by a restore of its batch at the same moment: nothing to move.
        if (!gone(error)) throw error
      }
      this.#trashed.delete(id)
    }
    return path
  }

  /** The files in assets/, with their size and when each was last written. */
  async assetFiles(): Promise<AssetFile[]> {
    const files: AssetFile[] = []
    for (const entry of await readdir(join(this.dir, ASSETS), { withFileTypes: true })) {
      if (!entry.isFile()) continue
      // A file being written sits under a temporary name that is renamed away, maybe before it is measured.
      const info = await stat(join(this.dir, ASSETS, entry.name)).catch((error: unknown) => {
        if (gone(error)) return null
        throw error
      })
      if (info) files.push({ name: entry.name, bytes: info.size, modified: info.mtimeMs })
    }
    return files
  }

  /** Moves files of assets/, by name, into a new batch of the trash; returns the batch. */
  async trashFiles(names: string[]): Promise<string> {
    const trash = join(this.dir, TRASH)
    const batch = await newBatch(trash, '')
    await mkdir(join(trash, batch))
    for (const name of names) {
      await rename(join(this.dir, ASSETS, name), join(trash, batch, name))
      if (ASSET_ID.test(name)) this.#trashed.set(name, batch)
    }
    return batch
  }

  /** Moves the files of a batch of the trash back into assets/. */
  async restoreTrash(batch: string): Promise<void> {
    const from = join(this.dir, TRASH, batch)
    const names = await readdir(from).catch((error: unknown) => {
      if (gone(error)) throw new KernelError('not-found', '回收站里没有这批文件')
      throw error
    })
    for (const name of names) {
      // `assetPath` may have moved it back since the batch was read.
      await rename(join(from, name), join(this.dir, ASSETS, name)).catch((error: unknown) => {
        if (!gone(error)) throw error
      })
      if (this.#trashed.get(name) === batch) this.#trashed.delete(name)
    }
    await rmdir(from)
  }
}
