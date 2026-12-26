import type { AgentService } from '../agentService'
import { accountOf, originOf, OWNER } from '../auth'
import { ownersOnly } from '../jail'
import type { KernelParts } from '../parts'
import type { SetMode } from '../modeSetter'
import type { ModeSet } from '../shared/agentMode'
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
  { ownActivity, live }: Pick<KernelParts, 'ownActivity' | 'live'>,
  setAgentMode: SetMode,
  modesHere: (principal: Principal | undefined, agents: string[]) => Record<string, ModeSet>,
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
    setAgentMode: ({ forMs, ...request }, { principal }) =>
      setAgentMode(principal, { ...request, ...(forMs === undefined ? {} : { until: Date.now() + forMs }) }),
    agentModesHere: (agents, { principal }) => modesHere(principal, agents),
    async agentLogin(provider, type, ctx) {
      const title = await agent.login(provider, type, ctx)
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title, secret: 'replaced' }], '登录')
    },
    async agentLogout(provider, ctx) {
      const title = await agent.logout(provider, accountOf(ctx.principal))
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title, secret: 'removed' }], '退出登录')
    },
    agentLayout: (request, ctx) => agent.layout(request, ctx),
    agentLayoutAbort: (id, ctx) => agent.abortLayout(id, ctx),
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: (ctx) => agent.state(accountOf(ctx.principal)),
  }
}
