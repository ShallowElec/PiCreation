/**
 * What a server's gateway answers a page itself, rather than a project's kernel: who the person is, their devices and
 * joining a new one, their agent tokens, the server's members, who a project is shared with, and its disk. Calls are
 * `POST /gateway/rpc/<name>` with a JSON array of arguments and events one Server-Sent Events stream at
 * `GET /gateway/events`, both at the gateway's root, which a page at `/p/<project>/` reaches as `../../gateway/…`. As
 * with the kernel's (`calls/*`), each call names the scope it needs and each channel the scope a stream needs to hear
 * it; a person's scopes are their role's (`ROLES`).
 */
import { z } from 'zod'
import { tokenRequestSchema } from './admin'
import type { Principal, Scope } from './auth'
import { call, type CallTable } from './rpc'

export const DEVICE_KINDS = ['browser', 'desktop', 'extension'] as const
export type DeviceKind = (typeof DEVICE_KINDS)[number]

/**
 * A certificate's key fingerprint as people compare it and the desktop app pins it, from the hex SHA-256 of its SPKI:
 * the first 128 bits, in 8 groups of 4 upper-case hex joined by `-` so a double click copies it whole. Short enough to
 * compare by eye, and still far beyond finding another key that matches.
 */
export const spkiPin = (sha256: string): string => sha256.toUpperCase().slice(0, 32).match(/.{4}/g)!.join('-')

/** A device signed in to the server, as its person and the owner see it. */
export interface DeviceInfo {
  id: string
  name: string
  kind: DeviceKind
  /** In ms since the epoch. */
  createdAt: number
  lastSeen: number
  /** The address it was last seen from. */
  lastAddress: string
  /** The device the call came from. */
  current?: true
  /** A desktop app that may do what only the system's dialog confirms; one without is held to a browser's limits (`UNMARKED`). */
  shell?: true
}

/**
 * Why a server signs a device in no more, as its answers to the device say (`signedOut`): the device was removed, the
 * last of its account's (`alone`), so no device of theirs is left to pair another, or its account was disabled or deleted.
 */
export type SignedOutWhy = 'removed' | 'alone' | 'disabled' | 'deleted'

/** What heads the notice of it, on the server's own page and the app's alike. */
export const SIGNED_OUT: Record<SignedOutWhy, string> = {
  removed: '此设备已被移除',
  alone: '此设备已被移除',
  disabled: '你的账号已被所有者停用',
  deleted: '你的账号已被所有者删除',
}

/** The way back for a person signed out but for a device removed: only the owner can let them in again. */
export const ASK_OWNER = '联系所有者重新邀请。'

/**
 * The cookie the gateway sets on a device's way to its first project once it has signed in, for that page to say it
 * joined: the address stays the project's. The page clears it.
 */
export const JOINED_COOKIE = 'picreation-joined'

/** A person of the server, as the owner sees them. */
export interface MemberInfo {
  id: string
  name: string
  role: 'owner' | 'member'
  disabled: boolean
  createdAt: number
  devices: DeviceInfo[]
  /** When their invite lapses, while one is waiting to be used. */
  invited?: number
  /** A device of theirs has a page or call open at the server now. */
  online: boolean
  /** The bytes their folder, `people/<id>/`, holds, as measured within the hour; absent before it was. */
  disk?: number
  /** Once the owner deleted them: their folder's name under `archive/`, and when. */
  archived?: { folder: string; at: number }
}

/** A project a person shares with others, which they lose once the person is deleted (`members.deletePreview`). */
export interface SharedProject {
  id: string
  name: string
  /** Who it is shared with. */
  members: { id: string; name: string }[]
}

/** An invite as made: its link's path at the server, `/i/<id>`, and the code given beside it, shown this once. */
export interface InviteInfo {
  path: string
  /**
   * Where the link starts when the gateway knows it better than the address its page is open at: its public URL behind
   * a platform's proxy, or with `--tls none` its own loopback address, which an owner's page through an SSH tunnel is
   * not at.
   */
  origin?: string
  code: string
  expiresAt: number
}

/** A device asking to join the account with a code from `devices.pairStart`, until it is approved or rejected. */
export interface JoinInfo {
  id: string
  name: string
  kind: DeviceKind
  /** The address it asks from. */
  address: string
  /** When it asked, and when it stops waiting unanswered, in ms since the epoch. */
  at: number
  expiresAt: number
}

/** The server's disk: uploads are refused while less than `floor` bytes are free. */
export interface DiskInfo {
  free: number
  total: number
  floor: number
  low: boolean
}

/** How a project is shared with someone: they may change it and make pictures in it, or only look. */
export type ProjectRole = 'edit' | 'view'

/** Who a project is shared with, as its owner manages it, and who on the server it could be shared with too. */
export interface ProjectSharing {
  members: { id: string; name: string; role: ProjectRole }[]
  /** The server's other people, but those disabled. */
  people: { id: string; name: string }[]
}

/** How the server runs, as its owner sets it in 成员 › 服务器, kept in `<root>/server.json`. */
export interface ServerSettings {
  /** How long a project's kernel with nothing under way and no call that changes something runs on before it stops. */
  idleProjectMinutes: number
}

/**
 * The size of the parts a page sends a larger picture or project file to a server in, `PUT /uploads/<id>/<n>` at the
 * gateway's root (`../../uploads/…` from a page): a platform's proxy may cut off or refuse one request of gigabytes.
 */
export const UPLOAD_PART = 64 * 1024 * 1024

/**
 * The header only the desktop app's main process sends, beside its device's bearer token: with both, an agent token is
 * made as the desktop app asks, after its native confirmation, which no page and no plugin's page code can answer. The
 * desktop app strips it from every request a page makes.
 */
export const SHELL_HEADER = 'x-picreation-shell'

/**
 * The longest an agent token made on a page of the server, with no native confirmation, holds: a token a compromised
 * page carried off stops working by then.
 */
export const PAGE_TOKEN_DAYS = 30

/** Why a desktop app without `DeviceRef.shell` is held to what a browser may do, and how it gets rid of that. */
export const UNMARKED = `这台电脑加入时没有经桌面应用允许，和浏览器一样：访问令牌最长 ${PAGE_TOKEN_DAYS} 天有效，可生成的要设额度，全部放行只能限时。要解除限制，先移除这台设备，再用桌面应用里新生成的邀请加入，或重新配对并在已允许的桌面应用里点「允许」`

/** What an agent token on a server may hold: all its person may (`agentScopes`), in their own projects. */
export const AGENT_SCOPES = ['view', 'edit', 'run', 'own', 'admin'] as const satisfies readonly Scope[]

/** An agent token as its person and the owner see it; never the token itself, which `agentTokens.create` shows once. */
export interface AgentTokenInfo {
  id: string
  /** The account it acts for and spends as. */
  account: string
  name: string
  scopes: Scope[]
  limits?: Principal['limits']
  mode?: Principal['mode']
  stoppedAt?: Principal['stoppedAt']
  lastStop?: Principal['lastStop']
  /** It was made on a page of the server, where page code could have pressed the button; absent of one made before that was noted. */
  onPage?: boolean
  /** In ms since the epoch; `expiresAt` null never expires. */
  createdAt: number
  expiresAt: number | null
  /** When an MCP client last used it, to the minute; absent before it was. */
  lastSeen?: number
}

/**
 * Where an MCP client reaches the projects an agent token opens: each of its person's own, at `path` under `origin`, or
 * under the address the page is open at when there is no `origin` (as `InviteInfo.origin`).
 */
export interface AgentMcp {
  origin?: string
  projects: { id: string; name: string; path: string }[]
}

const agentTokenRequest = tokenRequestSchema
  .refine((request) => request.kind === 'agent', { message: '这里只能创建 Agent 令牌', path: ['kind'] })
  .refine((request) => request.scopes.every((scope) => (AGENT_SCOPES as readonly Scope[]).includes(scope)), {
    message: 'Agent 令牌没有这项权限',
    path: ['scopes'],
  })

export const GATEWAY_CALLS = {
  /** The caller's account, its role and the server's name. */
  me: call('view').returns<{ account: { id: string; name: string }; role: 'owner' | 'member'; server: string }>({
    plumbing: 'Who the page is',
  }),
  /** The caller's own devices. */
  'devices.list': call('own').returns<DeviceInfo[]>({ title: '我的设备', at: 'settings', risks: [], undo: 'look' }),
  /** A six-digit code a new device of the caller's joins with, for 5 minutes; at most 3 wait at once. */
  'devices.pairStart': call('own').returns<{ code: string; expiresAt: number }>({
    title: '生成配对码',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: 'none',
    note: '用这个码的设备以你的身份登录，仍要在这里允许',
  }),
  /** The devices asking to join the caller's account now, as `join` told of each. */
  'devices.joins': call('own').returns<JoinInfo[]>({ title: '等待加入的设备', at: 'settings', risks: [], undo: 'look' }),
  /** Lets in a device asking to join the caller's account (`join`), which then gets its token. */
  'devices.approve': call('own', z.string()).returns({
    title: '允许设备加入',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: { by: 'devices.remove' },
  }),
  /** Turns a device asking to join away. */
  'devices.reject': call('own', z.string()).returns({ title: '拒绝设备加入', at: 'settings', risks: ['rights'], undo: 'none' }),
  /** Signs one of the caller's devices out; its open pages close. */
  'devices.remove': call('own', z.string()).returns({
    title: '移除设备',
    at: 'settings',
    risks: ['rights', 'interrupt'],
    undo: 'none',
    note: '设备立即退出，要重新配对',
  }),
  /** Everyone on the server, with their devices, whether they are online and what their folder holds. */
  'members.list': call('admin').returns<MemberInfo[]>({ title: '成员列表', at: 'members', risks: [], undo: 'look' }),
  /** Makes a member's account and an invite for them. */
  'members.invite': call('admin', z.string().trim().min(1).max(40)).returns<{ member: MemberInfo; invite: InviteInfo }>({
    title: '邀请成员',
    at: 'members',
    risks: ['rights', 'expose'],
    undo: { by: 'members.delete' },
  }),
  /** A new invite for a member, voiding the one before. */
  'members.reinvite': call('admin', z.string()).returns<InviteInfo>({
    title: '重新邀请',
    at: 'members',
    risks: ['rights', 'expose'],
    undo: 'none',
    note: '之前的邀请随即失效',
  }),
  /** Signs anyone's device out. */
  'members.removeDevice': call('admin', z.string()).returns({
    title: '移除成员的设备',
    at: 'members',
    risks: ['rights', 'interrupt'],
    undo: 'none',
    note: '界面上还没有这个按钮',
  }),
  /**
   * Disables a member: signs out each of their devices and revokes their agent tokens, closing their pages and agents'
   * streams, and cancels their jobs and requested downloads on the worker, and their questions, agent turns and runs in
   * every project's kernel. Never the owner.
   */
  'members.disable': call('admin', z.string()).returns({
    title: '停用成员',
    at: 'members',
    risks: ['rights', 'interrupt'],
    undo: { by: 'members.enable' },
    note: '设备全部退出，排队的任务和 Agent 令牌失效',
  }),
  /** Lets a disabled member in again; their devices stay signed out, so they sign in with a new invite. */
  'members.enable': call('admin', z.string()).returns({
    title: '启用成员',
    at: 'members',
    risks: ['rights'],
    undo: { by: 'members.disable' },
  }),
  /** The member's projects shared with others, who lose them once the member is deleted. */
  'members.deletePreview': call('admin', z.string()).returns<SharedProject[]>({
    plumbing: 'Names who loses a project, for the question',
    of: 'members.delete',
  }),
  /** Disables a member, stops their projects' kernels, takes the projects off the index and moves their folder to the archive. */
  'members.delete': call('admin', z.string()).returns({
    title: '删除成员',
    at: 'members',
    risks: ['rights', 'interrupt'],
    undo: { by: 'members.restore' },
    note: '文件夹移到归档',
  }),
  /** Brings a deleted member back from the archive: their folder and projects, enabled with no devices. */
  'members.restore': call('admin', z.string()).returns({
    title: '恢复成员',
    at: 'members',
    risks: ['rights'],
    undo: { by: 'members.delete' },
  }),
  /** Deletes a deleted member's archived folder and account for good. */
  'members.purge': call('admin', z.string()).returns({ title: '彻底删除成员', at: 'members', risks: ['purge', 'rights'], undo: 'none' }),
  /** Who project `id`, of the caller's own, is shared with. */
  'projects.members': call('own', z.string()).returns<ProjectSharing>({ title: '共享给谁', at: 'projects', risks: [], undo: 'look' }),
  /**
   * Shares project `id`, of the caller's own, with `account`, or changes how; their open pages reconnect with what they
   * may do now.
   */
  'projects.share': call('own', z.string(), z.string(), z.enum(['edit', 'view'])).returns({
    title: '共享给成员',
    at: 'projects',
    risks: ['expose', 'rights'],
    undo: { by: 'projects.unshare' },
  }),
  /** Stops sharing project `id`, of the caller's own, with `account`; their open pages close. */
  'projects.unshare': call('own', z.string(), z.string()).returns({
    title: '不再共享',
    at: 'projects',
    risks: ['rights', 'interrupt'],
    undo: { by: 'projects.share' },
  }),
  /**
   * Makes an agent token of the caller's, from the desktop app's main process (`SHELL_HEADER`) or from a page of the
   * server, which confirms it in the page: one from a page holds `PAGE_TOKEN_DAYS` at most and, when it may run, has
   * an allowance. The token is in this answer only, with where its MCP client reaches the caller's projects.
   */
  'agentTokens.create': call('own', agentTokenRequest).returns<{ token: string; info: AgentTokenInfo; mcp: AgentMcp }>({
    title: '创建访问令牌',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: { by: 'agentTokens.revoke' },
  }),
  /** The agent tokens of the caller's account with null, newest first, expired ones too; the owner may name anyone's. */
  'agentTokens.list': call('own', z.string().nullable()).returns<AgentTokenInfo[]>({
    title: '已发出的令牌',
    at: 'settings',
    risks: [],
    undo: 'look',
  }),
  /**
   * Has an agent token of the caller's reach all they may themselves (`AGENT_SCOPES`), keeping its limits and its end; on
   * a page, one that could be made there.
   */
  'agentTokens.raise': call('own', z.string()).returns({
    title: '把访问令牌的权限改为「全部」',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: { by: 'agentTokens.revoke' },
  }),
  /** Revokes an agent token of the caller's, or the owner anyone's: it stops working at once, and its open MCP streams close. */
  'agentTokens.revoke': call('own', z.string()).returns({
    title: '撤销访问令牌',
    at: 'settings',
    risks: ['rights', 'interrupt'],
    undo: 'none',
  }),
  /** The server's disk. */
  'server.disk': call('view').returns<DiskInfo>({ plumbing: 'The disk the page shows beside 服务器' }),
  /** How the server runs. */
  'server.settings': call('admin').returns<ServerSettings>({ plumbing: 'What the page draws 服务器 from' }),
  'server.saveSettings': call(
    'admin',
    z.strictObject({
      idleProjectMinutes: z
        .int()
        .min(1)
        .max(24 * 60),
    }),
  ).returns({ title: '更改空闲停止项目', at: 'members', risks: [], undo: 'again' }),
} satisfies CallTable

export type GatewayCall = keyof typeof GATEWAY_CALLS

/** What the gateway pushes, by channel, and the scope a stream needs to hear it. */
export const GATEWAY_EVENTS = {
  /** A device asks to join the hearer's account; only that account's streams hear it. */
  join: { scope: 'own' },
  /** A join of the hearer's account was approved, rejected or given up, by its id, so every page of the account stops asking. */
  joinEnded: { scope: 'own' },
  /** The hearer's own devices, after one was added or removed. */
  devices: { scope: 'own' },
  /** Everyone on the server, after someone or a device of theirs was added or removed. */
  members: { scope: 'admin' },
  /** The server's disk, when it fell below the floor or rose above it again. */
  server: { scope: 'view' },
  /**
   * A person's agent tokens, after one was made, revoked or used: heard by that person's streams and the owner's,
   * who lists everyone's, and no one else's.
   */
  agentTokens: { scope: 'own' },
  /** An agent token of the person's was made, or raised to 「全部」, heard by their devices other than the one that made it. */
  agentTokenMade: { scope: 'own' },
  /** An agent of the person's was set to 全部放行, heard as `agentTokenMade` is. */
  agentLetLoose: { scope: 'own' },
  /** A project was shared with the hearer, who had no part in it before: heard by that person's streams alone. */
  projectShared: { scope: 'own' },
} as const satisfies Record<string, { scope: Scope }>

export interface GatewayEvents {
  join: JoinInfo
  joinEnded: string
  devices: DeviceInfo[]
  members: MemberInfo[]
  server: DiskInfo
  agentTokens: { account: string; tokens: AgentTokenInfo[] }
  /** The token's name, and the name of the device it was made on, or `raised` on (`agentTokens.raise`). */
  agentTokenMade: { name: string; device: string; raised?: true }
  /** The agent's name, and the name of the device it was done on. */
  agentLetLoose: { name: string; device: string }
  projectShared: ProjectShared
}

/** A project shared with a person: its id, which its page's address holds, its name, its owner's name, and the role given. */
export interface ProjectShared {
  id: string
  name: string
  owner: string
  role: ProjectRole
}

export type GatewayChannel = keyof GatewayEvents
