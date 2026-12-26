/** Personal Colab. Only an explicit reservation or a confirmed picture can request a GPU. */
import { z } from 'zod'
import type { RunLane } from '../api'
import { PICTURE_ID } from '../mediaId'
import type { Worded } from '../reason'
import { call, nodeId, type CallTable } from '../rpc'

/** Where the person accepts Colab's terms, and sees and ends their sessions. */
export const COLAB_URL = 'https://colab.research.google.com/'

/** Google Colab's GPU, where a task confirmed for it waits its turn whatever its picture's own recipe runs on. */
export const COLAB_LANE: RunLane = { id: 'machine:colab', slots: 1 }

/** Whether `run` is such a task. Making its picture again is no retry of it: that runs the recipe, maybe a paid one. */
export const onColab = (run: { lane?: RunLane }): boolean => run.lane?.id === COLAB_LANE.id

export const COLAB_GPUS = ['T4', 'L4', 'G4', 'A100', 'H100'] as const
export type ColabGpu = (typeof COLAB_GPUS)[number]

export const COLAB_MIN_RETRY_SECONDS = 5
const plan = z.strictObject({
  gpu: z.enum(COLAB_GPUS),
  startAt: z.int().positive().optional(),
  /** Omitted for automatic backoff; otherwise wait this long after each confirmed refusal. */
  retrySeconds: z.int().min(COLAB_MIN_RETRY_SECONDS).optional(),
})
export type ColabPlan = z.infer<typeof plan>

/** Only locally named GPU sessions. The id binds the account, name and runtime without exposing its endpoint. */
export interface ColabSession {
  id: string
  name: string
  gpu: ColabGpu
  busy: boolean
}

export interface ColabAccount {
  email: string
  sessions: ColabSession[]
  balance?: number
  rate?: number
  warning?: string
}

/** A borrowed VM is only detached. Only leases we created have release deadlines. */
export interface ColabVm {
  id: string
  name: string
  gpu: ColabGpu
  owned: boolean
  expiresAt?: number
  idleAt?: number
}

export interface ColabWait {
  id: string
  gpu: ColabGpu
  kind: 'task' | 'reserve'
  attempt: number
  nextAt?: number
  until: number
}

/** A GPU a task holds, from its start on, when it only means to ask for one. */
export interface ColabHeld {
  /** The task, as `ColabStatus.pending` names it. */
  id: string
  /** When the task began, in epoch milliseconds; not told of one an earlier run of the app left held. */
  since?: number
  /** A pending plan must be cancelled before leaving the desktop, even before it has a GPU. */
  waiting?: true
  reserved?: true
  running?: true
  /** It is being given back. */
  releasing?: true
  /** Asking for it went wrong, and Colab may still give it: it asks again until that is over, which takes minutes. */
  confirming?: true
}

/** A GPU an ended task was not seen to give back. */
export interface ColabPending {
  /** The local task's own id, never a Google credential. */
  id: string
  /** Why the last try could not tell whether it was given back: whether it still runs is then for the person to see. */
  error?: string
}

export interface ColabStatus {
  available: boolean
  added: boolean
  name: string
  cli: 'ready' | 'missing' | 'unsupported' | 'login' | 'unknown'
  version?: string
  /** Why the CLI cannot be used. */
  message?: string
  /** What the system said of `message`, for 「详情」. */
  detail?: string
  pending: ColabPending[]
  /** Why `pending` could not be told: an ended task may have left a GPU all the same. */
  unread?: Worded
  /** The next task waits for one of `pending`, or until that can be told; one whose record is damaged holds up none. */
  blocked?: true
  held: ColabHeld[]
  busy: boolean
  account?: ColabAccount
  vm?: ColabVm
  waiting?: ColabWait
  failure?: string
}

export interface ColabPreview {
  id: string
  node: string
  asset: string
  prompt: string
  seed: number
  plan?: ColabPlan
  vm?: ColabVm
}

export const colabCalls = {
  colabStatus: call('admin', z.boolean()).returns<ColabStatus>({ title: '检查 Google Colab', at: 'engines', risks: [], undo: 'look' }),
  colabConfigure: call('admin', z.string().trim().min(1).max(80).nullable()).returns<ColabStatus>({
    title: '添加或移除 Colab',
    at: 'engines',
    risks: [],
    undo: 'again',
  }),
  colabLogin: call('admin').returns<ColabStatus>({
    title: '登录 Google Colab',
    at: 'engines',
    risks: ['rights'],
    undo: 'none',
    note: '在浏览器中登录 Google，凭据由本机 Colab CLI 管理',
  }),
  colabRefresh: call('admin').returns<ColabStatus>({
    title: '刷新 Colab 账号和虚拟机',
    at: 'engines',
    risks: ['send'],
    undo: 'look',
  }),
  colabBind: call('admin', z.string().min(1).max(128).nullable()).returns<ColabStatus>({
    title: '绑定或解绑 Colab 虚拟机',
    at: 'engines',
    risks: ['rights'],
    undo: 'again',
    note: '只绑定本机 Colab CLI 已命名的 GPU 会话，解绑不关机',
  }),
  colabReserve: call({ scope: 'admin', spending: '运行' }, plan).returns<ColabStatus>({
    title: '预约 Colab GPU',
    at: 'engines',
    risks: ['money'],
    undo: { by: 'colabRelease' },
    note: '分配后开始消耗额度，空闲 10 分钟或累计 60 分钟释放',
  }),
  colabPreview: call('admin', nodeId, z.string().regex(PICTURE_ID), plan.optional()).returns<ColabPreview>({
    plumbing: 'Shows what would be sent before the person agrees to it',
    of: 'colabGenerate',
  }),
  colabGenerate: call({ scope: 'admin', spending: '生成' }, z.uuid()).returns({
    title: '用 Google Colab 生成',
    at: 'canvas',
    risks: ['money', 'send'],
    undo: 'none',
    note: '提示词和底图会发到个人的 Google Colab，占用它的 GPU 额度',
  }),
  colabRelease: call('admin', z.string().min(1).max(128)).returns<ColabStatus>({
    title: '释放',
    at: 'engines',
    risks: ['interrupt'],
    undo: 'none',
  }),
  /** Takes the person's word that they ended the GPU of a `pending` task in Colab, and tells of it no more. */
  colabEnded: call('admin', z.string().min(1).max(128)).returns<ColabStatus>({
    title: '已终止',
    at: 'engines',
    risks: ['purge', 'money'],
    undo: 'none',
    note: '只应在确认 Colab 里的 GPU 已经停止之后使用：记录会删除，仍在运行的 GPU 会继续消耗额度，也不能再从这里释放',
  }),
} satisfies CallTable
