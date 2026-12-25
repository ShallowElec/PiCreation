import type { KernelParts } from '../parts'
import type { askCalls } from '../shared/calls/ask'
import type { Handlers } from '../shared/rpc'

export function askRoutes({ asks }: Pick<KernelParts, 'asks'>): Handlers<typeof askCalls> {
  return {
    answerAsk: (id, reply, ctx) => asks.answer(id, reply, ctx.client, ctx.principal),
  }
}
