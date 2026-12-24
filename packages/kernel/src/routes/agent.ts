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
