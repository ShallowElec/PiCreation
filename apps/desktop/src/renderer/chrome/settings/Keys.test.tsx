import { KINDS, type Contributes, type Kind } from '@picreation/plugin-api'
import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Keys } from './Keys'

// The page's modules read the window and location at import; React checks the window for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The index entries of the app's own commands and keys, as the kernel's index lists them. */
const entries = (Object.keys({ commands: 0, keybindings: 0 }) as Kind[]).flatMap((kind) =>
  (KINDS[kind].entries as (v: unknown) => { id: string; data: unknown }[])(
    ({ commands: [...APP_COMMANDS], keybindings: APP_KEYBINDINGS } as Contributes)[kind],
  ).map(({ id, data }) => ({ plugin: APP, version: '1.0.0', enabled: true, builtIn: true, kind, id, data }) as Contribution),
)

/** The shortcuts with the app's own keys, as a page whose token holds `scopes` shows them, and the page's store. */
function keys(scopes: string[]) {
  const session = { runs: [], contributions: { entries }, plugins: { plugins: [] }, preferences: { keys: {} }, principal: { scopes } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  return Object.assign(mount(<Keys store={store} />), { store })
}

/** The chords the user gave the app's command `id`, as saved. */
const ownKeys = (page: ReturnType<typeof keys>, id: string) =>
  Object.entries(page.store.state.preferences.keys).find(([command]) => command.endsWith(`.${id}`) || command === id)?.[1]

it('offers 替换 for a chord another command holds, which moves the chord and leaves that command without it', async () => {
  const page = keys(['view', 'edit', 'run', 'own'])
  await page.click('更改「展开或收起小地图」的快捷键')
  await page.key('n')
  expect(page.text()).toContain('N 已用于「下一个画框」')
  await page.click('替换')
  expect(ownKeys(page, 'minimap')).toEqual(['N'])
  expect(ownKeys(page, 'nextGroup')).toEqual([])
})

it('keeps a refused chord’s message once the focus leaves the recorder', async () => {
  const page = keys(['view', 'edit', 'run', 'own'])
  await page.click('更改「展开或收起小地图」的快捷键')
  await page.key('n')
  await page.fire('focusout', '为「展开或收起小地图」按下新的快捷键')
  expect(page.text()).toContain('N 已用于「下一个画框」')
  expect(page.said()).toContain('替换')
})

it('clears a shortcut, leaving its command without a key until 恢复默认', async () => {
  const page = keys(['view', 'edit', 'run', 'own'])
  await page.type('搜索快捷键', '小地图')
  await page.click('清除「展开或收起小地图」的快捷键')
  expect(ownKeys(page, 'minimap')).toEqual([])
  expect(page.text()).toContain('未设置')
  await page.click('恢复默认')
  expect(ownKeys(page, 'minimap')).toBeUndefined()
})

it('finds the sweep shortcut by the name of the inspector action', async () => {
  const page = keys(['view', 'edit', 'run', 'own'])
  await page.type('搜索快捷键', '对比参数')
  await page.click('清除「对比参数…」的快捷键')
  expect(ownKeys(page, 'sweep')).toEqual([])
})

it('writes a pointer gesture as words, not as key caps', async () => {
  const page = keys(['view', 'edit', 'run'])
  await page.type('搜索快捷键', '双击空白处')
  expect(page.text()).toContain('双击空白处')
  expect(page.tagged('kbd')).toEqual([])
})

it('lists a gesture that does what a command does in that command’s row, beside its key', async () => {
  const page = keys(['view', 'edit', 'run'])
  await page.type('搜索快捷键', '双击卡片上的画面')
  expect(page.text()).toContain('聚焦所选图片')
  expect(page.text()).toContain('Enter')
})

it('shows the views’ keys by number as fixed, a lock with its tip where another row has its pencil', async () => {
  const page = keys(['view', 'edit', 'run', 'own'])
  await page.type('搜索快捷键', '跳到第 1–9 个视图')
  expect(page.said()).not.toContain('更改「跳到第 1–9 个视图」的快捷键')
  expect(page.tagged('span')).toContainEqual(expect.objectContaining({ 'aria-label': '固定按键', 'data-tip': '固定按键' }))
})
