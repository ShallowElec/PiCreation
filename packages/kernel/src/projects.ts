/**
 * The project library: every project in the projects folder and every one opened from elsewhere, each summed up for
 * its card, and the trash a project in the projects folder goes to before it is gone for good.
 */
import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ProjectDocument } from '@picreation/core'
import { ACTIVITY } from './activity'
import { OWNER } from './auth'
import { refsOf } from './bundle'
import { FORMAT, mayBeExperimental, newerStudio, type RawProject } from './formats'
import { LOCK, lockedProject, lockProject, refuseInUse, sameDirectory, type ProjectFolder } from './lock'
import type { GatewayLink } from './gatewayLink'
import type { PersonStore } from './person'
import {
  ASSETS,
  EMPTY_FOLDERS,
  parseProjectFile,
  Project,
  readProjectFile,
  refuseFolderGone,
  refuseMissing,
  unusable,
  writeAtomic,
} from './project'
import { SETTLED, type MovedProject, type ProjectModels, type ProjectSummary } from './shared/api'
import type { Result } from './shared/image'
import type { ChoiceKind, CurrentIds } from './shared/models'
import { EXPORTING_NOW } from './shared/calls/bundle'
import { NEW_PROJECT, TRASH_BATCH } from './shared/calls/project'
import { ASSET_ID, isPictureAsset } from './shared/mediaId'
import { filmSummary, picturesIn } from './shared/miniature'
import { inWords, messageOf, UNKNOWN } from './shared/reason'
import { KernelError } from './shared/rpc'
import { emptyTrash, newBatch } from './trash'
import type { Workspace } from './workspace'
import type { Job } from './backend'
import { KeptRuns, lacks, type PaidRequest } from './keptRuns'

const FILE = 'project.json'
/** In the projects folder; the dot keeps it out of the listing. */
export const TRASH = '.trash'
/**
 * Starts the name of the folder a project going to another disk is copied into, and of the one the folder it came from
 * is set aside as before it is deleted; the dot keeps both out of the listing.
 */
const MOVING = '.picreation-moving-'
const MOVING_MARKER = '.picreation-moving'
const MOVING_MARKER_CONTENT = 'PiCreation project move\n'
const MOVING_MARKER_BYTES = Buffer.byteLength(MOVING_MARKER_CONTENT)
const MOVING_NAME = /^\.picreation-moving-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/**
 * How long such a folder is left unchanged before `Projects.sweep` counts it as left by a move that stopped. A copy
 * changes the folder it goes into only as it starts, making its own folder there, so this has to outlast any copy,
 * another computer's into a folder it shares too: a week is 6 TB at 10 MB/s, a slow network share's speed.
 */
const LEFT_MS = 7 * 24 * 60 * 60 * 1000
const RECENT_LIMIT = 50

/** What the project in the folder `dir` is known by where its path is nobody's business. Moved, it has another. */
export const projectKey = (dir: string): string => createHash('sha256').update(dir).digest('hex').slice(0, 16)

type FileIdentity = { dev: string; ino: string }
type MoveRecord = {
  id: string
  from: string
  to: string
  account: string
  directory: FileIdentity
  project: FileIdentity
  fingerprint: string
}

/** Why a project is not opened while it moves to another folder (`Projects.relocate`). */
export const MOVING_NOW = '项目正在移动，完成后再试'

/** Why a project outside the projects folder is not trashed, here and at a server's gateway. */
export const ONLY_IN_FOLDER = '只能删除项目文件夹里的项目；其他位置的项目可以从列表中移除'

/** The projects `recent` names, opened last first, after `dir` was opened. */
export const openedLast = (recent: string[], dir: string): string[] => [dir, ...recent.filter((d) => d !== dir)].slice(0, RECENT_LIMIT)

/** What a project's files say, kept until its project.json changes; its name only where that gives one. */
type Contents = { name?: string } & Pick<
  ProjectSummary,
  'format' | 'app' | 'problem' | 'pictures' | 'videos' | 'bytes' | 'cover' | 'words' | 'shots' | 'duration' | 'episodes'
>

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const sameIdentity = (one: FileIdentity, other: FileIdentity) => one.dev === other.dev && one.ino === other.ino

/** The directory and its project file, whose identities survive a rename on one volume. */
async function identityOf(dir: string): Promise<{ directory: FileIdentity; project: FileIdentity; fingerprint: string } | null> {
  try {
    const directory = await lstat(dir, { bigint: true })
    const project = await lstat(join(dir, FILE), { bigint: true })
    if (!directory.isDirectory() || !project.isFile() || directory.ino === 0n || project.ino === 0n) return null
    const fingerprint = createHash('sha256')
      .update(await readFile(join(dir, FILE)))
      .digest('hex')
    return {
      directory: { dev: directory.dev.toString(), ino: directory.ino.toString() },
      project: { dev: project.dev.toString(), ino: project.ino.toString() },
      fingerprint,
    }
  } catch (error) {
    if (gone(error)) return null
    throw error
  }
}

async function pathExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (gone(error)) return false
      throw error
    },
  )
}

const isMoveRecord = (value: unknown): value is MoveRecord => {
  if (
    !isObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.from !== 'string' ||
    typeof value.to !== 'string' ||
    typeof value.account !== 'string'
  )
    return false
  const identity = (part: unknown): part is FileIdentity =>
    isObject(part) && typeof part.dev === 'string' && /^\d+$/.test(part.dev) && typeof part.ino === 'string' && /^\d+$/.test(part.ino)
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.id) &&
    identity(value.directory) &&
    identity(value.project) &&
    typeof value.fingerprint === 'string' &&
    /^[0-9a-f]{64}$/.test(value.fingerprint)
  )
}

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

/** Whether the folder `dir` holds a project; opening one that does not makes one there. */
export const hasProject = (dir: string): Promise<boolean> =>
  stat(join(dir, FILE)).then(
    () => true,
    (error: unknown) => {
      if (gone(error)) return false
      throw error
    },
  )

/** Refuses a folder that is not there or holds no project, which opening one would make there. */
export async function holdsProject(dir: string): Promise<void> {
  await refuseMissing(dir)
  if (!(await hasProject(dir))) throw new KernelError('not-found', '这个文件夹里没有项目')
}

/** Whether `error` says a project stays where it is when projects move: it is no longer there, or a kernel has it open. */
const staying = (error: unknown) => error instanceof KernelError && (error.code === 'not-found' || error.code === 'refused')

/**
 * Takes the lock on the project at `dir` to move it, so no kernel opens it until it is gone from there; null when it
 * stays where it is: it is no longer there, or another kernel has it open.
 */
async function claim(dir: string): Promise<(() => Promise<void>) | null> {
  return holdsProject(dir)
    .then(() => lockProject(dir))
    .catch((error: unknown) => {
      if (staying(error)) return null
      throw error
    })
}

async function movingHolder(folder: string): Promise<string> {
  const holder = join(folder, `${MOVING}${randomUUID()}`)
  await mkdir(holder)
  try {
    await writeFile(join(holder, MOVING_MARKER), MOVING_MARKER_CONTENT, { flag: 'wx' })
  } catch (error) {
    await rm(holder, { recursive: true, force: true })
    throw error
  }
  return holder
}

/**
 * Copies the project in `from` to `to`, on another disk, its files' times kept, and its lock left out: that is its
 * mover's, and a copy would tell every kernel that one has the project at `to` open. The copy goes into a folder made
 * for it alone beside `to`, out of the listing while it is not whole, then takes `to`'s name in one step, which fails
 * rather than merge with a folder that took the name meanwhile. A copy that fails is taken away with that folder, and
 * nothing else is. Once the copy is at `to` the folder is empty and hidden, and the project whole where it went: on
 * Windows a program that looked into the folder, such as Explorer, an indexer or a virus scanner, may hold it a moment
 * longer, so removing it is tried again a few times and, failing still, left with a `warn`.
 */
async function copyAcross(from: string, to: string, warn: (message: string) => void): Promise<void> {
  const holder = await movingHolder(dirname(to))
  // The lock and the files taking it are named after it.
  const lock = join(from, LOCK)
  const unlocked = (path: string) => path !== lock && !path.startsWith(`${lock}.`)
  try {
    const copy = join(holder, basename(to))
    await cp(from, copy, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, filter: unlocked })
    await rename(copy, to)
  } catch (error) {
    await rm(holder, { recursive: true, force: true })
    throw error
  }
  await rm(holder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
    warn(`could not remove ${holder} after moving a project to ${to}: ${messageOf(error)}`),
  )
}

export interface ProjectsOptions {
  workspace: Workspace
  /** A private, local-only record of same-volume renames that stopped before their related state followed. */
  moveJournal?: string
  /** Whose recent and last projects are whose. */
  persons: PersonStore
  /**
   * A server's gateway, whose index lists each person's projects in place of the projects folder, and which trashes
   * them: another kernel may have the project open.
   */
  gateway?: GatewayLink
  /** The locked directory and the path the person chose, if a project is open. */
  open(): { dir: string; chosen: string } | null
  /** Closes the open project after its last save, so nothing saves it again; nothing is open afterwards. */
  close(): Promise<void>
  /**
   * Hears that the project in `from` is in `to` now: `relocate` moved it whole, and the one it came from is not deleted
   * yet, the person found it there (`locate`), or it went to the trash or comes back from there. With null for `to`, it
   * is gone for good. What is kept about a project by its folder outside it, such as its share links, goes with it.
   */
  moved(from: string, to: string | null): Promise<void>
  warn(message: string): void
}

/**
 * Deletes the project in `at` outright, not to the trash, while it holds nothing: no cards, and in its folder only its
 * project.json, empty `assets/` and `trash/` folders and what was done there; answers whether it did. A project in use by a kernel, and any
 * file nobody can say is worth nothing, are kept as they are. Only the entries just looked at are removed, one by one
 * and never recursively, so a file that turns up meanwhile, or a link to a folder elsewhere, stops it rather than going
 * too.
 */
export async function deleteEmpty(at: string, folder: ProjectFolder = 'shared'): Promise<boolean> {
  if (!(await lstat(at)).isDirectory()) return false
  await refuseInUse(at, folder)
  const entries = await readdir(at, { withFileTypes: true })
  const empty = async (name: string) => (await readdir(join(at, name))).length === 0
  // What was done in a project that holds nothing came to nothing.
  const [records, record] = [dirname(ACTIVITY), basename(ACTIVITY)]
  const recorded = async (name: string) => name === records && (await readdir(join(at, name))).every((file) => file === record)
  for (const e of entries) {
    const plain =
      e.name === FILE
        ? e.isFile()
        : e.isDirectory() && ((EMPTY_FOLDERS.includes(e.name) && (await empty(e.name))) || (await recorded(e.name)))
    if (!plain) return false
  }
  if (!entries.some((e) => e.name === FILE)) return false
  const { document } = parseProjectFile(JSON.parse(await readProjectFile(at)) as RawProject)
  if (Object.keys(document.nodes).length > 0) return false
  // project.json goes last and no delete is recursive: a file that lands in a folder meanwhile stops the delete with
  // the project still whole, rather than leaving a folder that has dropped out of the listing.
  await rm(join(at, ACTIVITY), { force: true })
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
  /** The folder of the project each export under way reads. */
  #exports: string[] = []
  #exportsHeard: (dirs: string[]) => void = () => undefined

  constructor(options: ProjectsOptions) {
    this.#o = options
  }

  async #journal(): Promise<{ file: string; record: MoveRecord }[]> {
    const folder = this.#o.moveJournal
    if (!folder) return []
    let names: string[]
    try {
      names = await readdir(folder)
    } catch (error) {
      if (gone(error)) return []
      this.#o.warn(`could not read local project move records in ${folder}: ${messageOf(error)}`)
      return []
    }
    const records: { file: string; record: MoveRecord }[] = []
    for (const name of names) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/.test(name)) continue
      const file = join(folder, name)
      try {
        const record: unknown = JSON.parse(await readFile(file, 'utf8'))
        if (!isMoveRecord(record) || `${record.id}.json` !== name) throw new Error('it has an invalid entry')
        records.push({ file, record })
      } catch (error) {
        this.#o.warn(`could not read the local project move record ${file}: ${messageOf(error)}`)
      }
    }
    return records
  }

  async #recordMove(from: string, to: string, account: string): Promise<{ file: string; record: MoveRecord } | null> {
    const folder = this.#o.moveJournal
    if (!folder) return null
    const identity = await identityOf(from)
    if (!identity) throw new KernelError('not-found', '这个文件夹里没有项目')
    const record: MoveRecord = { id: randomUUID(), from, to, account, ...identity }
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, `${record.id}.json`)
    await writeAtomic(file, JSON.stringify(record), 0o600)
    return { file, record }
  }

  async #forgetMove(file: string): Promise<void> {
    await rm(file, { force: true })
  }

  /**
   * Replays a same-volume rename that reached its destination before the state outside its project folder followed.
   * A record stays behind unless the source is absent and both identities prove the intended project is at the target.
   */
  async recoverRelocations(): Promise<void> {
    for (const { file, record } of await this.#journal()) {
      try {
        const [sourceExists, from, to] = await Promise.all([pathExists(record.from), identityOf(record.from), identityOf(record.to)])
        if (sourceExists) {
          if (
            !to &&
            from &&
            sameIdentity(record.directory, from.directory) &&
            sameIdentity(record.project, from.project) &&
            record.fingerprint === from.fingerprint
          ) {
            await this.#forgetMove(file)
            continue
          }
          this.#o.warn(`did not recover a local project move from ${record.from} to ${record.to}: its source still exists`)
          continue
        }
        if (!to) {
          this.#o.warn(`did not recover a local project move from ${record.from} to ${record.to}: neither verified project is present`)
          continue
        }
        if (
          !sameIdentity(record.directory, to.directory) ||
          !sameIdentity(record.project, to.project) ||
          record.fingerprint !== to.fingerprint
        ) {
          this.#o.warn(`did not recover a local project move from ${record.from} to ${record.to}: the target is not the moved project`)
          continue
        }
        const unlock = await claim(record.to)
        if (!unlock) {
          this.#o.warn(`did not recover a local project move from ${record.from} to ${record.to}: the target is in use`)
          continue
        }
        try {
          const verified = await identityOf(record.to)
          if (
            !verified ||
            !sameIdentity(record.directory, verified.directory) ||
            !sameIdentity(record.project, verified.project) ||
            record.fingerprint !== verified.fingerprint
          ) {
            this.#o.warn(
              `did not recover a local project move from ${record.from} to ${record.to}: the target changed while it was checked`,
            )
            continue
          }
          await this.#follow(record.account, record.from, record.to)
          await this.#forgetMove(file)
        } finally {
          await unlock()
        }
      } catch (error) {
        this.#o.warn(`could not recover a local project move from ${record.from} to ${record.to}: ${messageOf(error)}`)
      }
    }
  }

  get #projects(): string {
    return resolve(this.#o.workspace.projects)
  }

  /** Whether `at`, resolved, is a project's folder in the projects folder, which alone the library may trash. */
  #inProjectsFolder(at: string): boolean {
    return dirname(at) === this.#projects && !basename(at).startsWith('.')
  }

  /** Show the chosen path only while it still leads to this project. */
  async shownDir(dir: string): Promise<string> {
    const chosen = this.#o.open()?.chosen
    return chosen && (await sameDirectory(dir, chosen)) ? chosen : dir
  }

  async #open(): Promise<string | null> {
    const open = this.#o.open()
    return open && this.shownDir(open.dir)
  }

  /** The projects the person `account` opened last, most recent first. */
  #recent(account: string): string[] {
    return this.#o.persons.get(account).recentProjects ?? []
  }

  #saveRecent(account: string, recent: string[]): Promise<void> {
    return this.#o.persons.patch(account, { recentProjects: recent.slice(0, RECENT_LIMIT) })
  }

  /**
   * Remembers `dir` as the project the person `account` opened last; answers what takes that back, and its name with it,
   * but nothing else that changed on the list meanwhile.
   */
  async opened(dir: string, account: string): Promise<() => Promise<void>> {
    const at = resolve(dir)
    const { lastProject, recentProjects = [], projectNames: { [at]: name } = {} } = this.#o.persons.get(account)
    await this.#o.persons.patch(account, { lastProject: at, recentProjects: openedLast(recentProjects, at) })
    return () => {
      const now = this.#o.persons.get(account)
      const { [at]: _, ...names } = now.projectNames ?? {}
      const listed = this.#recent(account).filter((d) => d !== at)
      const place = recentProjects.indexOf(at)
      // One it pushed off the end as a new one is back too.
      const others = [...listed, ...(place < 0 ? recentProjects.slice(RECENT_LIMIT - 1).filter((d) => !listed.includes(d)) : [])]
      // Where it was: before the first of those it stood before that is still there.
      const after = place < 0 ? [] : recentProjects.slice(place + 1)
      const index = others.findIndex((d) => after.includes(d))
      const back = place < 0 || !now.recentProjects?.includes(at) ? [] : [at]
      return this.#o.persons.patch(account, {
        ...(now.lastProject === at ? { lastProject } : {}),
        recentProjects: others.toSpliced(index < 0 ? others.length : index, 0, ...back),
        projectNames: name === undefined ? names : { ...names, [at]: name },
      })
    }
  }

  /** Keeps what the person's recent projects are called, by folder: as `read` now, else as they were before. */
  async named(read: Record<string, string | undefined>, account: string): Promise<void> {
    const { projectNames = {} } = this.#o.persons.get(account)
    const names: Record<string, string> = {}
    for (const dir of this.#recent(account)) {
      const name = read[dir] ?? projectNames[dir]
      if (name !== undefined) names[dir] = name
    }
    if (!isDeepStrictEqual(names, projectNames)) await this.#o.persons.patch(account, { projectNames: names })
  }

  /**
   * A name for a project of the person's in `folder` that nothing there uses yet: `base`, `base 2`, … A name only a
   * letter's case apart from one in use counts as used: the file systems macOS and Windows use by default, and exFAT
   * drives, take the two for one name. So does that of a listed project whose folder is gone from there, or the new one
   * would stand in its place on the list.
   */
  async freeName(base: string, folder: string, account: string): Promise<string> {
    const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const listed = (await this.folders(account)).filter((dir) => dirname(dir) === resolve(folder)).map((dir) => basename(dir))
    const taken = new Set([...names, ...listed].map((name) => name.toLowerCase()))
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} ${n}`
      if (!taken.has(name.toLowerCase())) return name
    }
  }

  /**
   * Has the new project in `dir`, or about to be, start with nothing of one that was in that folder before, such as one
   * deleted by hand: what that one cost would count for it, and that one's requests and share links would be its own.
   */
  newIn(dir: string): Promise<void> {
    return this.#o.moved(resolve(dir), null)
  }

  /** Makes a new project of the person's in the projects folder, saved by app `version`, and answers its folder. */
  async make(account: string, version: string): Promise<string> {
    await refuseFolderGone(this.#projects, this.#o.workspace.own)
    const name = await this.freeName(NEW_PROJECT, this.#projects, account)
    const dir = join(this.#projects, name)
    await this.newIn(dir)
    try {
      await Project.open(dir, name, version, (message) => this.#o.warn(message))
    } catch (error) {
      // As on a full disk, which still takes folders: without its file they are no project, and keep the name taken.
      for (const at of [join(dir, ASSETS), dir])
        await rmdir(at).catch((left: unknown) => this.#o.warn(`could not remove ${at}: ${String(left)}`))
      throw error
    }
    return dir
  }

  /** Whether the person's list has the project at `at`, resolved: one of those opened last, or one it last showed. */
  isListed(at: string, account: string): boolean {
    return this.#recent(account).includes(at) || [...this.#listed.values()].includes(at)
  }

  /** Takes a project off the person's list, its folder left as it is: off their recent ones, or on a server off the gateway's index. */
  async forget(dir: string, account: string): Promise<void> {
    const at = resolve(dir)
    const { gateway } = this.#o
    if (gateway) {
      // Its own kernel, which would be stopped, is this one, still to answer the page.
      if (await this.isOpen(at)) throw new KernelError('refused', '先打开其他项目')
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
    const trash = join(this.#projects, TRASH)
    const warn = (message: string) => this.#o.warn(message)
    for (const batch of await emptyTrash(trash, (name) => TRASH_BATCH.exec(name)?.[2], warn))
      await this.#o
        .moved(join(trash, batch), null)
        .catch((error: unknown) => warn(`could not delete what was kept of ${batch}, emptied from the trash: ${messageOf(error)}`))
    const recent = this.#recent(account)
    const open = await this.#open()
    const { gateway } = this.#o
    // On a server the gateway judges which are elsewhere, against the person's projects folder rather than this kernel's.
    const indexed = gateway ? await gateway.ask('list', { account }) : null
    const away = new Set(indexed?.filter((p) => p.elsewhere).map((p) => p.dir))
    const elsewhere = (dir: string) => (indexed ? away.has(dir) : !this.#inProjectsFolder(dir))
    const names = indexed ? Object.fromEntries(indexed.map((p) => [p.dir, p.name])) : (this.#o.persons.get(account).projectNames ?? {})
    const sharing = new Map(
      indexed?.map(
        ({ dir, owner, role, shared }) =>
          [dir, { ...(owner === undefined ? {} : { owner }), ...(role ? { role } : {}), ...(shared ? { shared } : {}) }] as const,
      ),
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
          key: projectKey(dir),
          dir,
          open: dir === open,
          ...(elsewhere(dir) ? { elsewhere: true as const } : {}),
          ...sharing.get(dir),
        }
        const blank = {
          ...about,
          // Its folder keeps the name the app gave it, whatever the person has called the project since.
          name: names[dir] ?? basename(dir),
          modified: 0,
          format: 0,
          pictures: 0,
          videos: 0,
          bytes: 0,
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
          // The folder's, as saving writes project.json anew each time.
          const { birthtimeMs: created } = await stat(dir)
          const name = contents.name ?? blank.name
          return { ...about, ...contents, name, modified: mtime, created, ...(opened >= 0 ? { opened } : {}) }
        } catch (error) {
          // Not kept, so the next listing tries again. A folder in the projects folder that cannot be looked into may
          // be no project at all, and could not be trashed either, so only one opened before is shown.
          this.#o.warn(`could not read ${dir} for the project library: ${messageOf(error)}`)
          if (opened < 0 && !about.open) return null
          return { ...blank, ...(opened >= 0 ? { opened } : {}), problem: inWords(error) ?? UNKNOWN }
        }
      }),
    )
    this.#read = read
    if (!indexed) await this.named(Object.fromEntries([...read].map(([dir, { contents }]) => [dir, contents.name])), account)
    const listed = summaries.filter((s) => s !== null)
    this.#listed = new Map(listed.map((s) => [s.key, s.dir]))
    return listed.sort((a, b) => (a.opened ?? Infinity) - (b.opened ?? Infinity) || b.modified - a.modified)
  }

  /**
   * The folders of the person's projects, the open one first, then those they opened last, then the rest of the
   * projects folder; on a server, the gateway's index of theirs.
   */
  async folders(account: string): Promise<string[]> {
    const open = await this.#open()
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
   * open, one an export reads, one already there, one already moving and one no longer where it was are left out of the
   * answer. Each is locked from before it moves until it is gone from where it was, so no kernel opens it meanwhile:
   * across disks a folder is copied and then deleted, which takes a while, and this kernel says why it does not open it
   * (`refuseMoving`). Not on a server, whose gateway knows each person's projects by their folders.
   */
  async relocate(dirs: readonly string[], into: string, account: string): Promise<MovedProject[]> {
    if (this.#o.gateway) throw new KernelError('unavailable', '服务器上的项目不能一起移动')
    const folder = resolve(into)
    const moved: MovedProject[] = []
    for (const dir of dirs) {
      const from = resolve(dir)
      if ((await this.isOpen(from)) || dirname(from) === folder || this.#moving.has(from) || this.#exports.includes(from)) continue
      this.#moving.add(from)
      let to: string | undefined
      try {
        const unlock = await claim(from)
        if (!unlock) continue
        try {
          await refuseFolderGone(folder, this.#o.workspace.own)
          await mkdir(folder, { recursive: true })
          to = join(folder, await this.freeName(basename(from), folder, account))
          this.#moving.add(to)
          const sameVolume = (await stat(from)).dev === (await stat(folder)).dev
          const record = sameVolume ? await this.#recordMove(from, to, account) : null
          // Another disk: rename cannot move across one, so the folder is copied there, then the one it came from deleted.
          const across = await rename(from, to).then(
            () => false,
            (error: unknown) => {
              if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
              return true
            },
          )
          if (!across) {
            // The lock went along with the folder, where nothing holds it.
            await rm(join(to, LOCK), { force: true })
            moved.push({ from, to })
            await this.#follow(account, from, to)
            if (record) await this.#forgetMove(record.file)
            continue
          }
          if (record) await this.#forgetMove(record.file)
          await copyAcross(from, to, (message) => this.#o.warn(message))
          // Once the copy is whole the project is where it went, and the person's recent projects lead there at once.
          // The folder it came from is then set aside under a hidden name in one step and only then deleted, file by
          // file: the app stopping meanwhile leaves no half project where it was, only a folder `sweep` takes away. One
          // that cannot be set aside stays whole, and the error says why.
          moved.push({ from, to })
          await this.#follow(account, from, to)
          const holder = await movingHolder(dirname(from))
          const aside = join(holder, basename(from))
          try {
            await rename(from, aside)
          } catch (error) {
            await rm(holder, { recursive: true, force: true })
            throw error
          }
          await rm(holder, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
            this.#o.warn(`could not remove ${holder}, set aside after moving a project to ${to}: ${messageOf(error)}`),
          )
        } finally {
          await unlock()
        }
      } finally {
        this.#moving.delete(from)
        if (to !== undefined) this.#moving.delete(to)
      }
    }
    return moved
  }

  /**
   * The folder to open when the person says that the listed project in `gone`, which is not there any more, is in `to`
   * now, both resolved: `to`, where all that is kept about the project follows it once the one there is seen to open.
   * It is `gone` again when the project is back in it, as with its disk in once more. Another project of the list,
   * picked by mistake, is opened as itself, and the gone one stays listed.
   */
  async locate(gone: string, to: string, account: string, app: string): Promise<string> {
    if (await hasProject(gone)) return gone
    if (this.#recent(account).includes(to)) return to
    const { name } = await this.other(to, app)
    const { projectNames = {} } = this.#o.persons.get(account)
    // The projects folder lists whatever is in it. One never opened there that goes by the gone one's name is the gone
    // one, its folder renamed by hand; any other is another project.
    const another = (await this.#inFolder()).includes(to) && name !== (projectNames[gone] ?? basename(gone))
    if (!another) await this.#follow(account, gone, to)
    return to
  }

  /**
   * Has all that is kept about the project in `from` go with it to `to`: what is kept by its folder (`moved`), its place
   * among the person's recent projects, and that it is the one they opened last.
   */
  async #follow(account: string, from: string, to: string): Promise<void> {
    await this.#o.moved(from, to)
    const { lastProject } = this.#o.persons.get(account)
    await this.#o.persons.patch(account, {
      recentProjects: this.#recent(account).map((d) => (d === from ? to : d)),
      ...(lastProject === from ? { lastProject: to } : {}),
    })
  }

  /**
   * Removes what moves left when the app stopped during them, in the projects folder and in the one before it, between
   * which projects move (`formerProjects`): a copy not yet whole, or a project set aside once copied whole, each in a
   * hidden folder unchanged for `LEFT_MS`. Run as the kernel starts. Not on a server, where projects do not move.
   */
  async sweep(): Promise<void> {
    if (this.#o.gateway) return
    const former = this.#o.persons.get(OWNER).preferences?.formerProjects
    for (const folder of new Set([this.#projects, ...(former ? [resolve(former)] : [])])) {
      const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
        if (gone(error)) return []
        throw error
      })
      for (const e of entries) {
        if (!e.isDirectory() || !MOVING_NAME.test(e.name)) continue
        const left = join(folder, e.name)
        try {
          const info = await lstat(left)
          if (!info.isDirectory() || Date.now() - info.mtimeMs < LEFT_MS) continue
          const marker = await lstat(join(left, MOVING_MARKER))
          if (!marker.isFile() || marker.size !== MOVING_MARKER_BYTES) continue
          if ((await readFile(join(left, MOVING_MARKER), 'utf8')) !== MOVING_MARKER_CONTENT) continue
        } catch (error) {
          if (gone(error)) continue
          throw error
        }
        await rm(left, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) =>
          this.#o.warn(`could not remove ${left}, left by a move: ${messageOf(error)}`),
        )
      }
    }
  }

  /** The project folders in `folder`, the projects folder unless given. */
  async #inFolder(folder = this.#projects): Promise<string[]> {
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
      if (!gone(error)) this.#o.warn(`could not read ${folder} for projects: ${messageOf(error)}`)
      return []
    })
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(folder, e.name))
  }

  /** The folders in `folder` that hold a project, as those of the projects folder are found; none when it is gone. */
  async projectsIn(folder: string): Promise<string[]> {
    const dirs = await this.#inFolder(resolve(folder))
    const held = await Promise.all(dirs.map(hasProject))
    return dirs.filter((_, i) => held[i])
  }

  /**
   * What a project's files say. One whose project.json this app cannot use, such as one of a newer format, is still
   * listed, with why, so a project never quietly drops out of the library. A failure to read the files is thrown
   * instead: it may pass, so it must not be kept as what the file says.
   */
  async #contents(dir: string): Promise<Contents> {
    const text = await readProjectFile(dir)
    let file: RawProject | undefined
    let shown: Omit<Contents, 'name' | 'format' | 'app' | 'problem' | 'bytes'>
    try {
      file = JSON.parse(text) as RawProject
      const doc = parseProjectFile(file).document
      shown = { ...picturesIn(Object.values(doc.nodes)), ...filmSummary(doc) }
    } catch (error) {
      return { ...this.#about(file), pictures: 0, videos: 0, bytes: 0, problem: unusable(error).message }
    }
    return { ...this.#about(file), ...shown, bytes: await assetBytes(dir) }
  }

  #about(file: RawProject | undefined): Pick<Contents, 'name' | 'format' | 'app'> {
    return {
      ...(typeof file?.['name'] === 'string' ? { name: file['name'] } : {}),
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
  async downgrade(to: number, force: boolean, dataDir: string): Promise<{ dir: string; name: string; lost: string[] }[]> {
    if (to >= FORMAT) return []
    // Only project.json goes down. An older app would omit a design or quarantine the entire run, partial results included.
    const incompatible = (job: Job | undefined, request?: PaidRequest['request']) =>
      (to < 12 && (job?.recipe.speech !== undefined || job?.bound !== undefined)) ||
      (to < 7 && (job?.recipe.creation !== undefined || job?.drawing !== undefined || request?.creation !== undefined)) ||
      newerStudio(to, job?.recipe.creation?.studio?.spec) ||
      newerStudio(to, request?.creation?.studio)
    const newerResult = (r: Result) =>
      (to < 12 && r.made?.recipe.speech !== undefined) ||
      (to < 7 && (r.drawing !== undefined || r.made?.recipe.creation !== undefined)) ||
      (to < 8 && (r.layers !== undefined || r.tracking !== undefined)) ||
      (to < 9 && r.extras !== undefined) ||
      (to < 11 && r.mesh !== undefined) ||
      newerStudio(to, r.made?.recipe.creation?.studio?.spec, r.studioData)
    const checkRuns = async ({ dir, name }: Pick<ProjectSummary, 'dir' | 'name'>) => {
      const kept = await KeptRuns.read(KeptRuns.fileOf(dataDir, dir), (cause) => {
        this.#o.warn('回退前发现无法读取的任务记录')
        const message = `「${name}」的任务记录无法读取：请先打开项目核对队列，恢复生成结果并完成或取消待处理的任务后再回退。`
        throw new KernelError('refused', message, { cause })
      })
      const finished = kept.finished()
      if (finished.length) {
        if (finished.some(({ results }) => results.some(newerResult)))
          throw new KernelError('refused', `「${name}」有旧版无法读取的结果：请先打开项目恢复生成结果并保存，再回退版本`)
        const { document } = parseProjectFile(JSON.parse(await readProjectFile(dir)) as RawProject)
        if (finished.some((made) => lacks(document, made)))
          throw new KernelError('refused', `「${name}」有生成结果还没有保存：请先打开项目恢复并保存结果，再回退版本`)
      }
      if (
        kept.list().some(({ job, results }) => incompatible(job) || results.some(newerResult)) ||
        kept.paid().some(({ status, of, request }) => {
          if (status !== 'sending' && status !== 'sent' && SETTLED.has(status)) return false
          return incompatible(of?.kind === 'generate' ? of.job : undefined, request)
        })
      )
        throw new KernelError(
          'refused',
          `「${name}」有旧版无法继续的生成任务：请先打开项目恢复生成结果，完成或取消待处理的任务并保存，再回退版本`,
        )
    }
    // Restoring an older project.json does not restore the independent journal in the data folder.
    const readable = (await this.list(OWNER)).filter((s) => !s.missing && s.problem === undefined)
    await Promise.all(readable.map(checkRuns))
    const candidates = readable.filter((s) => s.format > to || mayBeExperimental(s.format))
    const checked = await Promise.all(
      candidates.map(async ({ dir, name }) => {
        const lost = await Project.downgradeLoss(dir, to)
        return lost && { dir, name, lost }
      }),
    )
    const plan = checked.filter((entry) => entry !== undefined)
    if (!force && plan.some((p) => p.lost.length > 0)) return plan
    const open = await this.#open()
    const closing = plan.find((p) => resolve(p.dir) === open)
    if (closing) {
      await this.#o.close()
      // Closing flushes both files. A run queued or finished since the preview must not be lost without warning.
      await checkRuns(closing)
      if (!isDeepStrictEqual(closing.lost, await Project.downgradeLoss(closing.dir, to)))
        throw new KernelError('conflict', '项目内容已更改，请重新确认回退会丢失的内容')
    }
    for (const { dir } of plan) await Project.downgrade(dir, to)
    return plan
  }

  async isOpen(dir: string): Promise<boolean> {
    const open = this.#o.open()
    return open !== null && (await sameDirectory(open.dir, resolve(dir))) && open.dir === this.#o.open()?.dir
  }

  /**
   * Refuses to open the project in `dir` while `relocate` moves it: the folder it was in is deleted once its copy is
   * whole, and the one it goes to is not yet where it stays.
   */
  refuseMoving(dir: string): void {
    if (this.#moving.has(resolve(dir))) throw new KernelError('refused', MOVING_NOW)
  }

  /**
   * Has an export `read` the project in `dir`, open or not, which stays where it is until that ends: its pictures are
   * read one after the other, up to the last.
   */
  async exporting<T>(dir: string, read: () => Promise<T>): Promise<T> {
    const at = resolve(dir)
    const now = (exports: string[]) => {
      this.#exports = exports
      this.#exportsHeard(exports)
    }
    now([...this.#exports, at])
    try {
      return await read()
    } finally {
      const own = this.#exports.indexOf(at)
      now(this.#exports.filter((_, i) => i !== own))
    }
  }

  /** Has `heard` told the folder of the project each export under way reads, whenever one begins or ends. */
  onExports(heard: (dirs: string[]) => void): void {
    this.#exportsHeard = heard
  }

  /**
   * Opens a project outside the session for export, lookup or rename. A rename writes back the whole document,
   * so it must hold the project's lock from before the read until the write finishes.
   */
  async other(dir: string, app: string, change?: { rename: string }): Promise<Project> {
    const at = resolve(dir)
    if (await this.isOpen(at)) throw new KernelError('refused', '这是当前打开的项目')
    this.refuseMoving(at)
    await holdsProject(at)
    const folder = this.#o.gateway ? 'home' : 'shared'
    const open = (path: string) => Project.open(path, basename(at), app, (message) => this.#o.warn(message))
    if (!change) {
      await refuseInUse(at, folder)
      return open(at)
    }
    const locked = await lockedProject(at, folder)
    try {
      const project = await open(locked.dir)
      project.name = change.rename
      await project.save(project.document)
      return project
    } finally {
      await locked.unlock()
    }
  }

  /** The file of an asset of a project the last listing had, when it is a picture; null otherwise. */
  pictureOf(key: string, asset: string): string | null {
    const dir = this.#listed.get(key)
    return dir && ASSET_ID.test(asset) && isPictureAsset(asset) ? join(dir, ASSETS, asset) : null
  }

  /**
   * Moves a project in the projects folder to its trash. The open project stays, and so do one `relocate` is moving, one
   * an export reads and a project elsewhere: that folder is the user's own, so it is only ever forgotten.
   */
  async trash(dir: string, account: string): Promise<{ batch: string }> {
    const at = resolve(dir)
    if (await this.isOpen(at)) throw new KernelError('refused', '先打开其他项目')
    this.refuseMoving(at)
    if (this.#exports.includes(at)) throw new KernelError('refused', EXPORTING_NOW)
    if (this.#o.gateway) return this.#o.gateway.ask('trash', { account, dir: at })
    if (!this.#inProjectsFolder(at)) throw new KernelError('refused', ONLY_IN_FOLDER)
    await holdsProject(at)
    await refuseInUse(at)
    const trash = join(this.#projects, TRASH)
    const batch = await newBatch(trash, `${basename(at)}-`)
    await rename(at, join(trash, batch))
    // Where it was, a new project may be next. One in the trash without it, as on a full disk, is deleted all the same.
    await this.#o
      .moved(at, join(trash, batch))
      .catch((error: unknown) => this.#o.warn(`what is kept of ${at} did not follow it to the trash: ${messageOf(error)}`))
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
    if (this.#o.gateway || !this.#inProjectsFolder(at) || (await this.isOpen(at))) return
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
    await refuseFolderGone(this.#projects, this.#o.workspace.own)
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
    const dir = join(this.#projects, await this.freeName(name, this.#projects, account))
    // First, so that one it cannot follow stays in the trash, to be asked for again.
    await this.#o.moved(from, dir)
    await rename(from, dir)
    const at = this.#trashedAt.get(batch)
    this.#trashedAt.delete(batch)
    if (at !== undefined) {
      const recent = this.#recent(account)
      await this.#saveRecent(account, [...recent.slice(0, at), dir, ...recent.slice(at)])
    }
  }
}
