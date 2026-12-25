/** Gateway actions for agents. A project kernel cannot name an account, choose its scopes or borrow a worker request. */
import { randomUUID } from 'node:crypto'
import type { Json } from '@picreation/plugin-api'
import { requireScope } from '../auth'
import type { GatewayAsks } from '../gatewayLink'
import { GATEWAY_CALLS } from '../shared/gateway'
import { KernelError, parseArgs } from '../shared/rpc'
import { needsPersonalForm } from '../shared/view'
import { isReadPlumbing } from '../tools/readPlumbing'
import type { Accounts } from './accounts'
import { agentScopes, type AgentTokens } from './agentTokens'
import { LAPSE_MS, type Device, type Devices } from './devices'
import { scopesIn, type ProjectEntry, type ProjectIndex } from './projects'
import { dispatchGateway, type GatewayCaller, type GatewayHandlers } from './rpc'

const refused = () => new KernelError('forbidden', '无权替其他成员操作这个项目')

interface Access {
  accounts: Pick<Accounts, 'get'>
  devices: Pick<Devices, 'get'>
  tokens: Pick<AgentTokens, 'get'>
  projects: Pick<ProjectIndex, 'get'>
}

export class AgentActions {
  readonly #access: Access
  readonly #requests = new Map<string, { project: string; token: string }>()
  // A turn outlives its prompt's HTTP response, but not a revoked device or a project the account can no longer edit.
  readonly #prompts = new WeakMap<Device, WeakMap<ProjectEntry, string>>()

  constructor(access: Access) {
    this.#access = access
  }

  prompt(project: ProjectEntry, device: Device): string {
    const active = this.#prompts.get(device) ?? new WeakMap<ProjectEntry, string>()
    this.#prompts.set(device, active)
    const ticket = active.get(project) ?? randomUUID()
    active.set(project, ticket)
    return ticket
  }

  /** An external agent's ticket lasts exactly as long as its authenticated request. */
  open(project: string, token: string) {
    const ticket = randomUUID()
    this.#requests.set(ticket, { project, token })
    return { ticket, close: () => this.#requests.delete(ticket) }
  }

  #caller(project: ProjectEntry, ticket: string, id?: string): GatewayCaller {
    const { accounts, devices, tokens, projects } = this.#access
    if (!ticket || projects.get(project.id) !== project) throw refused()
    if (id !== undefined) {
      const device = devices.get(id)
      if (
        !device ||
        device.kind === 'extension' ||
        Date.now() - device.lastSeen >= LAPSE_MS ||
        this.#prompts.get(device)?.get(project) !== ticket
      )
        throw refused()
      const account = accounts.get(device.account)
      if (!account || account.disabled || account.archived) throw refused()
      const scopes = scopesIn(project, account)
      if (!scopes.includes('edit')) throw refused()
      return {
        account,
        agent: { id: `agent:${account.id}`, name: '内置 Agent', kind: 'agent', scopes, createdAt: device.createdAt, expiresAt: null },
      }
    }
    const request = this.#requests.get(ticket)
    if (!request || request.project !== project.id) throw refused()
    const token = tokens.get(request.token)
    if (
      !token ||
      token.account !== project.owner ||
      token.stoppedAt !== undefined ||
      (token.expiresAt !== null && Date.now() >= token.expiresAt)
    )
      throw refused()
    const account = accounts.get(token.account)
    if (!account || account.disabled || account.archived) throw refused()
    const { id: tokenId, name, createdAt, expiresAt } = token
    return { account, agent: { id: tokenId, name, kind: 'agent', createdAt, expiresAt, scopes: agentScopes(token.scopes, account.role) } }
  }

  async answer(
    project: ProjectEntry,
    { ticket, device, name, args }: GatewayAsks['agentAction']['ask'],
    handlers: GatewayHandlers,
  ): Promise<Json> {
    const caller = this.#caller(project, ticket, device)
    if (!Object.hasOwn(GATEWAY_CALLS, name)) throw refused()
    if (name === 'devices.pairStart' || name === 'devices.approve' || name === 'devices.reject') throw refused()
    const { said } = GATEWAY_CALLS[name]
    if ('plumbing' in said && !isReadPlumbing('gateway', name)) throw refused()
    // Check the live ticket and grants, but never issue a one-time secret to a project kernel.
    if (needsPersonalForm(name)) {
      const { agent } = caller
      if (!agent) throw refused()
      requireScope(agent, GATEWAY_CALLS[name].scope)
      const [value] = parseArgs(GATEWAY_CALLS[name], args)
      if (typeof value !== 'string') {
        if (value.scopes.some((scope) => !agent.scopes.includes(scope)))
          throw new KernelError('forbidden', '访问令牌的权限不能超过你自己的权限')
      } else if (name === 'members.reinvite') {
        const member = this.#access.accounts.get(value)
        if (member?.role !== 'member' || member.archived) throw new KernelError('not-found', '没有这个成员')
      }
      return null
    }
    const result = await dispatchGateway(name, args, caller, handlers)
    return (result ?? null) as Json
  }
}
