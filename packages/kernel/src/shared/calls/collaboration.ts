/** Only the local desktop speaks this API. A peer gets a small project view and never a kernel token. */
import { z } from 'zod'
import { risksBy } from '../actions'
import { call, type CallTable } from '../rpc'
import { MEDIA_ID } from '../mediaId'
import { sourceSchema } from '../timeline'

const permission = z.enum(['view', 'edit'])
export type PeerPermission = z.infer<typeof permission>

export interface PeerSettings {
  available: boolean
  enabled: boolean
  /** Absent unless the optional plugin provides the runtime. */
  easyTier?: 'missing' | 'available' | 'enabled'
  creatorExpired?: boolean
  deviceKey?: string
  origin?: string
  fingerprint?: string
}

export interface PeerIdentityReview {
  id: string
  origin: string
  fingerprint: string
  turnUri?: string
  tls?: string
}

export const peerSignal = z.strictObject({
  generation: z.int().positive(),
  transport: z.enum(['direct', 'relay']),
  kind: z.enum(['offer', 'answer', 'candidate']),
  value: z.string().min(1).max(16384),
})
export type PeerSignal = z.infer<typeof peerSignal>

export const peerItem = z.strictObject({
  key: z.string().min(1).max(512),
  kind: z.enum(['script', 'shot', 'text', 'position', 'cut']),
  name: z.string().max(256),
  value: z.string().max(100000),
  /** The owner's app cannot read what is stored there: it has no value to show, and takes none. */
  closed: z.boolean().optional(),
})
export type PeerItem = z.infer<typeof peerItem>

export const peerDocument = z.strictObject({
  project: z.string().min(1).max(128),
  document: z.uuid(),
  rev: z.int().nonnegative(),
  name: z.string().max(256),
  items: z.array(peerItem).max(2000),
  media: z.array(sourceSchema).max(4000).optional(),
  episode: z.string().max(128).optional(),
  layout: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(256),
        kind: z.enum(['image', 'text']),
        x: z.number(),
        y: z.number(),
        preview: sourceSchema.optional(),
      }),
    )
    .max(2000)
    .optional(),
  edges: z
    .array(
      z.strictObject({
        from: z.string().min(1).max(256),
        to: z.string().min(1).max(256),
        fromPort: z.string().min(1).max(128),
        toPort: z.string().min(1).max(128),
      }),
    )
    .max(4000)
    .optional(),
})
export type PeerDocument = z.infer<typeof peerDocument>

export interface PeerDraft {
  key: string
  value: string
  status: 'draft' | 'sent' | 'conflict'
}

export interface PeerRoom {
  room: string
  owner: boolean
  permission: PeerPermission
  phase: 'waiting' | 'checking' | 'approved' | 'connected' | 'paused'
  /** The kernel owns the direct stream. Only fallback uses the page's WebRTC link. */
  easyTier?: 'connecting' | 'connected' | 'fallback'
  invite?: string
  request?: string
  code?: string
  stun?: string
  error?: string
}

export interface PeerUpdate {
  transfer?: { asset: string; done: number; total: number; state: 'loading' | 'ready' | 'failed'; error?: string }
  /** Local files whose content hash matches a source in this project. */
  availableMedia?: string[]
  state: PeerRoom
  signals: PeerSignal[]
  /** Already authorised frames. Deliver them in order over the authenticated RTCDataChannel. */
  outgoing: string[]
  document?: PeerDocument
  draft?: PeerDraft
}

const room = z.uuid()
export const collaborationCalls = {
  peerEnable: call('admin', z.boolean().meta(risksBy({ true: ['expose'], false: ['interrupt'] }))).returns<PeerSettings>({
    title: '启用协作',
    at: 'collaboration',
    risks: 'fields',
    undo: 'again',
  }),
  peerEasyTier: call('admin', z.boolean().meta(risksBy({ true: ['expose', 'send', 'code'], false: [] }))).returns<PeerSettings>({
    title: 'EasyTier 直连',
    at: 'collaboration',
    risks: 'fields',
    undo: 'again',
    note: '双方开启并同意协作后尝试打洞，第三方发现节点和 STUN 服务能看到公网 IP 和端口，不中转协作数据',
  }),
  peerSettings: call('admin').returns<PeerSettings>({ plumbing: 'What the page draws 协作服务 from' }),
  peerSavedDrafts: call('admin').returns<{ drafts: PeerDraft[]; unreadable: boolean }>({
    plumbing: 'The local owner explicitly opens the read-only draft list in collaboration settings',
  }),
  peerInspect: call('admin', z.enum(['service', 'invite']), z.string().trim().min(1).max(16384)).returns<PeerIdentityReview>({
    plumbing: 'Reads a pasted service or invite for the person to compare',
    of: 'peerAccept',
  }),
  peerCheck: call('admin', z.uuid()).returns<PeerIdentityReview>({
    plumbing: 'Asks the service who it is before the person agrees',
    of: 'peerAccept',
  }),
  peerAccept: call('admin', z.uuid()).returns<PeerRoom | null>({
    title: '确认协作服务或邀请',
    at: 'collaboration',
    risks: ['rights', 'send'],
    undo: 'none',
    note: '信任这个协作服务，或加入别人的协作',
  }),
  peerForget: call('admin').returns({
    title: '移除协作服务',
    at: 'collaboration',
    risks: ['rights'],
    undo: 'none',
    note: '界面上还没有这个按钮',
  }),
  peerHost: call('admin', permission).returns<PeerRoom>({
    title: '邀请协作',
    at: 'collaboration',
    risks: ['expose', 'rights'],
    undo: { by: 'peerLeave' },
    note: '拿到邀请链接并经同意的人能看到这个项目，可编辑的还能提交修改',
  }),
  peerApprove: call('admin', room, z.uuid()).returns({
    title: '同意',
    at: 'collaboration',
    risks: ['expose', 'rights'],
    undo: { by: 'peerLeave' },
    note: '先核对对方读出的核对码',
  }),
  peerPoll: call('admin', room).returns<PeerUpdate>({ plumbing: 'The connection asks for what is new' }),
  peerMedia: call('admin', room, z.string().regex(MEDIA_ID)).returns({ plumbing: 'The connection fetches a picture shown in it' }),
  peerSignal: call('admin', room, peerSignal).returns({ plumbing: 'The connection’s own handshake' }),
  peerRelay: call('admin', room).returns<{ urls: string[]; username: string; credential: string }>({
    plumbing: 'The connection’s own handshake',
  }),
  peerReady: call('admin', room, z.int().positive(), z.enum(['direct', 'relay']), z.string().max(192).optional()).returns<boolean>({
    plumbing: 'The connection’s own handshake',
  }),
  peerReceive: call('admin', room, z.string().min(1).max(65536)).returns({ plumbing: 'The connection’s own frames' }),
  peerDraft: call('admin', room, z.string().min(1).max(512), z.string().max(100000)).returns({
    plumbing: 'Keeps the words being written until they are sent',
    of: 'peerSubmit',
  }),
  peerSubmit: call('admin', room, z.boolean(), z.int().nonnegative()).returns({
    title: '提交',
    at: 'collaboration',
    risks: ['send'],
    undo: 'none',
    note: '修改发给项目的所有者；有冲突时可以选择覆盖项目版本',
  }),
  peerDiscard: call('admin', room).returns({ title: '放弃草稿', at: 'collaboration', risks: ['purge'], undo: 'none' }),
  peerPause: call('admin', room).returns({ plumbing: 'The connection says it dropped' }),
  peerLeave: call('admin', room).returns({
    title: '退出协作',
    at: 'collaboration',
    risks: ['interrupt'],
    undo: 'none',
    note: '所有者退出会结束对方的连接，要新的邀请才能再加入',
  }),
} satisfies CallTable
