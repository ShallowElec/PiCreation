/** Calls of the built-in agent; what it does reaches the pages on the `agent` channel, its questions on `asks`. */
import { z } from 'zod'
import type { AgentState } from '../agent'
import { modeRequestSchema, type ModeSet } from '../agentMode'
import { PICTURE_ID } from '../mediaId'
import type { Region } from '../regions'
import { call, type CallTable } from '../rpc'

export const MODES_BATCH = 100

const layoutId = z.string().regex(/^[0-9a-f]{32}$/)
const layout = z
  .strictObject({
    id: layoutId,
    provider: z.string().min(1),
    model: z.string().min(1),
    width: z.int().min(64).max(4096),
    height: z.int().min(64).max(4096),
    prompt: z.string().trim().max(4000),
    asset: z.string().regex(PICTURE_ID, '请选择项目中的图片').optional(),
  })
  .refine(({ prompt, asset }) => !!prompt || !!asset, '请描述画面或选择一张图片')
export type LayoutRequest = z.infer<typeof layout>

export const agentCalls = {
  /** Stops an agent at work, by its id (`AgentAtWork`): what it does is aborted, its runs are called off, and its later calls refused. */
  stopAgent: call('edit', z.string().min(1)).returns({
    title: '停止 Agent',
    at: 'agent',
    risks: ['interrupt'],
    undo: { by: 'resumeAgent' },
    note: '没做完的生成会取消；已经提交给平台的可能仍会计费',
  }),
  /** Lets an external agent go on that was stopped; what was called off stays so. */
  resumeAgent: call('edit', z.string().min(1)).returns({ title: '让 Agent 继续', at: 'agent', risks: [], undo: { by: 'stopAgent' } }),
  /** How far an agent of the caller's goes by itself, from its next call on; the built-in one's name is `BUILTIN`. */
  setAgentMode: call('own', modeRequestSchema).returns({
    title: '切换 Agent 的模式',
    at: 'agent',
    risks: ['rights'],
    undo: { by: 'setAgentMode' },
  }),
  /** The modes that win over their own in the open project, of those of the caller's agents named that have one. */
  agentModesHere: call('own', z.array(z.string().min(1)).max(MODES_BATCH)).returns<Record<string, ModeSet>>({
    plumbing: 'What the page draws the mode of an agent from that is not at work',
  }),
  /** One draft, outside the conversation. Only pass an asset after consent to send it to this provider and model. */
  agentLayout: call({ scope: 'edit', spending: '发送' }, layout).returns<{ prompt: string; regions: Region[] }>({
    title: '规划画面布局',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '向选定模型发送描述或确认过的图片缩略图，可能计费。只返回草案，不改动画布',
  }),
  agentLayoutAbort: call('edit', layoutId).returns({
    title: '取消布局规划',
    at: 'agent',
    risks: ['interrupt'],
    undo: 'none',
    note: '已经发送的请求仍可能计费',
  }),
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
  agentPrompt: call({ scope: 'edit', spending: '发送' }, z.string().trim().min(1).max(4000)).returns<{ turn: string }>({
    title: '发送',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '文字和它要看的画布内容会发给模型提供商，按用量计费',
  }),
  agentState: call('edit').returns<AgentState>({ plumbing: 'What the page draws the conversation from' }),
} satisfies CallTable
