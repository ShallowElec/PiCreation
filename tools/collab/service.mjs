import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  timingSafeEqual,
} from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const VERSION = 1
const MAX_BODY = 65_536
const MAX_SIGNAL = 49_152
const MAX_EVENTS = 32
const MAX_ROOMS = 64
const INVITE_MS = 10 * 60_000
const SESSION_MS = 8 * 60 * 60_000
const CREATOR_MS = 30 * 24 * 60 * 60_000

const fail = (status, message) => Object.assign(new Error(message), { status })
const now = () => Date.now()
const id = () => randomUUID()
const secret = () => randomBytes(32).toString('base64url')
const digest = (value) => createHmac('sha256', 'picreation-collab').update(value).digest('base64url')
const equal = (left, right) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right))
const hello = ({ serviceId, publicKey, nonce }) => JSON.stringify({ version: VERSION, serviceId, publicKey, nonce })
const shortCode = (roomId, ownerKey, memberKey) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = createHash('sha256').update(`${roomId}\n${ownerKey}\n${memberKey}`).digest()
  const part = (from) => [...bytes.subarray(from, from + 3)].map((byte) => alphabet[byte % alphabet.length]).join('')
  return `${part(0)}-${part(3)}`
}

function json(value) {
  return `${JSON.stringify(value)}\n`
}

function origin(value) {
  const parsed = new URL(value)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash)
    throw fail(400, 'origin must be an HTTPS origin')
  return parsed.origin
}

function publicKey(value) {
  if (typeof value !== 'string' || value.length > 2_000) throw fail(400, 'invalid public key')
  try {
    const key = createPublicKey(value)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519')
    return key.export({ type: 'spki', format: 'pem' }).toString()
  } catch {
    throw fail(400, 'invalid public key')
  }
}

function text(value, limit, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > limit) throw fail(400, `invalid ${label}`)
  return value
}

// Only the two devices verify the signed key exchange. It is never part of the invitation or service state on disk.
function easyTierMessage(value) {
  if (value === undefined) return
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 4096) throw fail(400, 'invalid EasyTier message')
  return value
}

async function readable(file) {
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`${file} is not a file`)
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error(`${file} must not be readable by other users`)
  return readFile(file, 'utf8')
}

export async function initState({ state, publicOrigin, turnUri, turnSecretFile } = {}) {
  if (!state || !publicOrigin) throw new Error('init needs --state and --origin')
  const configFile = resolve(state, 'config.json')
  const secretsFile = resolve(state, 'secrets.json')
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519')
  const turnSecret = turnSecretFile ? (await readable(resolve(turnSecretFile))).trim() : undefined
  if (turnSecret !== undefined && turnSecret.length < 16) throw new Error('TURN secret is too short')
  const config = {
    schemaVersion: VERSION,
    serviceId: id(),
    publicOrigin: origin(publicOrigin),
    publicKey: key.export({ type: 'spki', format: 'pem' }).toString(),
    turn: turnUri === undefined ? undefined : { uri: new URL(turnUri).toString() },
  }
  const secrets = {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    turnSecret,
    creators: [],
  }
  await mkdir(state, { recursive: true, mode: 0o700 })
  const files = await readdir(state)
  if (files.includes('config.json') || files.includes('secrets.json')) throw new Error('service already initialized')
  const options = { flag: 'wx', mode: 0o600 }
  await writeFile(configFile, json(config), options)
  await writeFile(secretsFile, json(secrets), options)
  return config
}

async function stateAt(state) {
  const root = resolve(state)
  const [configText, secretsText] = await Promise.all([readable(resolve(root, 'config.json')), readable(resolve(root, 'secrets.json'))])
  const config = JSON.parse(configText)
  const secrets = JSON.parse(secretsText)
  if (config.schemaVersion !== VERSION || !config.serviceId || !config.publicKey || !secrets.privateKey || !Array.isArray(secrets.creators))
    throw new Error('invalid collaboration service state')
  origin(config.publicOrigin)
  publicKey(config.publicKey)
  createPrivateKey(secrets.privateKey)
  return { root, config, secrets }
}

async function saveSecrets(value) {
  // The live service reads this file on every authorization. It must see a complete credential list.
  const temporary = resolve(value.root, id() + '.tmp')
  try {
    await writeFile(temporary, json(value.secrets), { mode: 0o600, flag: 'wx' })
    await rename(temporary, resolve(value.root, 'secrets.json'))
  } finally {
    await rm(temporary, { force: true })
  }
}

function credential(parts) {
  if (typeof parts !== 'string') return undefined
  const match = /^pc_collab_([0-9a-f-]{36})_([A-Za-z0-9_-]{43})$/.exec(parts)
  return match ? { id: match[1], secret: match[2] } : undefined
}

export async function issueCreator({ state, ownerKey, expiresAt = now() + CREATOR_MS }) {
  return addCreator(await stateAt(state), ownerKey, expiresAt)
}

async function addCreator(service, ownerKey, expiresAt) {
  const owner = publicKey(ownerKey)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now()) throw new Error('invalid creator expiry')
  const credentialId = id()
  const value = secret()
  service.secrets.creators.push({ id: credentialId, owner, expiresAt, secret: digest(value), revokedAt: null })
  await saveSecrets(service)
  return {
    protocolVersion: VERSION,
    origin: service.config.publicOrigin,
    publicKey: service.config.publicKey,
    turnUri: service.config.turn?.uri,
    credential: `pc_collab_${credentialId}_${value}`,
    credentialId,
    serviceId: service.config.serviceId,
    expiresAt,
  }
}

async function rotateCreator({ state, credentialId, ownerKey, expiresAt }) {
  const service = await stateAt(state)
  const current = service.secrets.creators.find((entry) => entry.id === credentialId)
  if (!current || current.revokedAt) throw new Error('creator credential not found')
  current.revokedAt = now()
  return addCreator(service, ownerKey ?? current.owner, expiresAt ?? now() + CREATOR_MS)
}

export async function revokeCreator({ state, credentialId }) {
  const service = await stateAt(state)
  const current = service.secrets.creators.find((entry) => entry.id === credentialId)
  if (!current) throw new Error('creator credential not found')
  current.revokedAt = now()
  await saveSecrets(service)
}

function body(request) {
  return new Promise((resolveBody, reject) => {
    let size = 0
    let value = ''
    request.setEncoding('utf8')
    request.on('data', (part) => {
      size += Buffer.byteLength(part)
      if (size > MAX_BODY) request.destroy(fail(413, 'body too large'))
      else value += part
    })
    request.on('error', reject)
    request.on('end', () => {
      try {
        resolveBody(value === '' ? {} : JSON.parse(value))
      } catch {
        reject(fail(400, 'invalid JSON'))
      }
    })
  })
}

function reply(response, status, value) {
  const body = Buffer.from(json(value))
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  })
  response.end(body)
}

function authorization(request) {
  const value = request.headers.authorization
  return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : undefined
}

function record(events, event) {
  events.push(event)
  if (events.length > MAX_EVENTS) events.shift()
}

export function createCollabService({ config, secrets: initialSecrets, loadSecrets, clock = now, random = id, limits = {} }) {
  let secrets = initialSecrets
  const rooms = new Map()
  const watchers = new Map()
  const limitRooms = limits.rooms ?? MAX_ROOMS
  const configKey = createPrivateKey(secrets.privateKey)
  const helloSignature = (nonce) =>
    sign(null, Buffer.from(hello({ serviceId: config.serviceId, publicKey: config.publicKey, nonce })), configKey).toString('base64url')
  const expired = (entry) => entry.expiresAt <= clock()
  const prune = () => {
    for (const [roomId, room] of rooms) {
      for (const [inviteId, invite] of room.invitations) if (expired(invite)) room.invitations.delete(inviteId)
      for (const [requestId, request] of room.requests) if (expired(request)) room.requests.delete(requestId)
      if (room.expiresAt <= clock()) {
        rooms.delete(roomId)
        watchers.get(roomId)?.forEach((watcher) => watcher.response.end())
        watchers.delete(roomId)
      }
    }
  }
  const creator = async (request) => {
    const parsed = credential(authorization(request))
    if (!parsed) throw fail(401, 'creator credential required')
    if (loadSecrets) secrets = await loadSecrets()
    const item = secrets.creators.find((entry) => entry.id === parsed.id)
    if (!item || item.revokedAt || expired(item) || !equal(item.secret, digest(parsed.secret)))
      throw fail(401, 'invalid creator credential')
    return item
  }
  const closeRoom = (roomId) => {
    rooms.delete(roomId)
    for (const watcher of watchers.get(roomId) ?? []) watcher.response.end()
    watchers.delete(roomId)
  }
  const room = async (roomId) => {
    prune()
    const item = rooms.get(roomId)
    if (!item) throw fail(404, 'room not found')
    if (loadSecrets) secrets = await loadSecrets()
    const owner = secrets.creators.find((entry) => entry.id === item.creatorId)
    if (!owner || owner.revokedAt || expired(owner)) {
      closeRoom(roomId)
      throw fail(410, 'room owner credential is no longer valid')
    }
    return item
  }
  const session = (request, current) => {
    const token = authorization(request)
    if (!token) throw fail(401, 'room session required')
    const found = [...current.sessions.values()].find((item) => !expired(item) && equal(item.token, digest(token)))
    if (!found) throw fail(401, 'invalid room session')
    return found
  }
  const eventText = (event) => `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
  const flush = (watcher) => {
    if (watcher.blocked || watcher.closed) return
    const events = watcher.session.events
    while (true) {
      const event = events.find((item) => item.seq > watcher.last)
      if (!event) return
      watcher.last = event.seq
      if (!watcher.response.write(eventText(event))) {
        watcher.blocked = true
        watcher.response.once('drain', () => {
          watcher.blocked = false
          flush(watcher)
        })
        return
      }
    }
  }
  const publish = (current, target, event) => {
    const recipient = current.sessions.get(target)
    if (!recipient) return
    const message = { ...event, seq: ++recipient.sequence }
    record(recipient.events, message)
    for (const watcher of watchers.get(current.id) ?? []) {
      if (watcher.role !== target) continue
      if (watcher.pending && event.type !== 'approved') continue
      if (watcher.pending) {
        watcher.response.write(eventText(message))
        watcher.response.end()
        watcher.closed = true
      } else flush(watcher)
    }
  }
  const open = async (request, response) => {
    const url = new URL(request.url ?? '/', config.publicOrigin)
    try {
      if (request.method === 'GET' && url.pathname === '/health')
        return reply(response, 200, { ok: true, protocolVersion: VERSION, serviceId: config.serviceId })
      if (request.method === 'POST' && url.pathname === '/hello') {
        const { nonce } = await body(request)
        const value = text(nonce, 128, 'nonce')
        return reply(response, 200, {
          protocolVersion: VERSION,
          serviceId: config.serviceId,
          publicKey: config.publicKey,
          nonce: value,
          signature: helloSignature(value),
        })
      }
      if (request.method === 'POST' && url.pathname === '/rooms') {
        const owner = await creator(request)
        prune()
        if (rooms.size >= limitRooms) throw fail(429, 'room limit reached')
        const given = await body(request)
        const ownerKey = publicKey(given.ownerKey)
        if (owner.owner !== ownerKey) throw fail(403, 'creator is bound to another owner')
        const roomId = random()
        const ownerToken = secret()
        const current = {
          id: roomId,
          creatorId: owner.id,
          ownerKey,
          easyTier: given.easyTier === true,
          expiresAt: clock() + SESSION_MS,
          sessions: new Map(),
          invitations: new Map(),
          requests: new Map(),
          generations: new Map(),
        }
        current.sessions.set('owner', {
          role: 'owner',
          key: ownerKey,
          token: digest(ownerToken),
          expiresAt: current.expiresAt,
          sequence: 0,
          events: [],
        })
        rooms.set(roomId, current)
        return reply(response, 201, { protocolVersion: VERSION, roomId, ownerToken, expiresAt: current.expiresAt })
      }
      const matches = /^\/rooms\/([0-9a-f-]{36})(?:\/(join|invite|approve|signal|relay|events))?$/.exec(url.pathname)
      if (!matches) throw fail(404, 'route not found')
      const current = await room(matches[1])
      const operation = matches[2]
      if (request.method === 'DELETE' && !operation) {
        if (session(request, current).role !== 'owner') throw fail(403, 'only the owner can end collaboration')
        closeRoom(current.id)
        return reply(response, 200, { closed: true })
      }
      if (request.method === 'POST' && operation === 'invite') {
        const caller = session(request, current)
        if (caller.role !== 'owner') throw fail(403, 'only the owner can invite')
        if (current.invitations.size || current.requests.size || [...current.sessions.values()].some((item) => item.role === 'member'))
          throw fail(409, 'room already has a member')
        const token = secret()
        const invitation = { id: random(), token: digest(token), expiresAt: clock() + INVITE_MS }
        current.invitations.set(invitation.id, invitation)
        return reply(response, 201, { invite: `${invitation.id}.${token}`, expiresAt: invitation.expiresAt })
      }
      if (request.method === 'POST' && operation === 'join') {
        const given = await body(request)
        const [inviteId, inviteToken] = text(given.invite, 256, 'invite').split('.')
        const invitation = current.invitations.get(inviteId)
        if (!invitation || expired(invitation) || !inviteToken || !equal(invitation.token, digest(inviteToken)))
          throw fail(401, 'invalid invite')
        if (current.requests.size || [...current.sessions.values()].some((item) => item.role === 'member'))
          throw fail(409, 'room already has a member')
        const key = publicKey(given.memberKey)
        const offer = easyTierMessage(given.easyTier)
        const waitToken = secret()
        const pending = {
          id: random(),
          key,
          easyTier: current.easyTier && offer !== undefined,
          waitToken: digest(waitToken),
          verifyCode: shortCode(current.id, current.ownerKey, key),
          expiresAt: invitation.expiresAt,
        }
        current.requests.set(pending.id, pending)
        current.invitations.delete(invitation.id)
        publish(current, 'owner', { type: 'join', requestId: pending.id, memberKey: key, ...(pending.easyTier && { easyTier: offer }) })
        return reply(response, 202, {
          requestId: pending.id,
          waitToken,
          verifyCode: pending.verifyCode,
          ownerKey: current.ownerKey,
          memberKey: key,
          expiresAt: pending.expiresAt,
        })
      }
      if (request.method === 'POST' && operation === 'approve') {
        const caller = session(request, current)
        if (caller.role !== 'owner') throw fail(403, 'only the owner can approve')
        const { requestId, easyTier } = await body(request)
        const id = text(requestId, 64, 'request id')
        // A repeat from this room's owner returns the receipt, never another token or approval event.
        const receipt = current.sessions.get('member')?.approval
        if (receipt?.id === id) return reply(response, 200, receipt.result)
        const pending = current.requests.get(id)
        if (!pending || expired(pending)) throw fail(404, 'join request not found')
        const answer = easyTierMessage(easyTier)
        const memberToken = secret()
        const result = { approved: true, ownerKey: current.ownerKey, memberKey: pending.key, verifyCode: pending.verifyCode }
        current.sessions.set('member', {
          role: 'member',
          approval: { id, result },
          key: pending.key,
          token: digest(memberToken),
          handoff: { token: pending.waitToken, expiresAt: pending.expiresAt },
          expiresAt: current.expiresAt,
          sequence: 0,
          events: [],
        })
        current.requests.delete(pending.id)
        publish(current, 'member', {
          type: 'approved',
          requestId: pending.id,
          memberToken,
          ownerKey: current.ownerKey,
          memberKey: pending.key,
          verifyCode: pending.verifyCode,
          ...(pending.easyTier && answer && { easyTier: answer }),
          expiresAt: current.expiresAt,
        })
        return reply(response, 200, result)
      }
      if (request.method === 'POST' && operation === 'signal') {
        const caller = session(request, current)
        const given = await body(request)
        const target = given.target === 'owner' || given.target === 'member' ? given.target : undefined
        if (!target || target === caller.role || !current.sessions.has(target)) throw fail(400, 'invalid signal target')
        const kind = given.kind === 'offer' || given.kind === 'answer' || given.kind === 'candidate' ? given.kind : undefined
        const transport = given.transport === 'direct' || given.transport === 'relay' ? given.transport : undefined
        const generation = given.generation
        const value = text(given.value, MAX_SIGNAL, 'signal')
        if (!kind || !transport || !Number.isSafeInteger(generation) || generation < 1) throw fail(400, 'invalid signal')
        if (transport === 'relay' && (!current.relayAllowed || current.relayAllowed.expiresAt <= clock()))
          throw fail(409, 'direct connection has not failed')
        if ((kind === 'offer' && caller.role !== 'owner') || (kind === 'answer' && caller.role !== 'member'))
          throw fail(403, 'only the owner can initiate the connection')
        const direction = `${caller.role}:${target}:${transport}`
        const opposite = `${target}:${caller.role}:${transport}`
        if (kind === 'offer') {
          const previous = current.generations.get(direction) ?? 0
          if (generation <= previous) throw fail(409, 'stale signal generation')
          current.generations.set(direction, generation)
          if (transport === 'direct') current.directGeneration = generation
        } else if (current.generations.get(opposite) !== generation && current.generations.get(direction) !== generation) {
          throw fail(409, 'stale signal generation')
        }
        publish(current, target, { type: 'signal', from: caller.role, transport, generation, kind, value })
        return reply(response, 202, { queued: true })
      }
      if (request.method === 'POST' && operation === 'relay') {
        const caller = session(request, current)
        const given = await body(request)
        const member = current.sessions.get('member')
        if (caller.role === 'owner' && given.direct === 'failed') {
          if (!member || given.memberKey !== member.key) throw fail(400, 'relay pair does not match')
          if (!Number.isSafeInteger(given.generation) || given.generation !== current.directGeneration)
            throw fail(409, 'direct connection has not failed')
          current.relayAllowed = {
            memberKey: member.key,
            generation: given.generation,
            expiresAt: Math.min(current.expiresAt, clock() + 10 * 60_000),
          }
        }
        if (
          !current.relayAllowed ||
          current.relayAllowed.expiresAt <= clock() ||
          (caller.role === 'member' && caller.key !== current.relayAllowed.memberKey)
        )
          throw fail(409, 'direct connection has not failed')
        if (!config.turn || !secrets.turnSecret) throw fail(503, 'relay is unavailable')
        const expiry = Math.floor((clock() + 10 * 60_000) / 1_000)
        const username = `${expiry}:${current.id}:${caller.role}`
        const password = createHmac('sha1', secrets.turnSecret).update(username).digest('base64')
        return reply(response, 200, { uris: [config.turn.uri], username, credential: password, expiresAt: expiry * 1_000 })
      }
      if (request.method === 'GET' && operation === 'events') {
        let caller
        let pending = false
        try {
          caller = session(request, current)
        } catch (error) {
          const token = authorization(request)
          const waiting = [...current.requests.values()].find((item) => !expired(item) && token && equal(item.waitToken, digest(token)))
          const accepted = current.sessions.get('member')
          if (waiting) {
            caller = { role: 'member', key: waiting.key, expiresAt: waiting.expiresAt, events: [], sequence: 0 }
            pending = true
          } else if (accepted?.handoff && !expired(accepted.handoff) && token && equal(accepted.handoff.token, digest(token))) {
            caller = accepted
            pending = true
          } else throw error
        }
        const subscriptions = (watchers.get(current.id) ?? []).filter((entry) => !entry.closed)
        if (subscriptions.some((entry) => entry.role === caller.role)) throw fail(429, 'device already subscribed')
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        response.write('event: ready\ndata: {}\n\n')
        if (pending && current.sessions.get('member') === caller) {
          const approved = caller.events.find((event) => event.type === 'approved')
          if (approved) response.write(eventText(approved))
          return response.end()
        }
        const last = Number(request.headers['last-event-id'] ?? 0)
        const subscription = {
          role: caller.role,
          response,
          session: caller,
          last: Number.isSafeInteger(last) && last >= 0 ? last : 0,
          pending,
          blocked: false,
          closed: false,
        }
        subscriptions.push(subscription)
        watchers.set(current.id, subscriptions)
        flush(subscription)
        response.on('close', () => {
          subscription.closed = true
          const others = (watchers.get(current.id) ?? []).filter((item) => item !== subscription)
          if (others.length) watchers.set(current.id, others)
          else watchers.delete(current.id)
        })
        return
      }
      throw fail(405, 'method not allowed')
    } catch (error) {
      if (response.headersSent) return response.end()
      const status = typeof error?.status === 'number' ? error.status : 500
      return reply(response, status, { error: status === 500 ? 'internal error' : error.message })
    }
  }
  // Expire idle rooms too. SSE comments keep a healthy subscription alive through an idle reverse proxy.
  const sweep = setInterval(() => {
    prune()
    for (const entries of watchers.values())
      for (const entry of entries) {
        if (entry.closed) continue
        if (expired(entry.session)) {
          entry.closed = true
          entry.response.end()
        } else if (!entry.blocked) entry.response.write(': ping\n\n')
      }
  }, 20000).unref()
  return {
    open,
    rooms,
    close: () => {
      clearInterval(sweep)
      for (const subscriptions of watchers.values()) for (const subscription of subscriptions) subscription.response.end()
      watchers.clear()
    },
  }
}

export async function serveCollab({ state, host = '127.0.0.1', port = 8787, clock, random, limits } = {}) {
  if (!state) throw new Error('serve needs --state')
  // A compose-only container uses 0.0.0.0 on its private network. The deployment keeps that port unpublished.
  if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0'].includes(host))
    throw new Error('service must listen on loopback or a private container network')
  const loaded = await stateAt(state)
  const service = createCollabService({ ...loaded, loadSecrets: async () => (await stateAt(state)).secrets, clock, random, limits })
  const server = createServer(service.open)
  await new Promise((resolveListen, reject) => server.once('error', reject).listen(port, host, resolveListen))
  return { server, service, address: server.address() }
}

function option(args, name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

async function main(args = process.argv.slice(2), output = process.stdout) {
  const [command, subcommand] = args
  const state = option(args, '--state')
  if (command === 'init')
    return output.write(
      json(
        await initState({
          state,
          publicOrigin: option(args, '--origin'),
          turnUri: option(args, '--turn-uri'),
          turnSecretFile: option(args, '--turn-secret-file'),
        }),
      ),
    )
  if (command === 'creator' && subcommand === 'issue')
    return output.write(json(await issueCreator({ state, ownerKey: await readable(resolve(option(args, '--owner-key-file'))) })))
  if (command === 'creator' && subcommand === 'rotate')
    return output.write(
      json(
        await rotateCreator({
          state,
          credentialId: option(args, '--credential'),
          ownerKey: option(args, '--owner-key-file') ? await readable(resolve(option(args, '--owner-key-file'))) : undefined,
        }),
      ),
    )
  if (command === 'creator' && subcommand === 'revoke') return revokeCreator({ state, credentialId: option(args, '--credential') })
  if (command === 'serve') {
    const running = await serveCollab({ state, host: option(args, '--host') ?? '127.0.0.1', port: Number(option(args, '--port') ?? 8787) })
    output.write(json({ listening: running.address }))
    return new Promise((resolveStop) =>
      process.once('SIGTERM', async () => {
        running.service.close()
        running.server.close(resolveStop)
      }),
    )
  }
  throw new Error('usage: service.mjs init|serve|creator issue|rotate|revoke')
}

if (import.meta.main)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  })
