/**
 * The project library: every project in the projects folder and every one opened from elsewhere, each summed up for
 * its miniature, and the trash a project in the projects folder goes to before it is gone for good.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { NodeRecord } from '@picreation/core'
import { migrate, type RawProject } from './formats'
import type { PrefsStore } from './prefs'
import { LAYOUT_LIMIT, type ProjectSummary } from './shared/api'
import { TRASH_BATCH } from './shared/calls/project'
import { ASSET_ID, IMAGE, isPictureAsset, nodeRect, readImage, shownResult, stillOf } from './shared/image'
import { KernelError } from './shared/rpc'
import type { Workspace } from './workspace'

const FILE = 'project.json'
const ASSETS = 'assets'
/** In the projects folder; the dot keeps it out of the listing. */
const TRASH = '.trash'
const RECENT_LIMIT = 50
const TRASH_KEPT_MS = 30 * 24 * 60 * 60 * 1000

/** What a project's files say, kept until its project.json changes. */
type Contents = Pick<ProjectSummary, 'name' | 'format' | 'app' | 'problem' | 'pictures' | 'bytes' | 'bounds' | 'layout'>

const NOWHERE = { x: 0, y: 0, w: 0, h: 0 }

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** yyyymmddHHMMss in UTC, so a trash name means one moment wherever the clock's zone moves. */
const stampOf = (date: Date) => date.toISOString().replace(/\D/g, '').slice(0, 14)
const timeOf = (s: string) =>
  Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14))

/** Bytes in a project's assets/ folder. */
async function assetBytes(dir: string): Promise<number> {
  const entries = await readdir(join(dir, ASSETS), { withFileTypes: true }).catch((error: unknown) => {
    if (gone(error)) return []
    throw error
  })
  const sizes = await Promise.all(entries.filter((e) => e.isFile()).map(async (e) => (await stat(join(dir, ASSETS, e.name))).size))
  return sizes.reduce((sum, size) => sum + size, 0)
}

/** The pictures of a project file in the current format: how many, the box around them and the miniature. */
function miniature(file: RawProject): Pick<Contents, 'pictures' | 'bounds' | 'layout'> {
  const document = file['document']
  const nodes = isObject(document) && isObject(document['nodes']) ? Object.values(document['nodes']) : []
  const images = nodes.filter((n): n is NodeRecord => isObject(n) && n['type'] === IMAGE)
  // Nodes keep the order they were added in, so a later one is a newer one.
  const boxes = images.flatMap((node, order) => {
    const p = readImage(node)
    if (!p) return []
    const shown = shownResult(p)
    return [{ ...nodeRect(node, p), thumb: (shown && stillOf(shown)) ?? null, order }]
  })
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  const bounds = boxes.length
    ? { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y }
    : NOWHERE
  const layout = boxes
    .sort((a, b) => b.w * b.h - a.w * a.h || b.order - a.order)
    .slice(0, LAYOUT_LIMIT)
    .map(({ x, y, w, h, thumb }) => ({ x, y, w, h, thumb }))
  return { pictures: images.length, bounds, layout }
}

export interface ProjectsOptions {
  workspace: Workspace
  prefs: PrefsStore
  /** The open project's folder, if one is open. */
  open(): string | null
  warn(message: string): void
}

export class Projects {
  readonly #o: ProjectsOptions
  /** By folder: project.json's mtime when it was read, and what it said. */
  #read = new Map<string, { mtime: number; contents: Contents }>()
  /** The folders of the last listing, by key: thumbnails are asked for by key, so only listed folders are served. */
  #listed = new Map<string, string>()
  /** Where a trashed project stood among the recent ones, by batch, so bringing it back puts it there again. */
  #trashedAt = new Map<string, number>()

  constructor(options: ProjectsOptions) {
    this.#o = options
  }

  get #projects(): string {
    return resolve(this.#o.workspace.projects)
  }

  #open(): string | null {
    const open = this.#o.open()
    return open === null ? null : resolve(open)
  }

  #recent(): string[] {
    return this.#o.prefs.value.recentProjects ?? []
  }

  #saveRecent(recent: string[]): Promise<void> {
    return this.#o.prefs.update({ recentProjects: recent.slice(0, RECENT_LIMIT) })
  }

  /** Remembers `dir` as the project opened last. */
  opened(dir: string): Promise<void> {
    const at = resolve(dir)
    return this.#o.prefs.update({ lastProject: at, recentProjects: [at, ...this.#recent().filter((d) => d !== at)].slice(0, RECENT_LIMIT) })
  }

  forget(dir: string): Promise<void> {
    const at = resolve(dir)
    return this.#saveRecent(this.#recent().filter((d) => d !== at))
  }

  /** Every project, those opened last first in that order, then the others by when they were last saved. */
  async list(): Promise<ProjectSummary[]> {
    await this.#emptyTrash()
    const recent = this.#recent()
    const open = this.#open()
    const inFolder = await readdir(this.#projects, { withFileTypes: true }).catch((error: unknown) => {
      if (gone(error)) return []
      throw error
    })
    const dirs = new Set([
      ...recent,
      ...inFolder.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(this.#projects, e.name)),
      ...(open === null ? [] : [open]),
    ])
    const read = new Map<string, { mtime: number; contents: Contents }>()
    const summaries = await Promise.all(
      [...dirs].map(async (dir): Promise<ProjectSummary | null> => {
        const opened = recent.indexOf(dir)
        const about = { key: createHash('sha256').update(dir).digest('hex').slice(0, 16), dir, open: dir === open }
        const mtime = await stat(join(dir, FILE)).then(
          (s) => s.mtimeMs,
          (error: unknown) => {
            if (gone(error)) return null
            throw error
          },
        )
        if (mtime === null) {
          // A folder of the projects folder without a project is not one; a recent one was, and is gone.
          if (opened < 0) return null
          return {
            ...about,
            name: basename(dir),
            modified: 0,
            opened,
            format: 0,
            pictures: 0,
            bytes: 0,
            bounds: NOWHERE,
            layout: [],
            missing: true,
          }
        }
        const kept = this.#read.get(dir)
        const contents = kept?.mtime === mtime ? kept.contents : await this.#contents(dir)
        read.set(dir, { mtime, contents })
        return { ...about, ...contents, modified: mtime, ...(opened >= 0 ? { opened } : {}) }
      }),
    )
    this.#read = read
    const listed = summaries.filter((s) => s !== null)
    this.#listed = new Map(listed.map((s) => [s.key, s.dir]))
    return listed.sort((a, b) => (a.opened ?? Infinity) - (b.opened ?? Infinity) || b.modified - a.modified)
  }

  /**
   * What a project's files say. One that cannot be read, such as one of a newer format, is still listed, with why, so
   * a project never quietly drops out of the library.
   */
  async #contents(dir: string): Promise<Contents> {
    let file: RawProject | undefined
    try {
      file = JSON.parse(await readFile(join(dir, FILE), 'utf8')) as RawProject
      return { ...this.#about(dir, file), ...miniature(migrate(file)), bytes: await assetBytes(dir) }
    } catch (error) {
      return { ...this.#about(dir, file), pictures: 0, bytes: 0, bounds: NOWHERE, layout: [], problem: messageOf(error) }
    }
  }

  #about(dir: string, file: RawProject | undefined): Pick<Contents, 'name' | 'format' | 'app'> {
    return {
      name: typeof file?.['name'] === 'string' ? file['name'] : basename(dir),
      format: typeof file?.version === 'number' ? file.version : 0,
      ...(typeof file?.app === 'string' ? { app: file.app } : {}),
    }
  }

  /** The file of an asset of a project the last listing had, when it is a picture; null otherwise. */
  pictureOf(key: string, asset: string): string | null {
    const dir = this.#listed.get(key)
    return dir && ASSET_ID.test(asset) && isPictureAsset(asset) ? join(dir, ASSETS, asset) : null
  }

  /**
   * Moves a project in the projects folder to its trash. The open project stays, and so does a project elsewhere: that
   * folder is the user's own, so it is only ever forgotten.
   */
  async trash(dir: string): Promise<{ batch: string }> {
    const at = resolve(dir)
    if (this.#open() === at) throw new KernelError('refused', '先打开其他项目')
    if (dirname(at) !== this.#projects || basename(at).startsWith('.'))
      throw new KernelError('refused', '只能删除项目文件夹里的项目；其他位置的项目可以从列表中移除')
    await stat(join(at, FILE)).catch((error: unknown) => {
      if (gone(error)) throw new KernelError('not-found', '这个文件夹里没有项目')
      throw error
    })
    const trash = join(this.#projects, TRASH)
    await mkdir(trash, { recursive: true })
    const taken = new Set(await readdir(trash))
    const first = `${basename(at)}-${stampOf(new Date())}`
    let batch = first
    for (let n = 2; taken.has(batch); n++) batch = `${first}-${n}`
    await rename(at, join(trash, batch))
    const recent = this.#recent()
    if (recent.includes(at)) {
      this.#trashedAt.set(batch, recent.indexOf(at))
      await this.#saveRecent(recent.filter((d) => d !== at))
    }
    return { batch }
  }

  /** Moves a trashed project back into the projects folder, under a free name when its own was taken since. */
  async restore(batch: string): Promise<void> {
    const name = TRASH_BATCH.exec(batch)?.[1]
    const from = join(this.#projects, TRASH, batch)
    const there =
      name !== undefined &&
      (await stat(from).then(
        (s) => s.isDirectory(),
        (error: unknown) => {
          if (gone(error)) return false
          throw error
        },
      ))
    if (!there) throw new KernelError('not-found', '回收站里没有这个项目')
    const dir = join(this.#projects, await this.#o.workspace.freeName(name))
    await rename(from, dir)
    const at = this.#trashedAt.get(batch)
    this.#trashedAt.delete(batch)
    if (at !== undefined) {
      const recent = this.#recent()
      await this.#saveRecent([...recent.slice(0, at), dir, ...recent.slice(at)])
    }
  }

  /** Removes what has been in the trash for over 30 days; what cannot be removed now is tried again next time. */
  async #emptyTrash(): Promise<void> {
    const trash = join(this.#projects, TRASH)
    const batches = await readdir(trash).catch((error: unknown) => {
      if (gone(error)) return []
      throw error
    })
    const before = Date.now() - TRASH_KEPT_MS
    await Promise.all(
      batches.map(async (batch) => {
        const stamp = TRASH_BATCH.exec(batch)?.[2]
        if (stamp === undefined || timeOf(stamp) >= before) return
        await rm(join(trash, batch), { recursive: true, force: true }).catch((error: unknown) =>
          this.#o.warn(`could not empty ${batch} from the project trash: ${messageOf(error)}`),
        )
      }),
    )
  }
}
