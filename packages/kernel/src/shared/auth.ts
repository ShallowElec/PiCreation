/** Who may do what: the scopes a call or channel needs, the roles that bundle them, and who holds a token. */
import type { Actor, Invocation } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { ModeSet } from './agentMode'
import type { DeviceKind } from './gateway'

/**
 * `view` reads the project, `edit` changes it, `run` makes pictures (and may spend). `own` reaches the person's own
 * things: their projects and files, preferences, shares, agent login and the keys they pay with. `admin` reaches the
 * machine: plugins, engines and their settings, models, downloads, runtimes, remote machines, logs and tokens. They are
 * apart so that on a server a person can have their own projects without running code on the owner's machine. `sites`
 * is the browser extension's narrow scope and part of no role.
 */
export type Scope = 'view' | 'edit' | 'run' | 'own' | 'admin' | 'sites'

export const SCOPES = ['view', 'edit', 'run', 'own', 'admin', 'sites'] as const satisfies readonly Scope[]

/**
 * What a call needs: one scope, or a list of which any one will do, such as `['admin', 'sites']` for a call the browser
 * extension's narrow token may make too. The first in a list says why a token holding none is refused.
 */
export type Needs = Scope | readonly [Scope, ...Scope[]]

/**
 * The presets a person or device is given; an agent's token names its scopes one by one. An editor gets neither `own`
 * nor `admin`: on the owner's kernel the owner's own things are the owner's, keys and agent login included. `member` is
 * a person on a server, with their own things there and not the machine's; a single-user kernel never gives it.
 */
export const ROLES = {
  owner: ['view', 'edit', 'run', 'own', 'admin'],
  member: ['view', 'edit', 'run', 'own'],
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
  /** Only the dispatcher supplies this to an authorized call, never read from a token, a page or a gateway header. */
  acting?: Pick<Invocation, 'actor' | 'turn' | 'turnLabel'>
  /** A server's reference to the authenticated caller of an agent action in this project, never sent to a page. */
  agentTicket?: string
  /** For kind `agent` only: what it may spend. */
  limits?: { allowance?: Cost }
  /** For kind `agent` only: how far it goes by itself; 自动 while none is set. A project may have one of its own (`AgentModes`). */
  mode?: ModeSet
  /** For kind `agent` only: a person stopped it then, and has not let it go on. */
  stoppedAt?: number
  /** For kind `agent` only: when a person last stopped it, let go on since or not; what it had asked by then is over. */
  lastStop?: number
  /**
   * The folder a person on a server keeps their things in, the only one whose paths they may use (`jailed`); without
   * it, as for everyone on a single-user kernel, any path is theirs to use.
   */
  root?: string
  /** Folders of projects shared with them, which besides `root` they may open and read but not write to. */
  granted?: string[]
  /**
   * On a server, the name of the owner of the project the kernel serves, when it is not this person's own but shared
   * with them: only its owner renames it or publishes it by share links (`ownersOnly`).
   */
  projectOwner?: string
  /** The device of theirs a server's gateway says the request came from; none on a single-user kernel. */
  device?: DeviceRef
  /** On a server, that the request is of the desktop app's main process, after its native confirmation, and no page's. */
  shell?: true
  /**
   * The account of a person a server's gateway names, whose preferences and questions are theirs alone; without it, as
   * for every token of a single-user kernel, the kernel owner's (`accountOf`).
   */
  account?: string
  /**
   * On a server, that `account` is the server owner's, as the gateway records its browser extension's pairing: the
   * extension holds `sites` alone, never `admin`, yet a model it downloads is the owner's, which starts at once.
   */
  serverOwner?: true
  /** For kind `agent` on a server: the name of the person `account` is, as `name` is its token's (`namedAccount`). */
  accountName?: string
  /** In ms since the epoch. */
  createdAt: number
  /** null never expires. */
  expiresAt: number | null
  /** Kept to the minute. */
  lastUsedAt?: number
}

/**
 * What a page learns about who it is in `session()`; by `id` it tells itself from the others present (`Presence`). A
 * person on a server learns their `root`, so the paths the page shows start at 我的文件夹 rather than at the server's own:
 * `.` for a member, whose paths all come from it (`ownFolder.ts`), the whole path for the server's owner.
 */
export type PrincipalInfo = Pick<Principal, 'id' | 'name' | 'kind' | 'scopes' | 'account' | 'root'>

/**
 * Who wrote a step: the dispatcher names an agent even when it acts for the owner, never a person at a page.
 */
export function actorOf(principal: Pick<Principal, 'id' | 'kind' | 'acting'> | undefined): Actor {
  if (principal?.acting) return principal.acting.actor
  if (!principal || principal.kind === 'owner') return 'user'
  return principal.kind === 'agent' ? `external:${principal.id}` : `user:${principal.id}`
}

/** A device signed in to a server, as a request from it names it. */
export interface DeviceRef {
  id: string
  name: string
  kind: DeviceKind
  /** It asks the person in the system's dialog, whose main process alone then sends `Principal.shell` (`Device.shell`). */
  shell?: true
}

/** Someone with a page open on the project, as the `clients` channel lists them: once however many tabs they have open. */
export interface Presence {
  principalId: string
  name: string
  kind: PrincipalKind
  /** Their account (`accountOf`): on a server the person's, the same from each of their devices. */
  account: string
  /** The devices their open pages are on, each once; none where a token names no device, as on a single-user kernel. */
  devices: DeviceRef[]
  /** What their open pages have selected, each node once. */
  selected: string[]
  /** When their first page still open connected, in ms since the epoch. */
  since: number
}
