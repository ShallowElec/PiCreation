import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { PanelButton } from './PanelButton'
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

/** A page whose 检视器 button shows and hides the panel of a clip. */
function Editor() {
  const [open, set] = useState(false)
  return (
    <>
      <PanelButton side="right" open={open} set={set}>
        检视器
      </PanelButton>
      {open && (
        <SidePanel label="片段" name="防波堤" close={() => set(false)}>
          速度
        </SidePanel>
      )}
    </>
  )
}

// A press by a key counts no clicks, and one by the pointer leaves the keys to the page, where Space plays the film.
it.each<[string, string, object, string | undefined]>([
  ['Escape in it', 'side-panel', { type: 'keydown', key: 'Escape' }, '检视器'],
  ['its × by a key', '关闭片段', { detail: 0 }, '检视器'],
  ['its × by the pointer', '关闭片段', { detail: 1 }, undefined],
])('closed by %s, it has the focus go to its button only for a key', async (_, at, event, focused) => {
  const page = mount(<Editor />)
  await page.click('检视器')
  await page.fire('click', at, event)
  expect([page.text(), page.focused()]).toEqual(['检视器', focused])
})
