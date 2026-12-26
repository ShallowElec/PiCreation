/** The kernel-only client for the standalone collaboration signalling service. */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'
import { z } from 'zod'
import type { Vault } from '../secrets'
import { KernelError } from '../shared/rpc'

const KEY = 'picreation.collaboration'
const VERSION = 1
const MAX_SIGNAL_BYTES = 49_152
const EVENT_RETRY_MS = [250, 500, 1_000] as const

const base64 = (value: Buffer) => value.toString('base64url')
const fromBase64 = (value: string) => Buffer.from(value, 'base64url')

/** A stable encoding for the protocol's signed handshake and operation records. */
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
    .join(',')}}`
}

const origin = z.string().transform((value, ctx) => {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    ctx.addIssue({ code: 'custom', message: '协作服务器地址无效' })
    return z.NEVER
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    ctx.addIssue({ code: 'custom', message: '协作服务器必须是受信 HTTPS 地址' })
    return z.NEVER
  }
  return parsed.origin
})

const serviceDescriptorSchema = z
  .object({
    protocolVersion: z.literal(VERSION),
    serviceId: z.string().uuid(),
    origin,
    publicKey: z.string().min(1),
    turnUri: z.string().url().optional(),
  })
  .strict()
export const servicePackageSchema = serviceDescriptorSchema.extend({
  credentialId: z.string().uuid(),
  credential: z.string().regex(/^pc_collab_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}$/),
  expiresAt: z.number().int().positive(),
})
export type ServicePackage = z.infer<typeof servicePackageSchema>
export type ServiceDescriptor = z.infer<typeof serviceDescriptorSchema>

/** A public one-time invitation. It never contains a creator or room bearer credential. */
export const trustedInviteSchema = serviceDescriptorSchema
  .extend({
    room: z.string().uuid(),
    ownerKey: z.string().min(1),
    invite: z.string().min(1).max(256),
    expiresAt: z.number().int().positive(),
  })
  .strict()
export type TrustedInvite = z.infer<typeof trustedInviteSchema>

const identitySchema = z.object({ privateKey: z.string().min(1), publicKey: z.string().min(1) }).strict()
const sessionSchema = z
  .object({
    room: z.string().uuid(),
    role: z.enum(['owner', 'member']),
    token: z.string().min(1),
    expiresAt: z.number().int().positive(),
    pending: z.boolean().default(false),
    peerKey: z.string().min(1).optional(),
    lastEventId: z.number().int().nonnegative().default(0),
  })
  .strict()
export type CollaborationSession = z.infer<typeof sessionSchema>
const savedSchema = z
  .object({
    identity: identitySchema.optional(),
    services: z
      .record(
        z.string(),
        serviceDescriptorSchema.extend({
          credentialId: z.string().uuid().optional(),
          credential: z
            .string()
            .regex(/^pc_collab_[0-9a-f-]{36}_[A-Za-z0-9_-]{43}$/)
            .optional(),
          expiresAt: z.number().int().positive().optional(),
        }),
      )
      .default({}),
    sessions: z.record(z.string(), sessionSchema).default({}),
  })
  .strict()

export interface DeviceIdentity {
  publicKey: string
}

export interface Signed<T> {
  payload: T
  signature: string
}

export interface HandshakeClaim {
  version: 1
  serviceId: string
  room: string
  generation: number
  sender: string
  recipient: string
  role: 'view' | 'edit'
  localChallenge: string
  remoteChallenge: string
  localFingerprint: string
  remoteFingerprint: string
}

export interface OperationClaim {
  version: 1
  serviceId: string
  room: string
  generation: number
  sender: string
  recipient: string
  sequence: number
  operationId: string
  type: 'text.set' | 'shot.set' | 'node.move' | 'cut.set'
  digest: string
}

/** The only SDP-shaped record the kernel signs. Its hash prevents a renderer from swapping an offer after approval. */
export interface RtcClaim {
  version: 1
  serviceId: string
  room: string
  generation: number
  sender: string
  recipient: string
  role: 'view' | 'edit'
  transport: 'direct' | 'relay'
  localFingerprint: string
  remoteFingerprint: string
  sdpSha256: string
}

/** The renderer's RTC payload is wrapped as text so the service cannot interpret project data. */
export interface SignalEnvelope {
  generation: number
  transport: 'direct' | 'relay'
  kind: 'offer' | 'answer' | 'candidate'
  value: string
}

const signalSchema = z
  .object({
    generation: z.number().int().nonnegative(),
    transport: z.enum(['direct', 'relay']),
    kind: z.enum(['offer', 'answer', 'candidate']),
    value: z.string().min(1).max(MAX_SIGNAL_BYTES),
  })
  .strict()

const signalEventSchema = z
  .object({
    type: z.literal('signal'),
    from: z.enum(['owner', 'member']),
    transport: z.enum(['direct', 'relay']),
    generation: z.number().int().positive(),
    kind: z.enum(['offer', 'answer', 'candidate']),
    value: z.string().min(1).max(MAX_SIGNAL_BYTES),
    seq: z.number().int().positive(),
  })
  .strict()
const easyTierMessage = z
  .string()
  .min(1)
  .refine((text) => Buffer.byteLength(text) <= 4096, 'EasyTier 握手过大')
  .optional()
const joinEventSchema = z
  .object({
    type: z.literal('join'),
    requestId: z.string().uuid(),
    memberKey: z.string().min(1),
    easyTier: easyTierMessage,
    seq: z.number().int().positive(),
  })
  .strict()
const approvedEventSchema = z
  .object({
    type: z.literal('approved'),
    requestId: z.string().uuid(),
    memberToken: z.string().min(1),
    ownerKey: z.string().min(1),
    memberKey: z.string().min(1),
    easyTier: easyTierMessage,
    verifyCode: z.string().regex(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/),
    expiresAt: z.number().int().positive(),
    seq: z.number().int().positive(),
  })
  .strict()
export type CollaborationEvent =
  z.infer<typeof signalEventSchema> | z.infer<typeof approvedEventSchema> | (z.infer<typeof joinEventSchema> & { verifyCode: string })

export function verifyCode(room: string, ownerKey: string, memberKey: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = createHash('sha256').update(`${room}\n${ownerKey}\n${memberKey}`).digest()
  const part = (from: number) => [...bytes.subarray(from, from + 3)].map((byte) => alphabet[byte % alphabet.length]).join('')
  return `${part(0)}-${part(3)}`
}

export interface CollaborationDeps {
  vault: Vault
  fetch?: typeof fetch
  now?: () => number
  random?: (size: number) => Buffer
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
}

class EventDisconnected extends Error {}
class EventProtocolError extends Error {
  constructor(cause: unknown) {
    super('协作事件无效', { cause })
  }
}

function wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, milliseconds)
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    function done() {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function terminalTransportError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  return /(?:证书|身份|地址|确认服务|内网|内容无效|内容过大|响应过大)/.test(message)
}

export class CollaborationClient {
  readonly #vault: Vault
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #random: (size: number) => Buffer
  readonly #wait: (milliseconds: number, signal?: AbortSignal) => Promise<void>
  readonly #relayAllowed = new Set<string>()

  constructor(deps: CollaborationDeps) {
    this.#vault = deps.vault
    this.#fetch = deps.fetch ?? fetch
    this.#now = deps.now ?? Date.now
    this.#random = deps.random ?? randomBytes
    this.#wait = deps.wait ?? wait
  }

  #saved() {
    const text = this.#vault.read()[KEY]?.state
    return savedSchema.parse(text ? JSON.parse(text) : {})
  }

  async #change(change: (saved: z.infer<typeof savedSchema>) => z.infer<typeof savedSchema>) {
    let next!: z.infer<typeof savedSchema>
    await this.#vault.change((all) => {
      const text = all[KEY]?.state
      next = change(savedSchema.parse(text ? JSON.parse(text) : {}))
      return { ...all, [KEY]: { state: JSON.stringify(next) } }
    })
    return next
  }

  /** Generates one Ed25519 pair. The private half never leaves the kernel vault. */
  async identity(): Promise<DeviceIdentity> {
    const kept = this.#saved().identity
    if (kept) return { publicKey: kept.publicKey }
    const pair = generateKeyPairSync('ed25519')
    const identity = {
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }
    await this.#change((saved) => ({ ...saved, identity }))
    return { publicKey: identity.publicKey }
  }

  /** Parses a package locally. Call acceptService only after the person has approved its displayed identity. */
  inspectService(value: unknown): ServiceDescriptor {
    const packaged = servicePackageSchema.safeParse(value)
    const service = packaged.success
      ? serviceDescriptorSchema.parse({
          protocolVersion: packaged.data.protocolVersion,
          serviceId: packaged.data.serviceId,
          origin: packaged.data.origin,
          publicKey: packaged.data.publicKey,
          ...(packaged.data.turnUri ? { turnUri: packaged.data.turnUri } : {}),
        })
      : serviceDescriptorSchema.parse(value)
    const key = createPublicKey(service.publicKey)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('协作服务身份无效')
    return service
  }

  async acceptService(value: unknown): Promise<ServicePackage> {
    const service = servicePackageSchema.parse(value)
    if (service.expiresAt <= this.#now()) throw new Error('协作服务授权已过期')
    this.inspectService(service)
    await this.#change((current) => ({ ...current, services: { ...current.services, [service.serviceId]: service } }))
    return service
  }

  /** A member accepts only public information that came through the user's invite. */
  async acceptMemberService(value: unknown): Promise<ServiceDescriptor> {
    const service = this.inspectService(value)
    const saved = await this.#change((current) => ({ ...current, services: { ...current.services, [service.serviceId]: service } }))
    return saved.services[service.serviceId]!
  }

  /** Saves only the public service identity from an invite, after the member explicitly accepted it. */
  async acceptMemberInvite(value: unknown): Promise<TrustedInvite> {
    const invite = trustedInviteSchema.parse(value)
    if (invite.expiresAt <= this.#now()) throw new Error('协作邀请已过期')
    const descriptor: ServiceDescriptor = {
      protocolVersion: invite.protocolVersion,
      serviceId: invite.serviceId,
      origin: invite.origin,
      publicKey: invite.publicKey,
      ...(invite.turnUri ? { turnUri: invite.turnUri } : {}),
    }
    const existing = this.#saved().services[invite.serviceId]
    if (
      existing &&
      (existing.origin !== descriptor.origin || existing.publicKey !== descriptor.publicKey || existing.turnUri !== descriptor.turnUri)
    )
      throw new Error('协作服务身份不符')
    if (!existing) await this.acceptMemberService(descriptor)
    return invite
  }

  service(serviceId: string): ServiceDescriptor & { credential?: string; credentialId?: string; creatorExpired?: true } {
    const service = this.#saved().services[serviceId]
    if (!service) throw new Error('未添加协作服务')
    // Joining another owner's room needs the pinned identity, never our old creator grant.
    if (service.expiresAt !== undefined && service.expiresAt <= this.#now())
      return { ...this.inspectService(service), creatorExpired: true }
    return service
  }

  creator(serviceId: string) {
    const service = this.service(serviceId)
    if (service.creatorExpired) throw new KernelError('refused', '建房授权已过期')
    if (!service.credential) throw new KernelError('refused', '协作服务没有建房授权')
    return { ...service, credential: service.credential }
  }

  async removeService(serviceId: string): Promise<void> {
    await this.#change((current) => {
      const { [serviceId]: _service, ...services } = current.services
      const sessions = Object.fromEntries(Object.entries(current.sessions).filter(([key]) => !key.startsWith(`${serviceId}:`)))
      return { ...current, services, sessions }
    })
  }

  session(serviceId: string, room: string): CollaborationSession {
    const session = this.#saved().sessions[this.#sessionKey(serviceId, room)]
    if (!session) throw new Error('协作会话已失效')
    if (session.expiresAt <= this.#now()) {
      // One that cannot be forgotten now is refused all the same, and forgotten when it is asked for again.
      this.forgetSession(serviceId, room).catch(() => undefined)
      throw new Error('协作会话已失效')
    }
    return session
  }

  /** Stops using a local session even when the service cannot be reached. */
  async forgetSession(serviceId: string, room: string): Promise<void> {
    await this.#change((current) => {
      const { [this.#sessionKey(serviceId, room)]: _removed, ...sessions } = current.sessions
      return { ...current, sessions }
    })
  }

  #privateKey(sender?: string) {
    const identity = this.#saved().identity
    if (!identity) throw new Error('协作设备尚未初始化')
    if (sender !== undefined && sender !== identity.publicKey) throw new Error('协作设备不匹配')
    return identity.privateKey
  }

  signHandshake(claim: HandshakeClaim): Signed<HandshakeClaim> {
    this.#validHandshake(claim)
    return { payload: claim, signature: base64(sign(null, Buffer.from(canonical(claim)), this.#privateKey(claim.sender))) }
  }

  verifyHandshake(signed: Signed<HandshakeClaim>, peerKey: string): void {
    this.#validHandshake(signed.payload)
    const key = createPublicKey(peerKey)
    if (
      signed.payload.sender !== peerKey ||
      key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(canonical(signed.payload)), key, fromBase64(signed.signature))
    )
      throw new Error('协作设备验证失败')
  }

  signOperation(claim: OperationClaim): Signed<OperationClaim> {
    this.#validOperation(claim)
    return { payload: claim, signature: base64(sign(null, Buffer.from(canonical(claim)), this.#privateKey())) }
  }

  verifyOperation(signed: Signed<OperationClaim>, peerKey: string): void {
    this.#validOperation(signed.payload)
    if (!verify(null, Buffer.from(canonical(signed.payload)), createPublicKey(peerKey), fromBase64(signed.signature)))
      throw new Error('协作操作验证失败')
  }

  /** Signs a fixed SDP hash after the kernel has accepted the peer identity and permission. */
  signRtc(claim: Omit<RtcClaim, 'version' | 'sdpSha256'>, sdp: string): Signed<RtcClaim> {
    const payload: RtcClaim = { ...claim, version: VERSION, sdpSha256: createHash('sha256').update(sdp).digest('hex') }
    this.#validRtc(payload)
    return { payload, signature: base64(sign(null, Buffer.from(canonical(payload)), this.#privateKey())) }
  }

  /** Verifies the expected peer key and the exact SDP before either side exposes application bytes. */
  verifyRtc(signed: Signed<RtcClaim>, peerKey: string, sdp: string): void {
    this.#validRtc(signed.payload)
    if (signed.payload.sdpSha256 !== createHash('sha256').update(sdp).digest('hex')) throw new Error('协作 SDP 验证失败')
    if (!verify(null, Buffer.from(canonical(signed.payload)), createPublicKey(peerKey), fromBase64(signed.signature)))
      throw new Error('协作设备验证失败')
  }

  #validHandshake(claim: HandshakeClaim) {
    if (claim.version !== VERSION || !claim.serviceId || !claim.room || claim.generation < 0 || claim.sender === claim.recipient)
      throw new Error('协作握手无效')
    z.enum(['view', 'edit']).parse(claim.role)
    for (const item of [
      claim.sender,
      claim.recipient,
      claim.localChallenge,
      claim.remoteChallenge,
      claim.localFingerprint,
      claim.remoteFingerprint,
    ])
      if (!item || item.length > 4096) throw new Error('协作握手无效')
  }

  #validOperation(claim: OperationClaim) {
    if (
      claim.version !== VERSION ||
      !claim.serviceId ||
      !claim.room ||
      claim.generation < 0 ||
      claim.sequence < 0 ||
      !claim.operationId ||
      !claim.digest ||
      claim.sender === claim.recipient
    )
      throw new Error('协作操作无效')
    if (!(['text.set', 'shot.set', 'node.move', 'cut.set'] as const).includes(claim.type)) throw new Error('协作操作无效')
  }

  #validRtc(claim: RtcClaim) {
    if (
      claim.version !== VERSION ||
      !claim.serviceId ||
      !claim.room ||
      claim.generation < 0 ||
      claim.sender === claim.recipient ||
      !/^[a-f0-9]{64}$/i.test(claim.sdpSha256)
    )
      throw new Error('协作 SDP 无效')
    z.enum(['view', 'edit']).parse(claim.role)
    z.enum(['direct', 'relay']).parse(claim.transport)
    for (const item of [claim.sender, claim.recipient, claim.localFingerprint, claim.remoteFingerprint])
      if (!item || item.length > 4096) throw new Error('协作 SDP 无效')
  }

  async hello(serviceId: string): Promise<{ serviceId: string; publicKey: string; nonce: string }> {
    const service = this.service(serviceId)
    const nonce = base64(this.#random(24))
    const answer = await this.#request(service, '/hello', { method: 'POST', body: { nonce } })
    const parsed = z
      .object({
        protocolVersion: z.literal(VERSION),
        serviceId: z.string().uuid(),
        publicKey: z.string().min(1),
        nonce: z.string().min(1),
        signature: z.string().min(1),
      })
      .strict()
      .parse(answer)
    if (parsed.serviceId !== service.serviceId || parsed.publicKey !== service.publicKey || parsed.nonce !== nonce)
      throw new KernelError('refused', '协作服务身份不符')
    const claimed = JSON.stringify({ version: VERSION, serviceId: parsed.serviceId, publicKey: parsed.publicKey, nonce: parsed.nonce })
    if (!verify(null, Buffer.from(claimed), createPublicKey(service.publicKey), fromBase64(parsed.signature)))
      throw new KernelError('refused', '协作服务身份验证失败')
    return { serviceId: parsed.serviceId, publicKey: parsed.publicKey, nonce }
  }

  async createRoom(serviceId: string, easyTier?: boolean): Promise<{ room: string; expiresAt: number }> {
    const service = this.creator(serviceId)
    const device = await this.identity()
    const answer = await this.#request(service, '/rooms', {
      method: 'POST',
      bearer: service.credential,
      body: { ownerKey: device.publicKey, ...(easyTier && { easyTier: true }) },
    })
    const parsed = z
      .object({
        protocolVersion: z.literal(VERSION),
        roomId: z.string().uuid(),
        ownerToken: z.string().min(1),
        expiresAt: z.number().int().positive(),
      })
      .strict()
      .parse(answer)
    await this.#putSession(serviceId, {
      room: parsed.roomId,
      role: 'owner',
      token: parsed.ownerToken,
      expiresAt: parsed.expiresAt,
      pending: false,
      lastEventId: 0,
    })
    return { room: parsed.roomId, expiresAt: parsed.expiresAt }
  }

  async invite(serviceId: string, room: string): Promise<{ invite: string; expiresAt: number }> {
    const service = this.service(serviceId)
    const session = this.#owner(serviceId, room)
    const answer = await this.#request(service, `/rooms/${this.#id(room)}/invite`, { method: 'POST', bearer: session.token, body: {} })
    return z
      .object({ invite: z.string().min(1).max(256), expiresAt: z.number().int().positive() })
      .strict()
      .parse(answer)
  }

  async join(
    serviceId: string,
    room: string,
    invite: string,
    easyTier?: string,
  ): Promise<{ request: string; verifyCode: string; expiresAt: number }> {
    const service = this.service(serviceId)
    const device = await this.identity()
    const answer = await this.#request(service, `/rooms/${this.#id(room)}/join`, {
      method: 'POST',
      body: { invite, memberKey: device.publicKey, easyTier: easyTierMessage.parse(easyTier) },
    })
    const parsed = z
      .object({
        requestId: z.string().uuid(),
        waitToken: z.string().min(1),
        verifyCode: z.string().regex(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/),
        ownerKey: z.string().min(1),
        memberKey: z.string().min(1),
        expiresAt: z.number().int().positive(),
      })
      .strict()
      .parse(answer)
    if (parsed.memberKey !== device.publicKey) throw new Error('协作请求身份不符')
    await this.#putSession(serviceId, {
      room,
      role: 'member',
      token: parsed.waitToken,
      expiresAt: parsed.expiresAt,
      pending: true,
      peerKey: parsed.ownerKey,
      lastEventId: 0,
    })
    return { request: parsed.requestId, verifyCode: parsed.verifyCode, expiresAt: parsed.expiresAt }
  }

  async joinInvite(invite: TrustedInvite, easyTier?: string): Promise<{ request: string; verifyCode: string; expiresAt: number }> {
    const accepted = await this.acceptMemberInvite(invite)
    return this.join(accepted.serviceId, accepted.room, accepted.invite, easyTier)
  }

  async approve(serviceId: string, room: string, request: string, easyTier?: string): Promise<{ verifyCode: string }> {
    const service = this.service(serviceId)
    const session = this.#owner(serviceId, room)
    const answer = await this.#request(service, `/rooms/${this.#id(room)}/approve`, {
      method: 'POST',
      bearer: session.token,
      body: { requestId: this.#id(request), easyTier: easyTierMessage.parse(easyTier) },
    })
    const parsed = z
      .object({
        approved: z.literal(true),
        ownerKey: z.string().min(1),
        memberKey: z.string().min(1),
        verifyCode: z.string().regex(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/),
      })
      .strict()
      .parse(answer)
    await this.#putSession(serviceId, { ...session, peerKey: parsed.memberKey })
    return { verifyCode: parsed.verifyCode }
  }

  async signal(serviceId: string, room: string, envelope: SignalEnvelope): Promise<void> {
    const service = this.service(serviceId)
    const session = this.session(serviceId, room)
    if (session.pending) throw new Error('协作尚未获批准')
    const signal = signalSchema.parse(envelope)
    await this.#request(service, `/rooms/${this.#id(room)}/signal`, {
      method: 'POST',
      bearer: session.token,
      body: { target: session.role === 'owner' ? 'member' : 'owner', ...signal },
    })
  }

  /** Call only when direct ICE actually failed. It grants exactly one relay attempt. */
  markDirectFailed(serviceId: string, room: string, generation: number): void {
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('协作代次无效')
    this.#relayAllowed.add(`${this.#sessionKey(serviceId, room)}:${generation}`)
  }

  async relay(
    serviceId: string,
    room: string,
    generation: number,
  ): Promise<{ urls: string[]; username: string; credential: string; expiresAt: number }> {
    const key = `${this.#sessionKey(serviceId, room)}:${generation}`
    if (!this.#relayAllowed.delete(key)) throw new Error('直连尚未失败，不能使用中转')
    const service = this.service(serviceId)
    const session = this.session(serviceId, room)
    if (session.pending) throw new Error('协作尚未获批准')
    if (session.role === 'owner' && !session.peerKey) throw new Error('协作对端身份未知')
    const answer = await this.#request(service, `/rooms/${this.#id(room)}/relay`, {
      method: 'POST',
      bearer: session.token,
      body: session.role === 'owner' ? { direct: 'failed', memberKey: session.peerKey, generation } : {},
    })
    const parsed = z
      .object({
        uris: z.array(z.string().url()).min(1),
        username: z.string().min(1),
        credential: z.string().min(1),
        expiresAt: z.number().int().positive(),
      })
      .strict()
      .parse(answer)
    const turnUri = service.turnUri
    if (!turnUri || parsed.uris.some((uri) => !this.#sameTurnUri(uri, turnUri))) throw new Error('协作中转地址不符')
    return { urls: parsed.uris, username: parsed.username, credential: parsed.credential, expiresAt: parsed.expiresAt }
  }

  /** Reads service events, promoting a waiting member token only after the signed service event arrives. */
  async *events(serviceId: string, room: string, signal?: AbortSignal): AsyncGenerator<CollaborationEvent> {
    for (let retry = 0; ;) {
      const service = this.service(serviceId)
      const session = this.session(serviceId, room)
      let response: Response | undefined
      try {
        response = await this.#fetch(new URL(`/rooms/${this.#id(room)}/events`, service.origin), {
          headers: {
            authorization: `Bearer ${session.token}`,
            accept: 'text/event-stream',
            ...(session.lastEventId ? { 'last-event-id': String(session.lastEventId) } : {}),
          },
          signal,
        })
      } catch (error) {
        if (signal?.aborted || terminalTransportError(error)) throw error
      }
      try {
        if (!response) throw new EventDisconnected()
        if (!response.ok || !response.body) {
          if (response.status < 500) throw new EventProtocolError(new Error(`协作服务拒绝请求（${response.status}）`))
          throw new EventDisconnected()
        }
        const decoder = new TextDecoder()
        let kept = ''
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          kept += decoder.decode(chunk, { stream: true })
          for (;;) {
            const end = kept.indexOf('\n\n')
            if (end > 65536 || (end === -1 && kept.length > 65536)) throw new EventProtocolError(new Error('协作信令过大'))
            if (end === -1) break
            const record = kept.slice(0, end)
            kept = kept.slice(end + 2)
            const data = record
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
              .join('')
            if (!data || data === '{}') continue
            try {
              const unknown = JSON.parse(data)
              const approved = approvedEventSchema.safeParse(unknown)
              if (approved.success) {
                const active = this.session(serviceId, room)
                const mine = await this.identity()
                if (approved.data.memberKey !== mine.publicKey) throw new Error('协作批准身份不符')
                if (approved.data.ownerKey !== active.peerKey) throw new Error('协作批准身份不符')
                if (!active.pending) {
                  if (approved.data.seq <= active.lastEventId) continue
                  throw new Error('协作批准状态无效')
                }
                await this.#putSession(serviceId, {
                  room,
                  role: 'member',
                  token: approved.data.memberToken,
                  expiresAt: approved.data.expiresAt,
                  pending: false,
                  peerKey: approved.data.ownerKey,
                  lastEventId: approved.data.seq,
                })
                yield approved.data
                continue
              }
              const joined = joinEventSchema.safeParse(unknown)
              if (joined.success) {
                if (session.role !== 'owner') throw new Error('协作加入状态无效')
                await this.#recordEvent(serviceId, room, joined.data.seq)
                yield { ...joined.data, verifyCode: verifyCode(room, (await this.identity()).publicKey, joined.data.memberKey) }
                continue
              }
              const event = signalEventSchema.parse(unknown)
              await this.#recordEvent(serviceId, room, event.seq)
              yield event
            } catch (error) {
              throw new EventProtocolError(error)
            }
          }
        }
        throw new EventDisconnected()
      } catch (error) {
        if (error instanceof EventProtocolError) throw error.cause
        if (signal?.aborted) throw error
      }
      const delay = EVENT_RETRY_MS[retry++]
      if (delay === undefined) throw new Error('协作连接已断开')
      await this.#wait(delay, signal)
    }
  }

  async close(serviceId: string, room: string): Promise<void> {
    const service = this.service(serviceId)
    const session = this.#owner(serviceId, room)
    await this.#request(service, `/rooms/${this.#id(room)}`, { method: 'DELETE', bearer: session.token })
    await this.forgetSession(serviceId, room)
  }

  #owner(serviceId: string, room: string) {
    const session = this.session(serviceId, room)
    if (session.role !== 'owner' || session.pending) throw new Error('只有所有者可以执行此操作')
    return session
  }

  async #putSession(serviceId: string, session: CollaborationSession): Promise<void> {
    await this.#change((current) => ({
      ...current,
      sessions: { ...current.sessions, [this.#sessionKey(serviceId, session.room)]: session },
    }))
  }

  async #recordEvent(serviceId: string, room: string, sequence: number): Promise<void> {
    const current = this.session(serviceId, room)
    if (sequence <= current.lastEventId) return
    await this.#putSession(serviceId, { ...current, lastEventId: sequence })
  }

  #sessionKey(serviceId: string, room: string) {
    return `${serviceId}:${this.#id(room)}`
  }

  #id(value: string) {
    if (!/^[0-9a-f-]{36}$/i.test(value)) throw new Error('协作标识无效')
    return value
  }

  #sameTurnUri(value: string, approved: string) {
    try {
      const candidate = new URL(value)
      const expected = new URL(approved)
      return (
        (candidate.protocol === 'turn:' || candidate.protocol === 'turns:') &&
        candidate.href === expected.href &&
        !candidate.username &&
        !candidate.password
      )
    } catch {
      return false
    }
  }

  async #request(
    service: ServiceDescriptor,
    path: string,
    init: { method: 'POST'; bearer?: string; body: unknown } | { method: 'DELETE'; bearer: string },
  ): Promise<unknown> {
    const url = new URL(path, service.origin)
    if (url.origin !== service.origin) throw new Error('协作服务地址无效')
    const response = await this.#fetch(url, {
      method: init.method,
      headers: {
        ...(init.method === 'POST' && { 'content-type': 'application/json' }),
        ...(init.bearer && { authorization: `Bearer ${init.bearer}` }),
      },
      // Node sends no body framing for DELETE. Unframed bytes can be parsed as a new HTTP request.
      ...(init.method === 'POST' && { body: JSON.stringify(init.body) }),
    })
    if (response.status === 401 && path === '/rooms') throw new KernelError('refused', '建房授权无效或已过期')
    if ((response.status === 401 || response.status === 404 || response.status === 410) && path.endsWith('/join'))
      throw new KernelError('refused', '邀请无效或已过期')
    // A room can expire while its owner's connection is paused.
    if (init.method === 'DELETE' && response.status === 410) return
    if (!response.ok) throw new KernelError('unavailable', `协作服务拒绝请求（${response.status}）`)
    return response.status === 204 ? undefined : response.json()
  }
}
