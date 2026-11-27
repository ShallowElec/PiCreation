/**
 * The admin channel's calls: what changes who may reach the kernel, and what rewrites projects for another app. Only
 * the shell, after a native confirmation, and the CLI call them, as `POST /admin/<name>` from this machine with the
 * secret in `<data>/admin.secret`; they are not in `CALLS`, so no page and no plugin's page code can.
 */
import type { CapabilityLine } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Principal } from './auth'
import { SCOPES } from './auth'
import { absolutePath, call, type CallTable } from './rpc'
import { costSchema } from './steps'

export const tokenRequestSchema = z
  .strictObject({
    name: z.string().trim().min(1, '令牌需要一个名字'),
    kind: z.enum(['person', 'device', 'agent']),
    scopes: z.array(z.enum(SCOPES)).min(1, '令牌至少要有一项权限'),
    /** How long it works, in ms; null never expires. */
    ttlMs: z.int().positive().nullable(),
    limits: z.strictObject({ allowance: costSchema.optional(), elicit: z.boolean().optional() }).optional(),
  })
  .refine((o) => !o.limits || o.kind === 'agent', { message: '只有 Agent 的令牌有限额', path: ['limits'] })

export type TokenRequest = z.output<typeof tokenRequestSchema>

/**
 * How an MCP client reaches the kernel, every path absolute: over HTTP at `url`, which moves when the kernel starts
 * again on another port, or over stdio by running `<node> <cli> mcp --data <dataDir>`, which finds the kernel in its
 * data folder wherever it listens.
 */
export interface McpLaunch {
  url: string
  node: string
  cli: string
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
  enabled: z.boolean(),
  /** One address of this machine, or 0.0.0.0 (every IPv4 one) or :: (every one). */
  host: z.string().trim().min(1),
  port: z.int().min(1).max(65535),
  /** Serves HTTPS with this certificate and key, PEM files the owner keeps renewed; null serves plain HTTP. */
  tls: tlsFilesSchema.nullable(),
})

export type RemoteSettings = z.output<typeof remoteSettingsSchema>

export interface RemoteState extends RemoteSettings {
  /** Where another device opens the kernel, one per address of this machine; empty while the network is not served. */
  urls: string[]
}

/** What the user reads before allowing an installed plugin to run, in a native dialog or a terminal. */
export interface PendingConsent {
  plugin: { id: string; name: string; version: string }
  /** Everything it declares. */
  capabilities: CapabilityLine[]
  /** What a new version adds to what the user allowed before; absent when nothing was allowed yet. */
  added?: CapabilityLine[]
  /** With `added`: whether the new version brings host code where the version allowed before had none. */
  addedHost?: boolean
  /** A new version the kernel wrote that waits beside the installed one, `from`: what it changes, one line each. */
  update?: { from: string; changes: string[] }
  /** Fixed lines on what a plugin can do whatever it declares, and that no catalog review saw it. */
  notices: string[]
}

/**
 * `pending` as the shell's native dialog and the CLI put it: a question, then one line per capability to allow (only
 * what was added, for a new version) and the notices.
 */
export function consentText({ plugin, capabilities, added, addedHost, update, notices }: PendingConsent): {
  question: string
  lines: string[]
} {
  const asked = [...(addedHost ? ['运行插件自带的代码'] : []), ...(added ?? capabilities).map((l) => `${l.text}（${l.reason}）`)]
  if (update)
    return {
      question: `把插件「${plugin.name}」（${plugin.id}）从 ${update.from} 更新到 ${plugin.version}？`,
      lines: [...update.changes, ...asked.map((line) => `新增：${line}`), ...notices],
    }
  return {
    question: added
      ? `插件「${plugin.name}」${plugin.version}（${plugin.id}）需要更多权限，允许吗？`
      : `允许运行插件「${plugin.name}」${plugin.version}（${plugin.id}）？`,
    lines: [...(asked.length ? asked : ['没有声明额外的能力']), ...notices],
  }
}

const pluginId = z.strictObject({ id: z.string() })

// The scope is never checked here: whoever holds the admin secret is the owner at this machine.
export const ADMIN_CALLS = {
  /**
   * Makes a token; the token is in this answer only and never stored. An agent's comes with how its MCP client reaches
   * the kernel, when the kernel knows (the CLI serving it does).
   */
  'tokens.create': call('manage', tokenRequestSchema).returns<{ principal: Principal; token: string; mcp?: McpLaunch }>(),
  'tokens.list': call('manage').returns<Principal[]>(),
  'tokens.revoke': call('manage', z.strictObject({ id: z.string() })).returns(),
  /** Makes a one-time code a device redeems at `/pair` for a token of kind `device`; see `Principals.startPairing`. */
  'pair.start': call('manage', pairRequestSchema).returns<{ code: string; expiresAt: number; urls: string[] }>(),
  'remote.get': call('manage').returns<RemoteState>(),
  /** Changes what is given and opens, moves or closes the network listener to match, without restarting the kernel. */
  'remote.set': call('manage', remoteSettingsSchema.partial()).returns<RemoteState>(),
  /** What installed plugin `id` waits for the user to allow; refused when it waits for nothing. */
  'plugins.pending': call('manage', pluginId).returns<PendingConsent>(),
  /**
   * Allows plugin `id` what its manifest declares now, never what the caller says, and starts it; with `version`, the
   * one `plugins.pending` named, only that version.
   */
  'plugins.consent': call('manage', pluginId.extend({ version: z.string().optional() })).returns(),
  /** Takes every library project above format `to` down to it before an older app is installed; see `Projects.downgrade`. */
  'projects.downgrade': call('manage', z.strictObject({ to: z.int().nonnegative(), force: z.boolean().optional() })).returns<
    { dir: string; name: string; lost: string[] }[]
  >(),
} satisfies CallTable
