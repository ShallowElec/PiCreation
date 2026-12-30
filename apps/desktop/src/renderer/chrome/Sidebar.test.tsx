import type { Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { useStay } from '../modal'
import { CANVAS, placeAt } from '../places/places'
import { Store, type State } from '../store'
import { Sidebar, SidebarButton } from './Sidebar'

// The page's modules read the window and location at import; React checks the window for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const trouble = vi.hoisted(() => ({ lost: false }))
vi.mock(import('./servers/Servers'), async (original) => ({ ...(await original()), useServerTrouble: () => trouble.lost }))
// The desktop app's window, which alone moves between this machine and servers and installs updates.
vi.mock(import('../shell'), async (original) => ({ ...(await original()), servers: {} as never, shell: {} as never }))
beforeEach(() => vi.stubGlobal('innerWidth', 1280))
afterEach(() => void (trouble.lost = false))

const ALL = ['view', 'edit', 'run', 'own', 'admin']

/** The window on a project, open on its canvas unless `at` says otherwise, with `more` in its session. */
function open(at: Partial<State> = {}, more: object = {}) {
  const entry = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [], backends: [], runsOn: {}, starting: true },
    contributions: {
      entries: [
        ...APP_COMMANDS.map((data) => ({ ...entry, kind: 'commands', id: data.id, data })),
        ...APP_KEYBINDINGS.map((data) => ({ ...entry, kind: 'keybindings', id: data.command, data })),
        ...APP_MENUS.map((data, i) => ({ ...entry, kind: 'menus', id: String(i), data })),
      ],
    },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    spent: [],
    principal: { scopes: ALL },
    ...more,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set(at)
  const page = mount(
    <>
      <SidebarButton store={store} />
      <Sidebar store={store} />
    </>,
  )
  const nav = () => page.tagged('nav')[0]!
  const menu = () => page.tagged('button').find((b) => b['aria-label'] === '菜单')!
  return { store, page, nav, menu, entries: () => page.said().slice(1) }
}

const OWNED = { server: { name: '书房', role: 'owner' }, serverState: { online: true, view: null } }

it.each([
  ['an owner at home', {}, ['首页', '模型库', '引擎与平台', '插件', '活动', '服务器', '设置']],
  ['a server’s owner', OWNED, ['首页', '模型库', '引擎与平台', '插件', '活动', '成员', '服务器', '设置']],
  [
    'a member, who has their own cloud keys but not the machine’s plugins',
    { principal: { scopes: ['view', 'edit', 'run', 'own'] }, server: { name: '书房', role: 'member' } },
    ['首页', '模型库', '引擎与平台', '活动', '服务器', '设置'],
  ],
])('gives %s the entries in their order', (_, more, names) => {
  expect(open({}, more).entries()).toEqual(names)
})

it.each([
  ['the project page', { home: true }, '首页'],
  ['a place', { place: { place: 'models' } }, '模型库'],
] as const)('stands on %s, whose entry is the current one', (_, at, name) => {
  const { page, nav } = open(at)
  const current = page.tagged('button').filter((b) => b['aria-current'] === 'page')
  expect([current.map((b) => b['aria-label']), nav().class?.includes('stands'), 'inert' in nav()]).toEqual([[name], true, false])
})

it.each<[string, (page: ReturnType<typeof mount>) => Promise<void>, string]>([
  ['an entry is chosen', (page) => page.click('活动'), 'activity'],
  ['Escape is pressed', (page) => page.tell('keydown', { key: 'Escape', stopPropagation: () => undefined }), 'canvas'],
  ['its button is pressed again', (page) => page.click('菜单'), 'canvas'],
])('in a project opens by ☰, taking the focus, and closes once %s, giving it back', async (_, close, place) => {
  const { page, store, menu, nav } = open()
  const before = [menu()['aria-expanded'], 'inert' in nav()]
  await page.click('菜单')
  const during = [menu()['aria-expanded'], 'inert' in nav(), page.focused()]
  await close(page)
  expect([before, during]).toEqual([
    [false, true],
    [true, false, '首页'],
  ])
  expect([store.state.menu, page.focused(), store.state.place.place]).toEqual([false, '菜单', place])
})

it.each<[string, object, string | undefined, boolean]>([
  ['downloads under way', { downloads: { downloads: [{ state: 'running' }] } }, '模型库：1 项下载中', false],
  ['a failed download', { downloads: { downloads: [{ state: 'failed' }] } }, '模型库：有下载失败', true],
  ['new errors in the log', { unseenLogs: 3 }, '引擎与平台：3 个新错误', false],
  ['a plugin that needs repair', { plugins: { plugins: [{ repair: {} }] } }, '插件：有插件需要处理', false],
  [
    'requests waiting for a server’s owner',
    { ...OWNED, serverState: { online: true, view: { waiting: 2 } } },
    '成员：2 个请求等待批准',
    false,
  ],
  ['a question waiting for an answer', { asks: [{ id: 'a', at: 0 }] }, undefined, false],
])('says %s on its entry, and on ☰ while the sidebar is closed', (_, more, entry, bad) => {
  const { page, menu, entries } = open({}, more)
  const said = entry ?? '有询问等待回答'
  expect([menu()['aria-description'], menu()['data-tip']]).toEqual([said, `菜单：${said}`])
  expect(entries().filter((name) => name.includes('：'))).toEqual(entry ? [entry] : [])
  expect(page.tagged('span').find((s) => s.class?.startsWith('menu-news'))?.class).toBe(bad ? 'menu-news bad' : 'menu-news')
})

it('says on 服务器 and on ☰ that the server chosen last cannot be reached', () => {
  trouble.lost = true
  const { menu, entries } = open()
  expect([menu()['aria-description'], entries().includes('服务器：无法连接上次的服务器')]).toEqual(['服务器：无法连接上次的服务器', true])
})

it('offers the update waiting to be installed before 设置, and says so on ☰', () => {
  const { menu, entries } = open({ updates: { state: 'ready', version: '1.2.0' } as State['updates'] })
  expect([entries().slice(-2), menu()['aria-description']]).toEqual([['更新：重启并更新到 1.2.0', '设置'], '更新：重启并更新到 1.2.0'])
})

it('says that no engine can run on 引擎与平台 alone, as the canvas says it too', () => {
  const { menu, entries } = open({}, { backend: { models: [], backends: [], runsOn: {} } })
  expect([entries().includes('引擎与平台：没有可用的引擎或平台'), menu()['aria-description']]).toEqual([true, undefined])
})

it('opens 模型库 at the tab it was left at before a restart', async () => {
  const { page, store } = open({ home: true }, { preferences: { keys: {}, remoteMachines: false, budget: null, modelsTab: 'sites' } })
  await page.click('模型库')
  expect(store.state.place).toEqual({ place: 'models', section: 'sites' })
})

it.each([
  ['its key', {}, '首页 Shift+P'],
  ['the key it was given instead', { library: ['Shift+L'] }, '首页 Shift+L'],
  ['no key once it has none', { library: [] }, undefined],
])('names %s on 首页', (_, keys, tip) => {
  const { page } = open({}, { preferences: { keys, remoteMachines: false, budget: null } })
  expect(page.tagged('button').find((b) => b['aria-label'] === '首页')?.['data-tip']).toBe(tip)
})

it('leads from a place to the project page', async () => {
  const { page, store } = open({ place: { place: 'activity' } })
  await page.click('首页')
  expect([store.state.home, store.state.place]).toEqual([true, CANVAS])
})

it('does not take the window from a page that keeps it, such as a token shown once, and the page says why', async () => {
  const at = placeAt('external-agents')
  const { page, store } = open({ place: at })
  const refused = vi.fn()
  function Keeps() {
    useStay(refused)
    return null
  }
  page.show(
    <>
      <Sidebar store={store} />
      <Keeps />
    </>,
  )
  await page.click('设置')
  await page.click('首页')
  expect([store.state.place, store.state.home, refused.mock.calls.length]).toEqual([at, false, 2])
})
