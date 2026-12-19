import { useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { expect, it, vi } from 'vitest'
import { mount } from './fakeDom'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A count that renders whatever reads it again when it goes up, as a check answering late does a card. */
const ticks = { n: 0, heard: new Set<() => void>() }
const tick = () => {
  ticks.n++
  for (const hear of ticks.heard) hear()
}
const subscribe = (hear: () => void) => {
  ticks.heard.add(hear)
  return () => void ticks.heard.delete(hear)
}

/** A menu open in the window's top layer, as a chip's is, drawn again on each tick. */
function OpenMenu() {
  const n = useSyncExternalStore(subscribe, () => ticks.n)
  return createPortal(<button data-n={n}>换成默认模型</button>, document.body)
}

it('a menu open in the window’s top layer is among the buttons a page says', async () => {
  const page = mount(<OpenMenu />)
  await page.settle()
  expect(page.said()).toEqual(['换成默认模型'])
})

it('a menu an earlier test left open draws nothing in a later test’s window when it would render again', async () => {
  const page = mount(<p>卡片</p>)
  await page.settle(tick)
  expect(page.said()).toEqual([])
})
