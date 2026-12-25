import type { Session } from '@picreation/kernel/shared/api'
import type { DiskInfo, JoinInfo } from '@picreation/kernel/shared/gateway'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { pageAsks, visibleAsks } from './ask/asks'
import { client } from './bridge'
import { mount } from './fakeDom'
import { followGateway, gateway } from './gateway'
import { CANVAS, placeAt } from './places/places'
import { Store } from './store'
import { useToasts, type toast, type Toast } from './toast'

/**
 * The gateway's one event stream as the page opened it: `send` delivers an event on a channel to it, `open` tells it
 * that it (re)connected.
 */
const stream = vi.hoisted(() => {
  // A page in a browser, which has no shell; the page's modules read the window at import. React checks it for a
  // focused iframe on each commit, and `act` warns unless told it runs in a test. The gateway marks a page with a cookie.
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('document', { cookie: '' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const listeners = new Map<string, ((event: { data: string }) => void)[]>()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(channel: string, listener: (event: { data: string }) => void) {
        listeners.set(channel, [...(listeners.get(channel) ?? []), listener])
      }
    },
  )
  return {
    send: (channel: string, payload: unknown) => {
      for (const listener of listeners.get(channel) ?? []) listener({ data: JSON.stringify(payload) })
    },
    open: () => {
      for (const listener of listeners.get('open') ?? []) listener({ data: '' })
    },
    reset: () => listeners.clear(),
  }
})

// Each toast is shown as well, for what the page lists.
const toasted = vi.hoisted(() => vi.fn<typeof toast>())
vi.mock(import('./toast'), async (original) => {
  const real = await original()
  return { ...real, toast: toasted.mockImplementation(real.toast) }
})

afterEach(() => {
  vi.useRealTimers()
  stream.reset()
})

const NOW = 1_000_000
const JOIN: JoinInfo = { id: 'j1', name: '平板', kind: 'browser', address: '10.0.0.2', at: NOW, expiresAt: NOW + 300_000 }
const DISK: DiskInfo = { free: 50e9, total: 500e9, floor: 25e9, low: false }

/** A page of a member on a server that follows its gateway, whose `server.disk` answers `disk`, once its stream opened. */
async function page(disk: Promise<DiskInfo> = Promise.resolve(DISK)) {
  vi.useFakeTimers({ now: NOW })
  const read = vi.spyOn(gateway, 'server.disk').mockReturnValue(disk)
  const session = {
    runs: [],
    asks: [],
    questions: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
    server: { name: '机房', role: 'member' },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  followGateway(store)
  stream.open()
  await vi.advanceTimersByTimeAsync(0)
  const asked = () => visibleAsks(pageAsks(store.state), client).map((a) => a.title)
  return { store, asked, read }
}

it('asks about a device joining until another page of the person answered it', async () => {
  const { asked } = await page()
  stream.send('join', JOIN)
  expect(asked()).toEqual(['平板 想加入'])
  stream.send('joinEnded', 'j1')
  expect(asked()).toEqual([])
})

it('stops asking about a join once it stopped waiting, though the gateway told no one', async () => {
  const { asked } = await page()
  stream.send('join', JOIN)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(asked()).toEqual([])
})

it('keeps the disk the stream told over an older one read before it', async () => {
  const read = Promise.withResolvers<DiskInfo>()
  const { store } = await page(read.promise)
  stream.send('server', { ...DISK, low: true })
  read.resolve(DISK)
  await vi.advanceTimersByTimeAsync(0)
  expect(store.state.serverDisk?.low).toBe(true)
})

it('shows a disk change told while the stream was down once it reopens', async () => {
  const { store, read } = await page()
  read.mockResolvedValue({ ...DISK, low: true })
  stream.open()
  await vi.advanceTimersByTimeAsync(0)
  expect(store.state.serverDisk?.low).toBe(true)
})

it('stops asking about a join that lapsed while the computer slept once the stream reopens', async () => {
  const { asked } = await page()
  stream.send('join', JOIN)
  // Asleep, the clock moved on but the join's timer did not run.
  vi.setSystemTime(JOIN.expiresAt + 1)
  stream.open()
  expect(asked()).toEqual([])
})

it.each<[string, string, string, { raised?: true }?]>([
  ['a token made', 'agentTokenMade', '新令牌已创建：「Claude Code」，来自「书房的电脑」；不是本人创建的请撤销'],
  [
    'a token raised',
    'agentTokenMade',
    '令牌的权限已改为「全部」：「Claude Code」，来自「书房的电脑」；不是本人操作的请撤销',
    { raised: true },
  ],
  ['an agent set to 全部放行', 'agentLetLoose', '「Claude Code」已设为全部放行，来自「书房的电脑」；不是本人设置的请改回'],
])('says %s on another device of the person’s, with 查看 leading to 外部 Agent', async (_, news, said, more = {}) => {
  const { store } = await page()
  stream.send(news, { name: 'Claude Code', device: '书房的电脑', ...more })
  const [text, , action] = toasted.mock.lastCall ?? []
  expect(text).toBe(said)
  action?.run()
  expect(store.state.place).toEqual({ ...placeAt('external-agents'), from: CANVAS })
})

it('says a project another person shared with this one, with 打开 going to its page', async () => {
  await page()
  const assign = vi.fn()
  vi.stubGlobal('location', { assign })
  stream.send('projectShared', { id: 'fedcba9876543210', name: '海报', owner: '阿明', role: 'view' })
  const [text, , action] = toasted.mock.lastCall ?? []
  action?.run()
  await vi.waitFor(() => expect(assign.mock.calls).toEqual([['../fedcba9876543210/']]))
  expect(text).toBe('阿明 共享了项目「海报」')
})

it('says once that the device joined the server, as the gateway marks the first page it opens', async () => {
  document.cookie = 'picreation-joined=1'
  await page()
  await page()
  expect(toasted.mock.calls.filter(([text]) => text === '已加入「机房」')).toHaveLength(1)
})

it('keeps saying an agent token was made on another device until the person closes it', async () => {
  const seen: { toasts: Toast[] } = { toasts: [] }
  function Seen() {
    seen.toasts = useToasts()
    return null
  }
  const shown = mount(createElement(Seen))
  await page()
  await shown.settle(() => stream.send('agentTokenMade', { name: 'Cursor', device: '书房的电脑' }))
  await shown.settle(() => vi.advanceTimersByTime(60_000))
  expect(seen.toasts.map((t) => t.text)).toContain('新令牌已创建：「Cursor」，来自「书房的电脑」；不是本人创建的请撤销')
})
