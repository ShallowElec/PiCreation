import type { CatalogPlugin, PluginCatalogInfo, PluginInfo, Session } from '@picreation/kernel/shared/api'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { MissingNode, MissingStep } from './MissingNode'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => vi.restoreAllMocks())

const ID = 'someone.notes'
const GENERATED = '2026-11-20T00:00:00.000Z'
const entry = (id: string): CatalogPlugin => ({ id, name: '便签本', version: '1.0.0', size: 1, update: false })
const LISTED: PluginCatalogInfo = { plugins: [entry(ID)], generated: GENERATED }
const NOT_LISTED: PluginCatalogInfo = { plugins: [entry('someone.other')], generated: GENERATED }

const plugin = (state: PluginInfo['state']): PluginInfo => ({
  id: ID,
  name: '便签本',
  version: '1.0.0',
  dir: `/data/installed-plugins/${ID}`,
  builtIn: false,
  enabled: state !== 'off',
  state,
  settings: [],
  credentials: [],
  processes: [],
})

const storeWith = (plugins: PluginInfo[] = [], pluginsNoticed?: boolean) => {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    principal: { scopes: ['view', 'edit', 'admin'] },
    plugins: { plugins, problems: [] },
    ...(pluginsNoticed !== undefined && { preferences: { pluginsNoticed } }),
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** Each card that stands in for something a plugin provides, for plugin `ID`. */
const CARDS: Record<string, (store: Store) => ReactNode> = {
  'node card': (store) => (
    <MissingNode
      id="n1"
      rect={{ x: 0, y: 0, w: 240, h: 160 }}
      selected={false}
      view={{ kind: 'missing', title: '便签', plugin: ID }}
      store={store}
    />
  ),
  'step panel': (store) => <MissingStep store={store} plugin={ID} onRemove={() => undefined} />,
}

it.each([
  ['node card', 'the catalog lists', LISTED, false, '', ['安装', '删除']],
  ['node card', 'the catalog does not list', NOT_LISTED, false, `目录里没有「${ID}」`, ['删除']],
  ['node card', 'is being installed', LISTED, true, '正在安装…', ['删除']],
  ['step panel', 'the catalog lists', LISTED, false, '', ['安装', '移除']],
  ['step panel', 'the catalog does not list', NOT_LISTED, false, `目录里没有「${ID}」`, ['移除']],
  ['step panel', 'is being installed', LISTED, true, '正在安装…', ['移除']],
])('the %s of a plugin this machine lacks that %s shows what it can do then', async (card, _, catalog, installing, says, buttons) => {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(catalog)
  const store = storeWith()
  if (installing) store.set({ installing: new Set([ID]) })
  const page = mount(CARDS[card]!(store))
  await page.settle()
  expect(page.text()).toContain(says)
  expect(page.said()).toEqual(buttons)
})

it.each(Object.keys(CARDS))('安装 on the %s installs its plugin from the catalog', async (card) => {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(LISTED)
  const install = vi.spyOn(api, 'installFromCatalog').mockReturnValue(new Promise(() => undefined))
  const page = mount(CARDS[card]!(storeWith()))
  await page.settle()
  await page.click('安装')
  expect(install).toHaveBeenCalledWith(ID)
  expect(page.said()).toEqual([card === 'step panel' ? '移除' : '删除'])
})

it.each(Object.keys(CARDS))('安装 on the %s asks once before the first third-party plugin runs', async (card) => {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(LISTED)
  const install = vi.spyOn(api, 'installFromCatalog').mockResolvedValue('便签本')
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const page = mount(CARDS[card]!(storeWith([], false)))
  await page.settle()
  await page.click('安装')
  expect(install).not.toHaveBeenCalled()
  expect(page.text()).toContain('第三方插件拥有和应用相同的权限')
  await page.click('知道了并安装')
  expect(install).toHaveBeenCalledWith(ID)
})

it('a card shows nothing to press until the catalog answers', async () => {
  let answer: (catalog: PluginCatalogInfo) => void = () => undefined
  vi.spyOn(api, 'pluginCatalog').mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const page = mount(CARDS['node card']!(storeWith()))
  await page.settle()
  expect(page.said()).toEqual(['删除'])
  await page.settle(() => answer(LISTED))
  expect(page.said()).toEqual(['安装', '删除'])
})

// The kernel reads its catalog after the page has drawn, offline on a first start for instance, then lists its plugins again.
it('a card that found no catalog yet offers the install once the page’s plugins change and the catalog lists it', async () => {
  const catalog = vi.spyOn(api, 'pluginCatalog').mockResolvedValue({ plugins: [] })
  const store = storeWith()
  const page = mount(CARDS['step panel']!(store))
  await page.settle()
  expect(page.text()).toContain('还没有读到插件目录')
  catalog.mockResolvedValue(LISTED)
  await page.settle(() => store.set({ plugins: { plugins: [], problems: [], allowsUnlisted: false } }))
  expect(page.said()).toEqual(['安装', '移除'])
})

// The kernel refuses to install a plugin it has: such a button would only fail.
it.each([
  ['off', '已停用', ['启用', '移除']],
  ['starting', '启动中', ['移除']],
] as const)('a step whose plugin is installed and %s says so and offers no install', async (state, says, buttons) => {
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue(LISTED)
  const page = mount(CARDS['step panel']!(storeWith([plugin(state)])))
  await page.settle()
  expect(page.text()).toContain(`这一步来自插件「便签本」（${says}）`)
  expect(page.said()).toEqual(buttons)
})
