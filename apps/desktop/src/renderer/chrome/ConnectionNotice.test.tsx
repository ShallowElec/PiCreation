import { expect, it, onTestFinished, vi } from 'vitest'
import { mount } from '../fakeDom'
import { register } from '../unsaved'
import { ConnectionNotice, PageFailed, ProjectClosed, SignedOut, StartFailed } from './ConnectionNotice'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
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

it.each([
  ['重新打开', <ConnectionNotice online={false} paused reconnect={() => undefined} />, 'SecurityError', '允许站点存储'],
  ['重新载入', <PageFailed error="Page failed" />, 'QuotaExceededError', '释放空间'],
] as const)('explains why %s stayed, offers the words to copy and lets the person retry', async (button, notice, why, fix) => {
  const reload = vi.fn()
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('location', { reload })
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  let blocked = true
  onTestFinished(
    register({
      left: () => '剧本：未连接',
      save: async () => false,
      words: () => ['灯塔灭了。'],
      keep: () => {
        if (blocked) throw new DOMException('Storage blocked', why)
      },
    }),
  )
  const page = mount(notice)
  await page.click(button)
  expect(reload).not.toHaveBeenCalled()
  expect(page.text()).toContain(fix)
  await page.click('复制文字')
  expect(writeText).toHaveBeenCalledWith('灯塔灭了。')
  blocked = false
  await page.click(button)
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
    'a project gone from under its page says who did what, and leads to the server’s root, not into the project',
    <ProjectClosed reason="阿明 删除了这个项目" />,
    '阿明 删除了这个项目',
    { name: '回到我的项目', href: '/' },
  ],
  [
    'a signed-out device on a desktop’s kernel says so, and leads to the root, which asks for a pairing code',
    <SignedOut server={false} why="removed" />,
    '此设备已退出登录',
    { name: '重新登录', href: '/' },
  ],
  [
    'a removed device on a server says so, and leads to pairing again, not to the root, which would ask for an invite',
    <SignedOut server why="removed" />,
    '此设备已被移除',
    { name: '重新配对', href: '/join' },
  ],
])('%s', (_, notice, reason, way) => {
  const page = mount(notice)
  expect(page.text()).toContain(reason)
  expect(page.links()).toEqual([way])
})

it('hands over what was typed and is not saved, once the project is gone', async () => {
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('navigator', { ...navigator, platform: 'Linux', clipboard: { writeText } })
  const words = ['镜头 1 的画面\n灯灭着', '「海边」的提示词\n雾']
  const forget = register({ left: () => '剧本：未连接', save: () => Promise.resolve(false), words: () => words })
  const page = mount(<ProjectClosed reason="阿明 删除了这个项目" />)
  forget()
  expect(page.text()).toContain('阿明 删除了这个项目，有修改没有保存')
  await page.click('复制文字')
  expect(writeText).toHaveBeenCalledWith('镜头 1 的画面\n灯灭着\n\n「海边」的提示词\n雾')
})

it.each([
  ['whose account the owner disabled', 'disabled', '你的账号已被所有者停用'],
  ['whose account the owner deleted', 'deleted', '你的账号已被所有者删除'],
  ['whose last device was removed, so none of theirs is left to pair it', 'alone', '此设备已被移除'],
] as const)('a browser on a server %s says so and to ask the owner, offering no pairing', (_, why, reason) => {
  const page = mount(<SignedOut server why={why} />)
  expect([page.text(), page.links()]).toEqual([`${reason}联系所有者重新邀请。`, []])
})

it('a page that could not start says why and loads again on 重试', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const page = mount(<StartFailed why={{ message: '页面版本过旧，请刷新' }} />)
  expect(page.text()).toContain('页面版本过旧')
  await page.click('重试')
  expect(reload).toHaveBeenCalledOnce()
})

it('a removed desktop window on a server goes back to 本机 forgetting the server, as the revoked token it sends would refuse any sign-in there', async () => {
  const signOut = vi.fn(() => Promise.resolve())
  vi.resetModules()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server', signOut } })
  const [{ mount: mountOn }, { SignedOut: Gone }] = await Promise.all([import('../fakeDom'), import('./ConnectionNotice')])
  const page = mountOn(<Gone server why="removed" />)
  expect(page.links()).toEqual([])
  await page.click('回到本机')
  expect(signOut).toHaveBeenCalledOnce()
})
