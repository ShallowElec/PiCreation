import { isIP } from 'node:net'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
import type { Secrets, Vault } from '../secrets'
import type { PeerIdentityReview } from '../shared/calls/collaboration'
import { KernelError } from '../shared/rpc'
import {
  CollaborationClient,
  servicePackageSchema,
  trustedInviteSchema,
  type ServiceDescriptor,
  type ServicePackage,
  type TrustedInvite,
} from './client'
import { publicAddresses, serviceTransport } from './transport'

export function fingerprint(key: string) {
  const publicKey = createPublicKey(key)
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('协作服务身份无效')
  return (
    'sha256/' +
    createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64')
  )
}

export function inviteLink(service: ServiceDescriptor, room: string, ownerKey: string, token: { invite: string; expiresAt: number }) {
  const { origin, publicKey, protocolVersion, serviceId, turnUri } = service
  const data = trustedInviteSchema.parse({ origin, publicKey, protocolVersion, serviceId, turnUri, room, ownerKey, ...token })
  return origin + '/#invite=' + Buffer.from(JSON.stringify(data)).toString('base64url')
}

export interface Review {
  public: PeerIdentityReview
  value: ServicePackage | TrustedInvite
  client?: string
  expires: number
  checking?: boolean
}

export function inspect(kind: 'service' | 'invite', text: string, client?: string): Review {
  try {
    const link = kind === 'invite' && text.startsWith('https://') ? new URL(text) : undefined
    if (link && (link.pathname !== '/' || link.search || link.username || link.password || !/^#invite=[A-Za-z0-9_-]+$/.test(link.hash)))
      throw new Error()
    const json = link ? Buffer.from(link.hash.slice(8), 'base64url').toString('utf8') : text
    const input: unknown = JSON.parse(json)
    // Both wire formats are flat. Reject duplicate keys before any network access, including escaped spellings.
    if (!input || typeof input !== 'object' || Object.keys(input).length !== [...json.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)].length)
      throw new Error()
    const value = kind === 'service' ? servicePackageSchema.parse(input) : trustedInviteSchema.parse(input)
    if (link && link.origin !== value.origin) throw new Error()
    if (value.expiresAt <= Date.now()) throw new Error()
    if ('ownerKey' in value) fingerprint(value.ownerKey)
    if (value.turnUri) turnEndpoint(value.turnUri)
    return {
      client,
      value,
      expires: Math.min(Date.now() + 300000, value.expiresAt),
      public: { id: randomUUID(), origin: value.origin, fingerprint: fingerprint(value.publicKey), turnUri: value.turnUri },
    }
  } catch {
    throw new KernelError('invalid', kind === 'invite' ? '邀请无效或已过期' : '建房授权无效或已过期')
  }
}

export async function checkService(review: Review, proxy: string) {
  let saved: Secrets = {}
  const temporary: Vault = { read: () => saved, change: (change) => Promise.resolve((saved = change(saved))) }
  const value = review.value
  await stun(value.turnUri)
  const transport = serviceTransport(value.origin, undefined, proxy)
  const client = new CollaborationClient({ vault: temporary, fetch: transport.fetch })
  const { protocolVersion, serviceId, origin, publicKey, turnUri } = value
  await client.acceptMemberService({ protocolVersion, serviceId, origin, publicKey, turnUri })
  await client.hello(value.serviceId)
  return { ...review.public, tls: transport.pin() }
}

export function pinned(vault: Vault, origin: string, pin: string, proxy: string) {
  return new CollaborationClient({ vault, fetch: serviceTransport(origin, pin, proxy).fetch })
}

function turnEndpoint(uri: string) {
  const parts = /^(turns?):([a-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(?:udp|tcp))?$/i.exec(uri)
  const host = parts?.[2]?.toLowerCase()
  if (
    !parts ||
    !host ||
    isIP(host) ||
    !host.includes('.') ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    (parts[3] !== undefined && (Number(parts[3]) < 1 || Number(parts[3]) > 65535)) ||
    new URL('https://' + host).hostname !== host
  )
    throw new Error('中转地址无效')
  return { host, port: parts[1] === 'turn' && parts[3] ? parts[3] : '3478' }
}

/** STUN uses the checked public address. TLS TURN keeps its verified host name to validate the certificate. */
export async function stun(uri?: string) {
  if (!uri) return {}
  const { host, port } = turnEndpoint(uri)
  const addresses = await publicAddresses(host)
  const address = addresses.find((item) => item.family === 4) ?? addresses[0]
  if (!address) throw new Error('找不到中转地址')
  return { stun: 'stun:' + (address.family === 6 ? '[' + address.address + ']' : address.address) + ':' + port }
}
