import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { CollaborationClient, type HandshakeClaim, type OperationClaim } from './client'
import { EasyTierKeys } from './easyTierKeys'
import type { Vault } from '../secrets'

const serviceId = '123e4567-e89b-12d3-a456-426614174000'
const roomId = '223e4567-e89b-12d3-a456-426614174000'
const requestId = '323e4567-e89b-12d3-a456-426614174000'
const servicePair = generateKeyPairSync('ed25519')
const publicKey = servicePair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const packageFor = (overrides: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  serviceId,
  origin: 'https://collab.example.com',
  publicKey,
  turnUri: 'turns://turn.example.com:5349',
  credentialId: '423e4567-e89b-12d3-a456-426614174000',
  credential: `pc_collab_423e4567-e89b-12d3-a456-426614174000_${'a'.repeat(43)}`,
  expiresAt: Date.UTC(2030, 0, 1),
  ...overrides,
})

function vault(): Vault {
  let state: Record<string, Record<string, string>> = {}
  return { read: () => state, change: async (update) => (state = update(state)) }
}

function eventStream(...events: unknown[]) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
        controller.close()
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function brokenEventStream() {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'))
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function buildClient(reply: (url: URL, init?: RequestInit) => unknown = () => ({})) {
  const fetch = vi.fn(
    async (url: URL, init?: RequestInit) =>
      new Response(JSON.stringify(reply(url, init)), { status: 200, headers: { 'content-type': 'application/json' } }),
  ) as unknown as typeof globalThis.fetch
  return {
    client: new CollaborationClient({ vault: vault(), fetch, now: () => Date.UTC(2027, 0, 1), random: () => Buffer.alloc(24, 1) }),
    fetch,
  }
}

const hand = (sender: string, recipient: string): HandshakeClaim => ({
  version: 1,
  serviceId,
  room: roomId,
  generation: 0,
  sender,
  recipient,
  role: 'edit',
  localChallenge: 'local',
  remoteChallenge: 'remote',
  localFingerprint: 'fingerprint-a',
  remoteFingerprint: 'fingerprint-b',
})

describe('CollaborationClient', () => {
  it('does not contact a service while it inspects and accepts a package', async () => {
    const { client, fetch } = buildClient()
    expect(client.inspectService(packageFor()).origin).toBe('https://collab.example.com')
    await client.acceptService(packageFor())
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    'http://collab.example.com',
    'https://u:p@collab.example.com',
    'https://collab.example.com/rooms',
    'https://collab.example.com/?x=1',
  ])('refuses a service package with an unsafe origin %s', (origin) =>
    expect(() => buildClient().client.inspectService(packageFor({ origin }))).toThrow('HTTPS'),
  )

  it('keeps the device private key out of its public identity and signs only valid claims', async () => {
    const { client } = buildClient()
    await client.acceptService(packageFor())
    const mine = await client.identity()
    expect(mine.publicKey).toContain('PUBLIC KEY')
    expect(JSON.stringify(mine)).not.toContain('PRIVATE')
    const signed = client.signHandshake(hand(mine.publicKey, 'peer'))
    client.verifyHandshake(signed, mine.publicKey)
    expect(() => client.signHandshake({ ...signed.payload, sender: signed.payload.recipient })).toThrow('握手')
    const rtc = client.signRtc(
      {
        serviceId,
        room: roomId,
        generation: 1,
        sender: mine.publicKey,
        recipient: 'peer',
        role: 'edit',
        transport: 'direct',
        localFingerprint: 'fingerprint-a',
        remoteFingerprint: 'fingerprint-b',
      },
      'v=0',
    )
    client.verifyRtc(rtc, mine.publicKey, 'v=0')
    expect(() => client.verifyRtc(rtc, mine.publicKey, 'different-sdp')).toThrow('SDP')
  })

  it('rejects altered signed operations and non-whitelisted operation types', async () => {
    const { client } = buildClient()
    await client.acceptService(packageFor())
    const mine = await client.identity()
    const claim: OperationClaim = {
      version: 1,
      serviceId,
      room: roomId,
      generation: 0,
      sender: mine.publicKey,
      recipient: 'peer',
      sequence: 1,
      operationId: requestId,
      type: 'text.set',
      digest: 'abc',
    }
    const signed = client.signOperation(claim)
    expect(() => client.verifyOperation({ ...signed, payload: { ...signed.payload, type: 'node.move' } }, mine.publicKey)).toThrow('验证')
    expect(() => client.signOperation({ ...claim, type: 'run' as never })).toThrow('操作')
  })

  it('checks the canonical signed service hello before room setup', async () => {
    const nonce = Buffer.alloc(24, 1).toString('base64url')
    const signed = { version: 1, serviceId, publicKey, nonce }
    const signature = sign(null, Buffer.from(JSON.stringify(signed)), servicePair.privateKey).toString('base64url')
    const { client, fetch } = buildClient(() => ({ protocolVersion: 1, serviceId, publicKey, nonce, signature }))
    await client.acceptService(packageFor())
    await expect(client.hello(serviceId)).resolves.toEqual({ serviceId, publicKey, nonce })
    expect(fetch).toHaveBeenCalledWith(new URL('https://collab.example.com/hello'), expect.objectContaining({ method: 'POST' }))
  })

  it('uses the creator token only to make a room and keeps its room token in the vault', async () => {
    const { client, fetch } = buildClient((url, init) => {
      expect(url.pathname).toBe('/rooms')
      expect(new Headers(init?.headers).get('authorization')).toContain('pc_collab_')
      expect(JSON.parse(String(init?.body))).not.toHaveProperty('easyTier')
      return { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    })
    await client.acceptService(packageFor())
    await expect(client.createRoom(serviceId)).resolves.toEqual({ room: roomId, expiresAt: Date.UTC(2027, 0, 2) })
    expect(client.session(serviceId, roomId)).toMatchObject({ role: 'owner', token: 'owner-token' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('closes the room without trailing JSON bytes on a persistent connection', async () => {
    const { client, fetch } = buildClient(() => ({
      protocolVersion: 1,
      roomId,
      ownerToken: 'owner-token',
      expiresAt: Date.UTC(2027, 0, 2),
    }))
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)
    await client.close(serviceId, roomId)
    const [, init] = vi.mocked(fetch).mock.calls[1]!
    expect(init?.method).toBe('DELETE')
    expect(init?.body).toBeUndefined()
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer owner-token')
  })

  it('finishes local cleanup when the service already expired the room, without hiding other close errors', async () => {
    const { client, fetch } = buildClient(() => ({
      protocolVersion: 1,
      roomId,
      ownerToken: 'owner-token',
      expiresAt: Date.UTC(2027, 0, 2),
    }))
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(client.close(serviceId, roomId)).rejects.toThrow('503')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 410 }))
    await client.close(serviceId, roomId)
    expect(() => client.session(serviceId, roomId)).toThrow('协作会话已失效')
  })

  it('refuses an expired session though the vault cannot be written to forget it', async () => {
    let now = Date.UTC(2027, 0, 1)
    const kept = vault()
    const room = { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    const client = new CollaborationClient({
      vault: kept,
      fetch: async () => new Response(JSON.stringify(room), { headers: { 'content-type': 'application/json' } }),
      now: () => now,
      random: () => Buffer.alloc(24, 1),
    })
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)
    now = Date.UTC(2027, 0, 3)
    kept.change = () => Promise.reject(new Error('ENOSPC: no space left on device, write'))
    // Twice: the first refusal changes nothing.
    expect(() => client.session(serviceId, roomId)).toThrow('协作会话已失效')
    expect(() => client.session(serviceId, roomId)).toThrow('协作会话已失效')
  })

  it('keeps a member waiting token separate until approval arrives', async () => {
    const { client, fetch } = buildClient(() => ({
      requestId,
      waitToken: 'wait-token',
      verifyCode: 'ABC-234',
      ownerKey: publicKey,
      memberKey: clientIdentity,
      expiresAt: Date.UTC(2027, 0, 2),
    }))
    let clientIdentity = ''
    await client.acceptService(packageFor())
    clientIdentity = (await client.identity()).publicKey
    await expect(client.join(serviceId, roomId, 'invite.secret')).resolves.toMatchObject({ request: requestId, verifyCode: 'ABC-234' })
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body))).not.toHaveProperty('easyTier')
    expect(client.session(serviceId, roomId)).toMatchObject({ role: 'member', token: 'wait-token', pending: true })
    await expect(client.signal(serviceId, roomId, { generation: 0, transport: 'direct', kind: 'offer', value: 'offer' })).rejects.toThrow(
      '尚未获批准',
    )
  })

  it('exchanges signed EasyTier keys only in join and approval, including a lost approval response', async () => {
    const expiresAt = Date.UTC(2027, 0, 2)
    const owner = buildClient((url) =>
      url.pathname === '/rooms'
        ? { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt }
        : { approved: true, ownerKey, memberKey, verifyCode: 'ABC-234' },
    )
    const member = buildClient(() => ({ requestId, waitToken: 'wait-token', expiresAt, ownerKey, memberKey, verifyCode: 'ABC-234' }))
    const { publicKey: ownerKey } = await owner.client.identity()
    const { publicKey: memberKey } = await member.client.identity()
    const service = owner.client.inspectService(packageFor())
    await owner.client.acceptService(packageFor())
    await owner.client.createRoom(serviceId, true)
    const invite = { ...service, room: roomId, ownerKey, invite: 'invite.secret', expiresAt }
    const joining = new EasyTierKeys(member.client, serviceId, roomId, memberKey, ownerKey)
    const hosting = new EasyTierKeys(owner.client, serviceId, roomId, ownerKey, memberKey)
    const offer = joining.offer()
    await member.client.joinInvite(invite, offer)
    const body = (fetch: typeof globalThis.fetch, n = 0) => JSON.parse(String(vi.mocked(fetch).mock.calls[n]![1]?.body))
    expect(body(owner.fetch)).toEqual({ ownerKey, easyTier: true })
    expect(body(member.fetch)).toEqual({ invite: invite.invite, memberKey, easyTier: offer })

    vi.mocked(owner.fetch).mockResolvedValueOnce(eventStream({ type: 'join', requestId, memberKey, easyTier: offer, seq: 1 }))
    const { value: join } = await owner.client.events(serviceId, roomId).next()
    expect(join).toMatchObject({ type: 'join', easyTier: offer })
    const { secret, reply } = hosting.answer(offer, 'edit')
    expect(secret).toHaveLength(32)
    vi.mocked(owner.fetch).mockRejectedValueOnce(new Error('connection reset'))
    await expect(owner.client.approve(serviceId, roomId, requestId, reply)).rejects.toThrow('connection reset')
    const retry = hosting.answer(offer, 'edit')
    expect(retry.secret).toEqual(secret)
    await owner.client.approve(serviceId, roomId, requestId, retry.reply)
    expect(body(owner.fetch, 2)).toEqual({ requestId, easyTier: reply })
    expect(body(owner.fetch, 3)).toEqual(body(owner.fetch, 2))
    const approved = { type: 'approved', requestId, ownerKey, memberKey, expiresAt, memberToken: 'token', verifyCode: 'ABC-234', seq: 1 }
    vi.mocked(member.fetch).mockResolvedValueOnce(eventStream({ ...approved, easyTier: reply }))
    await expect(member.client.events(serviceId, roomId).next()).resolves.toMatchObject({ value: { easyTier: reply } })
    expect(joining.accept(reply)).toEqual({ permission: 'edit', secret })
    expect(JSON.stringify([offer, reply])).not.toContain(secret.toString('base64url'))
    expect(member.client.session(serviceId, roomId)).not.toHaveProperty('easyTier')
  })

  it('refuses relay credentials until direct ICE failure was recorded', async () => {
    const replies = [
      { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) },
      { uris: ['turns://turn.example.com:5349'], username: 'u', credential: 'c', expiresAt: Date.UTC(2027, 0, 2) },
      { uris: ['turns://turn.example.com:5349'], username: 'u', credential: 'c', expiresAt: Date.UTC(2027, 0, 2) },
    ]
    const { client, fetch } = buildClient(() => replies.shift()!)
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)
    await expect(client.relay(serviceId, roomId, 1)).rejects.toThrow('直连尚未失败')
    expect(fetch).toHaveBeenCalledTimes(1)
    client.markDirectFailed(serviceId, roomId, 1)
    await expect(client.relay(serviceId, roomId, 1)).rejects.toThrow('对端身份未知')
    await expect(client.relay(serviceId, roomId, 1)).rejects.toThrow('直连尚未失败')
  })

  it('reopens an interrupted event stream from its last saved event', async () => {
    const room = { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    const first = { type: 'signal', from: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'offer', seq: 1 }
    const second = { type: 'signal', from: 'member', transport: 'direct', generation: 1, kind: 'candidate', value: 'candidate', seq: 2 }
    const replies = [new Response(JSON.stringify(room), { status: 200 }), eventStream(first), eventStream(second)]
    const fetch = vi.fn(async () => replies.shift()!) as unknown as typeof globalThis.fetch
    const wait = vi.fn(async () => {})
    const client = new CollaborationClient({ vault: vault(), fetch, wait, now: () => Date.UTC(2027, 0, 1) })
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)

    const events = client.events(serviceId, roomId)
    await expect(events.next()).resolves.toMatchObject({ value: first })
    await expect(events.next()).resolves.toMatchObject({ value: second })

    expect(wait).toHaveBeenCalledWith(250, undefined)
    expect(fetch).toHaveBeenNthCalledWith(
      3,
      new URL(`https://collab.example.com/rooms/${roomId}/events`),
      expect.objectContaining({ headers: expect.objectContaining({ 'last-event-id': '1' }) }),
    )
  })

  it('retries a stream read failure without replaying a request', async () => {
    const room = { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    const event = { type: 'signal', from: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'offer', seq: 1 }
    const replies = [new Response(JSON.stringify(room), { status: 200 }), brokenEventStream(), eventStream(event)]
    const fetch = vi.fn(async () => replies.shift()!) as unknown as typeof globalThis.fetch
    const wait = vi.fn(async () => {})
    const client = new CollaborationClient({ vault: vault(), fetch, wait, now: () => Date.UTC(2027, 0, 1) })
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)

    await expect(client.events(serviceId, roomId).next()).resolves.toMatchObject({ value: event })
    expect(wait).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('retries a transient event subscription response', async () => {
    const room = { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    const event = { type: 'signal', from: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'offer', seq: 1 }
    const replies = [new Response(JSON.stringify(room), { status: 200 }), new Response(null, { status: 503 }), eventStream(event)]
    const fetch = vi.fn(async () => replies.shift()!) as unknown as typeof globalThis.fetch
    const wait = vi.fn(async () => {})
    const client = new CollaborationClient({ vault: vault(), fetch, wait, now: () => Date.UTC(2027, 0, 1) })
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)

    await expect(client.events(serviceId, roomId).next()).resolves.toMatchObject({ value: event })
    expect(wait).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('does not retry a rejected event subscription', async () => {
    const room = { protocolVersion: 1, roomId, ownerToken: 'owner-token', expiresAt: Date.UTC(2027, 0, 2) }
    const replies = [new Response(JSON.stringify(room), { status: 200 }), new Response(null, { status: 401 })]
    const fetch = vi.fn(async () => replies.shift()!) as unknown as typeof globalThis.fetch
    const wait = vi.fn(async () => {})
    const client = new CollaborationClient({ vault: vault(), fetch, wait, now: () => Date.UTC(2027, 0, 1) })
    await client.acceptService(packageFor())
    await client.createRoom(serviceId)

    await expect(client.events(serviceId, roomId).next()).rejects.toThrow('401')
    expect(wait).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('EasyTierKeys', () => {
  async function pair() {
    const { client: owner } = buildClient()
    const { client: member } = buildClient()
    const { publicKey: host } = await owner.identity()
    const { publicKey: guest } = await member.identity()
    const hosting = new EasyTierKeys(owner, serviceId, roomId, host, guest)
    const joining = new EasyTierKeys(member, serviceId, roomId, guest, host)
    return { owner, member, host, guest, hosting, joining }
  }

  it('rejects an offer bound to another service, room, or pair of devices', async () => {
    const { owner, host, guest, joining } = await pair()
    const offer = joining.offer()
    for (const keys of [
      new EasyTierKeys(owner, requestId, roomId, host, guest),
      new EasyTierKeys(owner, serviceId, requestId, host, guest),
      new EasyTierKeys(owner, serviceId, roomId, publicKey, guest),
      new EasyTierKeys(owner, serviceId, roomId, host, publicKey),
    ])
      expect(() => keys.answer(offer, 'view')).toThrow()
  })

  it('rejects altered permission, swapped keys and reused replies even between the same devices', async () => {
    const { owner, member, host, guest, hosting, joining } = await pair()
    const offer = joining.offer()
    const { reply, secret } = hosting.answer(offer, 'view')
    const next = new EasyTierKeys(member, serviceId, roomId, guest, host)
    const fresh = next.offer()
    expect(() => hosting.answer(fresh, 'view')).toThrow()
    expect(() => next.accept(reply)).toThrow()
    expect(() => joining.accept(reply.replace('view', 'edit'))).toThrow()
    expect(() => joining.accept(reply + '=')).toThrow()
    expect(() => joining.accept(offer)).toThrow()
    expect(joining.accept(reply)).toEqual({ permission: 'view', secret })
    expect(() => joining.accept(reply)).toThrow()
    const renewed = new EasyTierKeys(owner, serviceId, roomId, host, guest).answer(fresh, 'view')
    expect(next.accept(renewed.reply).secret).not.toEqual(secret)
  })

  it('rejects a signing key substituted for an ephemeral exchange key', async () => {
    const { joining, hosting } = await pair()
    const invalid = servicePair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')
    const offer = joining.offer().replace(/\.[^.]+\./, `.${invalid}.`)
    expect(() => hosting.answer(offer, 'view')).toThrow('公钥')
  })
})
