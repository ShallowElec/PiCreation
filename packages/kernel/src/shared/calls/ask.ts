/** Calls that answer the kernel's questions; the questions themselves reach pages on the `asks` channel. */
import { z } from 'zod'
import { askReplySchema } from '../ask'
import { call, type CallTable } from '../rpc'

export const askCalls = {
  /**
   * Answers a waiting question for the page that calls. The first answer ends it; refused when the question is for
   * another page, already over, or the values do not fit its fields (it then keeps waiting).
   */
  answerAsk: call({ scope: 'edit', spending: '发送' }, z.string(), askReplySchema).returns(),
} satisfies CallTable
