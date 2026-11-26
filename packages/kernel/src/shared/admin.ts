/**
 * The admin channel's calls: what changes who may reach the kernel, and what rewrites projects for another app. Only
 * the shell, after a native confirmation, and the CLI call them, as `POST /admin/<name>` from this machine with the
 * secret in `<data>/admin.secret`; they are not in `CALLS`, so no page and no plugin's page code can.
 */
import { z } from 'zod'
import type { Principal } from './auth'
import { SCOPES } from './auth'
import { call, type CallTable } from './rpc'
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

// The scope is never checked here: whoever holds the admin secret is the owner at this machine.
export const ADMIN_CALLS = {
  /** Makes a token; the token is in this answer only and never stored. */
  'tokens.create': call('manage', tokenRequestSchema).returns<{ principal: Principal; token: string }>(),
  'tokens.list': call('manage').returns<Principal[]>(),
  'tokens.revoke': call('manage', z.strictObject({ id: z.string() })).returns(),
  /** Takes every library project above format `to` down to it before an older app is installed; see `Projects.downgrade`. */
  'projects.downgrade': call('manage', z.strictObject({ to: z.int().nonnegative(), force: z.boolean().optional() })).returns<
    { dir: string; name: string; lost: string[] }[]
  >(),
} satisfies CallTable
