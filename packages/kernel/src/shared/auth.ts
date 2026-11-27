/** Who may do what: the scopes a call or channel needs, the roles that bundle them, and who holds a token. */
import type { Cost } from '@picreation/plugin-api'

/**
 * `view` reads the project, `edit` changes it, `run` makes pictures (and may spend), `manage` reaches the machine and
 * the app (plugins, credentials, settings, files, other projects). `sites` is the browser extension's narrow scope and
 * part of no role.
 */
export type Scope = 'view' | 'edit' | 'run' | 'manage' | 'sites'

export const SCOPES = ['view', 'edit', 'run', 'manage', 'sites'] as const satisfies readonly Scope[]

/**
 * What a call needs: one scope, or a list of which any one will do, such as `['manage', 'sites']` for a call the browser
 * extension's narrow token may make too. The first in a list says why a token holding none is refused.
 */
export type Needs = Scope | readonly [Scope, ...Scope[]]

/** The presets a person or device is given; an agent's token names its scopes one by one. */
export const ROLES = {
  owner: ['view', 'edit', 'run', 'manage'],
  editor: ['view', 'edit', 'run'],
  viewer: ['view'],
} as const satisfies Record<string, readonly Scope[]>

export type Role = keyof typeof ROLES

/** `owner` is the launch token's holder, the person who started the kernel; every other kind holds a token made for it. */
export type PrincipalKind = 'owner' | 'person' | 'device' | 'agent'

/** Someone who holds a token. Never the token itself: that is shown once, when it is made. */
export interface Principal {
  id: string
  name: string
  kind: PrincipalKind
  scopes: Scope[]
  /** For kind `agent` only: what it may spend, and whether it may ask the person questions. */
  limits?: { allowance?: Cost; elicit?: boolean }
  /** In ms since the epoch. */
  createdAt: number
  /** null never expires. */
  expiresAt: number | null
  /** Kept to the minute. */
  lastUsedAt?: number
}

/** What a page learns about who it is in `session()`. */
export type PrincipalInfo = Pick<Principal, 'name' | 'kind' | 'scopes'>

/** Someone with a page open on the project, as the `clients` channel lists them: once however many tabs they have open. */
export interface Presence {
  principalId: string
  name: string
  kind: PrincipalKind
  /** When their first page still open connected, in ms since the epoch. */
  since: number
}
