import type { AgentService } from '../agentService'
import { accountOf } from '../auth'
import type { agentCalls } from '../shared/calls/agent'
import type { Handlers } from '../shared/rpc'

/** Each caller's logins are their own account's, as is the agent's state they are shown. */
export function agentRoutes(agent: AgentService): Handlers<typeof agentCalls> {
  return {
    agentAbort: (ctx) => agent.abort(ctx),
    agentLogin: (provider, type, ctx) => agent.login(provider, type, ctx),
    agentLogout: (provider, ctx) => agent.logout(provider, accountOf(ctx.principal)),
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: (ctx) => agent.state(accountOf(ctx.principal)),
  }
}
