/**
 * The project library: every project in the projects folder and every one opened from elsewhere, each summed up for
 * its miniature, and the trash a project in the projects folder goes to before it is gone for good.
 */
import { createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { OWNER } from './auth'
import { refsOf } from './bundle'
import { migrate, type RawProject } from './formats'
import { lockProject, refuseInUse } from './lock'
import type { GatewayLink } from './gatewayLink'
import type { PersonStore } from './person'
import { ASSETS, EMPTY_FOLDERS, parseProjectFile, Project, readProjectFile } from './project'
import type { MovedProject, ProjectModels, ProjectSummary } from './shared/api'
import type { ChoiceKind, CurrentIds } from './shared/models'
import { TRASH_BATCH } from './shared/calls/project'
import { ASSET_ID, isPictureAsset } from './shared/image'
import { miniatureOf } from './shared/miniature'
import { KernelError } from './shared/rpc'
import { emptyTrash, newBatch } from './trash'
import type { Workspace } from './workspace'

const FILE = 'project.json'
/** In the projects folder; the dot keeps it out of the listing. */
const TRASH = '.trash'
/** Starts the name of the folder a project going to another disk is copied into; the dot keeps it out of the listing. */
const MOVING = '.moving-'
const RECENT_LIMIT = 50

/** Why a project is not opened while it moves to another folder (`Projects.relocate`). */
export const MOVING_NOW = '项目正在移动，完成后再试'

/** Why a project outside the projects folder is not trashed, here and at a server's gateway. */
export const ONLY_IN_FOLDER = '只能删除项目文件夹里的项目；其他位置的项目可以从列表中移除'

/** The projects `recent` names, opened last first, after `dir` was opened. */
export const openedLast = (recent: string[], dir: string): string[] => [dir, ...recent.filter((d) => d !== dir)].slice(0, RECENT_LIMIT)

/** What a project's files say, kept until its project.json changes. */
type Contents = Pick<ProjectSummary, 'name' | 'format' | 'app' | 'problem' | 'pictures' | 'videos' | 'bytes' | 'bounds' | 'layout'>

const NOWHERE = { x: 0, y: 0, w: 0, h: 0 }

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Bytes in a project's assets/ folder. */
async function assetBytes(dir: string): Promise<number> {
  const entries = await readdir(join(dir, ASSETS), { withFileTypes: true }).catch((error: unknown) => {
    if (gone(error)) return []
    throw error
  })
  // A file being written sits under a temporary name that is renamed away, maybe before it is measured.
  const sizes = await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map((e) =>
        stat(join(dir, ASSETS, e.name)).then(
          (s) => s.size,
          (error: unknown) => {
            if (gone(error)) return 0
            throw error
          },
        ),
      ),
  )
  return sizes.reduce((sum, size) => sum + size, 0)
}

/** Refuses a folder without a project, which opening one would make there. */
async function holdsProject(dir: string): Promise<void> {
  await stat(join(dir, FILE)).catch((error: unknown) => {
    if (gone(error)) throw new KernelError('not-found', '这个文件夹里没有项目')
    throw error
  })
}

/** Whether `error` says a project stays where it is when projects move: it is no longer there, or a kernel has it open. */
const staying = (error: unknown) => error instanceof KernelError && (error.code === 'not-found' || error.code === 'refused')

/** Whether the project at `dir` stays where it is when projects move: it is no longer there, or another kernel has it open. */
async function stays(dir: string): Promise<boolean> {
  return holdsProject(dir)
    .then(() => refuseInUse(dir))
    .then(
      () => false,
      (error: unknown) => {
        if (staying(error)) return true
        throw error
      },
    )
}

/**
 * Takes the lock on the project at `dir`, copied whole to another disk, to delete it there, so no kernel opens it while
 * it goes; null when it stays where it is after all, as `stays` says, as one opened it while it was copied.
 */
async function claim(dir: string): Promise<(() => Promise<void>) | null> {
  return holdsProject(dir)
    .then(() => lockProject(dir))
    .catch((error: unknown) => {
      if (staying(error)) return null
      throw error
    })
}

/**
 * Copies the project in `from` to `to`, on another disk, its files' times kept. The copy goes into a folder made for it
 * alone beside `to`, out of the listing while it is not whole, then takes `to`'s name in one step, which fails rather
 * than merge with a folder that took the name meanwhile. A copy that fails is taken away with that folder, and nothing
 * else is. Once the copy is at `to` the folder is empty and hidden, and the project whole where it went: on Windows a
 * program that looked into the folder, such as Explorer, an indexer or a virus scanner, may hold it a moment longer, so
 * removing it is tried again a few times and, failing still, left with a `warn`.
 */
async function copyAcross(from: string, to: string, warn: (message: string) => void): Promise<void> {
  const holder = await mkdtemp(join(dirname(to), MOVING))
  try {
    const copy = join(holder, basename(to))
    await cp(from, copy, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false })
    await rename(copy, to)
  } catch (error) {
    await rm(holder, { recursive: true, force: true })
    throw error
  }
  await rm(holder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
    warn(`could not remove ${holder} after moving a project to ${to}: ${messageOf(error)}`),
  )
}

/** The pictures of a project file in the current format: how many, the box around them and the miniature. */
function miniature(file: RawProject): Pick<Contents, 'pictures' | 'videos' | 'bounds' | 'layout'> {
  const document = file['document']
  return miniatureOf(isObject(document) && isObject(document['nodes']) ? Object.values(document['nodes']) : [])
}

export interface ProjectsOptions {
  workspace: Workspace
  /** Whose recent and last projects are whose. */
  persons: PersonStore
  /**
   * A server's gateway, whose index lists each person's projects in place of the projects folder, and which trashes
   * them: another kernel may have the project open.
   */
  gateway?: GatewayLink
  /** The open project's folder, if one is open. */
  open(): string | null
  /** Closes the open project after its last save, so nothing saves it again; nothing is open afterwards. */
  close(): Promise<void>
  /**
   * Hears that `relocate` moved the project in `from` whole to `to`, before the one it came from is deleted: what is
   * kept about a project by its folder outside it, such as its share links, goes with it.
   */
  moved(from: string, to: string): Promise<void>
  warn(message: string): void
}

/**
 * Deletes the project in `at` outright, not to the trash, while it holds nothing: no cards, and in its folder only its
 * project.json and empty `assets/` and `trash/` folders; answers whether it did. A project in use by a kernel, and any
 * file nobody can say is worth nothing, are kept as they are. Only the entries just looked at are removed, one by one
 * and never recursively, so a file that turns up meanwhile, or a link to a folder elsewhere, stops it rather than going
 * too.
 */
export async function deleteEmpty(at: string): Promise<boolean> {
  if (!(await lstat(at)).isDirectory()) return false
  await refuseInUse(at)
  const entries = await readdir(at, { withFileTypes: true })
  const empty = async (name: string) => (await readdir(join(at, name))).length === 0
  for (const e of entries) {
    const plain = e.name === FILE ? e.isFile() : EMPTY_FOLDERS.includes(e.name) && e.isDirectory() && (await empty(e.name))
    if (!plain) return false
  }
  if (!entries.some((e) => e.name === FILE)) return false
  const { document } = parseProjectFile(JSON.parse(await readProjectFile(at)) as RawProject)
  if (Object.keys(document.nodes).length > 0) return false
  // project.json goes last and no delete is recursive: a file that lands in a folder meanwhile stops the delete with
  // the project still whole, rather than leaving a folder that has dropped out of the listing.
  for (const e of entries) if (e.name !== FILE) await rmdir(join(at, e.name))
  await rm(join(at, FILE))
  await rmdir(at)
  return true
}

export class Projects {
  readonly #o: ProjectsOptions
  /** By folder: project.json's mtime when it was read, and what it said. */
  #read = new Map<string, { mtime: number; contents: Contents }>()
  /** The folders of the last listing, by key: thumbnails are asked for by key, so only listed folders are served. */
  #listed = new Map<string, string>()
  /** Where a trashed project stood among the recent ones, by batch, so bringing it back puts it there again. */
  #trashedAt = new Map<string, number>()
  /** By folder: project.json's mtime when the ids its recipes name models by were read, and those ids, each of its kind. */
  #refs = new Map<string, { mtime: number; refs: { kind: ChoiceKind; ref: string }[] }>()
  /** The folders of the projects `relocate` is moving, and of where each goes, which nothing is to open meanwhile. */
  readonly #moving = new Set<string>()

  constructor(options: ProjectsOptions) {
    this.#o = options
  }

  get #projects(): string {
    return resolve(this.#o.workspace.projects)
  }

  /** Whether `at`, resolved, is a project's folder in the projects folder, which alone the library may trash. */
  #inProjectsFolder(at: string): boolean {
    return dirname(at) === this.#projects && !basename(at).startsWith('.')
  }

  #open(): string | null {
    const open = this.#o.open()
    return open === null ? null : resolve(open)
  }

  /** The projects the person `account` opened last, most recent first. */
  #recent(account: string): string[] {
    return this.#o.persons.get(account).recentProjects ?? []
  }

  #saveRecent(account: string, recent: string[]): Promise<void> {
    return this.#o.persons.patch(account, { recentProjects: recent.slice(0, RECENT_LIMIT) })
  }

  /** Remembers `dir` as the project the person `account` opened last. */
  opened(dir: string, account: string): Promise<void> {
    const at = resolve(dir)
    return this.#o.persons.patch(account, { lastProject: at, recentProjects: openedLast(this.#recent(account), at) })
  }

  /** Takes a project off the person's list, its folder left as it is: off their recent ones, or on a server off the gateway's index. */
  async forget(dir: string, account: string): Promise<void> {
    const at = resolve(dir)
    const { gateway } = this.#o
    if (gateway) {
      // Its own kernel, which would be stopped, is this one, still to answer the page.
      if (this.isOpen(at)) throw new KernelError('refused', '先打开其他项目')
      await gateway.ask('forget', { account, dir: at })
      return
    }
    return this.#saveRecent(
      account,
      this.#recent(account).filter((d) => d !== at),
    )
  }

  /**
   * Every project, those the person `account` opened last first in that order, then the others by when they were last
   * saved.
   */
  async list(account: string): Promise<ProjectSummary[]> {
    await emptyTrash(
      join(this.#projects, TRASH),
      (batch) => TRASH_BATCH.exec(batch)?.[2],
      (message) => this.#o.warn(message),
    )
    const recent = this.#recent(account)
    const open = this.#open()
    const { gateway } = this.#o
    // On a server the gateway judges which are elsewhere, against the person's projects folder rather than this kernel's.
    const indexed = gateway ? await gateway.ask('list', { account }) : null
    const away = new Set(indexed?.filter((p) => p.elsewhere).map((p) => p.dir))
    const elsewhere = (dir: string) => (indexed ? away.has(dir) : !this.#inProjectsFolder(dir))
    const shared = new Map(
      indexed?.flatMap(({ dir, owner, role }) => (owner === undefined ? [] : [[dir, { owner, ...(role ? { role } : {}) }] as const])),
    )
    const dirs = new Set([
      ...(indexed ? indexed.map((p) => p.dir) : [...recent, ...(await this.#inFolder())]),
      ...(open === null ? [] : [open]),
    ])
    const read = new Map<string, { mtime: number; contents: Contents }>()
    const summaries = await Promise.all(
      [...dirs].map(async (dir): Promise<ProjectSummary | null> => {
        const opened = recent.indexOf(dir)
        const about = {
          key: createHash('sha256').update(dir).digest('hex').slice(0, 16),
          dir,
          open: dir === open,
          ...(elsewhere(dir) ? { elsewhere: true as const } : {}),
          ...shared.get(dir),
        }
        const blank = {
          ...about,
          name: basename(dir),
          modified: 0,
          format: 0,
          pictures: 0,
          videos: 0,
          bytes: 0,
          bounds: NOWHERE,
          layout: [],
        }
        try {
          const mtime = await stat(join(dir, FILE)).then(
            (s) => s.mtimeMs,
            (error: unknown) => {
              if (gone(error)) return null
              throw error
            },
          )
          // A folder of the projects folder without a project is not one; a recent one was, and is gone.
          if (mtime === null) return opened < 0 ? null : { ...blank, opened, missing: true }
          const kept = this.#read.get(dir)
          const contents = kept?.mtime === mtime ? kept.contents : await this.#contents(dir)
          read.set(dir, { mtime, contents })
          return { ...about, ...contents, modified: mtime, ...(opened >= 0 ? { opened } : {}) }
        } catch (error) {
          // Not kept, so the next listing tries again. A folder in the projects folder that cannot be looked into may
          // be no project at all, and could not be trashed either, so only one opened before is shown.
          if (opened < 0 && !about.open) {
            this.#o.warn(`could not read ${dir} for the project library: ${messageOf(error)}`)
            return null
          }
          return { ...blank, ...(opened >= 0 ? { opened } : {}), problem: messageOf(error) }
        }
      }),
    )
    this.#read = read
    const listed = summaries.filter((s) => s !== null)
    this.#listed = new Map(listed.map((s) => [s.key, s.dir]))
    return listed.sort((a, b) => (a.opened ?? Infinity) - (b.opened ?? Infinity) || b.modified - a.modified)
  }

  /**
   * The folders of the person's projects, the open one first, then those they opened last, then the rest of the
   * projects folder; on a server, the gateway's index of theirs.
   */
  async folders(account: string): Promise<string[]> {
    const open = this.#open()
    const { gateway } = this.#o
    const listed = gateway
      ? (await gateway.ask('list', { account })).map((p) => p.dir)
      : [...this.#recent(account), ...(await this.#inFolder())]
    return [...new Set([...(open === null ? [] : [open]), ...listed])]
  }

  /**
   * The person's own projects, each with the ids its recipes name models, LoRAs and VAEs by (`refsOf`), as `current`
   * names them now: a recipe saved before may name one by an id it went by then, such as a backend's own. The open
   * project as it stands, `open`, the others as last saved, each read again only once its project.json changed. A
   * project shared with the person is someone else's; one this app cannot read is skipped with a warning.
   */
  async models(account: string, open: ProjectDocument, current: CurrentIds): Promise<ProjectModels[]> {
    const own = (await this.list(account)).filter((p) => p.owner === undefined && !p.missing && p.problem === undefined)
    const read = new Map<string, { mtime: number; refs: { kind: ChoiceKind; ref: string }[] }>()
    // Kept without the pictures that name each.
    const refsIn = (document: ProjectDocument) => refsOf(document).map(({ kind, ref }) => ({ kind, ref }))
    const now = (refs: { kind: ChoiceKind; ref: string }[]) => [...new Set(refs.map(({ kind, ref }) => current(kind, ref) ?? ref))]
    const named = await Promise.all(
      own.map(async ({ dir, name, open: isOpen, modified }): Promise<ProjectModels | null> => {
        if (isOpen) return { name, refs: now(refsIn(open)) }
        const kept = this.#refs.get(dir)
        try {
          const refs =
            kept?.mtime === modified ? kept.refs : refsIn(parseProjectFile(JSON.parse(await readProjectFile(dir)) as RawProject).document)
          read.set(dir, { mtime: modified, refs })
          return { name, refs: now(refs) }
        } catch (error) {
          this.#o.warn(`could not read ${dir} for the models it uses: ${messageOf(error)}`)
          return null
        }
      }),
    )
    this.#refs = read
    return named.filter((p) => p !== null)
  }

  /**
   * Moves the projects in `dirs` into `into`, each under its own folder name or one free there, and answers where each
   * went; the person's recent projects follow them, and `moved` hears of each. The open project, one another kernel has
   * open, one already there, one already moving and one no longer where it was are left out of the answer. Across disks
   * a folder is copied and then deleted, and none is opened meanwhile (`refuseMoving`); one opened all the same while it
   * was copied stays where it was, out of the answer too. Not on a server, whose gateway knows each person's projects
   * by their folders.
   */
  async relocate(dirs: readonly string[], into: string, account: string): Promise<MovedProject[]> {
    if (this.#o.gateway) throw new KernelError('unavailable', '服务器上的项目不能一起移动')
    const folder = resolve(into)
    const moved: MovedProject[] = []
    try {
      for (const dir of dirs) {
        const from = resolve(dir)
        if (this.isOpen(from) || dirname(from) === folder || this.#moving.has(from)) continue
        this.#moving.add(from)
        let to: string | undefined
        try {
          if (await stays(from)) continue
          await mkdir(folder, { recursive: true })
          to = join(folder, await this.#o.workspace.freeName(basename(from), folder))
          this.#moving.add(to)
          // Another disk: rename cannot move across one, so the folder is copied there, then the one it came from deleted.
          const across = await rename(from, to).then(
            () => false,
            (error: unknown) => {
              if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
              return true
            },
          )
          if (!across) {
            moved.push({ from, to })
            await this.#o.moved(from, to)
            continue
          }
          await copyAcross(from, to, (message) => this.#o.warn(message))
          // Copying takes a while, and the project may have been opened meanwhile, here by a switch under way before it
          // was marked as moving, or by another kernel: then it stays where it is and the copy goes. Otherwise it is
          // locked until it is gone, so no kernel opens it while it is deleted.
          const unlock = this.isOpen(from) ? null : await claim(from)
          if (!unlock) {
            await rm(to, { recursive: true, force: true })
            continue
          }
          try {
            // Once the copy is whole the project is where it went, though deleting the one it came from then fails.
            moved.push({ from, to })
            await this.#o.moved(from, to)
            await rm(from, { recursive: true, force: true })
          } finally {
            await unlock()
          }
        } finally {
          this.#moving.delete(from)
          if (to !== undefined) this.#moving.delete(to)
        }
      }
    } finally {
      // What did move is found where it went, though a later one failed.
      if (moved.length > 0) {
        const to = new Map(moved.map((m) => [m.from, m.to]))
        const { lastProject } = this.#o.persons.get(account)
        const last = lastProject === undefined ? undefined : to.get(lastProject)
        await this.#o.persons.patch(account, {
          recentProjects: this.#recent(account).map((d) => to.get(d) ?? d),
          ...(last ? { lastProject: last } : {}),
        })
      }
    }
    return moved
  }

  /** The project folders in the projects folder. */
  async #inFolder(): Promise<string[]> {
    const entries = await readdir(this.#projects, { withFileTypes: true }).catch((error: unknown) => {
      if (!gone(error)) this.#o.warn(`could not read the projects folder: ${messageOf(error)}`)
      return []
    })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(this.#projects, e.name))
  }

  /**
   * What a project's files say. One whose project.json this app cannot use, such as one of a newer format, is still
   * listed, with why, so a project never quietly drops out of the library. A failure to read the files is thrown
   * instead: it may pass, so it must not be kept as what the file says.
   */
  async #contents(dir: string): Promise<Contents> {
    const text = await readProjectFile(dir)
    let file: RawProject | undefined
    let pictures: Pick<Contents, 'pictures' | 'videos' | 'bounds' | 'layout'>
    try {
      file = JSON.parse(text) as RawProject
      pictures = miniature(migrate(file))
    } catch (error) {
      return { ...this.#about(dir, file), pictures: 0, videos: 0, bytes: 0, bounds: NOWHERE, layout: [], problem: messageOf(error) }
    }
    return { ...this.#about(dir, file), ...pictures, bytes: await assetBytes(dir) }
  }

  #about(dir: string, file: RawProject | undefined): Pick<Contents, 'name' | 'format' | 'app'> {
    return {
      name: typeof file?.['name'] === 'string' ? file['name'] : basename(dir),
      format: typeof file?.version === 'number' ? file.version : 0,
      ...(typeof file?.app === 'string' ? { app: file.app } : {}),
    }
  }

  /**
   * Takes every project of the library above format `to` down to it, for an older app to open them, and says what each
   * drops. While any would drop something, none is touched unless `force`: the caller shows the list and asks, and a no
   * leaves every project as it was. A project this app cannot read is left as it is. The open project is closed first
   * when it is taken down: its next save, an edit or a run that finishes, would write the newer format again.
   */
  async downgrade(to: number, force: boolean): Promise<{ dir: string; name: string; lost: string[] }[]> {
    const above = (await this.list(OWNER)).filter((s) => !s.missing && s.problem === undefined && s.format > to)
    const plan = await Promise.all(above.map(async ({ dir, name }) => ({ dir, name, lost: await Project.downgradeLoss(dir, to) })))
    if (!force && plan.some((p) => p.lost.length > 0)) return plan
    const open = this.#open()
    if (plan.some((p) => resolve(p.dir) === open)) await this.#o.close()
    for (const { dir } of plan) await Project.downgrade(dir, to)
    return plan
  }

  isOpen(dir: string): boolean {
    return this.#open() === resolve(dir)
  }

  /**
   * Refuses to open the project in `dir` while `relocate` moves it: the folder it was in is deleted once its copy is
   * whole, and the one it goes to is not yet where it stays.
   */
  refuseMoving(dir: string): void {
    if (this.#moving.has(resolve(dir))) throw new KernelError('refused', MOVING_NOW)
  }

  /**
   * The project in `dir`, not the open one, opened on its own to rename or export it: only the open project's session
   * writes that one's file. An older file is brought up to date, as opening it in the app would.
   */
  async other(dir: string, app: string): Promise<Project> {
    const at = resolve(dir)
    if (this.isOpen(at)) throw new KernelError('refused', '这是当前打开的项目')
    this.refuseMoving(at)
    await holdsProject(at)
    await refuseInUse(at)
    return Project.open(at, basename(at), app, (message) => this.#o.warn(message))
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
  async trash(dir: string, account: string): Promise<{ batch: string }> {
    const at = resolve(dir)
    if (this.isOpen(at)) throw new KernelError('refused', '先打开其他项目')
    if (this.#o.gateway) return this.#o.gateway.ask('trash', { account, dir: at })
    if (!this.#inProjectsFolder(at)) throw new KernelError('refused', ONLY_IN_FOLDER)
    await holdsProject(at)
    await refuseInUse(at)
    const trash = join(this.#projects, TRASH)
    const batch = await newBatch(trash, `${basename(at)}-`)
    await rename(at, join(trash, batch))
    const recent = this.#recent(account)
    if (recent.includes(at)) {
      this.#trashedAt.set(batch, recent.indexOf(at))
      await this.#saveRecent(
        account,
        recent.filter((d) => d !== at),
      )
    }
    return { batch }
  }

  /**
   * Deletes the project in `dir` outright while it holds nothing (`deleteEmpty`). The open project is kept, and so are
   * one outside the projects folder and one a server's gateway indexes, which the gateway deletes (`Lifecycle`).
   */
  async removeEmpty(dir: string, account: string): Promise<void> {
    const at = resolve(dir)
    if (this.isOpen(at) || this.#o.gateway || !this.#inProjectsFolder(at)) return
    if (!(await deleteEmpty(at))) return
    const recent = this.#recent(account)
    if (recent.includes(at))
      await this.#saveRecent(
        account,
        recent.filter((d) => d !== at),
      )
  }

  /** Moves a trashed project back into the projects folder, under a free name when its own was taken since. */
  async restore(batch: string, account: string): Promise<void> {
    if (this.#o.gateway) {
      await this.#o.gateway.ask('restore', { account, batch })
      return
    }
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
      const recent = this.#recent(account)
      await this.#saveRecent(account, [...recent.slice(0, at), dir, ...recent.slice(at)])
    }
  }
}
