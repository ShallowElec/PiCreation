import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { ConnectionNotice, ProjectClosed, SignedOut, StartFailed } from './ConnectionNotice'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('offers a paused project to be opened again, which reloads the page, instead of saying it reconnects', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const page = mount(<ConnectionNotice online={false} paused reconnect={() => undefined} />)
  expect(page.text()).not.toContain('正在重连')
  await page.click('重新打开')
  expect(reload).toHaveBeenCalledOnce()
})

it('offers a lost connection to be tried again at once', async () => {
  const reconnect = vi.fn()
  const page = mount(<ConnectionNotice online={false} paused={false} reconnect={reconnect} />)
  await page.click('立即重连')
  expect(reconnect).toHaveBeenCalledOnce()
})

it.each([
  [
    'a project gone from under its page says who did what',
    <ProjectClosed reason="阿明 删除了这个项目" />,
    '阿明 删除了这个项目',
    '回到我的项目',
  ],
  ['a signed-out device says so', <SignedOut />, '此设备已退出登录', '重新登录'],
])('%s and leads to the server’s root, not into the project', (_, notice, reason, way) => {
  const page = mount(notice)
  expect(page.text()).toContain(reason)
  expect(page.links()).toEqual([{ name: way, href: '/' }])
})

it('a page that could not start says why and loads again on 重试', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const page = mount(<StartFailed reason="页面版本过旧，请刷新" />)
  expect(page.text()).toContain('页面版本过旧')
  await page.click('重试')
  expect(reload).toHaveBeenCalledOnce()
})

it('a signed-out desktop window on a server goes back to 本机, as the revoked token it sends would refuse any sign-in there', async () => {
  const backToLocal = vi.fn(() => Promise.resolve())
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server', backToLocal } })
  const [{ mount: mountOn }, { SignedOut: Gone }] = await Promise.all([import('../fakeDom'), import('./ConnectionNotice')])
  const page = mountOn(<Gone />)
  expect(page.links()).toEqual([])
  await page.click('回到本机')
  expect(backToLocal).toHaveBeenCalledOnce()
})
