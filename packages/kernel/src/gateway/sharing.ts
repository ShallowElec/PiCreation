/**
 * Sharing a project with the server's other people (`projects.*` of `shared/gateway.ts`): only its owner shares it, with
 * someone who may then change it and make pictures in it (`edit`) or only look (`view`). A change reaches what serves
 * the project at once: its kernel ends the streams of the person whose rights changed, so their pages open them again
 * with what they may do now, or close when they lost it; and its client of the worker names only who may open it.
 */
import type { GatewayCall, ProjectRole, ProjectShared } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import type { Accounts } from './accounts'
import type { Kernels } from './kernels'
import { roleIn, type ProjectEntry, type ProjectIndex } from './projects'
import type { Caller, GatewayHandlers } from './rpc'

export type SharingCall = Extract<GatewayCall, `projects.${string}`>

export interface SharingOptions {
  accounts: Accounts
  projects: ProjectIndex
  kernels: Kernels
  /** Names the people who may open `project` to its kernel's client of the worker (`GatewayWorker.nameAccounts`). */
  workerAccounts(project: ProjectEntry): Promise<void>
  /** Hears that the person `account` is `role` in `project` now, or with null nothing any more, before that is written. */
  roleChanged(account: string, project: string, role: ProjectRole | null): void
  /** Tells the person `account` of a project newly shared with them, which otherwise only turns up on their project page. */
  shared(account: string, project: ProjectShared): void
  log(line: string): void
}

const NO_PROJECT = '没有这个项目'
const GONE = '你已不能访问这个项目'

export function sharingHandlers(o: SharingOptions): Pick<GatewayHandlers, SharingCall> {
  const nameOf = (account: string) => o.accounts.get(account)?.name ?? account
  /** Project `id`, which `caller` owns; to anyone it is not shared with either, there is no such project. */
  const owned = (id: string, { account }: Pick<Caller, 'account'>): ProjectEntry => {
    const project = o.projects.get(id)
    const role = project && roleIn(project, account.id)
    if (!project || role === undefined) throw new KernelError('not-found', NO_PROJECT)
    if (role !== 'owner') throw new KernelError('forbidden', `只有项目所有者${nameOf(project.owner)}能管理共享`)
    return project
  }
  /** Tells what serves `project` that `account`'s rights in it changed; with `closed`, that they have none left. */
  const changed = async (project: ProjectEntry, account: string, closed?: string) => {
    o.kernels.tell({ type: 'revokeAccount', account, ...(closed === undefined ? {} : { closed }) }, project.id)
    await o.workerAccounts(project)
  }
  return {
    'projects.members': (id, caller) => {
      const project = owned(id, caller)
      return {
        members: project.members.map(({ account, role }) => ({ id: account, name: nameOf(account), role })),
        people: o.accounts
          .list()
          .filter((person) => !person.disabled && roleIn(project, person.id) === undefined)
          .map(({ id: person, name }) => ({ id: person, name })),
      }
    },
    'projects.share': async (id, account, role, caller) => {
      const project = owned(id, caller)
      const person = o.accounts.get(account)
      if (!person || person.disabled) throw new KernelError('not-found', '服务器上没有这个人')
      const before = roleIn(project, account)
      if (before === 'owner') throw new KernelError('invalid', '这是你自己的项目')
      if (before === role) return
      const written = o.projects.setMember(project, account, role)
      o.roleChanged(account, project.id, role)
      await written
      o.log(`shared the project ${project.id} with ${account} to ${role}`)
      await changed(project, account)
      if (before === undefined) o.shared(account, { id: project.id, name: project.name, owner: nameOf(project.owner), role })
    },
    'projects.unshare': async (id, account, caller) => {
      const project = owned(id, caller)
      if (!project.members.some((member) => member.account === account)) throw new KernelError('not-found', '这个项目没有共享给这个人')
      const written = o.projects.setMember(project, account, null)
      o.roleChanged(account, project.id, null)
      await written
      o.log(`stopped sharing the project ${project.id} with ${account}`)
      await changed(project, account, GONE)
    },
  }
}
