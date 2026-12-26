/**
 * The admin channel's calls: what changes who may reach the kernel, and what rewrites projects for another app. Only
 * the shell, after a native confirmation, and the CLI call them, as `POST /admin/<name>` from this machine with the
 * secret in `<data>/admin.secret`; they are not in `CALLS`, so no page and no plugin's page code can.
 */
import { z } from 'zod'
import { risks, risksBy } from './actions'
import type { RunState } from './api'
import type { Principal } from './auth'
import { SCOPES } from './auth'
import type { FilmJob } from './filmExport'
import { modeRequestSchema } from './agentMode'
import { absolutePath, call, type CallTable } from './rpc'
import type { DownloadGroup } from './models'
import { costSchema } from './steps'

export const tokenRequestSchema = z
  .strictObject({
    name: z.string().trim().min(1, '令牌需要一个名字'),
    kind: z.enum(['person', 'device', 'agent']),
    scopes: z.array(z.enum(SCOPES)).min(1, '令牌至少要有一项权限'),
    /** How long it works, in ms; null never expires. */
    ttlMs: z.int().positive().nullable(),
    limits: z.strictObject({ allowance: costSchema.optional() }).optional(),
  })
  .refine((o) => !o.limits || o.kind === 'agent', { message: '只有 Agent 令牌有额度', path: ['limits'] })

/** What `setAgentMode` takes, for 全部放行. */
export const letLooseSchema = z.strictObject({
  agent: modeRequestSchema.shape.agent,
  here: modeRequestSchema.shape.here,
  forMs: modeRequestSchema.shape.forMs,
})
export type LetLoose = z.output<typeof letLooseSchema>

export type TokenRequest = z.output<typeof tokenRequestSchema>

/**
 * How an MCP client reaches the kernel, every path absolute: over HTTP at `url`, or over stdio by running `command`
 * with `args`, then `mcp --data <dataDir>`, which finds the kernel in its data folder wherever it listens.
 */
export interface McpLaunch {
  url: string
  command: string
  args: string[]
  dataDir: string
}

/**
 * A pairing code for a device: a role's preset scopes or the scopes named, such as `['sites']` for the browser
 * extension, and how long the device's token works once the code is redeemed, in ms (null: for good).
 */
const pairRequestSchema = z.union([
  z.strictObject({ role: z.enum(['editor', 'viewer']), ttlMs: z.int().positive().nullable() }),
  z.strictObject({ scopes: z.array(z.enum(SCOPES)).min(1, '配对至少要给一项权限'), ttlMs: z.int().positive().nullable() }),
])

/** A certificate chain and its private key, as the absolute paths of their PEM files. */
const tlsFilesSchema = z.strictObject({ cert: absolutePath('证书文件'), key: absolutePath('私钥文件') })

export type TlsFiles = z.output<typeof tlsFilesSchema>

/** What `<data>/remote.json` holds: whether the kernel also serves a network, and on which address. */
export const remoteSettingsSchema = z.strictObject({
  enabled: z.boolean().meta(risksBy({ true: ['expose'], false: ['interrupt'] })),
  /** One address of this machine, or 0.0.0.0 (every IPv4 one) or :: (every one). */
  host: z.string().trim().min(1).meta(risks('expose', 'interrupt')),
  port: z.int().min(1).max(65535).meta(risks('interrupt')),
  /** Serves HTTPS with this certificate and key, PEM files the owner keeps renewed; null serves plain HTTP. */
  tls: tlsFilesSchema.nullable().meta(risks('expose', 'rights')),
})

export type RemoteSettings = z.output<typeof remoteSettingsSchema>

export interface RemoteState extends RemoteSettings {
  /**
   * Where another device opens the kernel, one per address of this machine on a network; empty while the network is not
   * served.
   */
  urls: string[]
  /** The network each of `urls` is on, in words (Wi-Fi, 以太网, Tailscale…), by url; none for an address the owner set. */
  networks: Record<string, string>
}

/**
 * Whether share links open from the local network, and where: a listener on every IPv4 address of this machine, at
 * `port`, that serves the share pages and nothing else of the kernel; `urls` are empty while it is off.
 */
export type LanShareState = Pick<RemoteState, 'enabled' | 'port' | 'urls' | 'networks'>

/** What is under way or waiting on the kernel, each as `session` and `agentState` show it. */
export interface Work {
  /** Why the open project's file lacks its last changes, in words, tried again just now; null when it has them. */
  unsaved: string | null
  /** The open project's runs. */
  runs: Pick<RunState, 'state'>[]
  /** Of the runs under way, how many the kernel's end cuts off for good, and whether a platform may charge for one. */
  ended: { runs: number; billed: boolean }
  /** The owner's built-in agent turns under way. */
  turns: number
  /** The open project's film job, while it runs. */
  film: Pick<FilmJob, 'kind' | 'cut'> | null
  /** The download queue, this machine's then each remote machine's. */
  downloads: Pick<DownloadGroup, 'state'>[]
}

// The scope is never checked here: whoever holds the admin secret is the owner at this machine.
export const ADMIN_CALLS = {
  /**
   * Makes a token; the token is in this answer only and never stored. An agent's comes with how its MCP client reaches
   * the kernel, when the kernel knows (the CLI serving it does). The path is the agent configuration an install makes
   * the token for: only the shell knows it, so it is no part of the request, which a page writes.
   */
  'tokens.create': call('admin', tokenRequestSchema, absolutePath('配置文件').optional()).returns<{
    principal: Principal
    token: string
    mcp?: McpLaunch
  }>({ title: '创建访问令牌', at: 'settings', risks: ['rights', 'expose'], undo: { by: 'tokens.revoke' } }),
  'tokens.list': call('admin').returns<Principal[]>({
    plumbing: 'The shell and the CLI read them; the page’s list is devices',
    of: 'devices',
  }),
  /** Has an agent's token reach all there is for one, keeping its limits and its end. */
  'tokens.raise': call('admin', z.strictObject({ id: z.string() })).returns({
    title: '把访问令牌的权限改为「全部」',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: { by: 'tokens.revoke' },
  }),
  /** Has an agent of the owner's go by 全部放行, which no page of the desktop app's may set (`modeSetter.ts`). */
  'agents.letLoose': call('admin', letLooseSchema).returns({
    plumbing: 'The shell sets it once its dialog was confirmed',
    of: 'setAgentMode',
  }),
  'tokens.revoke': call('admin', z.strictObject({ id: z.string() })).returns({
    title: '撤销访问令牌',
    at: 'settings',
    risks: ['rights', 'interrupt'],
    undo: 'none',
  }),
  /**
   * Token `id` is in the agent configuration it was made for: revokes those made for the same one before, and token
   * `replaced`, which was in its place, if it was made for a configuration too, which no longer holds it.
   */
  'tokens.installed': call('admin', z.strictObject({ id: z.string(), replaced: z.string().optional() })).returns({
    plumbing: 'An install says its token is in place',
    of: 'shell.installAgent',
  }),
  'tokens.forConfig': call('admin', absolutePath('配置文件')).returns<{ id: string; active: boolean }[]>({
    plumbing: 'The local shell identifies only the agent tokens installed for this configuration',
    of: 'shell.disconnectAgent',
  }),
  /** Makes a one-time code a device redeems at `/pair` for a token of kind `device`; see `Principals.startPairing`. */
  'pair.start': call('admin', pairRequestSchema).returns<{ code: string; expiresAt: number; urls: string[] }>({
    title: '生成配对码',
    at: 'settings',
    risks: ['rights', 'expose'],
    undo: { by: 'revokeDevice' },
    note: '用这个码的设备能进入这个应用',
  }),
  'remote.get': call('admin').returns<RemoteState>({ plumbing: 'What the page draws 远程访问 from' }),
  /** Changes what is given and opens, moves or closes the network listener to match, without restarting the kernel. */
  'remote.set': call('admin', remoteSettingsSchema.partial()).returns<RemoteState>({
    title: '更改远程访问',
    at: 'settings',
    risks: 'fields',
    undo: 'again',
  }),
  'lanShare.get': call('admin').returns<LanShareState>({ plumbing: 'What the page draws the share card from' }),
  /** Opens or closes the share links' listener on the local network; closing it ends its connections at once. */
  'lanShare.set': call(
    'admin',
    z.strictObject({ enabled: z.boolean().meta(risksBy({ true: ['expose'], false: ['interrupt'] })) }),
  ).returns<LanShareState>({ title: '允许局域网打开分享链接', at: 'export', risks: 'fields', undo: 'again' }),
  /**
   * What is under way, which the shell weighs before it stops the kernel. Unlike `session`, it takes nothing a page is
   * shown once, such as the notice of a project that would not open at start.
   */
  work: call('admin').returns<Work>({ plumbing: 'What the shell weighs before it quits' }),
  colabMove: call('admin', z.uuid(), z.boolean()).returns({ plumbing: 'Pause new Colab requests while the shell moves to a server' }),
  /** Takes every library project above format `to` down to it before an older app is installed; see `Projects.downgrade`. */
  'projects.downgrade': call('admin', z.strictObject({ to: z.int().nonnegative(), force: z.boolean().optional() })).returns<
    { dir: string; name: string; lost: string[] }[]
  >({ plumbing: 'A step of going back to an older version', of: 'shell.installUpdate' }),
} satisfies CallTable
