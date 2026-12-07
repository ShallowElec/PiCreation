import type { LanShareState } from '@picreation/kernel/shared/admin'
import type { Session } from '@picreation/kernel/shared/api'
import type { ShareInfo } from '@picreation/kernel/shared/delivery'
import { expect, it, vi } from 'vitest'

// The page reads the location at import: the desktop app's window and a browser on this machine reach the kernel at its
// loopback address. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in
// a test.
vi.hoisted(() => {
  vi.stubGlobal('location', { hostname: '127.0.0.1', host: '127.0.0.1:47620', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const OFF: LanShareState = { enabled: false, port: 47630, urls: [] }
const ON: LanShareState = { enabled: true, port: 47630, urls: ['http://192.168.1.5:47630/'] }
const SHARE: ShareInfo = { id: 'abc', key: 'key', title: '作品', created: 0, views: 0, pictures: [] }
const SWITCH = '允许局域网打开分享链接'

/** Settings › 分享 with one share link, in the desktop app's window with `shell`, else in a browser's page. */
async function shares(shell?: object) {
  vi.resetModules()
  // The address chip's menu listens on the window for Escape and fits itself in the window's size.
  const nothing = () => undefined
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: nothing,
    removeEventListener: nothing,
    ...(shell ? { picreationShell: shell } : {}),
  })
  const writeText = vi.fn((_text: string) => Promise.resolve())
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 1000)
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText } })
  const [{ ShareList }, { Store }, { api }, { mount }] = await Promise.all([
    import('./settings/Shares'),
    import('../store'),
    import('../bridge'),
    import('../fakeDom'),
  ])
  vi.spyOn(api, 'listShares').mockResolvedValue([SHARE])
  vi.spyOn(api, 'on').mockReturnValue(() => undefined)
  const session = { runs: [], document: { nodes: {}, edges: {} }, project: { name: '海边', dir: '' }, preferences: {} }
  const page = mount(<ShareList store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.settle()
  const copied = async () => {
    await page.click('复制链接')
    return writeText.mock.calls.at(-1)?.[0]
  }
  return { page, copied }
}

it('opens share links to the local network from its switch, and makes links on the network address from then on', async () => {
  const setLanShare = vi.fn((_enabled: boolean) => Promise.resolve(ON))
  const { page, copied } = await shares({ kernel: 'local', security: { lanShare: () => Promise.resolve(OFF), setLanShare } })
  expect(await copied()).toBe('http://127.0.0.1:47620/s/abc?k=key')

  await page.click(SWITCH)
  expect(setLanShare).toHaveBeenCalledWith(true)
  expect(await copied()).toBe('http://192.168.1.5:47630/s/abc?k=key')
})

it('lists every network address under the address chip, and makes links on the one picked', async () => {
  const urls = ['http://192.168.1.5:47630/', 'http://100.64.0.7:47630/']
  const lanShare = () => Promise.resolve({ ...ON, urls })
  const { page, copied } = await shares({ kernel: 'local', security: { lanShare, setLanShare: lanShare } })
  expect(await copied()).toBe('http://192.168.1.5:47630/s/abc?k=key')

  await page.click('192.168.1.5')
  const items = () => page.tagged('button').filter((b) => b.role === 'menuitemradio')
  expect(items().map((b) => b['aria-checked'])).toEqual([true, false])
  expect(page.said()).toEqual(expect.arrayContaining(['192.168.1.5', '100.64.0.7']))
  await page.click('100.64.0.7')
  expect(items()).toEqual([])
  expect(await copied()).toBe('http://100.64.0.7:47630/s/abc?k=key')
})

it('marks the switch as the desktop app’s in a browser on this machine', async () => {
  const { page } = await shares()
  const marked = page.tagged('button').filter((b) => b['aria-disabled'] === 'true')
  expect(marked.map((b) => [b['aria-label'], b['data-tip']])).toEqual([[SWITCH, '需要桌面应用：浏览器不能开放局域网访问']])
})
