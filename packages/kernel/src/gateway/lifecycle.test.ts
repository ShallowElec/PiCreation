import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { AgentLearning } from '../agentLearning'
import type { ShellMessage } from '../cli'
import { dispatching, unused } from '../fixtures/dispatching'
import { GatewayLink } from '../gatewayLink'
import { learningText } from '../learningEvidence'
import type { CallContext } from '../shared/rpc'
import { told } from '../told'
import { Accounts, type Account } from './accounts'
import { Devices, type Device } from './devices'
import { Kernels } from './kernels'
import { Lifecycle } from './lifecycle'
import { People } from './people'
import { ProjectIndex, type ProjectEntry } from './projects'

const page = (account: Account, device: Device): CallContext => ({
  principal: {
    id: account.id,
    account: account.id,
    name: account.name,
    kind: 'person',
    device: { id: device.id, name: device.name, kind: device.kind },
    scopes: ['view', 'edit'],
    createdAt: 0,
    expiresAt: null,
  },
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-gateway-notes-'))
  const log = (line: string) => expect.fail(line)
  const accounts = new Accounts(join(root, 'accounts.json'))
  const devices = new Devices(join(root, 'devices.json'), log)
  const projects = new ProjectIndex(join(root, 'projects.json'))
  const people = new People(root, log)
  const owner = await accounts.add('Ann', 'owner')
  const member = await accounts.add('Ben', 'member')
  const { device } = await devices.add(owner.id, 'Laptop', 'desktop', 'loopback')
  const first = await projects.add('Film', owner.id, join('people', owner.id, 'film'))
  const second = await projects.add('Poster', owner.id, join('people', owner.id, 'poster'))
  await mkdir(join(root, second.folder), { recursive: true })
  const { session } = await dispatching(join(root, first.folder))
  const kernels = new Kernels({
    root,
    entry: '',
    args: [],
    max: 2,
    workerArgs: unused,
    idleMs: unused,
    log,
    asked: unused,
    shared: unused,
    cancelled: unused,
  })
  onTestFinished(async () => {
    await session.close()
    await kernels.close()
    await devices.close()
    await rm(root, { recursive: true, force: true })
  })
  const lifecycle = new Lifecycle({
    root,
    version: '1.0',
    accounts,
    devices,
    projects,
    people,
    kernels,
    agentTokens: { setMode: unused, setStopped: unused },
    letLoose: unused,
    log,
  })
  const connect = (project: ProjectEntry, connection = new AbortController().signal) => {
    let receive: (message: ShellMessage) => void
    const link = new GatewayLink(
      (report) => {
        if (report.type !== 'ask') return unused()
        const { id, ask } = report
        if (ask.op !== 'learning' && ask.op !== 'cancelLearning' && ask.op !== 'endLearning') return unused()
        void lifecycle.answer(project, ask, connection).then(
          (value) => receive({ type: 'answer', id, value }),
          (reason: unknown) => {
            const { code, message } = told(reason)
            receive({ type: 'answer', id, error: { code, message } })
          },
        )
      },
      (listener) => (receive = listener),
    )
    // Even a kernel pointing at a different data folder must use the project bound to this IPC channel.
    return new AgentLearning(join(root, 'wrong', project.id), link)
  }
  return { root, accounts, devices, projects, people, first, second, connect, session, owner, member, device }
}

it('keeps concurrent model stars across projects and never resurrects a removed star during an id migration', async () => {
  const { root, people, owner } = await setup()
  const star = (id: string, on = true) => people.patch(owner.id, { favourites: { ids: [id], on } })
  await Promise.all([star('cloud:old'), star('sha256:other')])
  const both = await people.get(owner.id)
  expect(both.favourites).toEqual(['cloud:old', 'sha256:other'])
  await Promise.all([
    star('cloud:old', false),
    star('cloud:next'),
    people.patch(owner.id, { favourites: { rename: [['cloud:old', 'cloud:new']] } }),
  ])
  const reopened = new People(root, (line) => expect.fail(line))
  expect((await reopened.get(owner.id)).favourites).toEqual(['sha256:other', 'cloud:next'])
})

it('opens the existing project notebook at the gateway and serializes personal changes from separate kernels', async () => {
  const { root, people, first, second, session, connect, owner, device } = await setup()
  const caller = page(owner, device)
  const previous = new AgentLearning(join(root, 'kernels', first.id))
  const local = await previous.change(session, caller, 0, { op: 'save', item: { kind: 'memory', text: '只用冷色' } }, 'user')
  const a = connect(first)
  const b = connect(second)
  expect(await a.read(session, caller)).toEqual(local)
  expect((await b.read(session, caller)).entries).toEqual([])
  await people.patch(owner.id, { lastProject: first.folder })
  const text = '喜欢柔和的光线'
  await Promise.all([a.remember(session, caller, text), b.remember(session, caller, '用中文回答')])
  const there = await b.read(session, caller)
  expect(there.entries.map((entry) => entry.text)).toEqual([text, '用中文回答'])
  const here = await a.read(session, caller)
  expect(here.entries).toEqual([...local.entries, ...there.entries])
  const forget = { op: 'forget', id: there.entries[0]!.id } as const
  const firstReply = b.change(session, caller, there.revision, forget, 'user')
  await expect(a.change(session, caller, here.revision, forget, 'user')).rejects.toMatchObject({ code: 'conflict' })
  expect((await firstReply).entries).toEqual([there.entries[1]])
  expect((await connect(first).read(session, caller)).entries).toEqual([...local.entries, there.entries[1]])
  const home = join(root, 'people', owner.id)
  expect(await readFile(join(home, 'prefs.json'), 'utf8')).not.toContain('用中文回答')
  const folder = join(home, 'vault', 'agent-learning')
  expect((await readFile(join(folder, (await readdir(folder))[0]!))).includes('用中文回答')).toBe(false)
})

it('keeps a note local after an interrupted scope change, then moves it once when the person retries', async () => {
  const { root, first, second, session, connect, owner, device } = await setup()
  const caller = page(owner, device)
  const item = { kind: 'memory', text: '使用长镜头' } as const
  const local = await connect(first).change(session, caller, 0, { op: 'save', item }, 'user')
  const change = { op: 'save', id: local.entries[0]!.id, item: { ...item, scope: 'personal' } } as const
  const vault = join(root, 'people', owner.id, 'vault')
  await mkdir(vault, { recursive: true })
  const key = join(vault, 'agent-learning.key')
  await writeFile(key, 'damaged', { mode: 0o600 })
  await expect(connect(first).change(session, caller, local.revision, change, 'user')).rejects.toMatchObject({ code: 'unavailable' })
  expect(await connect(first).read(session, caller)).toEqual(local)
  expect((await connect(second).read(session, caller)).entries).toEqual([])
  await rename(key, key + '.damaged')
  const saved = await connect(first).change(session, caller, local.revision, change, 'user')
  expect(saved.entries).toMatchObject([{ ...change.item, id: change.id }])
  expect((await connect(second).read(session, caller)).entries).toEqual(saved.entries)
})

it('rechecks edit access and the device account at the gateway, including cancellation and revocation while queued', async () => {
  const { devices, projects, first, session, connect, owner, member, device } = await setup()
  const store = connect(first)
  const { device: phone } = await devices.add(owner.id, 'Mobile', 'browser', 'loopback')
  const { device: other } = await devices.add(member.id, 'Desktop', 'desktop', 'loopback')
  const caller = page(owner, device)
  const editor = page(member, other)
  const denied = { code: 'forbidden' }
  const shared = await store.remember(session, caller, '我喜欢低饱和度')
  const enabled = await store.change(session, caller, shared.revision, { op: 'enable', enabled: true }, 'user')
  await store.change(session, caller, enabled.revision, { op: 'save', item: { kind: 'memory', text: '只在本项目使用' } }, 'user')
  expect(await store.read(session, page(owner, phone))).toEqual(shared)
  await expect(store.read(session, page(owner, other))).rejects.toMatchObject(denied)
  await expect(store.read(session, editor)).rejects.toMatchObject(denied)
  await projects.setMember(first, member.id, 'view')
  await expect(store.read(session, editor)).rejects.toMatchObject(denied)
  await projects.setMember(first, member.id, 'edit')
  expect((await store.read(session, editor)).entries).toEqual([])
  const stop = new AbortController()
  const cancelled = store.remember(session, editor, '不要保存', stop.signal)
  stop.abort()
  await expect(cancelled).rejects.toMatchObject({ code: 'refused' })
  expect((await store.read(session, editor)).entries).toEqual([])
  const refreshing = store.read(session, editor)
  const revoked = expect(refreshing).rejects.toMatchObject(denied)
  await devices.revoke(other.id)
  await revoked
  await expect(store.read(session, editor)).rejects.toMatchObject(denied)
})

it('shares evidence and dismissals across an account’s devices while requiring consent on each one', async () => {
  const { devices, first, second, session, connect, owner, device } = await setup()
  const a = connect(first)
  const b = connect(second)
  const laptop = page(owner, device)
  const { device: phone } = await devices.add(owner.id, 'Phone', 'browser', 'loopback')
  const mobile = page(owner, phone)
  const id = 'aspect-portrait'
  const text = learningText(id)!
  const vote = (n: number) => ({ id, text, sample: n.toString(16).padStart(64, '0') })
  const enable = { op: 'enable', enabled: true } as const
  await a.change(session, laptop, 0, enable, 'user')
  await b.observe(session, mobile, vote(0))
  await b.change(session, mobile, 0, enable, 'user')
  await Promise.all([a.observe(session, laptop, vote(1)), b.observe(session, mobile, vote(2))])
  await a.observe(session, laptop, vote(3))
  await b.observe(session, mobile, vote(4))
  expect((await b.read(session, mobile)).suggestions).toBeUndefined()
  await a.observe(session, laptop, vote(5))
  const ready = await b.read(session, mobile)
  expect(ready.suggestions).toEqual([{ id, text, count: 5 }])
  await b.change(session, mobile, ready.revision, { op: 'dismiss', id }, 'user')
  await devices.revoke(phone.id)
  for (let n = 6; n <= 10; n++) await a.observe(session, laptop, vote(n))
  expect((await a.read(session, laptop)).suggestions).toBeUndefined()
})

it('guards a personal entry across projects until the last reading turn ends or its kernel disconnects', async () => {
  const { devices, first, second, session, connect, owner, device } = await setup()
  const connection = new AbortController()
  const a = connect(first, connection.signal)
  const b = connect(second)
  const laptop = page(owner, device)
  const { device: phone } = await devices.add(owner.id, 'Phone', 'browser', 'loopback')
  const mobile = page(owner, phone)
  await a.change(session, laptop, 0, { op: 'enable', enabled: true }, 'user')
  const note = await b.remember(session, mobile, '镜头从远到近')
  const id = note.entries[0]!.id
  const narrow = { op: 'save', id, item: { kind: 'memory', text: note.entries[0]!.text, scope: 'project' } } as const
  const reading = a.start(session, laptop, 'first')
  const writing = b.change(session, mobile, note.revision, narrow, 'user')
  await expect(writing).rejects.toMatchObject({ code: 'conflict' })
  expect((await reading).entries).toEqual(note.entries)
  await a.start(session, laptop, 'second')
  await a.end(session, laptop, 'first')
  await a.end(session, laptop, 'first')
  await expect(b.change(session, mobile, note.revision, { op: 'forget', id }, 'user')).rejects.toMatchObject({ code: 'conflict' })
  const fresh = await b.remember(session, mobile, '以暖色为主')
  connection.abort()
  const narrowed = await b.change(session, mobile, fresh.revision, narrow, 'user')
  expect(narrowed.entries).toContainEqual(expect.objectContaining({ ...narrow.item, id, via: 'chat' }))
  const remaining = await connect(first).read(session, laptop)
  expect(remaining.entries.map((entry) => entry.text)).toEqual(['以暖色为主'])
})

it('allows a released entry to be forgotten even after the reading device has been revoked', async () => {
  const { devices, first, second, session, connect, owner, device } = await setup()
  const a = connect(first)
  const b = connect(second)
  const laptop = page(owner, device)
  const { device: phone } = await devices.add(owner.id, 'Phone', 'browser', 'loopback')
  const mobile = page(owner, phone)
  await a.change(session, laptop, 0, { op: 'enable', enabled: true }, 'user')
  const note = await b.remember(session, mobile, '优先远景')
  const forget = { op: 'forget', id: note.entries[0]!.id } as const
  await a.start(session, laptop, 'reading')
  await devices.revoke(device.id)
  await expect(b.change(session, mobile, note.revision, forget, 'user')).rejects.toMatchObject({ code: 'conflict' })
  await a.end(session, laptop, 'reading')
  expect((await b.change(session, mobile, note.revision, forget, 'user')).entries).toEqual([])
})
