/** Calls of the built-in agent; what it does reaches the pages on the `agent` channel, its questions on `asks`. */
import { z } from 'zod'
import type { AgentState } from '../agent'
import { call, type CallTable } from '../rpc'

export const agentCalls = {
  /** Stops the calling page's turn; its runs already started go on, as their money is committed. */
  agentAbort: call('edit').returns(),
  /** Logs the agent in with a provider; what the login asks reaches the calling page as questions. */
  agentLogin: call('own', z.string().min(1), z.enum(['api_key', 'oauth'])).returns(),
  agentLogout: call('own', z.string().min(1)).returns(),
  /** Starts the calling page's conversation over; a turn running in it is stopped. */
  agentNew: call('edit').returns(),
  /**
   * Starts a turn on the calling page's conversation and answers at once with its id; while the page's turn runs, the
   * text steers it instead. Refused with no provider logged in.
   */
  agentPrompt: call({ scope: 'edit', spending: '发送' }, z.string().trim().min(1).max(4000)).returns<{ turn: string }>(),
  agentState: call('edit').returns<AgentState>(),
} satisfies CallTable
