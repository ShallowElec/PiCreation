import type { Session } from '@picreation/kernel/shared/api'
import type { ColabStatus } from '@picreation/kernel/shared/calls/colab'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { saveBeforeLeaving } from '../leave'
import { CANVAS } from '../places/places'
import { Store } from '../store'
import * as messages from '../toast'
import { BillingPills } from './BillingPill'
import { Header } from './Header'
import { idleLook, sessionNow, type IdleLook } from './settings/MachineBilling'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const leaving = vi.hoisted(() => {
  const listeners: ((e: { preventDefault(): void }) => void)[] = []
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (typeof listeners)[number]) => type === 'beforeunload' && listeners.push(listener),
    removeEventListener: (_: string, listener: (typeof listeners)[number]) => listeners.splice(listeners.indexOf(listener), 1),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return listeners
})

const MINUTE = 60_000
const NOW = 10 * 60 * MINUTE

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

/** 机房 at ¥3 an hour, connected, in a session of an hour told 10 minutes ago, idle since then, shutting down in 5. */
const MACHINE: MachineInfo = {
  id: 'm-aaaaaaaaaa',
  name: '机房',
  transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
  billed: true,
  rate: { amount: 3, currency: 'CNY' },
  idleShutdown: true,
  idleMinutes: 15,
  session: { startedAt: NOW - 70 * MINUTE, runSeconds: 600, standingSeconds: 3000, cost: { amount: 3, currency: 'CNY' } },
  idle: { since: NOW - 10 * MINUTE, shutdownAt: NOW + 5 * MINUTE },
  state: { state: 'connected' },
  engines: [],
  models: 0,
}

it.each<[string, MachineInfo, number, number | undefined]>([
  ['counts a connected machine’s time and cost on from the clock', MACHINE, 70 * 60, 3.5],
  ['counts one not heard from only as far as the kernel told', { ...MACHINE, state: { state: 'lost', retries: 1, retryAt: NOW } }, 3600, 3],
  [
    'counts no money for a machine with no rate',
    { ...MACHINE, rate: undefined, session: { ...MACHINE.session!, cost: undefined } } as MachineInfo,
    70 * 60,
    undefined,
  ],
])('a session %s', (_, m, seconds, cost) => {
  const session = sessionNow(m, NOW)
  expect(session?.seconds).toBeCloseTo(seconds)
  expect(session?.cost?.amount).toBe(cost)
})

it.each<[string, Partial<MachineInfo>, IdleLook | null]>([
  ['counts down to its shutdown', {}, { kind: 'counting', left: 5 * MINUTE, of: 15 * MINUTE }],
  ['is held by a job', { idle: { since: null, shutdownAt: null } }, { kind: 'busy' }],
  ['is off', { idleShutdown: false, idle: { since: NOW, shutdownAt: null } }, { kind: 'off' }],
  ['is due', { idle: { since: NOW - 20 * MINUTE, shutdownAt: NOW - MINUTE } }, { kind: 'due' }],
  ['is not known while not connected', { idle: undefined }, null],
])('idle shutdown %s', (_, more, look) => {
  expect(idleLook({ ...MACHINE, ...more }, NOW)).toEqual(look)
})

const COLAB: ColabStatus = { available: true, added: true, name: 'Google Colab', cli: 'unknown', pending: [], held: [], busy: false }

/** The pills of a page that knows `machines`, with remote machines on, and is told `colab` of Google Colab. */
function pills(machines: MachineInfo[], colab: Partial<ColabStatus> = {}, remoteMachines = true) {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...COLAB, ...colab })
  const session = {
    runs: [],
    asks: [],
    questions: [],
    backend: { models: [], backends: [] },
    history: {},
    downloads: { downloads: [] },
    plugins: { plugins: [] },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    preferences: { remoteMachines, keys: {}, budget: null },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ machines: { keyProtection: 'keychain', machines } })
  return { store, shown: mount(<BillingPills store={store} />) }
}

it('shows a billed machine in a session with its cost and idle countdown, and takes the page to its card', async () => {
  const { store, shown } = pills([MACHINE, { ...MACHINE, id: 'm-bbbbbbbbbb', name: '自己的', billed: false }])
  expect(shown.text()).toContain('机房')
  expect(shown.text()).toContain('¥3.50')
  expect(shown.text()).toContain('5 分钟')
  expect(shown.text()).not.toContain('自己的')
  await shown.click(shown.said().find((name) => name.includes('机房'))!)
  expect(store.state.place).toEqual({ place: 'engines', section: 'engine', setting: MACHINE.id, from: CANVAS })
})

it('shows in the header of a film’s pages', async () => {
  const { store, shown } = pills([MACHINE])
  await shown.settle(() =>
    store.set({ documentId: 'document', doc: { nodes: {}, edges: {} }, rev: 0, project: { name: '潮汐来信', dir: '/projects/tide' } }),
  )
  shown.show(<Header store={store} />)
  await shown.settle()
  expect(shown.text()).toContain('机房')
})

it('says 生成中 while a job holds the idle countdown', async () => {
  const { shown } = pills([{ ...MACHINE, idle: { since: null, shutdownAt: null } }])
  await shown.settle()
  expect(shown.text()).toContain('生成中')
})

it('keeps the machine on 15 minutes longer', async () => {
  const keep = vi.spyOn(api, 'machineKeep').mockResolvedValue(undefined)
  const { shown } = pills([MACHINE])
  await shown.click('保持开机 +15 分钟')
  expect(keep).toHaveBeenCalledExactlyOnceWith(MACHINE.id, 15)
})

it('shows a failed shutdown on the pill', async () => {
  const { shown } = pills([{ ...MACHINE, idle: { ...MACHINE.idle!, shutdown: { at: NOW, failed: 'shutdown: Access denied' } } }])
  await shown.settle()
  expect(shown.text()).toContain('关机失败')
})

it('says a billed machine the app lost the connection to is out of reach, not running, with the next try as a countdown', async () => {
  const { shown } = pills([{ ...MACHINE, state: { state: 'lost', retries: 2, retryAt: NOW + 5000 }, idle: undefined }])
  await shown.settle()
  expect(shown.text()).toContain('连接中断')
  expect(shown.text()).toContain('5 秒')
  expect(shown.text()).not.toContain('重试')
  expect(shown.text()).not.toContain('运行中')
  expect(shown.tagged('span').map((a) => a.class)).toContain('ui-dot ui-warn')
})

it.each<[string, Partial<MachineInfo>, string]>([
  ['the countdown to its shutdown', {}, '机房：运行中，5 分钟后空闲关机。'],
  ['a lost connection', { state: { state: 'lost', retries: 2, retryAt: NOW + 5000 }, idle: undefined }, '机房：连接中断。'],
])('says %s in the tip too, as a narrow header has room for the figures alone', async (_, more, said) => {
  const { shown } = pills([{ ...MACHINE, ...more }])
  await shown.settle()
  expect(shown.tagged('button')[0]!['data-tip']).toContain(said)
})

it('shows no pill for a machine that shut itself down', async () => {
  const { shown } = pills([{ ...MACHINE, state: { state: 'stopped' }, idle: undefined }])
  await shown.settle()
  expect(shown.text()).toBe('')
})

it('shows two pills at most, then how many more', async () => {
  const ids = ['m-aaaaaaaaaa', 'm-bbbbbbbbbb', 'm-cccccccccc', 'm-dddddddddd']
  const { shown } = pills(ids.map((id, i) => ({ ...MACHINE, id, name: `机器${i + 1}` })))
  await shown.settle()
  expect(shown.text()).toContain('机器2')
  expect(shown.text()).not.toContain('机器3')
  // The second count is for a header with room for one pill, which its style shows instead.
  expect(shown.said().slice(-2)).toEqual(['另有 2 台机器在计费', '另有 3 台机器在计费'])
})

it.each<[string, Partial<ColabStatus>, string[]]>([
  ['the GPU a task holds, and for how long', { held: [{ id: 'job-1', since: NOW - 5 * MINUTE }] }, ['占用中', '5 分']],
  ['one being given back', { held: [{ id: 'job-1', since: NOW - 5 * MINUTE, releasing: true }] }, ['释放中', '5 分']],
  ['one that may still come', { held: [{ id: 'job-1', releasing: true, confirming: true }] }, ['正在确认释放']],
  ['one not seen to be given back', { pending: [{ id: 'job-1' }] }, ['GPU 未释放']],
  [
    'in short that it cannot tell of any',
    { unread: { message: '无法读取任务记录，请检查应用数据文件夹的权限' } },
    ['无法读取任务记录Google Colab'],
  ],
])('shows Google Colab before the machines: %s', async (_, colab, said) => {
  const { shown } = pills([MACHINE, { ...MACHINE, id: 'm-bbbbbbbbbb' }], colab)
  await shown.settle()
  for (const words of ['Google Colab', ...said]) expect(shown.said()[0]).toContain(words)
  expect(shown.said()).toContain('另有 1 台机器在计费')
})

it('turns the wait into one bound GPU pill on the allocation event, with the earlier release deadline', async () => {
  const toast = vi.spyOn(messages, 'toast').mockReturnValue(0)
  let tell: () => void = () => undefined
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: () => void) => {
    if (channel === 'colab') tell = listener
    return () => undefined
  }) as typeof api.on)
  const id = 'lease'
  const { shown } = pills([], {
    waiting: { kind: 'reserve', id, gpu: 'G4', attempt: 0, nextAt: NOW + MINUTE, until: NOW + 31 * MINUTE },
    held: [{ id, waiting: true, since: NOW - MINUTE }],
    busy: true,
  })
  await shown.settle()
  expect(shown.text()).toContain('等待 G4')
  expect(shown.text()).toContain('开始申请1 分')
  expect(shown.text()).not.toContain('已运行')
  vi.spyOn(api, 'colabStatus').mockResolvedValue({
    ...COLAB,
    vm: { id, gpu: 'G4', name: '灯塔', owned: true, idleAt: NOW + 10 * MINUTE, expiresAt: NOW + 60 * MINUTE },
    held: [{ id, since: NOW, reserved: true }],
  })
  await shown.settle(tell)
  expect(shown.said()).toHaveLength(1)
  expect(shown.text()).toContain('已绑定 G4')
  expect(shown.text()).toContain('自动释放10 分')
  expect(shown.text()).not.toContain('等待')
  await shown.settle(tell)
  expect(toast).toHaveBeenCalledExactlyOnceWith('Colab 已分配 G4')
})

it('cancels a waiting picture from the header without calling it a billed GPU', async () => {
  const id = 'job-1'
  const cancel = vi.spyOn(api, 'colabRelease').mockResolvedValue(COLAB)
  const { shown } = pills([], {
    waiting: { kind: 'task', id, gpu: 'A100', attempt: 1, nextAt: NOW + 5_000, until: NOW + 24 * 60 * MINUTE },
    held: [{ id, waiting: true }],
    busy: true,
  })
  await shown.settle()
  expect(shown.text()).toContain('下次尝试5 秒')
  expect(shown.text()).not.toContain('占用中')
  await shown.click('取消等待')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(id)
})

it('keeps the hard release deadline visible while a reserved GPU is in use', async () => {
  const { shown } = pills([], {
    vm: { id: 'lease', name: '灯塔', gpu: 'A100', owned: true, expiresAt: NOW + 7 * MINUTE },
    held: [{ id: 'lease', since: NOW, reserved: true, running: true }],
    busy: true,
  })
  await shown.settle()
  expect(shown.text()).toContain('生成中 A100')
  expect(shown.text()).toContain('自动释放7 分')
  expect(shown.said()).not.toContain('取消等待')
})

it('shows a GPU of Google Colab that was not given back also while remote machines are off', async () => {
  const { shown } = pills([], { pending: [{ id: 'job-1' }] }, false)
  await shown.settle()
  expect(shown.text()).toContain('GPU 未释放')
})

it('gives back each GPU of Google Colab that was not, at one press, and goes by what the kernel then tells', async () => {
  let tell: () => void = () => undefined
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: () => void) => {
    if (channel === 'colab') tell = listener
    return () => undefined
  }) as typeof api.on)
  const release = vi.spyOn(api, 'colabRelease').mockResolvedValue(COLAB)
  const { shown } = pills([], { pending: [{ id: 'job-1' }, { id: 'job-2' }] })
  await shown.settle()
  await shown.click('释放')
  expect(release.mock.calls).toEqual([['job-1'], ['job-2']])

  vi.spyOn(api, 'colabStatus').mockResolvedValue(COLAB)
  await shown.settle(tell)
  expect(shown.text()).toBe('')
})

it.each<[string, Partial<MachineInfo>, Partial<ColabStatus>, boolean]>([
  ['a machine that would go on billing', { idleShutdown: false }, {}, true],
  ['one whose worker shuts it down when idle', {}, {}, false],
  ['a GPU of Google Colab that was not given back', {}, { pending: [{ id: 'job-1' }] }, true],
  ['no telling whether one was', {}, { unread: { message: '无法读取任务记录' } }, true],
  ['one that is given back as its task ends', {}, { held: [{ id: 'job-1', since: NOW }] }, false],
])('asks before the browser leaves the page with %s', async (_, more, colab, asks) => {
  leaving.splice(0)
  const { shown } = pills([{ ...MACHINE, ...more }], colab)
  await shown.settle()
  saveBeforeLeaving({} as Store)
  const prevent = vi.fn()
  for (const listener of leaving) listener({ preventDefault: prevent })
  expect(prevent).toHaveBeenCalledTimes(asks ? 1 : 0)
})

it('asks for no machines on a page that may not administer them', () => {
  const list = vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [] })
  const colab = vi.spyOn(api, 'colabStatus').mockResolvedValue(COLAB)
  const store = new Store({ runs: [], preferences: { remoteMachines: true }, principal: { scopes: ['view'] } } as unknown as Session, {
    state: 'idle',
  })
  mount(<BillingPills store={store} />)
  expect([list, colab].map((asked) => asked.mock.calls.length)).toEqual([0, 0])
})
