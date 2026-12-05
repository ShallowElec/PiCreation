/**
 * The projects a server holds, in `<root>/projects.json`: each with an id of its own, which its address `/p/<id>/`
 * and its kernel's folder `kernels/<id>/` are named by, so a project renamed or moved keeps both. A project's folder
 * is kept relative to the root, so a root mounted elsewhere, as a container's volume may be, still finds it.
 */
import { randomBytes } from 'node:crypto'
import { listWriter, readList } from './store'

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

  get(id: string): ProjectEntry | undefined {
    return this.#projects.get(id)
  }

  /** The projects `account` owns, oldest first. */
  ownedBy(account: string): ProjectEntry[] {
    return [...this.#projects.values()].filter((project) => project.owner === account)
  }

  async add(name: string, owner: string, folder: string): Promise<ProjectEntry> {
    const project: ProjectEntry = { id: randomBytes(8).toString('hex'), name, owner, folder, members: [] }
    this.#projects.set(project.id, project)
    await this.#save()
    return project
  }
}
