/** Calls of the built-in agent; what it does reaches the pages on the `agent` channel, its questions on `asks`. */
import { z } from 'zod'
import type { AgentState } from '../agent'
import { call, type CallTable } from '../rpc'

export const agentCalls = {
  /** Stops the calling page's turn; its runs already started go on, as their money is committed. */
  agentAbort: call('edit').returns({ title: '停止', at: 'agent', risks: ['interrupt'], undo: 'none' }),
  /** Logs the agent in with a provider; what the login asks reaches the calling page as questions. */
  agentLogin: call('own', z.string().min(1), z.enum(['api_key', 'oauth'])).returns({
    title: '登录',
    at: 'settings',
    risks: ['rights'],
    undo: { by: 'agentLogout' },
  }),
  agentLogout: call('own', z.string().min(1)).returns({
    title: '退出',
    at: 'settings',
    risks: ['rights'],
    undo: 'none',
    note: '再次登录要重新填写密钥或在网页上登录',
  }),
  /** Starts the calling page's conversation over; a turn running in it is stopped. */
  agentNew: call('edit').returns({
    title: '开始新对话',
    at: 'agent',
    risks: ['interrupt'],
    undo: 'none',
    note: '正在进行的一轮会停止；界面上还没有这个按钮',
  }),
  /**
   * Starts a turn on the calling page's conversation and answers at once with its id; while the page's turn runs, the
   * text steers it instead. Refused with no provider logged in.
   */
  agentPrompt: call('edit', z.string().trim().min(1).max(4000)).returns<{ turn: string }>({
    title: '发送',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '文字和它要看的画布内容会发给模型提供商，按用量计费',
  }),
  agentState: call('edit').returns<AgentState>({ plumbing: 'What the page draws the conversation from' }),
} satisfies CallTable
