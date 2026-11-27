import type { AgentService } from '../agentService'
import type { agentCalls } from '../shared/calls/agent'
import type { Handlers } from '../shared/rpc'

export function agentRoutes(agent: AgentService): Handlers<typeof agentCalls> {
  return {
    agentAbort: (ctx) => agent.abort(ctx.client),
    agentLogin: (provider, type, ctx) => agent.login(provider, type, ctx.client),
    agentLogout: (provider) => agent.logout(provider),
    agentNew: (ctx) => agent.reset(ctx.client),
    agentPrompt: (text, ctx) => agent.prompt(text, ctx),
    agentState: () => agent.state(),
  }
}
