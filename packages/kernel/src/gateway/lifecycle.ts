/**
 * What a server's project kernels ask the gateway (`GatewayLink`): a person's own state, which several kernels share,
 * and the projects other than their own. Opening or making a project is going to its page, so a kernel only has the
 * project registered and answers the page its address. Another project's rename goes to its kernel when one runs, as
 * its next save would write the old name back, and is done here otherwise; trashing one stops its kernel first, whose
 * pages hear `closed` with who did it, and no kernel of it starts while its folder moves. As in a single-user library,
 * only a project in the person's projects folder is trashed; one elsewhere is only forgotten. Neither is done while it
 * would cut off an export.
 *
 * A kernel acts only for the people who may open its project, and only on their own folder, `people/<account>/`.
 */
import { mkdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import type { GatewayAnswer, GatewayAsk, GatewayAsks, TurnAsk, WorkerAsk } from '../gatewayLink'
import { jailedTo } from '../jail'
import type { AgentTokens } from './agentTokens'
import { KeptRuns } from '../keptRuns'
import { moveProjectFiles } from '../projectFiles'
import { lockProject } from '../lock'
import { folderThere, Project, refuseFolderGone, refuseMissing } from '../project'
import { Offers } from '../sites/registry'
import { deleteEmpty, hasProject, holdsProject, ONLY_IN_FOLDER, openedLast } from '../projects'
import { EXPORTING_NOW } from '../shared/calls/bundle'
import { NEW_PROJECT, TRASH_BATCH, UNTITLED } from '../shared/calls/project'
import type { ModeSet } from '../shared/agentMode'
import { KernelError } from '../shared/rpc'
import { Shares } from '../shares'
import { newBatch } from '../trash'
import type { Person, PersonPatch } from '../workspace'
import type { Accounts } from './accounts'
import { LAPSE_MS, type Devices } from './devices'
import type { Kernels } from './kernels'
import type { People } from './people'
import { holds, roleIn, type ProjectEntry, type ProjectIndex } from './projects'

export interface LifecycleOptions {
  root: string
  /** The app's version, which a project the gateway makes or renames is saved with. */
  version: string
  accounts: Accounts
  devices: Pick<Devices, 'get'>
  projects: ProjectIndex
  people: People
  kernels: Kernels
  agentTokens: Pick<AgentTokens, 'setMode' | 'setStopped'>
  /** Tells the devices of `account` other than `device` that their agent `name` was set to 全部放行 on it. */
  letLoose(account: string, device: { id: string; name: string }, name: string): void
  log(line: string): void
}

const NO_PROJECT = '没有这个项目'
const NOT_IN_TRASH = '回收站里没有这个项目'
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

/** Whether `folder` is a project's own in the projects folder `projects`, both from the root. */
const directlyIn = (projects: string, folder: string): boolean => dirname(folder) === projects && !basename(folder).startsWith('.')

/** Whether `account` may open `project`: its owner, or someone it is shared with. */
const mayOpen = (project: ProjectEntry, account: string): boolean =>
  project.owner === account || project.members.some((member) => member.account === account)

export class Lifecycle {
  readonly #o: LifecycleOptions
  /** Folders being registered, by their path from the root, so two kernels opening one at once register it once. */
  readonly #adding = new Map<string, Promise<ProjectEntry>>()
  /** Project moves and changes to a person's folder each wait for earlier work on the same key. */
  readonly #moving = new Map<string, Promise<void>>()
  /** The sites' offers kept for each person by account, which any of their kernels downloads from (`keepOffer`). */
  readonly #offers = new Map<string, Offers<string>>()
  readonly #learning = new Set<string>()

  constructor(options: LifecycleOptions) {
    this.#o = options
  }

  /** It may be at work in another project of theirs too, which then goes by the mode at once. */
  async #mode(account: string, { agent, mode, keep }: { agent: string; mode: ModeSet | null; keep: boolean }): Promise<GatewayAnswer> {
    const held = await this.#o.agentTokens.setMode(account, agent, mode, keep)
    if (keep && held.mode) this.#o.kernels.tell({ type: 'agentMode', agent, mode: held.mode })
    return held
  }

  /** Answers what `project`'s kernel asks. */
  async answer(
    project: ProjectEntry,
    ask: Exclude<GatewayAsk, WorkerAsk | TurnAsk | { op: 'agentAction' }>,
    connection: AbortSignal,
  ): Promise<GatewayAnswer> {
    if (ask.op === 'renamed') {
      await this.#o.projects.rename(project, ask.name)
      return null
    }
    if (ask.op === 'people') return { owner: project.owner, members: project.members.map(({ account }) => account) }
    const { account } = ask
    if (ask.op === 'endLearning') {
      this.#o.people.endLearning(connection, account, ask.device, ask.turn)
      return null
    }
    if (!mayOpen(project, account)) throw new KernelError('forbidden', '无权替其他成员操作这个项目')
    switch (ask.op) {
      case 'person':
        return this.#o.people.get(account)
      case 'patch':
        return this.#patch(account, ask.patch)
      case 'cancelLearning':
      case 'learning': {
        const key = JSON.stringify([project.id, account, ask.device, ask.operation])
        if (ask.op === 'cancelLearning') {
          this.#learning.delete(key)
          return null
        }
        const { accounts, devices, projects, people } = this.#o
        const person = accounts.get(account)
        const device = devices.get(ask.device)
        const denied = () => new KernelError('forbidden', '请从自己的可编辑项目页面管理记忆和技能')
        if (!person || !device || device.account !== account || device.kind === 'extension') throw denied()
        // Waiting for a different project's edit must not outlive a device, a grant or the project itself.
        const check = () => {
          if (!this.#learning.has(key) || (connection.aborted && ask.request.kind !== 'observe'))
            throw new KernelError('refused', '记忆和技能操作已取消')
          const role = roleIn(project, account)
          if (
            projects.get(project.id) !== project ||
            (role !== 'owner' && role !== 'edit') ||
            accounts.get(account) !== person ||
            person.disabled ||
            person.archived ||
            devices.get(device.id) !== device ||
            Date.now() - device.lastSeen >= LAPSE_MS
          )
            throw denied()
        }
        this.#learning.add(key)
        try {
          return await people.learning(project, person, device, ask.request, check, connection)
        } finally {
          this.#learning.delete(key)
        }
      }
      case 'agentMode':
        return this.#mode(account, ask)
      case 'agentStopped': {
        const { agent, at } = ask
        const name = await this.#o.agentTokens.setStopped(account, agent, at)
        // It may be at work in another project of theirs too.
        this.#o.kernels.tell({
          type: 'agentStopped',
          account,
          accountName: this.#o.accounts.get(account)?.name ?? account,
          agent,
          name,
          at,
        })
        return null
      }
      case 'agentLetLoose':
        this.#o.letLoose(account, ask.device, ask.name)
        return null
      case 'create':
        return this.#navigation(await this.create(account))
      case 'open':
        return this.#navigation(
          await (ask.missing === undefined ? this.#open(account, ask.dir) : this.#locate(account, ask.missing, ask.dir)),
        )
      case 'list':
        return this.#list(account)
      case 'rename':
        await this.#rename(await this.#owned(account, ask.dir), ask.name)
        return null
      case 'trash': {
        const project = await this.#owned(account, ask.dir)
        return this.#inTurn(project, () => this.#trash(account, project))
      }
      case 'restore':
        // Choose and claim a free name in the same turn as a new project would.
        await this.forAccount(account, () => this.#restore(account, ask.batch))
        return null
      case 'forget': {
        const project = await this.#owned(account, ask.dir)
        await this.#inTurn(project, () => this.#forget(account, project))
        return null
      }
      case 'removeEmpty': {
        const project = await this.#owned(account, ask.dir)
        await this.#inTurn(project, () => this.#removeEmpty(account, project))
        return null
      }
      case 'keepOffer': {
        const kept = this.#offers.get(account) ?? new Offers<string>()
        this.#offers.set(account, kept)
        kept.keep(ask.id, ask.offer)
        return null
      }
      case 'offer':
        return this.#offers.get(account)?.get(ask.id) ?? null
    }
  }

  /** Remembers `project` as the one `account` opened last, as its page was opened. */
  async opened(account: string, project: ProjectEntry): Promise<void> {
    const at = join(this.#o.root, project.folder)
    await this.#patch(account, ({ lastProject, recentProjects = [] }) => {
      if (lastProject === at && recentProjects[0] === at) return
      return { lastProject: at, recentProjects: openedLast(recentProjects, at) }
    })
  }

  /**
   * The project `account` goes on with: the one they opened last, while it is still theirs to open, else the newest they
   * own. One whose folder is gone or holds no project opens for no one, so it is passed over, as is one whose folder
   * does not answer, which would keep them from the others.
   */
  async last(account: string): Promise<ProjectEntry | undefined> {
    const { root, people, projects, log } = this.#o
    const { lastProject } = await people.get(account)
    const last = lastProject === undefined ? undefined : projects.at(relative(root, lastProject))
    const own = projects.ownedBy(account).reverse()
    const there = (project: ProjectEntry) =>
      hasProject(join(root, project.folder)).catch((error: unknown) => {
        log(`could not look into the folder of project ${project.id}: ${String(error)}`)
        return false
      })
    for (const project of last && last.trashed === undefined && mayOpen(last, account) ? [last, ...own] : own)
      if (await there(project)) return project
    return undefined
  }

  /** Patches `account`'s state and tells every kernel, each of which may serve them. */
  async #patch(account: string, patch: PersonPatch | ((person: Person) => PersonPatch | undefined)): Promise<Person> {
    let changed = false
    const person = await this.#o.people.patch(account, (current) => {
      const update = typeof patch === 'function' ? patch(current) : patch
      changed = update !== undefined
      return update
    })
    if (changed) this.#o.kernels.tell({ type: 'person', account, person })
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

  /** `account`'s projects folder, resolved: where their new projects go, and the only one theirs are trashed from. */
  async #projectsFolder(account: string): Promise<string> {
    const { projects } = await this.#o.people.get(account)
    return projects === undefined ? this.#ownFolder(account) : jailedTo(this.#home(account), projects)
  }

  /** The app's own projects folder for `account`, resolved: theirs until they choose another, and the only one made. */
  #ownFolder(account: string): Promise<string> {
    return jailedTo(this.#home(account), join(this.#home(account), 'projects'))
  }

  /** A person's folder must not move into the archive while their first project is being made, or back during purge. */
  forAccount<T>(account: string, work: () => Promise<T>): Promise<T> {
    return this.#inTurn(`account:${account}`, work)
  }

  #inTurn<T>(key: ProjectEntry | string, work: () => Promise<T>): Promise<T> {
    const id = typeof key === 'string' ? key : key.id
    const done = (this.#moving.get(id) ?? Promise.resolve()).then(work)
    const settled = done.then(
      () => undefined,
      () => undefined,
    )
    this.#moving.set(id, settled)
    void settled.then(() => {
      if (this.#moving.get(id) === settled) this.#moving.delete(id)
    })
    return done
  }

  /**
   * A new project in `account`'s projects folder, under a name no folder there has. While the one they chose is gone it
   * goes into the app's own for a person `entering` with no project to go to, as a kernel's start does: refused, they
   * would have no page to choose another on.
   */
  create(account: string, entering = false): Promise<ProjectEntry> {
    return this.forAccount(account, () => this.#create(account, entering))
  }

  async #create(account: string, entering: boolean): Promise<ProjectEntry> {
    const person = this.#o.accounts.get(account)
    if (!person || person.disabled || person.archived) throw new KernelError('forbidden', '请重新登录')
    const own = await this.#ownFolder(account)
    const chosen = await this.#projectsFolder(account)
    const folder = entering && !(await folderThere(chosen)) ? own : chosen
    await refuseFolderGone(folder, own)
    await mkdir(folder, { recursive: true })
    for (let n = 1; ; n++) {
      const name = n === 1 ? NEW_PROJECT : `${NEW_PROJECT} ${n}`
      // One of theirs whose folder is gone from there keeps its place.
      if (this.#o.projects.at(await this.#folder(join(folder, name)))) continue
      // Made without `recursive`, which fails on one there: two made at once never get one folder.
      const made = await mkdir(join(folder, name)).then(
        () => true,
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw error
        },
      )
      if (!made) continue
      // Whole at once, so `last` finds it before its kernel has started, and a project without its file is one that lost it.
      await Project.open(join(folder, name), name, this.#o.version, this.#o.log)
      const project = await this.#o.projects.add(name, account, await this.#folder(join(folder, name)))
      this.#o.log(`made the project ${project.id} of ${account}`)
      return project
    }
  }

  /** The project in folder `dir` of `account`'s, registered if it is not yet, or one shared with them. */
  async #open(account: string, dir: string): Promise<ProjectEntry> {
    // Theirs to open, though not in their folder: the kernel let only such a folder of another's through (`jailed`).
    const shared = this.#o.projects.at(await this.#folder(dir))
    if (shared?.trashed === undefined && shared?.members.some((member) => member.account === account)) {
      await holdsProject(join(this.#o.root, shared.folder))
      return shared
    }
    const home = await jailedTo(this.#home(account), this.#home(account))
    const at = await jailedTo(home, dir)
    const [folder, own, projects] = await Promise.all([
      this.#folder(at),
      this.#folder(home),
      this.#projectsFolder(account).then((p) => this.#folder(p)),
    ])
    // Nothing waits from here until the folder is marked as being registered, so no other opening slips in between.
    const known = this.#o.projects.at(folder)
    if (known?.trashed !== undefined) throw new KernelError('refused', '这个项目在回收站里：先恢复')
    if (known) {
      if (!mayOpen(known, account)) throw new KernelError('not-found', NO_PROJECT)
      await holdsProject(at)
      return known
    }
    const under = this.#adding.get(folder)
    if (under) return under
    this.#mayBeProject(folder, own, projects)
    const adding = (async () => {
      await refuseMissing(at)
      if (!(await hasProject(at))) await Project.open(at, basename(at), this.#o.version, this.#o.log)
      const project = await this.#o.projects.add(basename(at), account, folder)
      this.#o.log(`registered the project ${project.id} of ${account}`)
      return project
    })().finally(() => this.#adding.delete(folder))
    this.#adding.set(folder, adding)
    return adding
  }

  /**
   * The project to open when `account` says that theirs in folder `gone`, which is not there any more, is in `dir` now:
   * the same one, whose entry leads there from then on, so its address, the people it is shared with, its share links
   * and the runs kept for it stay. It is opened where it was when it is back there, and another project on the index,
   * picked by mistake, as itself.
   */
  async #locate(account: string, gone: string, dir: string): Promise<ProjectEntry> {
    const { root, projects, kernels, accounts, log } = this.#o
    const project = await this.#owned(account, gone)
    return this.#inTurn(project, async () => {
      if (projects.get(project.id) !== project) throw new KernelError('not-found', NO_PROJECT)
      const from = join(root, project.folder)
      if (await hasProject(from)) return project
      const home = await jailedTo(this.#home(account), this.#home(account))
      const at = await jailedTo(home, dir)
      const [folder, own, into] = await Promise.all([
        this.#folder(at),
        this.#folder(home),
        this.#projectsFolder(account).then((p) => this.#folder(p)),
      ])
      if (projects.at(folder) || this.#adding.has(folder)) return this.#open(account, dir)
      this.#mayBeProject(folder, own, into)
      const moving = (async () => {
        await holdsProject(at)
        const to = join(root, folder)
        await kernels.alone(
          project.id,
          async () => {
            await this.#keptFollows(project, from, to)
            await projects.move(project, folder)
          },
          `${accounts.get(account)?.name ?? account} 重新定位了这个项目`,
        )
        log(`project ${project.id} of ${account} is in another folder now`)
        for (const person of [account, ...project.members.map((member) => member.account)]) await this.#follow(person, from, to)
        return project
      })().finally(() => this.#adding.delete(folder))
      this.#adding.set(folder, moving)
      return moving
    })
  }

  /** Has the share links and runs of `project`, which its kernel keeps by its folder, follow it; that kernel is stopped. */
  async #keptFollows(project: ProjectEntry, from: string, to: string): Promise<void> {
    const data = join(this.#o.root, 'kernels', project.id)
    const shares = new Shares(join(data, 'shares'), () => undefined)
    await shares.load()
    await shares.move(from, to)
    await KeptRuns.move(data, from, to)
    await moveProjectFiles(data, from, to)
  }

  /** Has `account`'s recent projects, and the one they opened last, lead to `to`, where the project in `from` went. */
  async #follow(account: string, from: string, to: string): Promise<void> {
    await this.#patch(account, ({ lastProject, recentProjects = [] }) => {
      if (!recentProjects.includes(from) && lastProject !== from) return
      return {
        recentProjects: [...new Set(recentProjects.map((dir) => (dir === from ? to : dir)))],
        ...(lastProject === from ? { lastProject: to } : {}),
      }
    })
  }

  /**
   * Refuses to register `folder` when it is no folder a project may have: the person's own folder `own` or their
   * projects folder `projects`, which hold their state and other projects; a hidden one, such as the trash; or one that
   * holds a project or lies in one, registered or being registered. Trashing any of those would take other projects
   * with it. All are from the root.
   */
  #mayBeProject(folder: string, own: string, projects: string): void {
    const hidden = relative(own, folder)
      .split(sep)
      .some((part) => part.startsWith('.'))
    if (folder === own || folder === projects || hidden) throw new KernelError('refused', '这个文件夹不能作为项目打开')
    const adding = [...this.#adding.keys()]
    if (this.#o.projects.nested(folder) || adding.some((f) => holds(f, folder) || holds(folder, f)))
      throw new KernelError('refused', '这个文件夹里有别的项目，或者在别的项目里')
  }

  /**
   * The folders and names of `account`'s projects, those outside their projects folder and those they shared marked,
   * then those shared with them with their owner's name and the person's role; those trashed and gone from the trash
   * since are forgotten.
   */
  async #list(account: string): Promise<GatewayAsks['list']['answer']> {
    const { projects, root, accounts } = this.#o
    for (const project of projects.trashedOf(account)) {
      const { folder, trashed } = project
      await this.#inTurn(project, async () => {
        // A live path with a batch is an unfinished move, never an expired batch.
        if (basename(dirname(folder)) !== TRASH || basename(folder) !== trashed || (await exists(join(root, folder)))) return
        if (projects.indexed(project.id) === project && project.trashed === trashed && project.folder === folder)
          await projects.remove(project)
      })
    }
    const folder = await this.#folder(await this.#projectsFolder(account))
    return [
      ...projects.ownedBy(account).map((project) => ({
        dir: join(root, project.folder),
        name: project.name,
        ...(directlyIn(folder, project.folder) ? {} : { elsewhere: true as const }),
        ...(project.members.length > 0 ? { shared: true as const } : {}),
      })),
      ...projects.sharedWith(account).map((project) => ({
        dir: join(root, project.folder),
        name: project.name,
        owner: accounts.get(project.owner)?.name ?? project.owner,
        role: roleIn(project, account) === 'edit' ? ('edit' as const) : ('view' as const),
      })),
    ]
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
        await holdsProject(at)
        const unlock = await lockProject(at, 'home')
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

  /** Refuses to take `project` away, its kernel stopped, while that would cut off an export. */
  async #refuseExporting({ id, folder }: ProjectEntry): Promise<void> {
    const { root, kernels } = this.#o
    if (kernels.exporting(id, join(await realpath(root), folder))) throw new KernelError('refused', EXPORTING_NOW)
  }

  /** Before serving any page, finish moves left between the two index writes on either side of a rename. */
  async recover(): Promise<void> {
    for (const project of this.#o.projects.trashedOf()) {
      if (!project.trashed || basename(dirname(project.folder)) === TRASH) continue
      await this.#settle(project, project.trashed).catch((error: unknown) => {
        this.#o.log(`could not recover the move of project ${project.id}: ${String(error)}`)
      })
    }
  }

  /** Both ends present or both missing: leave the entry alone rather than guessing which folder is this project. */
  async #settle(project: ProjectEntry, batch: string): Promise<void> {
    const { root, projects } = this.#o
    const { owner, folder } = project
    const name = TRASH_BATCH.exec(batch)?.[1]
    if (!name || name.startsWith('.') || !holds(join('people', owner), folder)) return
    const target = basename(folder)
    if (target !== name && !(target.startsWith(`${name} `) && /^\d+$/.test(target.slice(name.length + 1)))) return
    const live = join(root, folder)
    const saved = join(dirname(folder), TRASH, batch)
    if (projects.at(folder) !== project || projects.at(saved)) return
    const [here, there] = await Promise.all([exists(live), exists(join(root, saved))])
    if (here === there) return
    const found = here ? folder : saved
    const at = await jailedTo(this.#home(owner), join(root, found))
    if ((await this.#folder(at)) !== found || !(await hasProject(at))) return
    await projects.trash(project, found, there ? batch : undefined)
    if (there && target === name) await this.#unlist(owner, live)
  }

  /** Moves `project` into its projects folder's trash, as a kernel's library does (`Projects.trash`). */
  async #trash(account: string, project: ProjectEntry): Promise<{ batch: string }> {
    const { root, projects, kernels, accounts } = this.#o
    // Trashed or forgotten by the ask before this one.
    if (projects.get(project.id) !== project) throw new KernelError('not-found', NO_PROJECT)
    const from = project.folder
    if (!directlyIn(await this.#folder(await this.#projectsFolder(account)), from)) throw new KernelError('refused', ONLY_IN_FOLDER)
    await this.#refuseExporting(project)
    const at = join(root, from)
    const trash = join(dirname(at), TRASH)
    const batch = await newBatch(trash, `${basename(at)}-`)
    try {
      // From now no page opens it, so no kernel of it starts in the folder about to move.
      await projects.trash(project, from, batch)
      // An export may have begun since.
      await this.#refuseExporting(project)
      await kernels.alone(project.id, () => rename(at, join(trash, batch)), `${accounts.get(account)?.name ?? account} 删除了这个项目`)
    } catch (error) {
      await this.#settle(project, batch)
      throw error
    }
    await projects.trash(project, join(dirname(from), TRASH, batch), batch)
    this.#o.log(`trashed the project ${project.id} of ${account}`)
    await this.#unlist(account, at)
    return { batch }
  }

  /** Takes `at` off `account`'s recent projects. */
  async #unlist(account: string, at: string): Promise<void> {
    await this.#patch(account, ({ recentProjects = [] }) => {
      if (!recentProjects.includes(at)) return
      return { recentProjects: recentProjects.filter((d) => d !== at) }
    })
  }

  /** Moves a project of `account`'s back from the trash of their projects folder, under another name when its own was taken since. */
  async #restore(account: string, batch: string): Promise<void> {
    const { root, projects, kernels } = this.#o
    const project = projects.trashedOf(account).find((p) => p.trashed === batch)
    if (!project) throw new KernelError('not-found', NOT_IN_TRASH)
    await this.#inTurn(project, async () => {
      const folder = await this.#projectsFolder(account)
      await refuseFolderGone(folder, await this.#ownFolder(account))
      const name = TRASH_BATCH.exec(batch)?.[1]
      const trash = dirname(project.folder)
      const into = dirname(trash)
      if (
        projects.indexed(project.id) !== project ||
        project.trashed !== batch ||
        name === undefined ||
        name.startsWith('.') ||
        basename(trash) !== TRASH ||
        basename(project.folder) !== batch ||
        into !== (await this.#folder(folder)) ||
        !(await exists(join(root, project.folder)))
      )
        throw new KernelError('not-found', NOT_IN_TRASH)
      const from = project.folder
      const original = join(into, name)
      let to = original
      for (let n = 2; (await exists(join(root, to))) || projects.at(to) || this.#adding.has(to); n++) to = join(into, `${name} ${n}`)
      let following = false
      try {
        // Reserve the exact destination, including a suffix when the old name was taken.
        await projects.trash(project, to, batch)
        await kernels.alone(project.id, async () => {
          if (to !== original) {
            following = true
            await this.#keptFollows(project, join(root, original), join(root, to))
          }
          await rename(join(root, from), join(root, to))
        })
      } catch (error) {
        // Unlike a restart, we know which end we started at, even when someone else took the destination.
        if (await exists(join(root, from))) {
          await projects.trash(project, from, batch)
          if (following) await this.#keptFollows(project, join(root, to), join(root, original))
        } else await this.#settle(project, batch)
        throw error
      }
      await projects.trash(project, to)
      this.#o.log(`restored the project ${project.id} of ${account}`)
    })
  }

  /**
   * Deletes `project` and takes it off the index, as a single-user library deletes the empty project a person leaves
   * for the sample (`Projects.removeEmpty`): only while it is in their projects folder, shared with no one, still named
   * as it was made and, once its kernel has stopped, holds nothing (`deleteEmpty`). Anything else keeps it as it is.
   */
  async #removeEmpty(account: string, project: ProjectEntry): Promise<void> {
    const { root, projects, kernels } = this.#o
    if (projects.get(project.id) !== project || project.members.length > 0 || !UNTITLED.test(project.name)) return
    if (!directlyIn(await this.#folder(await this.#projectsFolder(account)), project.folder)) return
    const at = join(root, project.folder)
    // Off the index before its kernel may start again, which it would do on a folder no longer there.
    const removed = await kernels.alone(project.id, async () => {
      if (!(await deleteEmpty(at, 'home'))) return false
      await projects.remove(project)
      return true
    })
    if (!removed) return
    this.#o.log(`deleted the empty project ${project.id} of ${account}`)
    await this.#unlist(account, at)
  }

  /** Takes `project` off the index, its folder left as it is; its kernel stops first, its pages told why. */
  async #forget(account: string, project: ProjectEntry): Promise<void> {
    const { root, projects, kernels, accounts } = this.#o
    if (projects.get(project.id) !== project) throw new KernelError('not-found', NO_PROJECT)
    await this.#refuseExporting(project)
    await kernels.alone(project.id, () => projects.remove(project), `${accounts.get(account)?.name ?? account} 从列表移除了这个项目`)
    this.#o.log(`forgot the project ${project.id} of ${account}`)
    await this.#unlist(account, join(root, project.folder))
  }
}
