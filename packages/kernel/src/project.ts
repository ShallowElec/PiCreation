/**
 * A project is a folder: `project.json` holds the name and the document, `assets/` holds every picture, video and
 * sound under the hash of its bytes, so a file used twice is stored once and a file name can never point at the wrong
 * one.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { emptyDocument, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { ASSET_ID } from './shared/image'
import { downgrade, FORMAT, migrate, type RawProject } from './formats'

const FILE = 'project.json'
const ASSETS = 'assets'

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
      }),
    ),
    edges: z.record(z.string(), z.object({ id: z.string(), from: port, to: port })),
  }),
})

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

/**
 * Writes through a temporary file, so a crash mid-write leaves the old file whole. The temporary name is unique, so two
 * writes of the same file at once cannot trip over each other's temporary file.
 */
export async function writeAtomic(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  await writeFile(temp, data, mode === undefined ? {} : { mode })
  await rename(temp, path)
}

async function readDown(dir: string, to: number): Promise<{ text: string; from: number; file: RawProject; lost: string[] }> {
  const text = await readFile(join(dir, FILE), 'utf8')
  const raw = JSON.parse(text) as RawProject
  return { text, from: raw.version, ...downgrade(raw, to) }
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )

export class Project {
  readonly dir: string
  name: string
  /** The document as it was opened; after that, the session's bus holds it. */
  readonly document: ProjectDocument
  /** The app version written into the file with every save. */
  readonly #app: string
  #saving: Promise<void> = Promise.resolve()

  private constructor(dir: string, name: string, document: ProjectDocument, app: string) {
    this.dir = dir
    this.name = name
    this.document = document
    this.#app = app
  }

  /**
   * Opens the project in `dir`, creating it with `name` when the folder has no project yet. A file of an older format
   * is brought up to date and saved, with the original kept beside it as project.v<old>.json; `app` is this app's
   * version, written into the file so a later reader can say who saved it.
   */
  static async open(dir: string, name: string, app: string): Promise<Project> {
    await mkdir(join(dir, ASSETS), { recursive: true })
    let text: string
    try {
      text = await readFile(join(dir, FILE), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const project = new Project(dir, name, emptyDocument(), app)
      await project.save(project.document)
      return project
    }
    const raw = JSON.parse(text) as RawProject
    const file = fileSchema.parse(migrate(raw))
    const project = new Project(dir, file.name, file.document, app)
    if (raw.version !== FORMAT) {
      await copyFile(join(dir, FILE), join(dir, `project.v${raw.version}.json`))
      await project.save(project.document)
    }
    return project
  }

  /** What taking the project in `dir` down to format `to` would drop, in words for the user; nothing is written. */
  static async downgradeLoss(dir: string, to: number): Promise<string[]> {
    return (await readDown(dir, to)).lost
  }

  /**
   * Takes the project in `dir` down to format `to` for an older app, keeping the newer file beside it as
   * project.v<format>.json; returns what it dropped.
   */
  static async downgrade(dir: string, to: number): Promise<string[]> {
    const { text, from, file, lost } = await readDown(dir, to)
    if (from <= to) return lost
    await writeAtomic(join(dir, `project.v${from}.json`), text)
    await writeAtomic(join(dir, FILE), JSON.stringify(file, null, 2))
    return lost
  }

  /**
   * Saves the document. Saves run one after another, so an older document never lands after a newer one; a failed save
   * rejects its own promise but does not stop the ones after it.
   */
  save(document: ProjectDocument): Promise<void> {
    const data = JSON.stringify({ version: FORMAT, app: this.#app, name: this.name, document }, null, 2)
    const saved = this.#saving.then(() => writeAtomic(join(this.dir, FILE), data))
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

  /** Stores a copy of a picture, video or sound file a run made, read in pieces since a video can be large; returns its asset id. */
  async putFile(file: string): Promise<string> {
    const handle = await open(file)
    const head = new Uint8Array(12)
    try {
      await handle.read(head, 0, head.length, 0)
    } finally {
      await handle.close()
    }
    const ext = mediaExtension(head)
    if (!ext) throw new Error('后端给出的文件不是可以播放的图片、视频或声音格式')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
    const id = `${hash.digest('hex')}.${ext}`
    const path = join(this.dir, ASSETS, id)
    if (!(await exists(path))) {
      const temp = `${path}.${randomUUID()}.tmp`
      await copyFile(file, temp)
      await rename(temp, path)
    }
    return id
  }

  /** The file of an asset id, or null for anything that is not one; ids come from the page, so they are checked. */
  assetPath(id: string): string | null {
    return ASSET_ID.test(id) ? join(this.dir, ASSETS, id) : null
  }
}
