import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { SidePanel } from './SidePanel'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A page's panel of one tool, which the page folds as it is told. */
function Page() {
  const [folded, set] = useState(false)
  return (
    <SidePanel label="参数面板" name="局部重绘" fold={{ folded, keys: 'I', set }} foot="约 30 秒" action={<button>重绘</button>}>
      提示词
    </SidePanel>
  )
}

it('folds to its name and its button, and opens again from the name', async () => {
  const page = mount(<Page />)
  await page.click('收起参数面板 I')
  expect(page.text()).toBe('局部重绘重绘')
  await page.click('局部重绘')
  expect(page.text()).toBe('局部重绘提示词约 30 秒重绘')
})
