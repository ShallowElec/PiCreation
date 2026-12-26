import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, verify } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { initState, issueCreator, revokeCreator, serveCollab } from './service.mjs'

let directory = ''
let server

const pem = () => generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
const auth = (token) => ({ authorization: `Bearer ${token}` })
const json = (value) => ({ 'content-type': 'application/json', body: JSON.stringify(value) })

async function call(path, options = {}) {
  const result = await fetch(`http://127.0.0.1:${server.address.port}${path}`, options)
  return { status: result.status, value: await result.json() }
}

async function opened() {
  directory = await mkdtemp(join(tmpdir(), 'picreation-collab-'))
  await initState({
    state: directory,
    publicOrigin: 'https://collab.example.com',
    turnUri: 'turn:turn.example.com:3478',
    turnSecretFile: await turnSecret(),
  })
  server = await serveCollab({ state: directory, port: 0 })
}

async function turnSecret() {
  const file = join(directory, 'turn-secret')
  await import('node:fs/promises').then(({ chmod, writeFile }) =>
    writeFile(file, 'a secret long enough for turn', { mode: 0o600 }).then(() => chmod(file, 0o600)),
  )
  return file
}

afterEach(async () => {
  server?.service.close()
  await new Promise((resolve) => server?.server.close(resolve) ?? resolve())
  server = undefined
  if (directory) await rm(directory, { recursive: true, force: true })
  directory = ''
})

describe('the independent collaboration service', () => {
  it('delimits a signed reply by its UTF-8 byte count without a trailing transfer chunk', async () => {
    await opened()
    const response = await fetch(`http://127.0.0.1:${server.address.port}/hello`, { method: 'POST', ...json({ nonce: '测试' }) })
    expect(response.status).toBe(200)
    const bytes = await response.bytes()
    expect(response.headers.get('content-length')).toBe(String(bytes.length))
    expect(response.headers.has('transfer-encoding')).toBe(false)
  })

  it('signs its identity and keeps private material out of its public state', async () => {
    await opened()
    const hello = await call('/hello', { method: 'POST', ...json({ nonce: 'challenge' }) })
    expect(hello.status).toBe(200)
    expect(hello.value).toMatchObject({
      protocolVersion: 1,
      nonce: 'challenge',
      serviceId: expect.any(String),
      publicKey: expect.stringContaining('PUBLIC KEY'),
    })
    const signed = JSON.stringify({ version: 1, serviceId: hello.value.serviceId, publicKey: hello.value.publicKey, nonce: 'challenge' })
    expect(verify(null, Buffer.from(signed), hello.value.publicKey, Buffer.from(hello.value.signature, 'base64url'))).toBe(true)
    const config = await readFile(join(directory, 'config.json'), 'utf8')
    expect(config).not.toContain('PRIVATE KEY')
    const privateMode = (await stat(join(directory, 'secrets.json'))).mode & 0o777
    expect(process.platform === 'win32' || privateMode === 0o600).toBe(true)
  })

  it('requires approval before a member receives a room session and only relays after direct connection failed', async () => {
    await opened()
    const ownerKey = pem()
    const memberKey = pem()
    const creator = await issueCreator({ state: directory, ownerKey })
    const made = await call('/rooms', {
      method: 'POST',
      headers: { ...auth(creator.credential), 'content-type': 'application/json' },
      body: JSON.stringify({ ownerKey }),
    })
    expect(made.status).toBe(201)
    const room = made.value
    const invite = await call(`/rooms/${room.roomId}/invite`, { method: 'POST', headers: auth(room.ownerToken) })
    expect(invite.status).toBe(201)
    const joined = await call(`/rooms/${room.roomId}/join`, { method: 'POST', ...json({ invite: invite.value.invite, memberKey }) })
    expect(joined.value.verifyCode).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/)
    expect(joined.value).toMatchObject({ ownerKey, memberKey })
    expect(joined.status).toBe(202)
    expect((await call(`/rooms/${room.roomId}/relay`, { method: 'POST', headers: auth(room.ownerToken), ...json({}) })).status).toBe(409)
    const events = new AbortController()
    const stream = await fetch(`http://127.0.0.1:${server.address.port}/rooms/${room.roomId}/events`, {
      headers: auth(joined.value.waitToken),
      signal: events.signal,
    })
    const reader = stream.body.getReader()
    await reader.read()
    const approved = await call(`/rooms/${room.roomId}/approve`, {
      method: 'POST',
      headers: auth(room.ownerToken),
      ...json({ requestId: joined.value.requestId }),
    })
    expect(approved.value.verifyCode).toBe(joined.value.verifyCode)
    expect(approved.status).toBe(200)
    const event = new TextDecoder().decode((await reader.read()).value)
    const memberToken = /"memberToken":"([^"]+)"/.exec(event)?.[1]
    expect(memberToken).toEqual(expect.any(String))
    events.abort()
    // A lost HTTP reply must not create a second session or invalidate the member's first handoff.
    const repeat = (token, requestId) =>
      call(`/rooms/${room.roomId}/approve`, { method: 'POST', headers: auth(token), ...json({ requestId }) })
    expect(await repeat(room.ownerToken, joined.value.requestId)).toEqual(approved)
    expect((await repeat(memberToken, joined.value.requestId)).status).toBe(403)
    expect((await repeat(room.ownerToken, 'not-the-approved-request')).status).toBe(404)
    const recovered = await fetch(`http://127.0.0.1:${server.address.port}/rooms/${room.roomId}/events`, {
      headers: auth(joined.value.waitToken),
    })
    expect(await recovered.text()).toContain(memberToken)
    expect(
      (
        await call(`/rooms/${room.roomId}/signal`, {
          method: 'POST',
          headers: auth(room.ownerToken),
          ...json({ target: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'x'.repeat(50_000) }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await call(`/rooms/${room.roomId}/signal`, {
          method: 'POST',
          headers: auth(room.ownerToken),
          ...json({ target: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'offer' }),
        })
      ).status,
    ).toBe(202)
    expect(
      (
        await call(`/rooms/${room.roomId}/signal`, {
          method: 'POST',
          headers: auth(memberToken),
          ...json({ target: 'owner', transport: 'direct', generation: 2, kind: 'candidate', value: 'stale' }),
        })
      ).status,
    ).toBe(409)
    const blocked = await call(`/rooms/${room.roomId}/relay`, { method: 'POST', headers: auth(memberToken), ...json({}) })
    expect(blocked.status).toBe(409)
    const enabled = await call(`/rooms/${room.roomId}/relay`, {
      method: 'POST',
      headers: auth(room.ownerToken),
      ...json({ direct: 'failed', memberKey, generation: 1 }),
    })
    expect(enabled.status).toBe(200)
    expect(enabled.value).toMatchObject({
      uris: ['turn:turn.example.com:3478'],
      username: expect.stringMatching(/:owner$/),
      credential: expect.any(String),
    })
    const memberRelay = await call(`/rooms/${room.roomId}/relay`, { method: 'POST', headers: auth(memberToken), ...json({}) })
    expect(memberRelay.status).toBe(200)
  })

  it.each([
    { optIn: true, offer: 'member-key', answer: 'owner-key' },
    { optIn: undefined, offer: 'member-key', answer: 'owner-key' },
    { optIn: true, offer: undefined, answer: 'owner-key' },
    { optIn: true, offer: 'member-key', answer: undefined },
  ])('only forwards negotiated EasyTier keys (owner $optIn, offer $offer, answer $answer)', async ({ optIn, offer, answer }) => {
    await opened()
    const ownerKey = pem()
    const creator = await issueCreator({ state: directory, ownerKey })
    const { value: room } = await call('/rooms', {
      method: 'POST',
      headers: auth(creator.credential),
      ...json({ ownerKey, easyTier: optIn }),
    })
    const path = `/rooms/${room.roomId}`
    const headers = auth(room.ownerToken)
    const { value: invite } = await call(`${path}/invite`, { method: 'POST', headers })
    expect(invite).not.toHaveProperty('easyTier')
    const { value: pending } = await call(`${path}/join`, {
      method: 'POST',
      ...json({ invite: invite.invite, memberKey: pem(), easyTier: offer }),
    })
    const events = (token) => fetch(`http://127.0.0.1:${server.address.port}${path}/events`, { headers: auth(token) })
    const owner = await events(room.ownerToken)
    const approve = (easyTier) => call(`${path}/approve`, { method: 'POST', headers, ...json({ requestId: pending.requestId, easyTier }) })
    const receipt = await approve(answer)
    expect(receipt.status).toBe(200)
    expect(await approve('replacement')).toEqual(receipt)
    const member = await events(pending.waitToken)
    expect((await call(path, { method: 'DELETE', headers })).status).toBe(200)
    const join = await owner.text()
    const approved = await member.text()
    expect(join).toContain('event: join')
    expect(approved).toContain('event: approved')
    if (optIn && offer) expect(join).toContain(`"easyTier":"${offer}"`)
    else expect(join).not.toContain('"easyTier"')
    if (optIn && offer && answer) expect(approved).toContain(`"easyTier":"${answer}"`)
    else expect(approved).not.toContain('"easyTier"')
    expect(approved).not.toContain('replacement')
  })

  it('rejects oversized EasyTier messages before consuming the invitation or approval', async () => {
    await opened()
    const ownerKey = pem()
    const creator = await issueCreator({ state: directory, ownerKey })
    const { value: room } = await call('/rooms', {
      method: 'POST',
      headers: auth(creator.credential),
      ...json({ ownerKey, easyTier: true }),
    })
    const path = `/rooms/${room.roomId}`
    const headers = auth(room.ownerToken)
    const { value: invite } = await call(`${path}/invite`, { method: 'POST', headers })
    const memberKey = pem()
    const join = (easyTier) => call(`${path}/join`, { method: 'POST', ...json({ invite: invite.invite, memberKey, easyTier }) })
    const oversized = '测'.repeat(1366)
    expect((await join(oversized)).status).toBe(400)
    const { value: pending } = await join('offer')
    const approve = (easyTier) => call(`${path}/approve`, { method: 'POST', headers, ...json({ requestId: pending.requestId, easyTier }) })
    expect((await approve(oversized)).status).toBe(400)
    expect((await approve('answer')).status).toBe(200)
  })

  it('rejects reused invitations, revoked creators and oversized signals without persisting signal contents', async () => {
    await opened()
    const ownerKey = pem()
    const creator = await issueCreator({ state: directory, ownerKey })
    const made = await call('/rooms', {
      method: 'POST',
      headers: { ...auth(creator.credential), 'content-type': 'application/json' },
      body: JSON.stringify({ ownerKey }),
    })
    const invite = await call(`/rooms/${made.value.roomId}/invite`, { method: 'POST', headers: auth(made.value.ownerToken) })
    const first = await call(`/rooms/${made.value.roomId}/join`, {
      method: 'POST',
      ...json({ invite: invite.value.invite, memberKey: pem() }),
    })
    const second = await call(`/rooms/${made.value.roomId}/join`, {
      method: 'POST',
      ...json({ invite: invite.value.invite, memberKey: pem() }),
    })
    expect([first.status, second.status]).toEqual([202, 401])
    expect(
      (
        await call(`/rooms/${made.value.roomId}/signal`, {
          method: 'POST',
          headers: auth(made.value.ownerToken),
          ...json({ target: 'member', kind: 'offer', data: 'x'.repeat(50_000) }),
        })
      ).status,
    ).toBe(400)
    await revokeCreator({ state: directory, credentialId: creator.credentialId })
    expect(
      (
        await call('/rooms', {
          method: 'POST',
          headers: { ...auth(creator.credential), 'content-type': 'application/json' },
          body: JSON.stringify({ ownerKey }),
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await call(`/rooms/${made.value.roomId}/signal`, {
          method: 'POST',
          headers: auth(made.value.ownerToken),
          ...json({ target: 'member', transport: 'direct', generation: 1, kind: 'offer', value: 'offer' }),
        })
      ).status,
    ).toBe(410)
    expect(await readFile(join(directory, 'secrets.json'), 'utf8')).not.toContain('x'.repeat(100))
  })
})

it('bounds subscriptions for each device and closes active streams when the owner ends the room', async () => {
  await opened()
  const ownerKey = pem()
  const creator = await issueCreator({ state: directory, ownerKey })
  const { value: room } = await call('/rooms', { method: 'POST', headers: auth(creator.credential), ...json({ ownerKey }) })
  const path = '/rooms/' + room.roomId
  const headers = auth(room.ownerToken)
  const subscribe = () => fetch('http://127.0.0.1:' + server.address.port + path + '/events', { headers })
  const first = await subscribe()
  const second = await subscribe()
  expect(second.status).toBe(429)
  expect((await call(path, { method: 'DELETE', headers })).status).toBe(200)
  expect(await first.text()).toContain('event: ready')
  expect((await subscribe()).status).toBe(404)
})

it('refuses to replace a service identity or invalidate creators on repeated setup', async () => {
  await opened()
  const ownerKey = pem()
  const creator = await issueCreator({ state: directory, ownerKey })
  const original = await readFile(join(directory, 'config.json'), 'utf8')
  await expect(initState({ state: directory, publicOrigin: 'https://collab.example.com' })).rejects.toThrow('already initialized')
  expect(await readFile(join(directory, 'config.json'), 'utf8')).toBe(original)
  const response = await call('/rooms', {
    method: 'POST',
    headers: { ...auth(creator.credential), 'content-type': 'application/json' },
    body: JSON.stringify({ ownerKey }),
  })
  expect(response.status).toBe(201)
})

it('keeps the existing creator credential usable if the replacement owner key is invalid', async () => {
  await opened()
  const ownerKey = pem()
  const { credential, credentialId } = await issueCreator({ state: directory, ownerKey })
  const badKey = join(directory, 'invalid.pem')
  await writeFile(badKey, 'invalid', { mode: 0o600 })
  const cli = fileURLToPath(new URL('./service.mjs', import.meta.url))
  await expect(
    promisify(execFile)(process.execPath, [
      cli,
      'creator',
      'rotate',
      '--state',
      directory,
      '--credential',
      credentialId,
      '--owner-key-file',
      badKey,
    ]),
  ).rejects.toThrow('invalid public key')
  const response = await call('/rooms', {
    method: 'POST',
    headers: { ...auth(credential), 'content-type': 'application/json' },
    body: JSON.stringify({ ownerKey }),
  })
  expect(response.status).toBe(201)
})
