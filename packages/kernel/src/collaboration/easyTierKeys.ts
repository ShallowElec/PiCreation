import { createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from 'node:crypto'
import { canonical, type CollaborationClient, type HandshakeClaim } from './client'

type Permission = HandshakeClaim['role']
const MEMBER = 'picreation.easytier/v1/offer'
const OWNER = 'picreation.easytier/v1/answer'
const encode = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64url')

/** One ephemeral exchange per join. Only the public key, message kind and device signature travel through signalling. */
export class EasyTierKeys {
  readonly #api: CollaborationClient
  readonly #context: { service: string; room: string; self: string; peer: string }
  readonly #pair = generateKeyPairSync('x25519')
  readonly #key = encode(this.#pair.publicKey)
  #state: 'new' | 'offered' | 'accepted' | { offer: string; permission: Permission } = 'new'

  constructor(api: CollaborationClient, service: string, room: string, self: string, peer: string) {
    this.#api = api
    this.#context = { service, room, self, peer }
  }

  offer(): string {
    if (this.#state !== 'new' && this.#state !== 'offered') throw new Error('EasyTier 握手已完成')
    const { signature } = this.#api.signHandshake(this.#claim('self', this.#key))
    this.#state = 'offered'
    return `offer.${this.#key}.${signature}`
  }

  answer(offer: string, permission: Permission): { reply: string; secret: Buffer } {
    // A lost approval response may be retried, but cannot change the approved peer or grant.
    const state = this.#state
    if (state !== 'new' && (typeof state !== 'object' || state.offer !== offer || state.permission !== permission))
      throw new Error('EasyTier 握手不匹配')
    const peer = this.#verify(offer)
    const claim = this.#claim('self', this.#key, peer.payload.localChallenge, permission)
    const { signature } = this.#api.signHandshake(claim)
    const secret = this.#derive(peer.publicKey, claim)
    this.#state = { offer, permission }
    return { reply: `${permission}.${this.#key}.${signature}`, secret }
  }

  accept(reply: string): { permission: Permission; secret: Buffer } {
    if (this.#state !== 'offered') throw new Error('EasyTier 握手已失效')
    const { publicKey, payload } = this.#verify(reply, this.#key)
    const secret = this.#derive(publicKey, payload)
    this.#state = 'accepted'
    return { permission: payload.role, secret }
  }

  // Rebuild the signed context from pinned device identities, never from the service. Only the owner grants a role.
  #claim(from: 'self' | 'peer', key: string, offerKey?: string, role: Permission = 'view'): HandshakeClaim {
    const { service, room, self, peer } = this.#context
    return {
      version: 1,
      serviceId: service,
      room,
      generation: 0,
      sender: from === 'self' ? self : peer,
      recipient: from === 'self' ? peer : self,
      role,
      localChallenge: key,
      remoteChallenge: offerKey ?? 'pending',
      localFingerprint: offerKey ? OWNER : MEMBER,
      remoteFingerprint: offerKey ? MEMBER : OWNER,
    }
  }

  #verify(message: string, offerKey?: string) {
    const [kind, key, signature, extra] = message.split('.', 4)
    // Require canonical, unpadded base64url: a matching SPKI and a 64-byte Ed25519 signature.
    if (
      (kind !== 'offer' && kind !== 'view' && kind !== 'edit') ||
      (kind === 'offer') !== (offerKey === undefined) ||
      extra !== undefined ||
      key?.length !== this.#key.length ||
      key === this.#key ||
      signature?.length !== 86 ||
      Buffer.from(signature, 'base64url').toString('base64url') !== signature
    )
      throw new Error('EasyTier 握手无效')
    const publicKey = createPublicKey({ type: 'spki', format: 'der', key: Buffer.from(key, 'base64url') })
    if (publicKey.asymmetricKeyType !== 'x25519' || encode(publicKey) !== key) throw new Error('EasyTier 公钥无效')
    const payload = this.#claim('peer', key, offerKey, kind === 'offer' ? 'view' : kind)
    this.#api.verifyHandshake({ payload, signature }, this.#context.peer)
    return { payload, publicKey }
  }

  #derive(publicKey: KeyObject, answer: HandshakeClaim) {
    const shared = diffieHellman({ privateKey: this.#pair.privateKey, publicKey })
    try {
      return Buffer.from(hkdfSync('sha256', shared, canonical(answer), 'picreation.easytier/v1/room', 32))
    } finally {
      shared.fill(0)
    }
  }
}
