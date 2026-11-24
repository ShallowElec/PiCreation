/**
 * A project is a folder: `project.json` holds the name and the document, `assets/` holds every picture under the hash
 * of its bytes, so a picture used twice is stored once and a file name can never point at the wrong picture.
 */
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { emptyDocument, type ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import { ASSET_ID } from './shared/image'
import { FORMAT, migrate, type RawProject } from './formats'

const FILE = 'project.json'
const ASSETS = 'assets'

const point = z.object({ x: z.number(), y: z.number() })
const port = z.object({ node: z.string(), port: z.string() })
const fileSchema = z.object({
  version: z.literal(FORMAT),
  app: z.string().optional(),
  name: z.string(),
  document: z.object({
    nodes: z.record(z.string(), z.object({ id: z.string(), type: z.string(), position: point, params: z.record(z.string(), z.json()) })),
    edges: z.record(z.string(), z.object({ id: z.string(), from: port, to: port })),
  }),
})

/** The image format from the file's first bytes; anything else is not accepted as a picture. */
function extension(bytes: Uint8Array): string | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'png'
  if (starts(0xff, 0xd8, 0xff)) return 'jpg'
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp'
  return null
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
    const exists = await stat(path).then(
      () => true,
      () => false,
    )
    if (!exists) await writeAtomic(path, bytes)
    return id
  }

  /** The file of an asset id, or null for anything that is not one; ids come from the page, so they are checked. */
  assetPath(id: string): string | null {
    return ASSET_ID.test(id) ? join(this.dir, ASSETS, id) : null
  }
}
