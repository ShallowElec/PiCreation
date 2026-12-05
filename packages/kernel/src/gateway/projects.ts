/**
 * The projects a server holds, in `<root>/projects.json`: each with an id of its own, which its address `/p/<id>/`
 * and its kernel's folder `kernels/<id>/` are named by, so a project renamed or moved keeps both. A project's folder
 * is kept relative to the root, so a root mounted elsewhere, as a container's volume may be, still finds it.
 */
import { randomBytes } from 'node:crypto'
import { sep } from 'node:path'
import { listWriter, readList } from './store'

/** Whether folder `inner` lies in folder `outer`, both relative to the root as the index keeps them. */
export const holds = (outer: string, inner: string): boolean => inner.startsWith(`${outer}${sep}`)

export interface ProjectEntry {
  /** 16 hex digits. */
  id: string
  name: string
  /** The account that owns it. */
  owner: string
  /** Its folder, relative to the root: `people/<owner>/projects/<name>`. */
  folder: string
  /** The other accounts it is shared with, and whether they may edit it or only look. */
  members: { account: string; role: 'edit' | 'view' }[]
  /** Its batch in the trash of its projects folder, while it is there; `folder` is then the batch's. */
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

  /** The projects `account` owns in the trash. */
  trashedOf(account: string): ProjectEntry[] {
    return [...this.#projects.values()].filter((project) => project.owner === account && project.trashed !== undefined)
  }

  /** Keeps `id` as the worker client of `project`'s kernel. */
  async setWorkerClient(project: ProjectEntry, id: string): Promise<void> {
    project.workerClient = id
    await this.#save()
  }

  /** Entries are changed as they are, so the kernel of one, which holds it, follows. */
  async rename(project: ProjectEntry, name: string): Promise<void> {
    project.name = name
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
