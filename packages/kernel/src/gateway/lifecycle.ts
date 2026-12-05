/**
 * What a server's project kernels ask the gateway (`GatewayLink`): a person's own state, which several kernels share,
 * and the projects other than their own. Opening or making a project is going to its page, so a kernel only has the
 * project registered and answers the page its address. Another project's rename goes to its kernel when one runs, as
 * its next save would write the old name back, and is done here otherwise; trashing one stops its kernel first, whose
 * pages hear `closed` with who did it, and no kernel of it starts while its folder moves.
 *
 * A kernel acts only for the people who may open its project, and only on their own folder, `people/<account>/`.
 */
import { mkdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import type { GatewayAnswer, GatewayAsk } from '../gatewayLink'
import { jailedTo } from '../jail'
import { lockProject } from '../lock'
import { Project } from '../project'
import { openedLast } from '../projects'
import { TRASH_BATCH } from '../shared/calls/project'
import { KernelError } from '../shared/rpc'
import { newBatch } from '../trash'
import { NEW_PROJECT, type Person } from '../workspace'
import type { Accounts } from './accounts'
import type { Kernels } from './kernels'
import type { People } from './people'
import type { ProjectEntry, ProjectIndex } from './projects'

export interface LifecycleOptions {
  root: string
  /** The app's version, which a project the gateway renames is saved with. */
  version: string
  accounts: Accounts
  projects: ProjectIndex
  people: People
  kernels: Kernels
  log(line: string): void
}

const NO_PROJECT = '没有这个项目'
const TRASH = '.trash'

const gone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
const exists = (path: string) =>
  stat(path).then(
    () => true,
    (error: unknown) => {
      if (gone(error)) return false
      throw error
    },
  )

/** Whether `account` may open `project`: its owner, or someone it is shared with. */
const mayOpen = (project: ProjectEntry, account: string): boolean =>
  project.owner === account || project.members.some((member) => member.account === account)

export class Lifecycle {
  readonly #o: LifecycleOptions
  /** Folders being registered, by their path from the root, so two kernels opening one at once register it once. */
  readonly #adding = new Map<string, Promise<ProjectEntry>>()

  constructor(options: LifecycleOptions) {
    this.#o = options
  }

  /** Answers what `project`'s kernel asks. */
  async answer(project: ProjectEntry, ask: GatewayAsk): Promise<GatewayAnswer> {
    if (ask.op === 'renamed') {
      await this.#o.projects.rename(project, ask.name)
      return null
    }
    const { account } = ask
    if (!mayOpen(project, account)) throw new KernelError('forbidden', '这个项目的内核不能替别人办事')
    switch (ask.op) {
      case 'person':
        return this.#o.people.get(account)
      case 'patch':
        return this.#patch(account, ask.patch)
      case 'create':
        return this.#navigation(await this.#create(account))
      case 'open':
        return this.#navigation(await this.#open(account, ask.dir))
      case 'list':
        return this.#list(account)
      case 'rename':
        await this.#rename(await this.#owned(account, ask.dir), ask.name)
        return null
      case 'trash':
        return this.#trash(account, await this.#owned(account, ask.dir))
      case 'restore':
        await this.#restore(account, ask.batch)
        return null
    }
  }

  /** Remembers `project` as the one `account` opened last, as its page was opened. */
  async opened(account: string, project: ProjectEntry): Promise<void> {
    const at = join(this.#o.root, project.folder)
    const { lastProject, recentProjects = [] } = await this.#o.people.get(account)
    if (lastProject === at && recentProjects[0] === at) return
    await this.#patch(account, { lastProject: at, recentProjects: openedLast(recentProjects, at) })
  }

  /** The project `account` opened last, while it is still theirs to open. */
  async last(account: string): Promise<ProjectEntry | undefined> {
    const { lastProject } = await this.#o.people.get(account)
    if (lastProject === undefined) return undefined
    const project = this.#o.projects.at(relative(this.#o.root, lastProject))
    return project && project.trashed === undefined && mayOpen(project, account) ? project : undefined
  }

  /** Patches `account`'s state and tells every kernel, each of which may serve them. */
  async #patch(account: string, patch: Partial<Person>): Promise<Person> {
    const person = await this.#o.people.patch(account, patch)
    this.#o.kernels.tell({ type: 'person', account, person })
    return person
  }

  #navigation(project: ProjectEntry): { navigate: string } {
    return { navigate: `/p/${project.id}/` }
  }

  #home(account: string): string {
    return join(this.#o.root, 'people', account)
  }

  /** The path of `at`, resolved, from the root, as the index keeps folders. */
  async #folder(at: string): Promise<string> {
    return relative(await realpath(this.#o.root), at)
  }

  /** A new project in `account`'s projects folder, under a name no folder there has. */
  async #create(account: string): Promise<ProjectEntry> {
    const { projects = join(this.#home(account), 'projects') } = await this.#o.people.get(account)
    const folder = await jailedTo(this.#home(account), projects)
    await mkdir(folder, { recursive: true })
    for (let n = 1; ; n++) {
      const name = n === 1 ? NEW_PROJECT : `${NEW_PROJECT} ${n}`
      // Made without `recursive`, which fails on one there: two made at once never get one folder.
      const made = await mkdir(join(folder, name)).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw error
        },
      )
      if (!made) continue
      const project = await this.#o.projects.add(name, account, await this.#folder(join(folder, name)))
      this.#o.log(`made the project ${project.id} of ${account}`)
      return project
    }
  }

  /** The project in folder `dir` of `account`'s, registered if it is not yet. */
  async #open(account: string, dir: string): Promise<ProjectEntry> {
    const at = await jailedTo(this.#home(account), dir)
    const folder = await this.#folder(at)
    const known = this.#o.projects.at(folder)
    if (known?.trashed !== undefined) throw new KernelError('refused', '这个项目在回收站里，请先恢复')
    if (known) {
      if (!mayOpen(known, account)) throw new KernelError('not-found', NO_PROJECT)
      return known
    }
    const adding =
      this.#adding.get(folder) ??
      (async () => {
        await mkdir(at, { recursive: true })
        const project = await this.#o.projects.add(basename(at), account, folder)
        this.#o.log(`registered the project ${project.id} of ${account}`)
        return project
      })().finally(() => this.#adding.delete(folder))
    this.#adding.set(folder, adding)
    return adding
  }

  /** The folders of `account`'s projects; those trashed and gone from the trash since are forgotten. */
  async #list(account: string): Promise<string[]> {
    const { projects, root } = this.#o
    for (const project of projects.trashedOf(account)) if (!(await exists(join(root, project.folder)))) await projects.remove(project)
    return projects.ownedBy(account).map((project) => join(root, project.folder))
  }

  /** `account`'s own project in folder `dir`. */
  async #owned(account: string, dir: string): Promise<ProjectEntry> {
    const folder = await this.#folder(await jailedTo(this.#home(account), dir))
    const project = this.#o.projects.at(folder)
    if (!project || project.trashed !== undefined || project.owner !== account) throw new KernelError('not-found', NO_PROJECT)
    return project
  }

  async #rename(project: ProjectEntry, name: string): Promise<void> {
    const { kernels, projects, version, log } = this.#o
    if (!(await kernels.rename(project.id, name)))
      await kernels.alone(project.id, async () => {
        const at = join(this.#o.root, project.folder)
        const unlock = await lockProject(at)
        try {
          const opened = await Project.open(at, basename(at), version, log)
          opened.name = name
          await opened.save(opened.document)
        } finally {
          await unlock()
        }
      })
    await projects.rename(project, name)
  }

  /** Moves `project` into its projects folder's trash, as a kernel's library does (`Projects.trash`). */
  async #trash(account: string, project: ProjectEntry): Promise<{ batch: string }> {
    const { root, projects, kernels, accounts } = this.#o
    const from = project.folder
    const at = join(root, from)
    const trash = join(dirname(at), TRASH)
    const batch = await newBatch(trash, `${basename(at)}-`)
    // From now no page opens it, so no kernel of it starts in the folder about to move.
    await projects.trash(project, from, batch)
    try {
      await kernels.alone(project.id, () => rename(at, join(trash, batch)), `${accounts.get(account)?.name ?? account} 删除了这个项目`)
    } catch (error) {
      await projects.trash(project, from)
      throw error
    }
    await projects.trash(project, join(dirname(from), TRASH, batch), batch)
    this.#o.log(`trashed the project ${project.id} of ${account}`)
    const { recentProjects = [] } = await this.#o.people.get(account)
    if (recentProjects.includes(at)) await this.#patch(account, { recentProjects: recentProjects.filter((d) => d !== at) })
    return { batch }
  }

  /** Moves a project of `account`'s back from the trash, under another name when its own was taken since. */
  async #restore(account: string, batch: string): Promise<void> {
    const { root, projects, kernels } = this.#o
    const project = projects.trashedOf(account).find((p) => p.trashed === batch)
    const name = TRASH_BATCH.exec(batch)?.[1]
    if (!project || name === undefined || !(await exists(join(root, project.folder))))
      throw new KernelError('not-found', '回收站里没有这个项目')
    const into = dirname(dirname(project.folder))
    let free = name
    for (let n = 2; await exists(join(root, into, free)); n++) free = `${name} ${n}`
    await kernels.alone(project.id, () => rename(join(root, project.folder), join(root, into, free)))
    await projects.trash(project, join(into, free))
    this.#o.log(`restored the project ${project.id} of ${account}`)
  }
}
