/**
 * The people of a server and their devices, as the gateway's calls answer them (`shared/gateway.ts`): each person sees
 * and signs out their own devices and lets new ones join (`devices.*`, `own`), and the owner invites members, invites
 * them again, signs out anyone's device, sees who is online and what each one's folder holds, disables a member or
 * deletes them into the archive and back, and sets how the server runs (`members.*`, `server.settings`, `admin`). A
 * member holds `ROLES.member`: their own projects and things, and nothing of the machine's.
 */
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DeviceInfo, InviteInfo, MemberInfo, SharedProject } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import type { Account, Accounts } from './accounts'
import type { AgentTokenCall, AgentTokens } from './agentTokens'
import type { Archive } from './archive'
import type { Device, Devices } from './devices'
import type { Disk } from './disk'
import type { Invites } from './invites'
import type { Kernels } from './kernels'
import type { Pairing } from './pairing'
import type { People } from './people'
import type { ProjectIndex } from './projects'
import type { Caller, GatewayHandlers, GatewayStreams } from './rpc'
import type { Settings } from './settings'
import type { GatewayWorker } from './worker'
import type { SharingCall } from './sharing'

export interface MembersOptions {
  root: string
  /** The server's name. */
  name: string
  accounts: Accounts
  devices: Devices
  agentTokens: Pick<AgentTokens, 'of' | 'revoke'>
  invites: Invites
  pairing: Pairing
  disk: Disk
  settings: Settings
  streams: GatewayStreams
  projects: Pick<ProjectIndex, 'ownedBy' | 'trashedOf' | 'remove' | 'put' | 'unshareAll' | 'indexed'>
  kernels: Pick<Kernels, 'tell' | 'alone'>
  people: Pick<People, 'forget'>
  worker: Pick<GatewayWorker, 'call' | 'nameAccounts'>
  archive: Pick<Archive, 'put' | 'restore' | 'purge'>
  inTurn(account: string, work: () => Promise<void>): Promise<void>
  /** Hears that the person `account` is disabled, as that is so and before it is written. */
  lessened(account: string): void
  /** Whether device `id` has a page or call open at the gateway now. */
  online(id: string): boolean
  /** Receives the notification which tells members pages that a device became online or offline. */
  presenceChanged?(notify: () => void): void
  /** Where an invite's link starts, when the gateway knows it better than its page (`InviteInfo.origin`). */
  origin(): string | undefined
  /** The time in ms, for when a folder was last measured. */
  now(): number
  log(line: string): void
}

const NO_DEVICE = '没有这台设备'
const NO_MEMBER = '没有这个成员'
/**
 * How long a folder's measure stands: walking a person's every picture is not for each look at the list, but their
 * folder grows with each picture they make, and an hour-old measure showed a person who had just begun as holding
 * nothing.
 */
const MEASURE_MS = 60_000

/**
 * What `pending` gives, or `otherwise` when the path it looks at is gone: project kernels write files through a
 * temporary one they rename, and delete files and folders, while a person's folder is walked.
 */
async function unlessGone<T>(pending: Promise<T>, otherwise: T): Promise<T> {
  try {
    return await pending
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return otherwise
    throw error
  }
}

/** The bytes the files under `dir` hold, links not followed, as a link to elsewhere holds nothing of the person's. */
async function folderBytes(dir: string): Promise<number> {
  let bytes = 0
  for (const entry of await unlessGone(readdir(dir, { withFileTypes: true }), [])) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) bytes += await folderBytes(path)
    else if (entry.isFile()) bytes += (await unlessGone(lstat(path), undefined))?.size ?? 0
  }
  return bytes
}

function deviceInfo(device: Device, current?: string): DeviceInfo {
  const { id, name, kind, createdAt, lastSeen, lastAddress, shell } = device
  return { id, name, kind, createdAt, lastSeen, lastAddress, ...(id === current && { current: true }), ...(shell && { shell }) }
}

export function memberHandlers(o: MembersOptions): Omit<GatewayHandlers, SharingCall | AgentTokenCall> {
  const { accounts, devices, invites, pairing, streams } = o
  /** Each person's folder as last measured, and when. */
  const measured = new Map<string, { bytes: number; at: number }>()
  /** The measures under way, which a second look at the list waits for rather than walking the same folder again. */
  const measuring = new Map<string, Promise<void>>()
  const member = (account: Account): MemberInfo => {
    const { id, name, role, disabled, createdAt, archived } = account
    const invited = invites.expiryOf(id)
    const own = devices.of(id)
    const disk = measured.get(id)?.bytes
    return {
      id,
      name,
      role,
      disabled,
      createdAt,
      devices: own.map((d) => deviceInfo(d)),
      ...(invited ? { invited } : {}),
      online: own.some((d) => o.online(d.id)),
      ...(disk === undefined ? {} : { disk }),
      ...(archived ? { archived: { folder: archived.folder, at: archived.at } } : {}),
    }
  }
  /** The member `id` who is not archived; the owner is no member, and is never disabled or deleted. */
  const memberOf = (id: string): Account => {
    const account = accounts.get(id)
    if (account?.role !== 'member' || account.archived) throw new KernelError('not-found', NO_MEMBER)
    return account
  }
  /** The member `id` who is archived, with where. */
  const archivedOf = (id: string): { account: Account; archived: NonNullable<Account['archived']> } => {
    const account = accounts.get(id)
    if (account?.role !== 'member' || !account.archived) throw new KernelError('not-found', NO_MEMBER)
    return { account, archived: account.archived }
  }
  const change = (work: (id: string) => Promise<void>) => (id: string) => o.inTurn(id, () => work(id))
  /** The accounts being disabled, whose devices' revocations `disable` tells of once itself. */
  const disabling = new Set<string>()
  /**
   * Disables `account` and ends what they have under way: their devices are signed out and their agent tokens revoked,
   * which closes their pages and agents' streams, and every project's kernel cancels their questions, agent turns and
   * runs, as the worker does their jobs and requests.
   */
  const disable = async (account: Account) => {
    if (!account.disabled) {
      const written = accounts.set(account, { disabled: true })
      o.lessened(account.id)
      await written
    }
    // The pages hear of it once, once the devices are signed out, rather than once for each device as well; whatever
    // fails after, such as a worker that cannot be reached, they have heard it all the same.
    disabling.add(account.id)
    try {
      for (const device of devices.of(account.id)) await devices.revoke(device.id)
    } finally {
      disabling.delete(account.id)
      changed(account.id)
    }
    // Enabled again, they make new ones, as their devices sign in with a new invite.
    for (const token of o.agentTokens.of(account.id)) await o.agentTokens.revoke(token.id)
    o.kernels.tell({ type: 'cancelAccount', account: account.id })
    await o.worker.call('cancelAccount', [account.id])
  }
  /** Measures again each person's folder whose measure is an hour old. */
  const measure = () =>
    Promise.all(
      accounts.list().map(async ({ id }) => {
        const at = o.now()
        if (at - (measured.get(id)?.at ?? -Infinity) < MEASURE_MS) return
        let running = measuring.get(id)
        if (!running) {
          running = folderBytes(join(o.root, 'people', id))
            .then((bytes) => void measured.set(id, { bytes, at }))
            .finally(() => measuring.delete(id))
          measuring.set(id, running)
        }
        await running
      }),
    )
  const everyone = () => accounts.list().map(member)
  // A device signed out hears none of this, whichever listener to its revocation runs first: the one that closes its
  // streams, or the one here that tells the pages.
  const signedIn = (caller: Caller) => devices.get(caller.device.id) !== undefined
  const tellMembers = () => streams.emit('members', (caller) => (signedIn(caller) ? everyone() : undefined))
  o.presenceChanged?.(tellMembers)
  /** Tells `account`'s pages their devices, and the owner's pages everyone's. */
  const changed = (account: string) => {
    streams.emit('devices', (caller) =>
      caller.account.id === account && signedIn(caller) ? devices.of(account).map((d) => deviceInfo(d, caller.device.id)) : undefined,
    )
    tellMembers()
  }
  // Devices come and go where no handler here sees it: signed in by an invite, or signed out again by a pairing given up.
  devices.onAdd((device) => changed(device.account))
  devices.onRevoke((_, account) => {
    if (!disabling.has(account)) changed(account)
  })
  const invite = async (account: Account, by: Pick<Caller, 'shell'>): Promise<InviteInfo> => {
    const { id, code, expiresAt } = await invites.create(account.id, { shell: by.shell === true })
    const origin = o.origin()
    return { path: `/i/${id}`, code, expiresAt, ...(origin && { origin }) }
  }

  return {
    me: ({ account: { id, name, role } }) => ({ account: { id, name }, role, server: o.name }),
    'devices.list': ({ account, device }) => devices.of(account.id).map((d) => deviceInfo(d, device?.id)),
    'devices.pairStart': ({ account }) => pairing.start(account.id),
    'devices.joins': ({ account }) => pairing.waiting(account.id),
    'devices.approve': (id, { account, shell = false }) => pairing.approve(account.id, id, { shell }),
    'devices.reject': (id, { account }) => pairing.reject(account.id, id),
    'devices.remove': async (id, { account }) => {
      // Another person's device is no business of this call; it says no more than that there is none.
      if (devices.get(id)?.account !== account.id) throw new KernelError('not-found', NO_DEVICE)
      await devices.revoke(id)
    },
    'members.list': async () => {
      await measure()
      return everyone()
    },
    'members.invite': async (given, caller) => {
      // Control characters would break the lines a member's name is shown in.
      const name = given.replace(/\p{C}/gu, ' ').trim()
      if (!name) throw new KernelError('invalid', '成员的名字还没有填')
      const account = await accounts.add(name, 'member')
      await mkdir(join(o.root, 'people', account.id), { recursive: true })
      const made = await invite(account, caller)
      o.log(`invited ${JSON.stringify(name)} as the member ${account.id}`)
      streams.emit('members', everyone)
      return { member: member(account), invite: made }
    },
    'members.reinvite': async (id, caller) => {
      const account = accounts.get(id)
      if (account?.role !== 'member') throw new KernelError('not-found', '没有这个成员')
      await invites.voidFor(id)
      const made = await invite(account, caller)
      o.log(`invited the member ${id} again, voiding the invite before`)
      streams.emit('members', everyone)
      return made
    },
    'members.removeDevice': async (id) => {
      const device = devices.get(id)
      if (!device) throw new KernelError('not-found', NO_DEVICE)
      await devices.revoke(id)
      o.log(`signed out the device ${id} of ${device.account}`)
    },
    'members.disable': change(async (id) => {
      await disable(memberOf(id))
      o.log(`disabled the member ${id}`)
    }),
    'members.enable': change(async (id) => {
      await accounts.set(memberOf(id), { disabled: false })
      o.log(`enabled the member ${id}`)
      streams.emit('members', everyone)
    }),
    'members.deletePreview': (id) =>
      o.projects
        .ownedBy(memberOf(id).id)
        .filter((project) => project.members.length > 0)
        .map(({ id: project, name, members }): SharedProject => ({
          id: project,
          name,
          members: members.map((m) => ({ id: m.account, name: accounts.get(m.account)?.name ?? m.account })),
        })),
    'members.delete': change(async (id) => {
      const account = memberOf(id)
      await disable(account)
      const projects = [...o.projects.ownedBy(id), ...o.projects.trashedOf(id)]
      // Off the index before their folder moves, so no page opens them meanwhile; each kernel stops first, telling its pages.
      for (const project of projects) await o.kernels.alone(project.id, () => o.projects.remove(project), `${account.name} 的账号已删除`)
      const at = o.now()
      let folder: string
      try {
        folder = await o.archive.put(id, account.name, at)
      } catch (error) {
        await o.projects.put(projects)
        throw error
      }
      o.people.forget(id)
      await accounts.set(account, { disabled: true, archived: { folder, at, projects } })
      // Sharing others' projects is their owners' to do again: restoring the member does not bring it back.
      // The delete is done by now, so a worker that cannot be told for one project only leaves that kernel's client naming them until it is started again.
      for (const project of await o.projects.unshareAll(id)) {
        o.kernels.tell({ type: 'revokeAccount', account: id, closed: `${account.name} 的账号已删除` }, project.id)
        try {
          await o.worker.nameAccounts(project)
        } catch (error) {
          o.log(`could not tell the worker who may open the project ${project.id} after deleting the member ${id}: ${String(error)}`)
        }
      }
      o.log(`deleted the member ${id}, their folder archived as ${folder}`)
      streams.emit('members', everyone)
    }),
    'members.restore': change(async (id) => {
      const { account, archived } = archivedOf(id)
      const { folder, projects } = archived
      await o.archive.restore(folder, id)
      // Members deleted since the snapshot was taken, whose unsharing the snapshot missed, do not come back with it.
      await o.projects.put(
        projects.map((project) => ({
          ...project,
          members: project.members.filter((member) => {
            const other = accounts.get(member.account)
            return other !== undefined && !other.archived
          }),
        })),
      )
      await accounts.set(account, { disabled: false, archived: null })
      o.log(`restored the member ${id} from ${folder}`)
      streams.emit('members', everyone)
    }),
    'members.purge': change(async (id) => {
      const { account, archived } = archivedOf(id)
      const kernels = archived.projects.filter((p) => p.owner === id && !o.projects.indexed(p.id)).map((p) => p.id)
      await o.archive.purge(archived.folder, kernels)
      await accounts.remove(account)
      o.log(`deleted the member ${id} and their archived folder for good`)
      streams.emit('members', everyone)
    }),
    'server.disk': () => o.disk.state(),
    'server.settings': () => o.settings.get(),
    'server.saveSettings': async (settings) => {
      await o.settings.save(settings)
      o.log(`the owner set a project's kernel to stop after ${settings.idleProjectMinutes} idle minutes`)
    },
  }
}
