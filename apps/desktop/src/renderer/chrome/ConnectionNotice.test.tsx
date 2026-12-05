import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { ConnectionNotice } from './ConnectionNotice'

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
