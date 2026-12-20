import type { Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { View } from '../canvas/view'
import { SECTIONS } from '../chrome/settings/sections'
import { mount } from '../fakeDom'
import { gateway } from '../gateway'
import { Store } from '../store'
import { Stage } from './Stage'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. The stage reads
// its own transform while it slides. A page on a server listens to the gateway's stream, which no test here tells anything.
vi.hoisted(() => {
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      removeEventListener() {}
    },
  )
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('getComputedStyle', () => ({ transform: 'none', scrollMarginTop: '0px' }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The desktop app's window, whose shell makes tokens, when a test puts the page in one; a browser has none.
const desk = vi.hoisted(() => ({ shell: undefined as unknown }))
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  get shell() {
    return desk.shell as never
  },
}))
afterEach(() => {
  desk.shell = undefined
})
const toasted = vi.hoisted(() => vi.fn())
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: toasted }))

// The sky builds its stars in pixels of a canvas, which the fake DOM has none of: here it is a sky that draws nothing.
vi.mock('@picreation/starry', async (actual) => ({
  ...(await actual<object>()),
  StarField: class {
    view() {}
    set() {}
    pause() {}
    resume() {}
    destroy() {}
  },
}))

it('showing the 模型库’s 获取模型 keeps it as the tab to open at, saved once', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([])
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [], folders: [], found: [] },
      downloads: { downloads: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      preferences: { modelsTab: 'models' },
      principal: { scopes: ['view', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'models', section: 'sites' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  await page.click('获取模型')
  expect(save.mock.calls).toEqual([[expect.objectContaining({ modelsTab: 'sites' })]])
})

it('a member on a server finds 外部 Agent in 设置’s list, which opens to their tokens and 创建访问令牌', async () => {
  vi.spyOn(gateway, 'agentTokens.list').mockResolvedValue([
    { id: 't1', account: 'b'.repeat(16), name: '我的 Cursor', scopes: ['view'], createdAt: 1, expiresAt: null },
  ])
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'settings', section: 'keys' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  await page.click('外部 Agent')
  expect(page.text()).toContain('我的 Cursor')
  expect(page.said()).toContain('创建访问令牌')
})

it('a member’s 引擎与平台 says it shows the server’s engines and holds their own cloud keys and spend, not this machine’s runtimes', async () => {
  const store = new Store(
    {
      runs: [],
      llmSpent: [],
      spent: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'engines', section: 'engine' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  expect([page.text().includes('查看服务器的引擎'), page.text().includes('本机'), page.text().includes('运行环境')]).toEqual([
    true,
    false,
    false,
  ])
})

it.each<[string, (page: ReturnType<typeof mount>) => Promise<void>]>([
  ['another section in the list', (page) => page.click('通用')],
  [
    'a search’s result',
    async (page) => {
      await page.type('搜索设置', '代理')
      await page.click(page.said().find((name) => name.startsWith('代理')) ?? '')
    },
  ],
  ['只看已修改的', (page) => page.click(page.said().find((name) => name.startsWith('只看已修改的')) ?? '')],
])('in 设置, %s keeps a token just made on screen and says to copy it before 完成', async (_, leave) => {
  vi.spyOn(api, 'devices').mockResolvedValue([])
  desk.shell = {
    security: { createToken: () => Promise.resolve({ token: 'pc-shown-once' }) },
    localPort: () => new Promise(() => undefined),
  }
  toasted.mockClear()
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      components: [],
      principal: { scopes: [...ROLES.owner] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'settings', section: 'external-agents' } })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  await page.type('令牌名称', 'Claude Code')
  await page.click('创建访问令牌')
  await leave(page)
  expect(toasted).toHaveBeenCalledWith('访问令牌只显示这一次，复制后点「完成」')
  expect(page.text()).toContain('pc-shown-once')
})

it.each([
  ['引擎与平台', { place: 'engines', section: 'engine' }],
  ['通用', { place: 'settings', section: 'general' }],
] as const)('a server owner’s %s speaks of the server, not of 本机 or of other devices reaching it', async (_, place) => {
  const { serverIntro } = SECTIONS.find((s) => s.id === place.section)!
  const store = new Store(
    {
      runs: [],
      llmSpent: [],
      spent: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0', projects: '/srv/picreation/people/a/projects' },
      project: { dir: '/srv/picreation/people/a/projects/未命名项目' },
      models: { models: [], folders: [], found: [] },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      components: [],
      envs: [],
      gpu: { devices: [{ index: 0, name: 'RTX 4090', totalBytes: 2 ** 34 }], holders: [], others: [], pressure: 'ok' },
      principal: { scopes: [...ROLES.owner] },
      server: { name: '机房', role: 'owner' },
      serverState: { online: true, view: null },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place })
  const page = mount(
    <Stage store={store} view={new View()}>
      {null}
    </Stage>,
  )
  await page.settle()
  expect([page.text().includes(serverIntro!), page.text().includes('本机'), page.text().includes('其他设备')]).toEqual([true, false, false])
})
