import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import type { DeviceInfo } from '@picreation/kernel/shared/gateway'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { gateway } from '../../gateway'
import { Store } from '../../store'
import { Devices } from './Devices'

/** The gateway's event stream: `reopen` tells its listeners that it connected again. */
const stream = vi.hoisted(() => {
  // A question asked in the page listens for its keys on the window, and checks what has the focus.
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { origin: 'https://gpu.example', assign: vi.fn() })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const opened = new Set<() => void>()
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(channel: string, listener: () => void) {
        if (channel === 'open') opened.add(listener)
      }
      removeEventListener(channel: string, listener: () => void) {
        if (channel === 'open') opened.delete(listener)
      }
    },
  )
  return { reopen: () => opened.forEach((listener) => listener()) }
})

/** The store of a member's page on a server, with no device asking to join yet. */
const pageStore = () =>
  new Store(
    {
      runs: [],
      asks: [],
      questions: [],
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )

const device = (id: string, name: string, more: Partial<DeviceInfo> = {}): DeviceInfo => ({
  id,
  name,
  kind: 'browser',
  createdAt: 1,
  lastSeen: 2,
  lastAddress: '10.0.0.2',
  ...more,
})

it('signs a device out only once its removal is confirmed', async () => {
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true }), device('d2', '平板')])
  const remove = vi.spyOn(gateway, 'devices.remove').mockResolvedValue(undefined)
  const page = mount(<Devices store={pageStore()} />)
  await page.settle()
  expect(page.text()).toContain('本设备')
  await page.click('移除')
  expect(remove).not.toHaveBeenCalled()
  await page.click('确认移除')
  expect(remove).toHaveBeenCalledExactlyOnceWith('d1')
})

it.each([
  ['this page’s own device signs the page out and goes to the server’s root', { current: true as const }, [['/']], 'removed'],
  ['another device leaves the page where it is', {}, [], null],
])('removing %s', async (_, which, went, signedOut) => {
  vi.mocked(location.assign).mockClear()
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', which), device('d2', '平板')])
  vi.spyOn(gateway, 'devices.remove').mockResolvedValue(undefined)
  const store = pageStore()
  const page = mount(<Devices store={store} />)
  await page.settle()
  await page.click('移除')
  await page.click('确认移除')
  await page.settle()
  expect([vi.mocked(location.assign).mock.calls, store.state.signedOut]).toEqual([went, signedOut])
})

const PIN = 'AB12-CD34-EF56-0789-AB12-CD34-EF56-0789'

it.each([
  ['the fingerprint of a certificate the server made itself', { fingerprints: { spki: PIN, certificate: 'AB:CD' } }, true],
  ['no fingerprint where a public authority vouches for the server', {}, false],
])('shows a new code with where to type it, and %s', async (_, hello, pinned) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json(hello))),
  )
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true })])
  vi.spyOn(gateway, 'devices.pairStart').mockResolvedValue({ code: '123456', expiresAt: Date.now() + 300_000 })
  const page = mount(<Devices store={pageStore()} />)
  await page.settle()
  await page.click('生成配对码')
  const text = page.text()
  // The desktop app pins the key's fingerprint; a browser shows the certificate's SHA-256.
  expect([text.includes('123 456'), text.includes('https://gpu.example'), text.includes(PIN), text.includes('AB:CD')]).toEqual([
    true,
    true,
    pinned,
    pinned,
  ])
})

it('asks about a device joining inside 添加设备 while its code waits, rather than in the corner', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({}))),
  )
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true })])
  vi.spyOn(gateway, 'devices.pairStart').mockResolvedValue({ code: '123456', expiresAt: Date.now() + 300_000 })
  const store = pageStore()
  store.set({ joins: [{ id: 'j1', name: '平板', kind: 'browser', address: '10.0.0.9', at: Date.now(), expiresAt: Date.now() + 300_000 }] })
  const page = mount(<Devices store={store} />)
  await page.settle()
  await page.click('生成配对码')
  expect([page.text().includes('平板 想加入'), page.tagged('button').some((b) => b['data-choice'] === 'accept')]).toEqual([true, true])
})

it('says how long a code has left in words, with no space before 后失效', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({}))),
  )
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true })])
  vi.spyOn(gateway, 'devices.pairStart').mockResolvedValue({ code: '123456', expiresAt: Date.now() + 299_000 })
  const page = mount(<Devices store={pageStore()} />)
  await page.settle()
  await page.click('生成配对码')
  expect(page.text()).toMatch(/\d+ 分 \d+ 秒后失效/)
})

it('removes a device with the revoke icon, as tokens and members are', async () => {
  vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true })])
  const page = mount(<Devices store={pageStore()} />)
  await page.settle()
  // Revoke's stroke through a link, which the bin does not draw.
  expect(page.tagged('path').map((p) => p.d)).toContain('M4 4l16 16')
})

it('shows a device signed out while the stream was down once it reopens', async () => {
  const list = vi.spyOn(gateway, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true }), device('d2', '平板')])
  const page = mount(<Devices store={pageStore()} />)
  await page.settle()
  list.mockResolvedValue([device('d1', '笔记本', { current: true })])
  stream.reopen()
  await page.settle()
  expect(page.text()).not.toContain('平板')
})

it('removing this page’s own device in a desktop window on a server signs out through the shell, which also forgets the server, and only there', async () => {
  const signOut = vi.fn(() => Promise.resolve())
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server', signOut } })
  const [{ mount: mountOn }, { gateway: on }, { Devices: Listed }] = await Promise.all([
    import('../../fakeDom'),
    import('../../gateway'),
    import('./Devices'),
  ])
  vi.mocked(location.assign).mockClear()
  vi.spyOn(on, 'devices.list').mockResolvedValue([device('d1', '笔记本', { current: true, kind: 'desktop' })])
  const remove = vi.spyOn(on, 'devices.remove').mockResolvedValue(undefined)
  const page = mountOn(<Listed store={pageStore()} />)
  await page.settle()
  await page.click('移除')
  await page.click('确认移除')
  await page.settle()
  expect([signOut.mock.calls.length, remove.mock.calls.length, vi.mocked(location.assign).mock.calls.length]).toEqual([1, 0, 0])
})
