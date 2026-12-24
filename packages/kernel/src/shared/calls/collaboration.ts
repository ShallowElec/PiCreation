/** Only the local desktop speaks this API. A peer gets a small project view and never a kernel token. */
import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import { MEDIA_ID } from '../mediaId'
import { sourceSchema } from '../timeline'

const permission = z.enum(['view', 'edit'])
export type PeerPermission = z.infer<typeof permission>

export interface PeerSettings {
  available: boolean
  enabled: boolean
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
        x: z.number().finite(),
        y: z.number().finite(),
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
  /** Host starts WebRTC only once approved. Members wait for its offer. */
  phase: 'waiting' | 'checking' | 'approved' | 'connected' | 'paused'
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
  peerEnable: call('admin', z.boolean()).returns<PeerSettings>(),
  peerSettings: call('admin').returns<PeerSettings>(),
  peerInspect: call('admin', z.enum(['service', 'invite']), z.string().trim().min(1).max(16384)).returns<PeerIdentityReview>(),
  peerCheck: call('admin', z.uuid()).returns<PeerIdentityReview>(),
  peerAccept: call('admin', z.uuid()).returns<PeerRoom | null>(),
  peerForget: call('admin').returns(),
  peerHost: call('admin', permission).returns<PeerRoom>(),
  peerApprove: call('admin', room, z.uuid()).returns(),
  peerPoll: call('admin', room).returns<PeerUpdate>(),
  peerMedia: call('admin', room, z.string().regex(MEDIA_ID)).returns(),
  peerSignal: call('admin', room, peerSignal).returns(),
  peerRelay: call('admin', room).returns<{ urls: string[]; username: string; credential: string }>(),
  peerReady: call('admin', room, z.int().positive(), z.enum(['direct', 'relay']), z.string().max(192).optional()).returns<boolean>(),
  peerReceive: call('admin', room, z.string().min(1).max(65536)).returns(),
  peerDraft: call('admin', room, z.string().min(1).max(512), z.string().max(100000)).returns(),
  peerSubmit: call('admin', room, z.boolean(), z.int().nonnegative()).returns(),
  peerDiscard: call('admin', room).returns(),
  peerPause: call('admin', room).returns(),
  peerLeave: call('admin', room).returns(),
} satisfies CallTable
