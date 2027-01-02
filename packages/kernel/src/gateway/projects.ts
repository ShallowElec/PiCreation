/**
 * The projects a server holds, in `<root>/projects.json`: each with an id of its own, which its address `/p/<id>/`
 * and its kernel's folder `kernels/<id>/` are named by, so a project renamed or moved keeps both. A project's folder
 * is kept relative to the root, so a root mounted elsewhere, as a container's volume may be, still finds it.
 */
import { randomBytes } from 'node:crypto'
import { sep } from 'node:path'
import { ROLES, type Scope } from '../shared/auth'
import type { ProjectRole } from '../shared/gateway'
import type { Account } from './accounts'
import { listWriter, readList } from './store'

/** Whether folder `inner` lies in folder `outer`, both relative to the root as the index keeps them. */
export const holds = (outer: string, inner: string): boolean => inner.startsWith(`${outer}${sep}`)

/** What `account` is to `project`: its owner, someone it is shared with and how, or none, who may not open it. */
export function roleIn(project: ProjectEntry, account: string): 'owner' | ProjectRole | undefined {
  if (project.owner === account) return 'owner'
  return project.members.find((member) => member.account === account)?.role
}

/** What each way of sharing a project lets its person do in it; their own things and the machine's are not the project's. */
const PROJECT_SCOPES: Record<ProjectRole, readonly Scope[]> = { edit: ['view', 'edit', 'run'], view: ['view'] }

/**
 * What `account` may do in `project`: their role's scopes, those in the project as it is shared with them, and none
 * when it is neither theirs nor shared with them.
 */
export function scopesIn(project: ProjectEntry, account: Account): Scope[] {
  const role = roleIn(project, account.id)
  if (role === undefined) return []
  const all = ROLES[account.role]
  if (role === 'owner') return [...all]
  return all.filter((scope) => scope === 'own' || scope === 'admin' || PROJECT_SCOPES[role].includes(scope))
}

export interface ProjectEntry {
  /** 16 hex digits. */
  id: string
  name: string
  /** The account that owns it. */
  owner: string
  /** Its folder, relative to the root: `people/<owner>/projects/<name>`. */
  folder: string
  /** The other accounts it is shared with, and whether they may edit it or only look. */
  members: { account: string; role: ProjectRole }[]
  /** Its batch in the trash. During a move `folder` is the live path, otherwise it points to this batch. */
  trashed?: string
  /** The ids of its share links, as its kernel last reported them, so a link reaches it while no kernel of it runs. */
  shares?: string[]
  /** The id of its kernel's client of the server's worker, whose token is in `kernels/<id>/worker-token`. */
  workerClient?: string
}

export class ProjectIndex {
  readonly #file: string
  readonly #projects = new Map<string, ProjectEntry>()
  readonly #save: () => Promise<void>

  constructor(file: string) {
    this.#file = file
    this.#save = listWriter(file, 'projects', () => [...this.#projects.values()])
  }

  async load(): Promise<void> {
    for (const project of await readList<ProjectEntry>(this.#file, 'projects')) this.#projects.set(project.id, project)
  }

  /** Unlike `get`, includes projects in the trash and those being moved. */
  indexed(id: string): ProjectEntry | undefined {
    return this.#projects.get(id)
  }

  /** The project of `id`; none for one in the trash. */
  get(id: string): ProjectEntry | undefined {
    const project = this.#projects.get(id)
    return project?.trashed === undefined ? project : undefined
  }

  /** The project whose folder is `folder`, relative to the root, in the trash or not. */
  at(folder: string): ProjectEntry | undefined {
    return [...this.#projects.values()].find((project) => project.folder === folder)
  }

  /** A project whose folder holds `folder` or lies in it, in the trash or not. */
  nested(folder: string): ProjectEntry | undefined {
    return [...this.#projects.values()].find((project) => holds(project.folder, folder) || holds(folder, project.folder))
  }

  /** The project share link `id` is of; none for one in the trash. */
  withShare(id: string): ProjectEntry | undefined {
    return [...this.#projects.values()].find((project) => project.trashed === undefined && project.shares?.includes(id))
  }

  /** Keeps `ids` as the share links of `project`. */
  async share(project: ProjectEntry, ids: string[]): Promise<void> {
    project.shares = ids
    await this.#save()
  }

  /** The projects `account` owns, oldest first, but those in the trash. */
  ownedBy(account: string): ProjectEntry[] {
    return [...this.#projects.values()].filter((project) => project.owner === account && project.trashed === undefined)
  }

  /** The projects shared with `account`, oldest first, but those in the trash. */
  sharedWith(account: string): ProjectEntry[] {
    return [...this.#projects.values()].filter(
      (project) => project.trashed === undefined && project.members.some((member) => member.account === account),
    )
  }

  /** Shares `project` with `account` as `role`, or with null no longer. */
  async setMember(project: ProjectEntry, account: string, role: ProjectRole | null): Promise<void> {
    const others = project.members.filter((member) => member.account !== account)
    const known = others.length < project.members.length
    project.members =
      role === null
        ? others
        : known
          ? project.members.map((member) => (member.account === account ? { account, role } : member))
          : [...project.members, { account, role }]
    await this.#save()
  }

  /** Shares no project with `account`, in the trash or not; gives those that were. */
  async unshareAll(account: string): Promise<ProjectEntry[]> {
    const shared = [...this.#projects.values()].filter((project) => project.members.some((member) => member.account === account))
    for (const project of shared) project.members = project.members.filter((member) => member.account !== account)
    await this.#save()
    return shared
  }

  /** Projects in the trash or being moved, restricted to their owner when given. */
  trashedOf(account?: string): ProjectEntry[] {
    return [...this.#projects.values()].filter(
      (project) => project.trashed !== undefined && (account === undefined || project.owner === account),
    )
  }

  /** Keeps `id` as the worker client of `project`'s kernel. */
  async setWorkerClient(project: ProjectEntry, id: string): Promise<void> {
    project.workerClient = id
    await this.#save()
  }

  /** Entries are changed as they are, so the kernel of one, which holds it, follows. */
  async rename(project: ProjectEntry, name: string): Promise<void> {
    if (project.name === name) return
    project.name = name
    await this.#save()
  }

  /** Has `project` lead to `folder`, where its folder went. */
  async move(project: ProjectEntry, folder: string): Promise<void> {
    project.folder = folder
    await this.#save()
  }

  /** Moves `project` into the trash as `batch`, at `folder`; or back out to `folder` without `batch`. */
  async trash(project: ProjectEntry, folder: string, batch?: string): Promise<void> {
    project.folder = folder
    if (batch === undefined) delete project.trashed
    else project.trashed = batch
    await this.#save()
  }

  /** Lists `entries` again as they were kept, as for a person brought back from the archive; one whose id is taken meanwhile is not. */
  async put(entries: ProjectEntry[]): Promise<void> {
    for (const entry of entries) if (!this.#projects.has(entry.id)) this.#projects.set(entry.id, entry)
    await this.#save()
  }

  async remove(project: ProjectEntry): Promise<void> {
    if (this.#projects.get(project.id) !== project) return
    this.#projects.delete(project.id)
    await this.#save()
  }

  async add(name: string, owner: string, folder: string): Promise<ProjectEntry> {
    const project: ProjectEntry = { id: randomBytes(8).toString('hex'), name, owner, folder, members: [] }
    this.#projects.set(project.id, project)
    await this.#save()
    return project
  }
}
