import type { Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { BillingPills } from './BillingPill'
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

afterEach(() => vi.useRealTimers())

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

/** The pills of a page that knows `machines`, with remote machines on. */
function pills(machines: MachineInfo[], scopes = ['view', 'manage']) {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  const session = { runs: [], preferences: { remoteMachines: true }, principal: { scopes } }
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
  expect(store.state.place).toEqual({ place: 'engines', section: 'engine', setting: MACHINE.id })
})

it('says 任务中 while a job holds the idle countdown', () => {
  const { shown } = pills([{ ...MACHINE, idle: { since: null, shutdownAt: null } }])
  expect(shown.text()).toContain('任务中')
})

it('keeps the machine on 15 minutes longer', async () => {
  const keep = vi.spyOn(api, 'machineKeep').mockResolvedValue(undefined)
  const { shown } = pills([MACHINE])
  await shown.click('保持开机 +15 分钟')
  expect(keep).toHaveBeenCalledExactlyOnceWith(MACHINE.id, 15)
})

it('shows a failed shutdown on the pill', () => {
  const { shown } = pills([{ ...MACHINE, idle: { ...MACHINE.idle!, shutdown: { at: NOW, failed: 'shutdown: Access denied' } } }])
  expect(shown.text()).toContain('关机失败')
})

it('says a billed machine the app lost the connection to is out of reach, not running', () => {
  const { shown } = pills([{ ...MACHINE, state: { state: 'lost', retries: 0, retryAt: NOW + 5000 }, idle: undefined }])
  expect(shown.text()).toContain('连接中断（下次 5 秒后）')
  expect(shown.text()).not.toContain('运行中')
  expect(shown.tagged('span').map((a) => a.class)).toContain('ui-dot ui-warn')
})

it('keeps the cost it showed once the connection goes, rather than fall back to where the machine was last heard', async () => {
  const { store, shown } = pills([MACHINE])
  expect(shown.text()).toContain('¥3.50')
  // The kernel gave a silent worker up and counts it only to when it was last heard, an hour into the session.
  const lost: MachineInfo = { ...MACHINE, state: { state: 'lost', retries: 0, retryAt: NOW + 5000 }, idle: undefined }
  await shown.settle(() => store.set({ machines: { keyProtection: 'keychain', machines: [lost] } }))
  expect(shown.text()).toContain('¥3.50')
})

it('shows no pill for a machine that shut itself down', () => {
  const { shown } = pills([{ ...MACHINE, state: { state: 'stopped' }, idle: undefined }])
  expect(shown.text()).toBe('')
})

it('shows two pills at most, then how many more', () => {
  const ids = ['m-aaaaaaaaaa', 'm-bbbbbbbbbb', 'm-cccccccccc', 'm-dddddddddd']
  const { shown } = pills(ids.map((id, i) => ({ ...MACHINE, id, name: `机器${i + 1}` })))
  expect(shown.text()).toContain('机器2')
  expect(shown.text()).not.toContain('机器3')
  expect(shown.said()).toContain('另有 2 台机器在计费')
})

it.each<[string, Partial<MachineInfo>, boolean]>([
  ['a machine that would go on billing', { idleShutdown: false }, true],
  ['one whose worker shuts it down when idle', {}, false],
])('asks before the browser leaves the page with %s', (_, more, asks) => {
  // The pills of earlier tests stay mounted with what they listen for.
  leaving.splice(0)
  pills([{ ...MACHINE, ...more }])
  const prevent = vi.fn()
  for (const listener of leaving) listener({ preventDefault: prevent })
  expect(prevent).toHaveBeenCalledTimes(asks ? 1 : 0)
})

it('asks for no machines on a page that may not manage them', () => {
  const list = vi.spyOn(api, 'machinesList').mockResolvedValue({ keyProtection: 'keychain', machines: [] })
  const store = new Store({ runs: [], preferences: { remoteMachines: true }, principal: { scopes: ['view'] } } as unknown as Session, {
    state: 'idle',
  })
  mount(<BillingPills store={store} />)
  expect(list).not.toHaveBeenCalled()
})
