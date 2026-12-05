import type { AgentService } from '../agentService'
import type { Personal } from '../personal'
import type { agentCalls } from '../shared/calls/agent'
import type { Handlers } from '../shared/rpc'

/** `personal` shows the agent's state to each caller as the `agent` channel does. */
export function agentRoutes(agent: AgentService, personal: Personal): Handlers<typeof agentCalls> {
  return {
    agentAbort: (ctx) => agent.abort(ctx),
    agentLogin: (provider, type, ctx) => agent.login(provider, type, ctx.client),
    agentLogout: (provider) => agent.logout(provider),
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: async (ctx) => personal('agent', await agent.state(), { principal: ctx.principal, client: ctx.client }),
  }
}
