import type { AgentService } from '../agentService'
import { accountOf, originOf, OWNER } from '../auth'
import { ownersOnly } from '../jail'
import type { KernelParts } from '../parts'
import { isAgent } from '../questions'
import { agentKey, type AgentStandings } from '../agentModes'
import { BUILTIN, MODE_NAMES, modeNow, type ModeSet } from '../shared/agentMode'
import type { Session } from '../session'
import type { Principal } from '../shared/auth'
import type { agentCalls } from '../shared/calls/agent'
import { KernelError, type Handlers } from '../shared/rpc'

/** An agent is stopped by the person it is of and by the project's owner, never by an agent, which could let itself go on. */
function mayStop(account: string | undefined, principal: Principal | undefined): void {
  if (principal?.kind === 'agent') throw new KernelError('forbidden', '只有人能停止或继续 Agent')
  if ((account ?? OWNER) !== accountOf(principal)) ownersOnly(principal, '停止别人的 Agent')
}

/** Each caller's logins are their own account's, as is the agent's state they are shown. */
export function agentRoutes(
  agent: AgentService,
  { ownActivity, live, current, persons }: Pick<KernelParts, 'ownActivity' | 'live' | 'current' | 'persons'>,
  standings: AgentStandings,
  /** The open project, if any is. */
  open: () => Session | null,
  /** Tells the person's other devices that their agent `name` was set to 全部放行. */
  letLoose: (principal: Principal | undefined, name: string) => Promise<unknown> | undefined,
): Handlers<typeof agentCalls> {
  return {
    stopAgent(id, ctx) {
      mayStop(live.ownerOf(id), ctx.principal)
      return live.stop(id, originOf(ctx.principal))
    },
    resumeAgent(id, ctx) {
      mayStop(live.ownerOf(id), ctx.principal)
      return live.resume(id, originOf(ctx.principal))
    },
    async setAgentMode({ agent, mode, here, forMs }, { principal }) {
      const account = accountOf(principal)
      const own = agent === BUILTIN
      const wanted: ModeSet | null = mode && { is: mode, ...(forMs === undefined ? {} : { until: Date.now() + forMs }) }
      const key = agentKey({ actor: own ? 'agent:' : `external:${agent}`, account })
      const held = own ? { name: '内置 Agent', mode: wanted } : await standings.setMode(account, agent, wanted, !here)
      if (here) {
        const { modes } = current()
        if (!modes) throw new KernelError('unavailable', '没有打开的项目')
        await modes.set(key, held.mode)
      } else if (own && wanted) await persons.patch(account, { preferences: { agentMode: wanted } })
      const project = open()
      const now = modeNow(project?.modes?.of(key)) ?? modeNow(held.mode ?? undefined)
      // What it need not ask any more it does when it calls again.
      if (now) await project?.questions?.withdraw(({ who }, line) => isAgent(who, key) && !line.modes.includes(now))
      await ownActivity.record(
        principal,
        [{ field: `agentMode.${agent}`, title: held.name, after: { value: held.mode ? MODE_NAMES[held.mode.is] : '跟随 Agent' } }],
        `切换「${held.name}」的模式`,
      )
      if (held.mode?.is === 'bypass') await letLoose(principal, held.name)
    },
    async agentLogin(provider, type, ctx) {
      const title = await agent.login(provider, type, ctx)
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title, secret: 'replaced' }], '登录')
    },
    async agentLogout(provider, ctx) {
      const title = await agent.logout(provider, accountOf(ctx.principal))
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title, secret: 'removed' }], '退出登录')
    },
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: (ctx) => agent.state(accountOf(ctx.principal)),
  }
}
