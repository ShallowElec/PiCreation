import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair, PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { easyTierSocket } from '../../packages/kernel/src/collaboration/easyTierSocket'
import { Components } from '../../packages/kernel/src/components'
import { PluginManager } from '../../packages/kernel/src/pluginManager'
import { createKernel } from '../../packages/kernel/src/kernel'
import { createCollabService, initState, issueCreator } from './service.mjs'

let owner, member, service, directory, creator
let dropApproval = false
const origin = 'https://peer.example.com'
const keychain = { encrypt: async (value) => Buffer.from(value), decrypt: async (data) => data.toString() }
const cert = (byte) => Array(32).fill(byte).join(':')
const sent = []

// Exercise the actual service handler and its long-lived event streams without TLS, sockets, or any external account.
vi.mock('../../packages/kernel/src/collaboration/easyTierSocket', () => ({ easyTierSocket: vi.fn() }))
vi.mock('../../packages/kernel/src/collaboration/transport', () => ({
  publicAddresses: async () => [{ family: 4, address: '192.0.2.1' }],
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
  vi.restoreAllMocks()
  easyTierSocket.mockReset()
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
  await waiting(member, room, (r) => r.state.phase === 'approved' && r.state.easyTier !== 'connecting')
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

function provideEasyTier() {
  const core = { id: 'easytier-core', owner: 'picreation.easytier', state: 'installed', path: join(directory, 'easytier-core') }
  vi.spyOn(Components.prototype, 'list').mockReturnValue([core])
  vi.spyOn(PluginManager.prototype, 'pluginCall').mockResolvedValue({
    host: 'discovery.example.com',
    port: 11010,
    publicKey: Buffer.alloc(32, 1).toString('base64'),
  })
}

it('requires an installed plugin and local consent on both devices before discovery', async () => {
  await expect(owner.peerEasyTier(true)).rejects.toThrow('安装')
  provideEasyTier()
  await expect(member.dispatch('peerEasyTier', [true], { remote: true })).rejects.toThrow('本机')
  await expect(owner.peerEasyTier(true)).resolves.toMatchObject({ easyTier: 'enabled' })
  const room = await connect()
  expect((await owner.peerPoll(room)).state.easyTier).toBe('fallback')
  expect(easyTierSocket).not.toHaveBeenCalled()
  await expect(owner.peerEasyTier(false)).rejects.toThrow('先结束')
})

it.each(['during invitation', 'before approval', 'on core replacement'])('withdraws EasyTier consent %s', async (change) => {
  // Exercise the real component events. Removing the download leaves a usable system core.
  await Promise.all([owner.close(), member.close()])
  for (const name of ['owner', 'member']) {
    const dir = join(directory, name, 'installed-plugins', 'picreation.easytier')
    await mkdir(join(dir, 'host'), { recursive: true })
    await copyFile(new URL('../../plugins/easytier/manifest.json', import.meta.url), join(dir, 'manifest.json'))
    await writeFile(
      join(dir, 'host/index.ts'),
      `export function activate(context) {
        let ours = { path: process.execPath + '.download' }
        context.components.provide('easytier-core', {
          system: async () => ({ path: process.execPath }),
          ours: async () => ours,
          remove: async () => { ours = null },
        })
      }`,
    )
  }
  owner = await desktop('owner')
  member = await desktop('member')
  for (const app of [owner, member]) {
    await vi.waitFor(async () => expect((await app.peerSettings()).easyTier).toBe('available'))
    await app.peerEasyTier(true)
  }
  if (change === 'during invitation') {
    const open = service.open.bind(service)
    vi.spyOn(service, 'open').mockImplementation(async (request, response) => {
      if (request.url.endsWith('/invite')) await owner.enablePlugin('picreation.easytier', false)
      return open(request, response)
    })
  }
  const { room, invite } = await owner.peerHost('edit')
  await accept(member, 'invite', invite)
  const { state } = await waiting(owner, room, (r) => r.state.phase === 'checking')
  expect(JSON.parse(sent.find((r) => r.url.endsWith('/join')).body).easyTier).toMatch(/^offer\./)
  if (change === 'before approval') await owner.enablePlugin('picreation.easytier', false)
  if (change === 'on core replacement') await owner.componentRemove('easytier-core')
  await owner.peerApprove(room, state.request)
  expect(JSON.parse(sent.find((r) => r.url.endsWith('/approve')).body)).not.toHaveProperty('easyTier')
  await waiting(member, room, (r) => r.state.phase === 'approved' && r.state.easyTier === 'fallback')
})

it('keeps a signed edit on the approved direct stream and closes it with the room', async () => {
  provideEasyTier()
  await owner.peerEasyTier(true)
  await member.peerEasyTier(true)
  const [left, right] = duplexPair()
  easyTierSocket.mockImplementation(async ({ owner }) => (owner ? left : right))
  const { room, invite } = await owner.peerHost('edit')
  await accept(member, 'invite', invite)
  const { state } = await waiting(owner, room, (r) => r.state.phase === 'checking')
  expect(easyTierSocket).not.toHaveBeenCalled()
  dropApproval = true
  await expect(owner.peerApprove(room, state.request)).rejects.toThrow('lost approval reply')
  await owner.peerApprove(room, state.request)
  await vi.waitFor(async () => {
    const first = await owner.peerPoll(room)
    const received = await member.peerPoll(room)
    expect(first.state).toMatchObject({ easyTier: 'connected', phase: 'connected' })
    expect(first.outgoing).toEqual([])
    expect(received.state).toMatchObject({ easyTier: 'connected', phase: 'connected', permission: 'edit' })
    expect(received.document?.items[0]?.key).toBe('story:episode-1')
  })
  await expect(member.peerReceive(room, 'untrusted')).rejects.toThrow('EasyTier')
  await member.peerDraft(room, 'story:episode-1', '只在两台设备之间传递')
  await member.peerSubmit(room, false, 0)
  expect((await member.peerPoll(room)).outgoing).toEqual([])
  await vi.waitFor(async () => {
    await owner.peerPoll(room)
    const update = await member.peerPoll(room)
    expect(update.document.items[0].value).toBe('只在两台设备之间传递')
    expect(update.draft).toBeUndefined()
  })
  expect(sent.some(({ url }) => /\/(relay|signal)$/.test(url))).toBe(false)
  expect(JSON.stringify(sent)).not.toContain('只在两台设备之间传递')
  await owner.peerLeave(room)
  expect(left.destroyed).toBe(true)
  await waiting(member, room, (r) => r.state.phase === 'paused')
})

it('falls back to authenticated direct ICE without requesting TURN when EasyTier cannot connect', async () => {
  provideEasyTier()
  await owner.peerEasyTier(true)
  await member.peerEasyTier(true)
  easyTierSocket.mockRejectedValue(new Error('unreachable'))
  const room = await connect('view')
  const result = await member.peerPoll(room)
  expect(result.state).toMatchObject({ easyTier: 'fallback', phase: 'connected', permission: 'view' })
  expect(result.document.items[0].key).toBe('story:episode-1')
  expect(sent.some(({ url }) => url.endsWith('/relay'))).toBe(false)
})

it('cancels an outstanding punch on both desktops and accepts only the WebRTC fallback after the deadline', async () => {
  provideEasyTier()
  await owner.peerEasyTier(true)
  await member.peerEasyTier(true)
  const attempts = []
  easyTierSocket.mockImplementation(({ signal }) => {
    const pending = Promise.withResolvers()
    attempts.push({ signal, ...pending })
    return pending.promise
  })
  const { room, invite } = await owner.peerHost('view')
  await accept(member, 'invite', invite)
  const { state } = await waiting(owner, room, (r) => r.state.phase === 'checking')
  vi.useFakeTimers()
  try {
    await owner.peerApprove(room, state.request)
    await vi.waitFor(() => expect(attempts).toHaveLength(2))
    expect((await owner.peerPoll(room)).state.easyTier).toBe('connecting')
    await expect(owner.peerRelay(room)).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(15_000)
    const sockets = duplexPair()
    for (const [index, attempt] of attempts.entries()) {
      expect(attempt.signal.aborted).toBe(true)
      attempt.resolve(sockets[index])
    }
    for (const desktop of [owner, member])
      expect((await desktop.peerPoll(room)).state).toMatchObject({ phase: 'approved', easyTier: 'fallback' })
    expect(sockets.every((socket) => socket.destroyed)).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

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
