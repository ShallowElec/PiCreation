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
    agentAbort: (turn, ctx) => agent.abort(ctx, turn),
    agentPause: (turn, paused, ctx) => agent.pause(turn, paused, ctx),
    agentCutDesk: (documentId, turn, ctx) => agent.cutDesk(documentId, turn, ctx),
    agentCutPreview: (documentId, turn, visit, version, ctx) => agent.cutPreview(documentId, turn, visit, version, ctx),
    agentCutDecide: (action, ctx) => agent.cutDecide(action, ctx),
    agentReviewHistory: (target, ctx) => agent.reviewHistory(target, ctx),
    agentReviewPreview: (target, id, ctx) => agent.reviewPreview(target, id, ctx),
    agentReviewNote: (action, ctx) => agent.reviewNote(action, ctx),
    agentReviewSend: (request, ctx) => agent.reviewSend(request, ctx),
    agentLayout: (request, ctx) => agent.layout(request, ctx),
    agentLayoutAbort: (id, ctx) => agent.abortOnce('布局规划', id, ctx),
    agentTranslate: (request, ctx) => agent.translate(request, ctx),
    agentTranslateAbort: (id, ctx) => agent.abortOnce('提示词翻译', id, ctx),
    agentContinuity: (request, ctx) => agent.continuity(request, ctx),
    agentContinuityAbort: (id, ctx) => agent.abortOnce('画面检查', id, ctx),
    agentDirection: (request, ctx) => agent.direction(request, ctx),
    agentDirectionAbort: (id, ctx) => agent.abortOnce('看画面', id, ctx),
    agentFilmAssist: (request, ctx) => agent.filmAssist(request, ctx),
    agentFilmAssistAbort: (id, ctx) => agent.abortOnce('剪辑辅助', id, ctx),
    agentNew: (ctx) => agent.reset(ctx),
    agentPrompt: (text, turn, review, pointed, ctx) =>
      agent.prompt(text, ctx, turn ?? undefined, review ?? undefined, pointed ?? undefined),
    agentExportDecision: (input, ctx) => agent.exportDecision(input, ctx),
    agentLearning: (documentId, ctx) => agent.learning(documentId, ctx),
    agentLearn: (documentId, revision, change, ctx) => agent.learn(documentId, revision, change, ctx),
    agentRecoveries: (documentId, ctx) => agent.recoveries(documentId, ctx),
    agentResume: (documentId, id, ctx) => agent.resume(documentId, id, ctx),
    agentDiscard: (documentId, id, ctx) => agent.discard(documentId, id, ctx),
    agentTalk: (documentId, ctx) => agent.talk(documentId, ctx),
    agentState: (ctx) => agent.state(accountOf(ctx.principal), ctx),
  }
}
