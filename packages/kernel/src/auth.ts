/**
 * Who holds a token, and what it lets them do. The launch token, the one the kernel was started with, is the owner's:
 * it opens everything and never expires. Every other token is made through the admin channel for a person, a device or
 * an agent, with scopes and an expiry, and is kept as a hash only, so the file of tokens opens nothing.
 *
 * A token is `pc_<id>_<secret>`: the id finds its entry without comparing against every hash, and the secret, 32
 * random bytes, is what is checked.
 *
 * A device gets its token by pairing: the owner makes a six-digit code at this machine, and whoever types it at `/pair`
 * within five minutes is given a token with the scopes and lifetime the code was made with. A code works once, and
 * five wrong codes void it.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Actor, Effect } from '@picreation/core'
import { z } from 'zod'
import { writeAtomic } from './project'
import type { RunOrigin } from './runs'
import { type TokenRequest } from './shared/admin'
import { inPlaceOf, modeSetSchema, type AgentMode, type ModeSet } from './shared/agentMode'
import { actorOf, ROLES, SCOPES, type Needs, type Principal, type Scope } from './shared/auth'
import { costSchema } from './shared/steps'
import { OWNER as OWNER_ACCOUNT, type Account } from './shared/calls/worker'
import { AGENT_SCOPES, DEVICE_KINDS } from './shared/gateway'
import { KernelError } from './shared/rpc'
import type { ToolContext } from './tools/registry'
import type { ModelTransfer } from './machines/models'

// These capabilities belong only to in-process tool calls. The page's shared RPC types cannot depend on the spend gate.
declare module './shared/rpc' {
  interface CallContext {
    agent?: Pick<ToolContext, 'actor' | 'spend' | 'grant'>
    /** A machine install whose own connection was already priced and approved, until its job is stopped. */
    approvedConnection?: AbortSignal
    transfer?: ModelTransfer
  }
}

/** How often a token's last use is written down at most: a page makes many calls a second. */
const TOUCH_MS = 60_000

/** How long a pairing code waits to be typed. */
const PAIRING_MS = 5 * 60_000
/** How many wrong codes a pairing code outlives: a guesser who gets this many tries has 5 in a million. */
const PAIRING_TRIES = 5

interface Pairing {
  scopes: Scope[]
  ttlMs: number | null
  expiresAt: number
  wrong: number
}

const TOKEN = /^pc_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/

interface Stored extends Principal {
  /** The sha256 of the token's secret, in hex. */
  hash: string
  /**
   * The configuration of a coding agent on this computer the desktop app made the token for. It stays here: no answer
   * holds it. A token the person made has none, as only they know where it is in use.
   */
  installedIn?: string
}

const sha256 = (text: string) => createHash('sha256').update(text).digest()
const shown = ({ hash: _, installedIn: _installedIn, ...principal }: Stored): Principal => principal

/** Whether agent configuration `file` holds token `id`; one that is not there any more holds none. */
async function holds(file: string, id: string): Promise<boolean> {
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  })
  return text.includes(`pc_${id}_`)
}

/** What each effect of a command needs on top of `execute`'s own scope. */
export const EFFECT_SCOPE: Record<Effect, Scope> = { read: 'view', edit: 'edit', destructive: 'edit', run: 'run' }

/** Why a call is refused, by the scope it needed, in words for the person at the page. */
const MISSING: Record<Scope, string> = {
  view: '这个访问链接不能查看项目。',
  edit: '只读访问，不能修改项目。',
  run: '这个访问链接不能生成图片。',
  own: '只有所有者能打开其他项目、改设置、分享和登录 Agent。',
  admin: '只有管理员能管理插件、引擎、模型、下载和远程机器。',
  sites: '这个访问链接不能把网站上的模型交给应用。',
}

/** Why `principal` may not do what needs `scope`, or null when it may; an in-process caller, with none, may do anything. */
export function refusal(principal: Principal | undefined, scope: Needs): string | null {
  const [first, ...others] = typeof scope === 'string' ? [scope] : scope
  return principal && ![first, ...others].some((s) => principal.scopes.includes(s)) ? MISSING[first] : null
}

/** Refuses with `forbidden` when `principal` holds none of `scope`. */
export function requireScope(principal: Principal | undefined, scope: Needs): void {
  const why = refusal(principal, scope)
  if (why) throw new KernelError('forbidden', why)
}

export { actorOf }

/** The account of the kernel's owner: on a single-user kernel every token's holder, the launch token's included. */
export const OWNER = 'owner'

/**
 * Whose preferences, recent projects and questions a principal's calls reach: the person a gateway names, else the
 * owner's, as everyone at a single-user kernel is the one person. An in-process caller, with none, is the owner too.
 */
export const accountOf = (principal: Principal | undefined): string => principal?.account ?? OWNER

/**
 * The account `principal` acts for, with its person's name, as a server's worker is told whose a job or download is
 * and a picture says who started it: an agent's own name is its token's.
 */
export const namedAccount = (principal: Principal | undefined): Account =>
  principal?.account === undefined ? OWNER_ACCOUNT : { id: principal.account, name: principal.accountName ?? principal.name }

/** Whether `actor` is a person at a page, the owner (`user`) or anyone else (`user:<id>`), rather than an agent or the app. */
export const isPerson = (actor: Actor): boolean => actor === 'user' || actor.startsWith('user:')

/** Who a run or spend a principal starts from a page is by, and whose budget it weighs on (`RunOrigin`). */
export const originOf = (principal: Principal | undefined): RunOrigin => ({
  actor: actorOf(principal),
  ...(principal?.acting?.turn === undefined ? {} : { turn: principal.acting.turn }),
  account: accountOf(principal),
  ...(principal?.account === undefined ? {} : { accountName: namedAccount(principal).name }),
})

/**
 * The header a gateway in front of the kernel names the person a request is for in, as JSON
 * `{ device: { id, name, kind }, account: { id, name }, scopes, root, granted?, projectOwner?, serverOwner? }` in ASCII, any other character written as a `\u` escape: a
 * header carries bytes, which Node reads as Latin-1, so a name sent as UTF-8 would arrive garbled. An external agent
 * acting for a person with a token of theirs is `{ agent: { id, name }, account, scopes, root, limits?, mode?, stoppedAt?, lastStop?,
 * expiresAt }` instead. `serve` heeds it only when told to, and only from the launch token's holder, which the gateway calls as.
 */
export const PRINCIPAL_HEADER = 'x-picreation-principal'
/**
 * The header a gateway names the request it forwards in, by an id of its own, heeded with `PRINCIPAL_HEADER` alone: the
 * kernel cites it when it asks the gateway to act on the server's worker as its admin for that request (`ServerAdmin`).
 */
export const REQUEST_HEADER = 'x-picreation-request'

const folder = z.string().refine((path) => isAbsolute(path), 'not an absolute path')
const account = z.object({ id: z.string().min(1), name: z.string() })
const personSchema = z.object({
  agentTicket: z.uuid().optional(),
  device: z.object({ id: z.string().min(1), name: z.string(), kind: z.enum(DEVICE_KINDS), shell: z.literal(true).optional() }),
  account,
  scopes: z.array(z.enum(SCOPES)),
  // Required: a person the gateway forgot to give a folder would otherwise be let use any path.
  root: folder,
  granted: z.array(folder).optional(),
  projectOwner: z.string().optional(),
  serverOwner: z.literal(true).optional(),
  shell: z.literal(true).optional(),
})
const agentSchema = z.object({
  agentTicket: z.uuid().optional(),
  agent: z.object({ id: z.string().min(1), name: z.string() }),
  account,
  scopes: z.array(z.enum(AGENT_SCOPES)),
  root: folder,
  // Not held to the schema a token is made by: one made before 客户端确认 was dropped still says it.
  limits: z.object({ allowance: costSchema.optional() }).optional(),
  mode: modeSetSchema.optional(),
  stoppedAt: z.number().optional(),
  lastStop: z.number().optional(),
  expiresAt: z.number().nullable(),
})
const gatewaySchema = z.union([personSchema, agentSchema])

/**
 * The person `header` names, acting with what both they and `caller`, the launch token's holder, may do: a gateway
 * cannot hand out more than it holds. `sites`, the browser extension's, is in no role, but each call it opens is open to
 * `admin` or `view` as well, so a caller with `admin` may hand it out, as it may `serverOwner`. Their steps are
 * `user:<account id>`, the same from each of their devices. Their folder must be `<people>/<account id>`, beside which
 * their vault is kept (`peopleVaults`): a header naming any other would let one person's page reach another's keys. The account `owner` is the kernel's own, so it is refused too.
 *
 * An agent the header names is held as the token it acts with, so its allowance and questions are that token's, and as
 * its person's account, so what it spends is theirs, put down to their name (`accountName`), not the token's.
 */
export function principalFor(header: string, caller: Principal, people: string): Principal {
  if (!/^[\x20-\x7e]*$/.test(header)) throw new KernelError('invalid', `${PRINCIPAL_HEADER} is JSON in ASCII, with \\u escapes`)
  let sent: unknown
  try {
    sent = JSON.parse(header)
  } catch (error) {
    if (error instanceof SyntaxError) throw new KernelError('invalid', `${PRINCIPAL_HEADER} is not JSON`)
    throw error
  }
  const parsed = gatewaySchema.safeParse(sent)
  if (!parsed.success) throw new KernelError('invalid', z.prettifyError(parsed.error))
  const named = parsed.data
  const { account, root, agentTicket } = named
  // `owner` is the kernel's own account (`accountOf`): a person named so would get its prefs and vault.
  const plain = basename(account.id) === account.id && account.id !== '.' && account.id !== '..' && account.id !== OWNER
  if (!plain || resolve(root) !== join(resolve(people), account.id))
    throw new KernelError('forbidden', `${PRINCIPAL_HEADER} names a folder that is not the person's own`)
  const held = (scopes: Scope[]) =>
    [...new Set(scopes)].filter((s) => caller.scopes.includes(s) || (s === 'sites' && caller.scopes.includes('admin')))
  if ('agent' in named)
    return {
      id: named.agent.id,
      name: named.agent.name,
      kind: 'agent',
      scopes: held(named.scopes),
      ...(agentTicket && { agentTicket }),
      ...(named.limits ? { limits: named.limits } : {}),
      ...(named.mode ? { mode: named.mode } : {}),
      ...(named.stoppedAt === undefined ? {} : { stoppedAt: named.stoppedAt }),
      ...(named.lastStop === undefined ? {} : { lastStop: named.lastStop }),
      account: account.id,
      accountName: account.name,
      root,
      createdAt: Date.now(),
      expiresAt: named.expiresAt,
    }
  const { device, scopes, granted, projectOwner, serverOwner, shell } = named
  return {
    id: account.id,
    name: account.name,
    kind: 'person',
    scopes: held(scopes),
    ...(agentTicket && { agentTicket }),
    account: account.id,
    root,
    ...(granted ? { granted } : {}),
    ...(projectOwner === undefined ? {} : { projectOwner }),
    // Downloading as the server's owner is the machine's to grant, as `admin` is.
    ...(serverOwner && caller.scopes.includes('admin') ? { serverOwner } : {}),
    device,
    ...(shell ? { shell } : {}),
    createdAt: Date.now(),
    expiresAt: null,
  }
}

export class Principals {
  readonly #file: string
  readonly #launch: Buffer
  readonly #warn: (message: string) => void
  readonly #owner: Principal
  readonly #stored = new Map<string, Stored>()
  readonly #revoked = new Set<(id: string) => void>()
  /** The codes waiting to be typed, in memory only: a restart voids them. */
  readonly #pairings = new Map<string, Pairing>()
  #saving = Promise.resolve()
  /** Settles when the last use noted is written, for which nobody waits but `close`. */
  #noted = Promise.resolve()

  /** `file` keeps the tokens made; `warn` hears what costs nothing else: a failed write of when one was last used, a token dropped. */
  constructor(file: string, launchToken: string, warn: (message: string) => void) {
    this.#file = file
    this.#launch = Buffer.from(launchToken)
    this.#warn = warn
    this.#owner = { id: 'owner', name: '所有者', kind: 'owner', scopes: [...ROLES.owner], createdAt: Date.now(), expiresAt: null }
  }

  /** The launch token's holder. */
  get owner(): Principal {
    return this.#owner
  }

  /**
   * Reads the tokens made. One kept from before `manage` was split holds `own` and `admin` in its place, as that is
   * what it could do; the file is written so once. One with a scope no longer known is dropped, said in the log, as it
   * would be refused what it was made for anyway.
   */
  async load(): Promise<void> {
    const text = await readFile(this.#file, 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    if (text === null) return
    let changed = false
    for (const stored of (JSON.parse(text) as { principals: Stored[] }).principals) {
      const scopes = [...new Set((stored.scopes as string[]).flatMap((s) => (s === 'manage' ? ['own', 'admin'] : [s])))]
      changed ||= scopes.join() !== stored.scopes.join()
      const unknown = scopes.filter((s) => !(SCOPES as readonly string[]).includes(s))
      if (unknown.length) {
        this.#warn(`dropped token ${stored.id} (${stored.name}): it names scopes no longer known, ${unknown.join(', ')}`)
        changed = true
        continue
      }
      this.#stored.set(stored.id, { ...stored, scopes: scopes as Scope[] })
    }
    if (changed) await this.#save()
  }

  /** Who holds `token`; null for one that is unknown, revoked or expired. */
  verify(token: string): Principal | null {
    const given = Buffer.from(token)
    if (given.length === this.#launch.length && timingSafeEqual(given, this.#launch)) return this.#owner
    const [, id, secret] = TOKEN.exec(token) ?? []
    const stored = id === undefined ? undefined : this.#stored.get(id)
    if (!stored || secret === undefined || !timingSafeEqual(sha256(secret), Buffer.from(stored.hash, 'hex'))) return null
    const now = Date.now()
    if (stored.expiresAt !== null && now >= stored.expiresAt) return null
    if (stored.lastUsedAt === undefined || now - stored.lastUsedAt >= TOUCH_MS) {
      stored.lastUsedAt = now
      this.#noted = this.#save().catch((error: unknown) => this.#warn(`could not note when a token was last used: ${String(error)}`))
    }
    return shown(stored)
  }

  /**
   * Makes a token, for agent configuration `installedIn` if any, whose agent goes by `mode`; keeps its hash, the token
   * itself is in this answer only.
   */
  async create(
    { name, kind, scopes, ttlMs, limits }: TokenRequest,
    installedIn?: string,
    mode?: AgentMode,
  ): Promise<{ principal: Principal; token: string }> {
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const now = Date.now()
    const principal: Principal = {
      id,
      name,
      kind,
      scopes: [...new Set(scopes)],
      ...(limits ? { limits } : {}),
      ...(mode && kind === 'agent' ? { mode: { is: mode } } : {}),
      createdAt: now,
      expiresAt: ttlMs === null ? null : now + ttlMs,
    }
    this.#stored.set(id, { ...principal, hash: sha256(secret).toString('hex'), installedIn })
    await this.#save().catch((error: unknown) => {
      // Nobody is given it now, and the next save would keep it listed for good.
      this.#stored.delete(id)
      throw error
    })
    return { principal, token: `pc_${id}_${secret}` }
  }

  /**
   * Token `id` is in the agent configuration it was made for: revokes those made for that one before, of which an install
   * that was cut off may have left several, and `replaced`, the token it took the place of, which was made for another path
   * when the configuration has moved since. When that one still holds it, this configuration is a copy, and it stays, as
   * does one the person made for no configuration.
   */
  async installed(id: string, replaced = ''): Promise<void> {
    const file = this.#stored.get(id)?.installedIn
    if (file === undefined) return
    const [, before] = TOKEN.exec(replaced) ?? []
    for (const { id: other, installedIn } of [...this.#stored.values()]) {
      if (other === id || installedIn === undefined) continue
      if (installedIn === file || (other === before && !(await holds(installedIn, other)))) await this.revoke(other)
    }
  }

  /** A name is not an identity: several clients and hand-made tokens can all be called Codex. */
  installedAgents(file: string): { id: string; active: boolean }[] {
    const tokens: { id: string; active: boolean }[] = []
    const now = Date.now()
    for (const { id, kind, installedIn, expiresAt } of this.#stored.values()) {
      if (kind === 'agent' && installedIn === file) tokens.push({ id, active: expiresAt === null || now < expiresAt })
    }
    return tokens
  }

  /** Makes a code a device redeems for a token with `scopes` that works `ttlMs` from then (null: for good). */
  startPairing({ scopes, ttlMs }: { scopes: Scope[]; ttlMs: number | null }): { code: string; expiresAt: number } {
    this.#forgetStale()
    let code: string
    do code = String(randomInt(1_000_000)).padStart(6, '0')
    while (this.#pairings.has(code))
    const expiresAt = Date.now() + PAIRING_MS
    this.#pairings.set(code, { scopes: [...new Set(scopes)], ttlMs, expiresAt, wrong: 0 })
    return { code, expiresAt }
  }

  /** Redeems `code` once for a token of kind `device` named `name`; null for a code that is wrong, used, void or expired. */
  async redeem(code: string, name: string): Promise<{ principal: Principal; token: string } | null> {
    this.#forgetStale()
    const pairing = this.#pairings.get(code)
    if (!pairing) {
      // A wrong code tells nothing of which code was aimed at, so it counts against every code waiting.
      for (const [waiting, other] of this.#pairings) if (++other.wrong >= PAIRING_TRIES) this.#pairings.delete(waiting)
      return null
    }
    this.#pairings.delete(code)
    return this.create({ name, kind: 'device', scopes: pairing.scopes, ttlMs: pairing.ttlMs })
  }

  #forgetStale(): void {
    const now = Date.now()
    for (const [code, { expiresAt }] of this.#pairings) if (now >= expiresAt) this.#pairings.delete(code)
  }

  /**
   * Revokes a token; whoever listens with `onRevoke` hears it at once, before it is saved. One whose end cannot be saved is
   * refused from now on too, but stays listed, expired, for the person to revoke again: the next start would bring it back.
   */
  async revoke(id: string): Promise<void> {
    const token = this.#stored.get(id)
    if (!token) throw new KernelError('not-found', '没有这个令牌')
    this.#stored.delete(id)
    for (const listener of this.#revoked) listener(id)
    await this.#save().catch((error: unknown) => {
      this.#stored.set(id, { ...token, expiresAt: Date.now() })
      throw error
    })
  }

  /** `AgentStandings.setMode`: everyone at a single-user kernel is its one person, whose agents all are. */
  async setMode(_account: string, id: string, mode: ModeSet | null, keep: boolean): Promise<{ name: string; mode: ModeSet | null }> {
    const token = this.#agent(id)
    if (keep && mode) await this.#change(token, { mode: inPlaceOf(mode, token.mode) })
    return { name: token.name, mode: (keep || !mode ? token.mode : mode) ?? null }
  }

  /** Has agent token `id` reach all there is for one, keeping its limits, its end and its mode. */
  async raise(id: string): Promise<void> {
    await this.#change(this.#agent(id), { scopes: [...AGENT_SCOPES] })
  }

  /** `AgentStandings.setStopped`. */
  async setStopped(_account: string, id: string, at: number | null): Promise<void> {
    await this.#change(this.#agent(id), { stoppedAt: at ?? undefined, ...(at === null ? {} : { lastStop: at }) })
  }

  #agent(id: string): Stored {
    const token = this.#stored.get(id)
    if (token?.kind !== 'agent') throw new KernelError('not-found', '没有这个 Agent')
    return token
  }

  /** Has `token` hold `change`, and as before again when that cannot be saved. */
  async #change(token: Stored, change: Partial<Pick<Stored, 'mode' | 'stoppedAt' | 'lastStop' | 'scopes'>>): Promise<void> {
    const { mode, stoppedAt, lastStop, scopes } = token
    Object.assign(token, change)
    await this.#save().catch((error: unknown) => {
      Object.assign(token, { mode, stoppedAt, lastStop, scopes })
      throw error
    })
  }

  /** Every token made, newest first, expired ones too: the person sees them and revokes them. */
  list(): Principal[] {
    return [...this.#stored.values()].map(shown).sort((a, b) => b.createdAt - a.createdAt)
  }

  onRevoke(listener: (id: string) => void): () => void {
    this.#revoked.add(listener)
    return () => this.#revoked.delete(listener)
  }

  /** Settles once nothing more is written to the file. */
  close(): Promise<void> {
    return this.#noted
  }

  #save(): Promise<void> {
    const write = () => writeAtomic(this.#file, JSON.stringify({ principals: [...this.#stored.values()] }, null, 2), 0o600)
    // Saves run one after another; one that failed was reported and does not stop the next.
    this.#saving = this.#saving.then(write, write)
    return this.#saving
  }
}
