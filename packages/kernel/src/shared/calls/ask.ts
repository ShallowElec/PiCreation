/** Calls that answer the kernel's questions; the questions themselves reach pages on the `asks` and `questions` channels. */
import { z } from 'zod'
import { askReplySchema } from '../ask'
import { questionReplySchema } from '../question'
import { call, type CallTable } from '../rpc'

export const askCalls = {
  /**
   * Answers a waiting question for the page that calls. The first answer ends it; refused when the question is for
   * another page, already over, or the values do not fit its fields (it then keeps waiting).
   */
  answerAsk: call({ scope: 'edit', spending: '发送' }, z.string(), askReplySchema).returns({
    title: '回答询问',
    at: 'agent',
    risks: ['rights'],
    undo: 'none',
    note: '批准或拒绝只能由人决定',
  }),
  /**
   * Answers lines of a question an agent waits for (`AgentQuestion`), from any page of its person's. Each is answered
   * once; refused when the question was withdrawn meanwhile.
   */
  answerQuestion: call({ scope: 'edit', spending: '发送' }, z.string(), questionReplySchema).returns({
    title: '回答 Agent 的询问',
    at: 'agent',
    risks: ['rights'],
    undo: 'none',
    note: '批准或拒绝只能由人决定',
  }),
} satisfies CallTable
