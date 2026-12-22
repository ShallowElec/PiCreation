import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createKernel } from '../../packages/kernel/src/kernel'
import { createCollabService, initState, issueCreator } from './service.mjs'

let owner, member, service, directory, creator
let dropApproval = false
const origin = 'https://peer.example.com'
const keychain = { encrypt: async (value) => Buffer.from(value), decrypt: async (data) => data.toString() }
const cert = (byte) => Array(32).fill(byte).join(':')
const sent = []

// Exercise the actual service handler and its long-lived event streams without TLS, sockets, or any external account.
vi.mock('../../packages/kernel/src/collaboration/transport', () => ({
  serviceTransport: () => {
    const connection = Symbol()
    return {
      pin: () => 'test-pin',
      fetch: async (url, init = {}) => {
        const request = Object.assign(Readable.from(init.body ? [init.body] : []), {
          url: url.pathname,
          method: init.method ?? 'GET',
          headers: Object.fromEntries(new Headers(init.headers)),
        })
        const stream = new PassThrough()
        sent.push({ url: url.pathname, body: init.body, connection })
        const result = Promise.withResolvers()
        stream.writeHead = (status, headers) => {
          stream.headersSent = true
          if (dropApproval && request.url.endsWith('/approve') && status === 200) {
            dropApproval = false
            result.reject(new Error('lost approval reply'))
            return
          }
          result.resolve(new Response(Readable.toWeb(stream), { status, headers }))
        }
        init.signal?.addEventListener(
          'abort',
          () => {
            request.destroy()
            stream.end()
          },
          { once: true },
        )
        void service.open(request, stream).catch(result.reject)
        return result.promise
      },
    }
  },
}))

function desktop(name) {
  return createKernel({
    dataDir: join(directory, name),
    projectsDir: join(directory, name, 'projects'),
    version: '1.0',
    keychain,
    fakeBackend: true,
  })
}

async function accept(app, kind, code) {
  const review = await app.peerInspect(kind, code)
  const checked = await app.peerCheck(review.id)
  expect(checked.tls).toBe('test-pin')
  return app.peerAccept(review.id)
}

beforeEach(async () => {
  dropApproval = false
  sent.length = 0
  directory = await mkdtemp(join(tmpdir(), 'pic-peer-test-'))
  owner = await desktop('owner')
  member = await desktop('member')
  const state = join(directory, 'signal')
  const { deviceKey } = await owner.peerEnable(true)
  await member.peerEnable(true)
  await initState({ state, publicOrigin: origin })
  creator = await issueCreator({ state, ownerKey: deviceKey })
  const { readFile } = await import('node:fs/promises')
  const read = async (file) => JSON.parse(await readFile(join(state, file), 'utf8'))
  service = createCollabService({ config: await read('config.json'), secrets: await read('secrets.json') })
  await accept(owner, 'service', JSON.stringify(creator))
})
afterEach(async () => {
  await owner?.close()
  await member?.close()
  service?.close()
  await rm(directory, { recursive: true, force: true })
})

async function waiting(app, room, predicate) {
  let result
  await vi.waitFor(async () => {
    result = await app.peerPoll(room)
    expect(predicate(result)).toBe(true)
  })
  return result
}

async function connect(permission = 'edit') {
  const { room, invite } = await owner.peerHost(permission)
  const publicInvite = JSON.parse(Buffer.from(new URL(invite).hash.slice(8), 'base64url'))
  expect(publicInvite).not.toHaveProperty('credential')
  const joining = await accept(member, 'invite', invite)
  const { state } = await waiting(owner, room, (r) => r.state.phase === 'checking')
  expect(state.code).toBe(joining.code)
  expect((await owner.peerPoll(room)).outgoing).toEqual([])
  await expect(member.peerApprove(room, state.request)).rejects.toThrow()
  await owner.peerApprove(room, state.request)
  await waiting(member, room, (r) => r.state.phase === 'approved')
  const signal = async (from, to, kind, byte) => {
    const sdp = 'v=0\r\na=fingerprint:sha-256 ' + cert(byte) + '\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
    await from.peerSignal(room, { generation: 1, transport: 'direct', kind, value: JSON.stringify({ type: kind, sdp }) })
    const next = await waiting(to, room, (r) => r.signals.length === 1)
    expect(JSON.parse(next.signals[0].value)).toEqual({ type: kind, sdp })
  }
  await signal(owner, member, 'offer', 'AA')
  await signal(member, owner, 'answer', 'BB')
  expect(await owner.peerReady(room, 1, 'direct', cert('BB'))).toBe(true)
  expect(await member.peerReady(room, 1, 'direct', cert('AA'))).toBe(true)
  await deliver(owner, member, room)
  return room
}
async function deliver(from, to, room) {
  const update = await from.peerPoll(room)
  expect(update.outgoing.length).toBeGreaterThan(0)
  for (const frame of update.outgoing) await to.peerReceive(room, frame)
  return update.outgoing
}
async function script(value) {
  const put = [{ id: 'story/episode-1', params: { title: '港口', script: value, shots: [] } }]
  const result = await owner.execute({ command: 'film.save', args: { put, remove: [] } })
  expect(result.ok).toBe(true)
}

it('keeps the identity probes separate from room creation and the guest join', async () => {
  const { invite } = await owner.peerHost('view')
  await accept(member, 'invite', invite)
  const probes = sent.filter((r) => r.url === '/hello')
  const create = sent.find((r) => r.url === '/rooms')
  const join = sent.find((r) => r.url.endsWith('/join'))
  expect(probes).toHaveLength(3)
  expect(create.connection).not.toBe(probes[0].connection)
  expect(create.connection).toBe(probes[1].connection)
  expect(join.connection).not.toBe(probes[2].connection)
  expect(join.connection).not.toBe(create.connection)
})

it('drops a late identity response when a different review replaces the one in flight', async () => {
  const choice = await owner.peerInspect('service', JSON.stringify(creator))
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const open = service.open.bind(service)
  vi.spyOn(service, 'open').mockImplementationOnce(async (...args) => {
    started.resolve()
    await release.promise
    return open(...args)
  })
  const first = owner.peerCheck(choice.id)
  await started.promise
  await expect(owner.peerCheck(choice.id)).rejects.toThrow('正在连接')
  await expect(owner.peerAccept(choice.id)).rejects.toThrow('正在连接')
  const next = await owner.peerInspect('service', JSON.stringify(creator))
  release.resolve()
  await expect(first).rejects.toThrow('重新核对')
  await expect(owner.peerAccept(next.id)).rejects.toThrow('核对')
})

it('requires a new confirmation after a repeated identity check fails', async () => {
  const choice = await owner.peerInspect('service', JSON.stringify(creator))
  await owner.peerCheck(choice.id)
  vi.spyOn(service, 'open').mockRejectedValueOnce(new Error('connection closed'))
  await expect(owner.peerCheck(choice.id)).rejects.toThrow('connection closed')
  await expect(owner.peerAccept(choice.id)).rejects.toThrow('核对')
  await owner.peerCheck(choice.id)
  await expect(owner.peerAccept(choice.id)).resolves.toBeNull()
})

it('keeps service credentials and invitations local until both trust confirmations, and rejects remote controllers', async () => {
  const before = sent.length
  const choice = await owner.peerInspect('service', JSON.stringify(creator))
  await expect(owner.peerAccept(choice.id)).rejects.toThrow('核对')
  expect(sent).toHaveLength(before)
  await expect(owner.dispatch('peerHost', ['edit'], { remote: true })).rejects.toThrow()
  await expect(owner.peerInspect('service', JSON.stringify(creator).replace('{', '{"protocolVersion":1,'))).rejects.toThrow()
  expect(sent).toHaveLength(before)
})

it('keeps the service settings accessible when the creator grant expires but refuses to host before any request', async () => {
  const { deviceKey } = await owner.peerSettings()
  const before = sent.length
  const clock = vi.spyOn(Date, 'now').mockReturnValue(creator.expiresAt)
  try {
    const settings = await owner.peerSettings()
    expect(settings).toMatchObject({ available: true, enabled: true, origin, deviceKey, creatorExpired: true })
    expect(settings).not.toHaveProperty('credential')
    await expect(owner.peerHost('edit')).rejects.toThrow('建房授权已过期')
    expect(sent).toHaveLength(before)
  } finally {
    clock.mockRestore()
  }
})

it('limits a viewer to the approved project view and never sends script text to the signalling server', async () => {
  await script('连夜赶到港口')
  const room = await connect('view')
  const { document } = await member.peerPoll(room)
  expect(document.items).toContainEqual({ key: 'story:episode-1', kind: 'script', name: '港口', value: '连夜赶到港口' })
  await expect(member.peerDraft(room, 'story:episode-1', '改动')).rejects.toThrow('仅查看')
  expect(JSON.stringify(sent)).not.toContain('连夜赶到港口')
  expect(JSON.stringify(document)).not.toContain(directory)
})

it('accepts an explicit retry of the same approval after losing the service reply', async () => {
  const { room, invite } = await owner.peerHost('edit')
  const memberState = await accept(member, 'invite', invite)
  const { state } = await waiting(owner, room, (r) => r.state.phase === 'checking')
  dropApproval = true
  await expect(owner.peerApprove(room, state.request)).rejects.toThrow('lost approval reply')
  expect((await owner.peerPoll(room)).state).toMatchObject({ phase: 'checking', request: state.request, code: memberState.code })
  await owner.peerApprove(room, state.request)
  await waiting(member, room, (r) => r.state.phase === 'approved')
  expect((await owner.peerPoll(room)).state.phase).toBe('approved')
})

it('allows a repeated local exit to finish even if the original window missed the reply', async () => {
  const { room } = await owner.peerHost('edit')
  await owner.peerLeave(room)
  await owner.peerLeave(room)
  await expect(owner.peerPoll(room)).rejects.toThrow('协作已结束')
})

it('commits a signed edit once and recovers its lost acknowledgement after reapproval', async () => {
  const room = await connect()
  await member.peerDraft(room, 'story:episode-1', '渡轮已经离开')
  await member.peerSubmit(room, false, 0)
  const frames = await deliver(member, owner, room)
  const { rev } = await owner.session()
  for (const frame of frames) await owner.peerReceive(room, frame)
  expect((await owner.session()).rev).toBe(rev)
  await member.peerLeave(room)
  await owner.peerLeave(room)
  const next = await connect()
  const result = await member.peerPoll(next)
  expect(result.document.items[0].value).toBe('渡轮已经离开')
  expect(result.draft).toBeUndefined()
  await expect(owner.peerReceive(next, frames[0])).rejects.toThrow('身份不符')
})

it('keeps the member draft through restart, stops submissions offline and requires explicit conflict resolution', async () => {
  const room = await connect()
  await member.peerDraft(room, 'story:episode-1', '我的版本')
  await member.peerPause(room)
  await expect(member.peerSubmit(room, false, 0)).rejects.toThrow('已暂停')
  await member.close()
  member = await desktop('member')
  await owner.peerLeave(room)
  await script('项目新版本')
  const next = await connect()
  const update = await member.peerPoll(next)
  expect(update.draft).toMatchObject({ value: '我的版本', status: 'conflict' })
  await expect(member.peerSubmit(next, false, update.document.rev)).rejects.toThrow('请先核对')
  await expect(member.peerSubmit(next, true, update.document.rev + 1)).rejects.toThrow('项目已更新')
  await member.peerSubmit(next, true, update.document.rev)
  await deliver(member, owner, next)
  await deliver(owner, member, next)
  const synced = await member.peerPoll(next)
  expect(synced.document.items[0].value).toBe('我的版本')
  expect(synced.draft).toBeUndefined()
})

it('retains the last local keystroke if the channel drops before its queued save', async () => {
  await script('连夜赶到港口')
  const room = await connect()
  await member.peerDraft(room, 'story:episode-1', '渡')
  await member.peerPause(room)
  await member.peerDraft(room, 'story:episode-1', '渡轮')
  await expect(member.peerSubmit(room, false, 0)).rejects.toThrow('已暂停')
  await member.peerLeave(room)
  await owner.peerLeave(room)
  const next = await connect()
  const state = await member.peerPoll(next)
  expect(state.draft).toMatchObject({ value: '渡轮', status: 'draft' })
  expect(state.document.items[0].value).toBe('连夜赶到港口')
})

it('lets the owner start again after closing the last stream of the controlling tab', async () => {
  const principal = { id: 'local', name: 'Owner', kind: 'owner', scopes: ['view', 'edit', 'run', 'own', 'admin'] }
  const client = 'first-tab'
  const leave = owner.connect(client, principal)
  const reload = owner.connect(client, principal)
  await owner.dispatch('peerHost', ['view'], { client, principal })
  leave()
  await expect(owner.peerHost('edit')).rejects.toThrow('请先结束协作')
  reload()
  expect(await owner.peerHost('edit')).toMatchObject({ owner: true, permission: 'edit' })
})

it('pauses without acknowledging a change when the project file cannot be written', async () => {
  const room = await connect()
  await member.peerDraft(room, 'story:episode-1', '等待保存')
  await member.peerSubmit(room, false, 0)
  const path = join((await owner.session()).project.dir, 'project.json')
  await rename(path, path + '.bak')
  await mkdir(path)
  try {
    await expect(deliver(member, owner, room)).rejects.toThrow()
    expect(await owner.peerPoll(room)).toMatchObject({ state: { phase: 'paused' }, outgoing: [] })
    expect((await member.peerPoll(room)).draft).toMatchObject({ value: '等待保存', status: 'sent' })
  } finally {
    await rm(path, { recursive: true })
    await rename(path + '.bak', path)
  }
})
