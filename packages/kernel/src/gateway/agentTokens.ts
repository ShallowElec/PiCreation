/**
 * The agent tokens of a server's people, in `<root>/agent-tokens.json`, and the gateway's calls on them
 * (`agentTokens.*` of `shared/gateway.ts`). A token lets an external agent's MCP client reach `/p/<project>/mcp` of
 * the projects its person owns, as an agent of theirs that spends as them. It is `pa_<id>_<secret>`: as with devices
 * (`devices.ts`), the id finds the entry and only the sha256 of the 32-byte secret is kept, so the file opens nothing.
 *
 * Each person makes, lists and revokes their own; the owner lists and revokes anyone's. A token is made from the
 * desktop app's main process (`Caller.shell`), after its native confirmation, or from a page of the server
 * (`Caller.page`), which confirms it in the page that page code could click: such a token holds `PAGE_TOKEN_DAYS` at
 * most and, when it may run, carries an allowance, and the person's other devices are told of it. An account holds at
 * most 10 tokens that have not expired.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { TokenRequest } from '../shared/admin'
import { inPlaceOf, type AgentMode, type ModeSet } from '../shared/agentMode'
import { ROLES, type Principal, type Scope } from '../shared/auth'
import { AGENT_SCOPES, PAGE_TOKEN_DAYS, UNMARKED, type AgentTokenInfo, type GatewayCall } from '../shared/gateway'
import { KernelError } from '../shared/rpc'
import type { Accounts } from './accounts'
import type { Device } from './devices'
import type { ProjectIndex } from './projects'
import type { Caller, GatewayCaller, GatewayHandlers } from './rpc'
import { listWriter, readList } from './store'

export interface AgentToken extends AgentTokenInfo {
  /** The sha256 of the token's secret, in hex. */
  hash: string
}

export const AGENT_TOKEN_LIMIT = 10
const NO_TOKEN = '没有这个令牌'
const ELSEWHERE = '只能在本服务器的页面或桌面版里创建访问令牌'
const PAGE_TTL_MS = PAGE_TOKEN_DAYS * 24 * 60 * 60 * 1000
/** How often a token's last use is written down at most: an agent makes many requests a minute. */
const TOUCH_MS = 60_000

const TOKEN = /^pa_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/
const sha256 = (text: string) => createHash('sha256').update(text).digest()
const expired = (token: AgentTokenInfo, now: number) => token.expiresAt !== null && now >= token.expiresAt
const shown = ({ hash: _, ...info }: AgentToken): AgentTokenInfo => info

export class AgentTokens {
  readonly #file: string
  readonly #warn: (message: string) => void
  readonly #tokens = new Map<string, AgentToken>()
  readonly #revoked = new Set<(id: string) => void>()
  readonly #changed = new Set<(account: string) => void>()
  readonly #save: () => Promise<void>
  /** Settles when the last use noted is written, for which nobody waits but `close`. */
  #noted = Promise.resolve()

  /** `warn` hears a failed write of when a token was last used, which costs nothing else. */
  constructor(file: string, warn: (message: string) => void) {
    this.#file = file
    this.#warn = warn
    this.#save = listWriter(file, 'tokens', () => [...this.#tokens.values()])
  }

  async load(): Promise<void> {
    for (const token of await readList<AgentToken>(this.#file, 'tokens')) this.#tokens.set(token.id, token)
  }

  /**
   * Makes a token of `account`; the token is in this answer only. Refused when the account holds `AGENT_TOKEN_LIMIT`
   * that have not expired, checked before anything is written.
   */
  async add(
    account: string,
    { name, scopes, ttlMs, limits }: TokenRequest,
    onPage: boolean,
    mode?: AgentMode,
  ): Promise<{ info: AgentTokenInfo; token: string }> {
    const now = Date.now()
    if (this.of(account).filter((token) => !expired(token, now)).length >= AGENT_TOKEN_LIMIT)
      throw new KernelError('refused', `访问令牌已达 ${AGENT_TOKEN_LIMIT} 个：先撤销一个`)
    const id = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('base64url')
    const token: AgentToken = {
      id,
      account,
      name,
      scopes: [...new Set<Scope>(scopes)],
      ...(limits ? { limits } : {}),
      ...(mode ? { mode: { is: mode } } : {}),
      onPage,
      createdAt: now,
      expiresAt: ttlMs === null ? null : now + ttlMs,
      hash: sha256(secret).toString('hex'),
    }
    this.#tokens.set(id, token)
    await this.#save()
    this.#told(account)
    return { info: shown(token), token: `pa_${id}_${secret}` }
  }

  /** The token `token` is, used now; null for one unknown, revoked or expired. */
  verify(token: string): AgentTokenInfo | null {
    const [, id, secret] = TOKEN.exec(token) ?? []
    const held = id === undefined ? undefined : this.#tokens.get(id)
    if (!held || secret === undefined || !timingSafeEqual(sha256(secret), Buffer.from(held.hash, 'hex'))) return null
    const now = Date.now()
    if (expired(held, now)) return null
    if (held.lastSeen === undefined || now - held.lastSeen >= TOUCH_MS) {
      held.lastSeen = now
      this.#noted = this.#save().catch((error: unknown) =>
        this.#warn(`could not note when agent token ${id} was last used: ${String(error)}`),
      )
      this.#told(held.account)
    }
    return shown(held)
  }

  /** The tokens of `account`, newest first, expired ones too: their person sees them and revokes them. */
  of(account: string): AgentTokenInfo[] {
    return [...this.#tokens.values()]
      .filter((token) => token.account === account)
      .map(shown)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): AgentTokenInfo | undefined {
    const token = this.#tokens.get(id)
    return token && shown(token)
  }

  /** Has token `id` of `account` go by `mode`, kept with it with `keep`; answers its name and the mode it may have. */
  async setMode(account: string, id: string, mode: ModeSet | null, keep: boolean): Promise<{ name: string; mode: ModeSet | null }> {
    const token = this.#own(account, id)
    const allowed = mode && bounded(mode, token)
    if (keep && allowed) await this.#change(token, { mode: inPlaceOf(allowed, token.mode) })
    return { name: token.name, mode: (keep || !allowed ? token.mode : allowed) ?? null }
  }

  /**
   * Has token `id` of `account` reach all there is for one, as far as its person does, keeping its limits, its end and
   * its mode; `onPage`, the device whose page asks, holds it to what a token made there may be.
   */
  async raise(account: string, id: string, onPage?: Pick<Device, 'kind' | 'shell'>): Promise<string> {
    const token = this.#own(account, id)
    const ttlMs = token.expiresAt === null ? null : token.expiresAt - Date.now()
    if (onPage) boundedOnPage({ ...token, scopes: AGENT_SCOPES, ttlMs }, onPage)
    // Whoever saw it on a page may hold it by now, however it was made.
    await this.#change(token, { scopes: [...AGENT_SCOPES], ...(onPage ? { onPage: true } : {}) })
    return token.name
  }

  /** Has token `id` of `account` stay stopped since `at`, until null lets it go on; answers its name. */
  async setStopped(account: string, id: string, at: number | null): Promise<string> {
    const token = this.#own(account, id)
    await this.#change(token, { stoppedAt: at ?? undefined, ...(at === null ? {} : { lastStop: at }) })
    return token.name
  }

  #own(account: string, id: string): AgentToken {
    const token = this.#tokens.get(id)
    if (token?.account !== account) throw new KernelError('not-found', NO_TOKEN)
    return token
  }

  /** Has `token` hold `change`, and as before again when that cannot be saved. */
  async #change(
    token: AgentToken,
    change: Partial<Pick<AgentToken, 'mode' | 'stoppedAt' | 'lastStop' | 'scopes' | 'onPage'>>,
  ): Promise<void> {
    const { mode, stoppedAt, lastStop, scopes, onPage } = token
    Object.assign(token, change)
    await this.#save().catch((error: unknown) => {
      Object.assign(token, { mode, stoppedAt, lastStop, scopes, onPage })
      throw error
    })
    this.#told(token.account)
  }

  /** Revokes a token; whoever listens with `onRevoke` hears it at once, before it is saved. */
  async revoke(id: string): Promise<void> {
    const token = this.#tokens.get(id)
    if (!token) throw new KernelError('not-found', NO_TOKEN)
    this.#tokens.delete(id)
    for (const listener of this.#revoked) listener(id)
    this.#told(token.account)
    await this.#save()
  }

  onRevoke(listener: (id: string) => void): () => void {
    this.#revoked.add(listener)
    return () => this.#revoked.delete(listener)
  }

  /**
   * Calls `listener` with the account whose tokens changed: one made or revoked, or its last use noted, which is at
   * most once a minute a token.
   */
  onChange(listener: (account: string) => void): () => void {
    this.#changed.add(listener)
    return () => this.#changed.delete(listener)
  }

  /** Settles once nothing more is written to the file. */
  close(): Promise<void> {
    return this.#noted
  }

  #told(account: string): void {
    for (const listener of this.#changed) listener(account)
  }
}

/**
 * `mode` as `token` may have it. One made on a page, which page code or someone else may hold, goes by 全部放行 for a
 * time only, and never past its own end. One from before it was noted where a token is made counts as made on a page
 * when it lasts no longer than those do.
 */
function bounded(mode: ModeSet, { onPage, createdAt, expiresAt }: AgentToken): ModeSet {
  const paged = onPage ?? (expiresAt !== null && expiresAt - createdAt <= PAGE_TTL_MS)
  if (mode.is !== 'bypass' || !paged) return mode
  if (mode.until === undefined) throw new KernelError('invalid', '在浏览器里创建的访问令牌只能限时全部放行')
  return { ...mode, until: Math.min(mode.until, expiresAt ?? mode.until) }
}

/** The scopes `token` has by now: those it was made with that its person, whose role may have changed, still holds. */
export const agentScopes = (scopes: readonly Scope[], role: 'owner' | 'member'): Scope[] =>
  scopes.filter((scope) => (ROLES[role] as readonly Scope[]).includes(scope))

export type AgentTokenCall = Extract<GatewayCall, `agentTokens.${string}`>

export interface AgentTokenOptions {
  tokens: AgentTokens
  accounts: Pick<Accounts, 'get'>
  projects: Pick<ProjectIndex, 'ownedBy'>
  /** Where the MCP's address starts, when the gateway knows it better than the page (`AgentMcp.origin`). */
  origin(): string | undefined
  /** The mode `account` has their new agents begin with. */
  newMode(account: string): Promise<AgentMode | undefined>
  /** Tells `account`'s devices other than `device` that the token `name` was made on it, or `raised` to 「全部」. */
  made(account: string, device: Pick<Device, 'id' | 'name'>, name: string, raised?: true): void
  log(line: string): void
}

/**
 * Refuses a token a page asks for unless it is the gateway's own page, and the token stops working within
 * `PAGE_TOKEN_DAYS`, when it may run carries an allowance, and never asks its own client: a page-made token taken
 * by someone else would otherwise approve its own spending past the allowance.
 */
function fromPage(token: PageToken, caller: Caller): void {
  if (!caller.page) throw new KernelError('forbidden', ELSEWHERE)
  boundedOnPage(token, caller.device)
}

type PageToken = { ttlMs: number | null; scopes: readonly Scope[]; limits?: Principal['limits'] | undefined }

function boundedOnPage({ ttlMs, scopes, limits }: PageToken, { kind, shell }: Pick<Device, 'kind' | 'shell'>): void {
  const why = (words: string) => new KernelError('invalid', kind === 'desktop' && !shell ? UNMARKED : words)
  if (ttlMs === null || ttlMs > PAGE_TTL_MS) throw why(`在浏览器里创建的访问令牌最长 ${PAGE_TOKEN_DAYS} 天有效`)
  if (scopes.includes('run') && !limits?.allowance) throw why('在浏览器里创建可生成的访问令牌要设额度')
}

export function agentTokenHandlers(o: AgentTokenOptions): Pick<GatewayHandlers, AgentTokenCall> {
  /** Whether `caller` may see and revoke the tokens of `account`: their own, or anyone's for the owner. */
  const reaches = (caller: GatewayCaller, account: string) =>
    caller.account.id === account || (caller.account.role === 'owner' && (!caller.agent || caller.agent.scopes.includes('admin')))
  return {
    'agentTokens.create': async (request, caller) => {
      if (!caller.agent && !caller.shell) fromPage(request, caller)
      const { account, agent } = caller
      if (
        agentScopes(request.scopes, account.role).length < request.scopes.length ||
        (agent && request.scopes.some((s) => !agent.scopes.includes(s)))
      )
        throw new KernelError('forbidden', '访问令牌的权限不能超过你自己的权限')
      const { info, token } = await o.tokens.add(account.id, request, !caller.shell && !agent, await o.newMode(account.id))
      const by = agent ? 'an agent' : caller.shell ? 'the desktop app' : 'a page'
      o.log(`made the agent token ${info.id} of ${account.id} on ${by}, ${info.scopes.join(', ')}`)
      o.made(account.id, caller.agent ? caller.agent : caller.device, info.name)
      const origin = o.origin()
      const projects = o.projects.ownedBy(account.id).map(({ id, name }) => ({ id, name, path: `/p/${id}/mcp` }))
      return { token, info, mcp: { ...(origin && { origin }), projects } }
    },
    'agentTokens.list': (account, caller) => {
      const whose = account ?? caller.account.id
      // Another person's tokens are no business of a member's; it says no more than that there is no such account.
      if (!reaches(caller, whose) || !o.accounts.get(whose)) throw new KernelError('not-found', '没有这个成员')
      return o.tokens.of(whose)
    },
    'agentTokens.raise': async (id, caller) => {
      const { account, device, agent } = caller
      if (agent && agentScopes(AGENT_SCOPES, account.role).some((scope) => !agent.scopes.includes(scope)))
        throw new KernelError('forbidden', '访问令牌的权限不能超过你自己的权限')
      if (!agent && !caller.shell && !caller.page) throw new KernelError('forbidden', ELSEWHERE)
      // Its own dialog confirms it there, which code of a plugin in the page would go past.
      if (!caller.shell && device?.shell)
        throw new KernelError('forbidden', '把权限改为「全部」要在桌面应用的系统对话框里确认。没有出现对话框时，请更新桌面应用')
      const name = await o.tokens.raise(account.id, id, caller.shell ? undefined : device)
      o.log(`let the agent token ${id} of ${account.id} reach all it may`)
      o.made(account.id, caller.agent ? caller.agent : caller.device, name, true)
    },
    'agentTokens.revoke': async (id, caller) => {
      const token = o.tokens.get(id)
      if (!token || !reaches(caller, token.account)) throw new KernelError('not-found', NO_TOKEN)
      await o.tokens.revoke(id)
      o.log(`revoked the agent token ${id} of ${token.account}`)
    },
  }
}
