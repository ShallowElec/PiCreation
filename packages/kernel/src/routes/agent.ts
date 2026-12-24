import type { AgentService } from '../agentService'
import { accountOf } from '../auth'
import type { KernelParts } from '../parts'
import type { agentCalls } from '../shared/calls/agent'
import type { Handlers } from '../shared/rpc'

/** Each caller's logins are their own account's, as is the agent's state they are shown. */
export function agentRoutes(agent: AgentService, { ownActivity }: Pick<KernelParts, 'ownActivity'>): Handlers<typeof agentCalls> {
  return {
    agentAbort: (ctx) => agent.abort(ctx),
    async agentLogin(provider, type, ctx) {
      await agent.login(provider, type, ctx)
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title: provider, secret: 'replaced' }])
    },
    async agentLogout(provider, ctx) {
      await agent.logout(provider, accountOf(ctx.principal))
      await ownActivity.record(ctx.principal, [{ field: `agentLogin.${provider}`, title: provider, secret: 'removed' }])
    },
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: (ctx) => agent.state(accountOf(ctx.principal)),
  }
}
