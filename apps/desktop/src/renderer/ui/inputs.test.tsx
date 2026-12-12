import { useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { SecretInput, Switch, Tabs } from './inputs'
import uiCss from './ui.css?raw'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

function Minimap() {
  const [on, setOn] = useState(false)
  return (
    <>
      <Switch checked={on} label="小地图" onChange={setOn} />
      {on ? '已开' : '已关'}
    </>
  )
}

it('a switch flips on and off with each click', async () => {
  const shown = mount(<Minimap />)
  expect(shown.text()).toBe('已关')
  await shown.click('小地图')
  expect(shown.text()).toBe('已开')
  await shown.click('小地图')
  expect(shown.text()).toBe('已关')
})

it('a switch is a button read out as on or off, so the keyboard reaches and flips it as it does any button', () => {
  const html = renderToStaticMarkup(<Switch checked label="小地图" onChange={() => undefined} />)
  expect(html).toMatch(/^<button type="button" [^>]*role="switch" aria-checked="true" aria-label="小地图"/)
})

it('a secret field is no password field, which a browser offers to save, and draws its value as dots', () => {
  const html = renderToStaticMarkup(<SecretInput value="sk-1" aria-label="API 密钥" onChange={() => undefined} />)
  const masks = [...uiCss.matchAll(/\.ui-secret\s*\{([^}]*)\}/g)].map((m) => m[1]?.trim())
  expect({ password: html.includes('type="password"'), masked: html.includes('class="ui-secret"'), masks }).toEqual({
    password: false,
    masked: true,
    masks: ['-webkit-text-security: disc;'],
  })
})

const TABS = [
  { value: 'have', label: '已有', count: 58 },
  { value: 'find', label: '发现' },
  { value: 'downloads', label: '下载', count: 3, countTone: 'accent' as const },
]

function Place({ first }: { first: string }) {
  const [tab, setTab] = useState(first)
  return (
    <>
      <Tabs tabs={TABS} value={tab} label="模型库" onChange={setTab} />
      {`在看${tab}`}
    </>
  )
}

it.each([
  ['have', 'ArrowRight', 'find'],
  ['downloads', 'ArrowRight', 'have'],
  ['have', 'ArrowLeft', 'downloads'],
  ['find', 'Home', 'have'],
  ['find', 'End', 'downloads'],
  ['find', 'Enter', 'find'],
])('from the tab %s, %s chooses %s', async (first, key, chosen) => {
  const shown = mount(<Place first={first} />)
  await shown.fire('keydown', 'ui-tabs', { key, preventDefault: () => undefined })
  expect(shown.text()).toContain(`在看${chosen}`)
})

it('only the chosen tab is in the tab order, so the row is one stop for the Tab key', () => {
  const html = renderToStaticMarkup(<Tabs tabs={TABS} value="find" label="模型库" onChange={() => undefined} />)
  expect([...html.matchAll(/aria-selected="(\w+)" tabindex="(-?\d)"/g)].map((m) => `${m[1]}/${m[2]}`)).toEqual([
    'false/-1',
    'true/0',
    'false/-1',
  ])
})
