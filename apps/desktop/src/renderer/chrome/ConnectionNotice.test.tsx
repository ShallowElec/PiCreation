import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { ConnectionNotice, ProjectClosed } from './ConnectionNotice'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('offers a paused project to be opened again, which reloads the page, instead of saying it reconnects', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const page = mount(<ConnectionNotice online={false} paused />)
  expect(page.text()).not.toContain('正在重连')
  await page.click('重新打开')
  expect(reload).toHaveBeenCalledOnce()
})

it('a project gone from under its page says who did what and leads to the server’s root, not into the project', () => {
  const page = mount(<ProjectClosed reason="阿明 删除了这个项目" />)
  expect(page.text()).toContain('阿明 删除了这个项目')
  expect(page.links()).toEqual([{ name: '回到我的项目', href: '/' }])
})
