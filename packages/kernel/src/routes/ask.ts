import { accountOf, refusal } from '../auth'
import type { KernelParts } from '../parts'
import type { askCalls } from '../shared/calls/ask'
import { KernelError, type Handlers } from '../shared/rpc'

export function askRoutes({ asks, current }: Pick<KernelParts, 'asks' | 'current'>): Handlers<typeof askCalls> {
  return {
    answerAsk(id, reply, ctx) {
      if (ctx.principal?.kind === 'agent') throw new KernelError('forbidden', '只有人能回答 Agent 的询问')
      return asks.answer(id, reply, ctx.client, ctx.principal)
    },
    async answerQuestion(id, reply, ctx) {
      const { principal } = ctx
      // An agent would be saying yes to itself.
      if (principal?.kind === 'agent') throw new KernelError('forbidden', '只有人能回答 Agent 的询问')
      const { questions } = current()
      if (!questions) throw new KernelError('not-found', '这个询问已经结束')
      await questions.answer(id, reply, {
        account: accountOf(principal),
        admin: refusal(principal, 'admin') === null,
        // A paired device is its token; at a server, or this computer, the person is.
        on: principal?.device?.name ?? (principal?.kind === 'device' ? principal.name : undefined),
        by: ctx,
      })
    },
  }
}
