/**
 * The people of a server and their devices, as the gateway's calls answer them (`shared/gateway.ts`): each person sees
 * and signs out their own devices and lets new ones join (`devices.*`, `own`), and the owner invites members, invites
 * them again and signs out anyone's device (`members.*`, `admin`). A member holds `ROLES.member`: their own projects
 * and things, and nothing of the machine's.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DeviceInfo, InviteInfo, MemberInfo } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import type { Account, Accounts } from './accounts'
import type { Device, Devices } from './devices'
import type { Disk } from './disk'
import type { Invites } from './invites'
import type { Pairing } from './pairing'
import type { GatewayHandlers, GatewayStreams } from './rpc'

export interface MembersOptions {
  root: string
  /** The server's name. */
  name: string
  accounts: Accounts
  devices: Devices
  invites: Invites
  pairing: Pairing
  disk: Disk
  streams: GatewayStreams
  log(line: string): void
}

const NO_DEVICE = '没有这台设备'

function deviceInfo(device: Device, current?: string): DeviceInfo {
  const { id, name, kind, createdAt, lastSeen, lastAddress } = device
  return { id, name, kind, createdAt, lastSeen, lastAddress, ...(id === current ? { current: true as const } : {}) }
}

export function memberHandlers(o: MembersOptions): GatewayHandlers {
  const { accounts, devices, invites, pairing, streams } = o
  const member = (account: Account): MemberInfo => {
    const { id, name, role, disabled, createdAt } = account
    const invited = invites.expiryOf(id)
    return { id, name, role, disabled, createdAt, devices: devices.of(id).map((d) => deviceInfo(d)), ...(invited ? { invited } : {}) }
  }
  const everyone = () => accounts.list().map(member)
  /** Tells `account`'s pages their devices, and the owner's pages everyone's. */
  const changed = (account: string) => {
    streams.emit('devices', (caller) =>
      caller.account.id === account ? devices.of(account).map((d) => deviceInfo(d, caller.device.id)) : undefined,
    )
    streams.emit('members', everyone)
  }
  const invite = async (account: Account): Promise<InviteInfo> => {
    const { id, code, expiresAt } = await invites.create(account.id)
    return { path: `/i/${id}`, code, expiresAt }
  }

  return {
    me: ({ account: { id, name, role } }) => ({ account: { id, name }, role, server: o.name }),
    'devices.list': ({ account, device }) => devices.of(account.id).map((d) => deviceInfo(d, device.id)),
    'devices.pairStart': ({ account }) => pairing.start(account.id),
    'devices.approve': async (id, { account }) => {
      await pairing.approve(account.id, id)
      changed(account.id)
    },
    'devices.reject': (id, { account }) => pairing.reject(account.id, id),
    'devices.remove': async (id, { account }) => {
      // Another person's device is no business of this call; it says no more than that there is none.
      if (devices.get(id)?.account !== account.id) throw new KernelError('not-found', NO_DEVICE)
      await devices.revoke(id)
      changed(account.id)
    },
    'members.list': everyone,
    'members.invite': async (given) => {
      // Control characters would break the lines a member's name is shown in.
      const name = given.replace(/\p{C}/gu, ' ').trim()
      if (!name) throw new KernelError('invalid', '请写上成员的名字')
      const account = await accounts.add(name, 'member')
      await mkdir(join(o.root, 'people', account.id), { recursive: true })
      const made = await invite(account)
      o.log(`invited ${JSON.stringify(name)} as the member ${account.id}`)
      streams.emit('members', everyone)
      return { member: member(account), invite: made }
    },
    'members.reinvite': async (id) => {
      const account = accounts.get(id)
      if (account?.role !== 'member') throw new KernelError('not-found', '没有这个成员')
      await invites.voidFor(id)
      const made = await invite(account)
      o.log(`invited the member ${id} again, voiding the invite before`)
      streams.emit('members', everyone)
      return made
    },
    'members.removeDevice': async (id) => {
      const device = devices.get(id)
      if (!device) throw new KernelError('not-found', NO_DEVICE)
      await devices.revoke(id)
      o.log(`signed out the device ${id} of ${device.account}`)
      changed(device.account)
    },
    'server.disk': () => o.disk.state(),
  }
}
