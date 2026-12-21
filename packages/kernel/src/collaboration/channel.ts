import { z } from 'zod'
import { peerSignal, type PeerRoom, type PeerSignal } from '../shared/calls/collaboration'
import type { CollaborationClient } from './client'
import { stun } from './trust'

const hex = z.string().regex(/^[a-f0-9]{64}$/)
const proof = z.strictObject({
  signature: z.string().max(256),
  payload: z.strictObject({
    version: z.literal(1),
    serviceId: z.uuid(),
    room: z.uuid(),
    generation: z.int().positive(),
    sender: z.string().max(512),
    recipient: z.string().max(512),
    role: z.enum(['view', 'edit']),
    transport: z.enum(['direct', 'relay']),
    localFingerprint: hex,
    remoteFingerprint: z.union([hex, z.literal('offer')]),
    sdpSha256: hex,
  }),
})
const description = z.strictObject({ type: z.enum(['offer', 'answer']), sdp: z.string().min(1).max(12000) })
const signed = z.strictObject({ description, proof })
const ice = z.strictObject({
  candidate: z.string().max(2048),
  sdpMid: z.string().max(128).nullable().optional(),
  sdpMLineIndex: z.int().nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
})

function fingerprint(sdp: string) {
  const certs = [...sdp.matchAll(/^a=fingerprint:sha-256 ([a-f0-9:]+)\r?$/gim)]
  if (certs.length !== 1 || !sdp.includes('m=application ') || /^m=(audio|video) /m.test(sdp)) throw new Error('协作通道无效')
  return hex.parse(certs[0]?.[1]?.replaceAll(':', '').toLowerCase())
}

/** Bind the authenticated service's room, both approved keys, permission and the browser's DTLS identities. */
export class PeerChannel {
  readonly #api: CollaborationClient
  readonly #service: string
  readonly #self: string
  readonly #peer: string
  readonly #state: PeerRoom
  #local = ''
  #remote = ''
  #generation = 0
  #transport: PeerSignal['transport'] = 'direct'
  #relay = false
  constructor(api: CollaborationClient, service: string, state: PeerRoom, self: string, peer: string) {
    this.#api = api
    this.#service = service
    this.#state = state
    this.#self = self
    this.#peer = peer
  }

  #start(signal: PeerSignal) {
    if (signal.kind === 'offer') {
      if (
        signal.generation !== this.#generation + 1 ||
        (signal.generation === 1) !== (signal.transport === 'direct') ||
        signal.generation > 2 ||
        (signal.transport === 'relay' && this.#state.owner && !this.#relay)
      )
        throw new Error('连接请求已失效')
      this.#local = ''
      this.#remote = ''
      this.#generation = signal.generation
      this.#transport = signal.transport
    }
    if (signal.generation !== this.#generation || signal.transport !== this.#transport) throw new Error('连接请求已失效')
  }
  #candidate(signal: PeerSignal) {
    return { ...signal, value: JSON.stringify(ice.parse(JSON.parse(signal.value))) }
  }

  async send(signal: PeerSignal) {
    const { room, owner, permission } = this.#state
    if (signal.kind !== 'candidate' && owner !== (signal.kind === 'offer')) throw new Error('协作身份不符')
    this.#start(signal)
    if (signal.kind === 'candidate') return this.#api.signal(this.#service, room, this.#candidate(signal))
    const desc = description.parse(JSON.parse(signal.value))
    if (desc.type !== signal.kind || this.#local || (!owner && !this.#remote)) throw new Error('连接请求无效')
    this.#local = fingerprint(desc.sdp)
    const claim = this.#api.signRtc(
      {
        serviceId: this.#service,
        room,
        sender: this.#self,
        recipient: this.#peer,
        generation: signal.generation,
        role: permission,
        transport: signal.transport,
        localFingerprint: this.#local,
        remoteFingerprint: this.#remote || 'offer',
      },
      desc.sdp,
    )
    await this.#api.signal(this.#service, room, { ...signal, value: JSON.stringify({ description: desc, proof: claim }) })
  }
  receive(signal: PeerSignal): PeerSignal | undefined {
    const { room, owner, permission } = this.#state
    if (signal.generation < this.#generation) return
    if (signal.kind !== 'candidate' && owner !== (signal.kind === 'answer')) throw new Error('协作身份不符')
    this.#start(signal)
    if (signal.kind === 'candidate') return this.#candidate(signal)
    const { description: desc, proof: sig } = signed.parse(JSON.parse(signal.value))
    const claim = sig.payload
    this.#api.verifyRtc(sig, this.#peer, desc.sdp)
    if (
      this.#remote ||
      desc.type !== signal.kind ||
      claim.sender !== this.#peer ||
      claim.recipient !== this.#self ||
      claim.room !== room ||
      claim.serviceId !== this.#service ||
      claim.generation !== this.#generation ||
      claim.transport !== this.#transport ||
      claim.localFingerprint !== fingerprint(desc.sdp) ||
      claim.remoteFingerprint !== (this.#local || 'offer') ||
      (owner && claim.role !== permission)
    )
      throw new Error('协作设备不匹配')
    this.#state.permission = claim.role
    this.#remote = claim.localFingerprint
    return peerSignal.parse({ ...signal, value: JSON.stringify(desc) })
  }

  async relay() {
    const { owner, room } = this.#state
    if (this.#relay || (owner ? this.#generation !== 1 : this.#generation !== 2)) throw new Error('中转请求无效')
    const target = await stun(this.#api.service(this.#service).turnUri)
    if (!target.stun) throw new Error('未配置中转服务')
    this.#relay = true
    this.#api.markDirectFailed(this.#service, room, 1)
    const { urls, username, credential } = await this.#api.relay(this.#service, room, 1)
    // Pin plain TURN to the public address that was actually checked. TLS TURN needs the original certificate name.
    const endpoint = target.stun.replace(/^stun:/, 'turn:')
    return { urls: urls.map((uri) => (uri.startsWith('turns:') ? uri : endpoint + new URL(uri).search)), username, credential }
  }

  verify(generation: number, transport: PeerSignal['transport'], fingerprint?: string) {
    return (
      !!this.#local &&
      !!this.#remote &&
      this.#generation === generation &&
      this.#transport === transport &&
      this.#remote === fingerprint?.replaceAll(':', '').toLowerCase() &&
      (transport === 'direct' || this.#relay)
    )
  }
}
