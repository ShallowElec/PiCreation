/** Calls of the built-in agent; what it does reaches the pages on the `agent` channel, its questions on `asks`. */
import { z } from 'zod'
import type { AgentRecovery, AgentState, Begun } from '../agent'
import { exportIntentDecisionSchema } from '../exportIntent'
import { reviewTargetSchema, reviewNoteSchema, reviewSubmissionSchema, type ReviewHistory } from '../reviewArchive'
import { assistSchema, type Assistance } from '../filmCreation'
import { deskActionSchema, type CutDesk, type CutPreview, type DeskResult } from '../cutDesk'
import { directionRefs, maxDirectionCalls, type DirectionResult } from '../directionEvidence'
import type { Finding } from '../finish'
import type { WorkedOn } from '../takes'
import { modeRequestSchema, type ModeSet } from '../agentMode'
import { learningChangeSchema, type LearningState } from '../learning'
import { PICTURE_ID } from '../mediaId'
import { pointedSchema } from '../pointed'
import type { Region } from '../regions'
import { call, type CallTable } from '../rpc'
import type { TalkTurn } from '../talk'
import { outputOptions, saved } from './film'

export const MODES_BATCH = 100

const consent = {
  id: z.string().regex(/^[0-9a-f]{32}$/),
  provider: z.string().min(1),
  model: z.string().min(1),
}
const continuity = saved.extend({ ...consent, rev: z.int().nonnegative(), range: outputOptions.shape.range.unwrap() })
export type ContinuityRequest = z.infer<typeof continuity>
const direction = continuity.extend({
  confirmed: z.literal(true),
  billing: z.enum(['metered', 'plan']),
  cap: z.strictObject({ amount: z.number().positive(), currency: z.literal('USD') }),
  script: z.boolean(),
  refs: directionRefs,
  maxCalls: z.int().min(1).max(maxDirectionCalls),
})
export type DirectionRequest = z.infer<typeof direction>
const filmAssist = saved.extend({ ...consent, rev: z.int().nonnegative(), task: assistSchema })
export type FilmAssistRequest = z.infer<typeof filmAssist>

const layout = z
  .strictObject({
    ...consent,
    width: z.int().min(64).max(4096),
    height: z.int().min(64).max(4096),
    prompt: z.string().trim().max(4000),
    asset: z.string().regex(PICTURE_ID, '请选择项目中的图片').optional(),
  })
  .refine(({ prompt, asset }) => !!prompt || !!asset, '请描述画面或选择一张图片')
export type LayoutRequest = z.infer<typeof layout>

/** The most characters of one translation: past them a model's reply may be cut off before its end. */
export const MAX_TRANSLATED = 20_000
const translate = z
  .strictObject({ ...consent, texts: z.array(z.string().trim().min(1)).min(1) })
  .refine(({ texts }) => texts.join('').length <= MAX_TRANSLATED, '提示词太长，请减少选中的图片')
export type TranslateRequest = z.infer<typeof translate>

const id = z.string().min(1).max(512)
const cancelReview = (title: string) =>
  ({ title: `取消${title}`, at: 'film', risks: ['interrupt'], undo: 'none', note: '已经发送的请求仍可能计费' }) as const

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
  /** Stop or release only the exact active turn, never a later one on the same page. */
  agentAbort: call('edit', id).returns({
    title: '停止这一轮',
    at: 'agent',
    risks: ['interrupt'],
    undo: 'none',
    note: '已经提交的生成仍会继续，可能计费',
  }),
  agentPause: call({ scope: 'edit', spending: '发送' }, id, z.boolean()).returns({
    title: '暂停或继续这一轮',
    at: 'agent',
    risks: ['interrupt', 'money', 'send'],
    undo: 'again',
    note: '在下一步前暂停，继续后可能向模型发送请求并计费',
  }),
  agentCutDesk: call('edit', id, id).returns<CutDesk>({ plumbing: 'The edits visible to the requesting page' }),
  agentCutPreview: call('edit', id, id, id, z.int().nonnegative()).returns<CutPreview>({ plumbing: 'A specific edit before and after' }),
  agentCutDecide: call({ scope: 'edit', spending: '发送' }, deskActionSchema).returns<DeskResult>({
    title: '采用或还原剪辑改动',
    at: 'film',
    risks: ['money', 'send'],
    undo: 'step',
    note: '决定会释放等待中的任务，补充指令会发给模型，可能计费',
  }),
  agentReviewHistory: call('edit', reviewTargetSchema).returns<ReviewHistory>({ plumbing: 'Private notes and decisions on this cut' }),
  agentReviewPreview: call('edit', reviewTargetSchema, id).returns<CutPreview>({ plumbing: 'A snapshot from the reviewer’s archive' }),
  agentReviewNote: call('edit', reviewNoteSchema).returns<ReviewHistory>({
    title: '添加或删除仅自己可见的批注',
    at: 'film',
    risks: ['purge'],
    undo: 'none',
    note: '批注仅保存在本机，删除后无法找回',
  }),
  agentReviewSend: call({ scope: 'own', spending: '发送' }, reviewSubmissionSchema).returns<{ turn: string; history: ReviewHistory }>({
    title: '按批注修改剪辑',
    at: 'film',
    risks: ['money', 'send'],
    undo: 'none',
    note: '把选中的批注发送给确认的模型，可能计费；剪辑改动仍需确认',
  }),
  agentContinuity: call({ scope: 'edit', spending: '发送' }, continuity).returns<{
    findings: Finding[]
    notices: string[]
    workedOn?: WorkedOn
  }>({
    title: '检查画面连续性',
    at: 'film',
    risks: ['money', 'send'],
    undo: 'none',
    note: '向指定模型发送所选范围内的画面缩略图，可能计费',
  }),
  agentContinuityAbort: call('edit', consent.id).returns(cancelReview('画面检查')),
  agentDirection: call({ scope: 'edit', spending: '发送' }, direction).returns<DirectionResult>({
    title: '小派看画面',
    at: 'film',
    risks: ['money', 'send'],
    undo: 'none',
    note: '按确认的范围、素材和请求次数向指定模型发送审片证据，可能计费',
  }),
  agentDirectionAbort: call('edit', consent.id).returns(cancelReview('看画面')),
  agentFilmAssist: call({ scope: 'edit', spending: '发送' }, filmAssist).returns<Assistance>({
    title: '剪辑辅助',
    at: 'film',
    risks: ['money', 'send'],
    undo: 'none',
    note: '向指定模型发送所选内容，画面检索会发送缩略图，可能计费',
  }),
  agentFilmAssistAbort: call('edit', consent.id).returns(cancelReview('剪辑辅助')),
  agentExportDecision: call('own', exportIntentDecisionSchema).returns({
    title: '确认或撤回成片意图',
    at: 'film',
    risks: [],
    undo: 'again',
  }),
  agentLearning: call('edit', id).returns<LearningState>({ plumbing: 'Private memories and skills of this token holder and project' }),
  agentLearn: call('edit', id, z.int().nonnegative(), learningChangeSchema).returns<LearningState>({
    title: '管理小派的记忆与技能',
    at: 'agent',
    risks: ['send', 'overwrite', 'purge'],
    undo: 'none',
    note: '开启后，对话时会把相关内容发给所选模型。删除后无法恢复',
  }),
  agentRecoveries: call('edit', id).returns<AgentRecovery[]>({ plumbing: 'Interrupted tasks of this token holder and project' }),
  agentResume: call({ scope: 'edit', spending: '发送' }, id, id).returns<{ turn: string }>({
    title: '继续中断的任务',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '会把原始指令与已保存进度发给确认的模型，可能计费',
  }),
  agentDiscard: call('edit', id, id).returns({
    title: '放弃续作',
    at: 'agent',
    risks: ['purge'],
    undo: 'none',
    note: '删除本机的续作指令与进度，不影响已完成的改动',
  }),
  /** One draft, outside the conversation. Only pass an asset after consent to send it to this provider and model. */
  agentLayout: call({ scope: 'edit', spending: '发送' }, layout).returns<{ prompt: string; regions: Region[] }>({
    title: '规划画面布局',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '向选定模型发送描述或确认过的图片缩略图，可能计费。只返回草案，不改动画布',
  }),
  agentLayoutAbort: call('edit', consent.id).returns({
    title: '取消布局规划',
    at: 'agent',
    risks: ['interrupt'],
    undo: 'none',
    note: '已经发送的请求仍可能计费',
  }),
  /** The prompts in English, in their order, for a model that reads no Chinese. Changes nothing: the page keeps them. */
  agentTranslate: call({ scope: 'edit', spending: '发送' }, translate).returns<string[]>({
    title: '翻译提示词',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '向选定模型发送提示词，可能计费',
  }),
  agentTranslateAbort: call('edit', consent.id).returns({
    title: '取消翻译提示词',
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
  /** Deletes the caller's conversation in the project and starts it over; a turn running in it is stopped. */
  agentNew: call('edit').returns({
    title: '清空和小派的对话',
    at: 'agent',
    risks: ['interrupt', 'purge'],
    undo: 'none',
    note: '正在进行的一轮会停止，已保存的记忆与技能会保留',
  }),
  /**
   * Starts a turn on the caller's conversation and answers at once with its id; while a turn of theirs runs, the
   * text steers it instead. With a turn id it can only steer that turn, never start another. Review is a start-only
   * choice; a skipped middle argument arrives as null over JSON. What the words point at goes beside them.
   */
  agentPrompt: call(
    { scope: 'edit', spending: '发送' },
    z.string().trim().min(1).max(4000),
    z.string().min(1).nullish(),
    z.boolean().nullish(),
    pointedSchema.nullish(),
  ).returns<Begun>({
    title: '发送',
    at: 'agent',
    risks: ['money', 'send'],
    undo: 'none',
    note: '文字、选中的图片和它要看的画布内容会发给模型提供商，按用量计费',
  }),
  agentTalk: call('edit', id).returns<TalkTurn[]>({ plumbing: 'The caller’s own conversation in this project' }),
  agentState: call('edit').returns<AgentState>({ plumbing: 'What the page draws the conversation from' }),
} satisfies CallTable
