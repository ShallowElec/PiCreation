import type { Contribution, PluginInfo, Session } from '@picreation/kernel/shared/api'
import { APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { ROLES } from '@picreation/kernel/shared/auth'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { View } from '../canvas/view'
import { SECTIONS } from '../chrome/settings/sections'
import { mount } from '../fakeDom'
import { gateway } from '../gateway'
import { Store } from '../store'
import { jump, placeAt } from './places'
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
const stars = vi.hoisted(() => ({ created: 0, destroyed: 0, set: 0, options: undefined as object | undefined }))
vi.mock('@picreation/starry', async (actual) => ({
  ...(await actual<object>()),
  StarField: class {
    constructor(_: HTMLCanvasElement, options: object) {
      stars.created++
      stars.options = options
    }
    view() {}
    set() {
      stars.set++
    }
    pause() {}
    resume() {}
    destroy() {
      stars.destroyed++
    }
  },
}))

afterEach(() => {
  stars.created = 0
  stars.destroyed = 0
  stars.set = 0
  stars.options = undefined
})

it('shows stars only for a visible 星空 background', async () => {
  const store = new Store(
    {
      runs: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      contributions: { entries: [] },
      preferences: defaultPreferences('1.0.0'),
      principal: { scopes: ['view', 'own'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  expect({ created: stars.created, visibility: page.styleOf('sky')?.visibility }).toEqual({ created: 0, visibility: 'hidden' })

  await page.settle(() => store.set({ background: { ...store.state.background, kind: 'image' } }))
  expect({ created: stars.created, visibility: page.styleOf('sky')?.visibility }).toEqual({ created: 0, visibility: 'hidden' })

  await page.settle(() => store.set({ background: { ...store.state.background, kind: 'sky' } }))
  expect({ created: stars.created, set: stars.set, visibility: page.styleOf('sky')?.visibility }).toEqual({
    created: 1,
    set: 1,
    visibility: '',
  })
  expect(stars.options).toMatchObject({ band: true, parallax: 0.045, drift: 1.3, grain: 0.12 })

  await page.settle(() => store.set({ background: { ...store.state.background, brightness: 0 } }))
  expect({ destroyed: stars.destroyed, visibility: page.styleOf('sky')?.visibility }).toEqual({ destroyed: 1, visibility: 'hidden' })
})

it('showing the 模型库’s 获取模型 keeps it as the tab to open at, saved once', async () => {
  vi.spyOn(api, 'siteRules').mockResolvedValue([])
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const store = new Store(
    {
      runs: [],
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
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
  const page = mount(<Stage store={store}>{null}</Stage>)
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
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'settings', section: 'keys' } })
  const page = mount(<Stage store={store}>{null}</Stage>)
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
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
      principal: { scopes: [...ROLES.member] },
      server: { name: '机房', role: 'member' },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'engines', section: 'engine' } })
  const page = mount(<Stage store={store}>{null}</Stage>)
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
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
      components: [],
      principal: { scopes: [...ROLES.owner] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'settings', section: 'external-agents' } })
  const page = mount(<Stage store={store}>{null}</Stage>)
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
      models: { models: [], folders: [], found: [] },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      project: { name: '未命名项目', dir: '/srv/picreation/people/a/projects/未命名项目' },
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
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  expect([page.text().includes(serverIntro!), page.text().includes('本机'), page.text().includes('其他设备')]).toEqual([true, false, false])
})

/** The owner's page on its own machine, with nothing in its project. */
const ownPage = () =>
  new Store(
    {
      runs: [],
      llmSpent: [],
      spent: [],
      document: { nodes: {}, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [], folders: [], found: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: defaultSettings([]),
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      project: { name: '海边灯塔', dir: '/projects/lighthouse' },
      components: [],
      envs: [],
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      principal: { scopes: [...ROLES.owner] },
    } as unknown as Session,
    { state: 'idle' },
  )

it('a link from the canvas into a place shows 返回, which finds the canvas with its camera and selection as they were', async () => {
  const store = ownPage()
  const view = new View()
  view.setCamera({ x: 420, y: -180, z: 1.5 })
  store.set({ selected: new Set(['a']) })
  // The canvas under the stage: what it holds lives as long as it stays mounted.
  let mounts = 0
  function Canvas() {
    useEffect(() => void (mounts += 1), [])
    return null
  }
  const page = mount(
    <Stage store={store}>
      <Canvas />
    </Stage>,
  )
  await page.settle(() => jump(store, placeAt('engine')))
  await page.click('返回')
  expect({ place: store.state.place, camera: view.camera, selected: [...store.state.selected], mounts }).toEqual({
    place: { place: 'canvas' },
    camera: { x: 420, y: -180, z: 1.5 },
    selected: ['a'],
    mounts: 1,
  })
})

it('a link from another place into 设置 shows its sections, not a search left there before', async () => {
  const store = ownPage()
  store.set({ place: { place: 'models', section: 'downloads', from: { place: 'settings' } }, settingsQuery: '密钥' })
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  await page.click('网络设置')
  expect({ query: store.state.settingsQuery, sections: page.said().includes('画布与输入') }).toEqual({ query: '', sections: true })
})

it('another section of a place a link opened still shows 返回 to where the link was', async () => {
  const store = ownPage()
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle(() => jump(store, placeAt('network')))
  await page.click('画布与输入')
  expect({ back: page.said().includes('返回'), place: store.state.place }).toEqual({
    back: true,
    place: { place: 'settings', section: 'canvas', from: { place: 'canvas' } },
  })
})

it('a plugin’s page opened from 插件, which 引擎与平台’s 安装插件 opened, goes back to the list, whose 返回 leads to 引擎与平台', async () => {
  // The place finds a plugin's card by a selector; 引擎与平台 shows the log.
  vi.stubGlobal('CSS', { escape: (s: string) => s })
  vi.spyOn(api, 'pluginCatalog').mockResolvedValue({ plugins: [] })
  vi.spyOn(api, 'logs').mockResolvedValue({ entries: [], unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const store = ownPage()
  const plugin: PluginInfo = {
    id: 'acme.stamp',
    name: '印章',
    version: '1.0.0',
    dir: '/plugins/acme.stamp',
    builtIn: false,
    enabled: true,
    state: 'active',
    settings: [],
    credentials: [],
    processes: [],
  }
  store.set({ place: placeAt('engine'), plugins: { plugins: [plugin], problems: [], allowsUnlisted: false } })
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  await page.click('安装插件')
  await page.click('印章')
  const opened = store.state.place.plugin
  await page.click('返回')
  // The page slides out, and once it has, the head is the list's.
  await page.fire('animationend', 'leaving')
  const listed = page.said().includes('返回')
  await page.click('返回')
  expect({ opened, listed, place: store.state.place }).toEqual({ opened: 'acme.stamp', listed: true, place: placeAt('engine') })
})

/**
 * The owner's 模型库 at its 模型 tab, holding one model, in a window short and wide enough for the tab's toolbar on the
 * place's heading line when `short`, else a taller one; the keys pressed on the window go to `keys`.
 */
async function modelsTab(short: boolean) {
  vi.spyOn(api, 'queryModels').mockResolvedValue({
    models: [],
    total: 1,
    facets: { kind: {}, base: {}, makes: {}, runsOn: {}, source: {}, state: {}, licence: {}, favourite: {} },
    disk: { kinds: {}, folders: {} },
  })
  vi.spyOn(api, 'projectModels').mockResolvedValue([])
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 300e9, total: 500e9 })
  const keys = new Set<(e: object) => void>()
  Object.assign(window, {
    addEventListener: (type: string, listener: (e: object) => void) => type === 'keydown' && keys.add(listener),
    removeEventListener: (_: string, listener: (e: object) => void) => keys.delete(listener),
  })
  vi.stubGlobal('HTMLElement', class {})
  const store = ownPage()
  store.set({ place: { place: 'models', section: 'models' } })
  const page = mount(null)
  // As a browser answers the page's media queries in such a window, after the fake DOM's, which match none.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: short && query.includes('height <= 860px'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  page.show(<Stage store={store}>{null}</Stage>)
  await page.settle()
  const press = (key: object) => page.settle(() => [...keys].forEach((listener) => listener({ target: null, ...key })))
  return { page, press }
}

it.each([
  ['a short window wide enough', true],
  ['a taller one', false],
])('the 模型库’s toolbar sits on the place’s heading line, after its tabs, only in %s', async (_, short) => {
  const { page } = await modelsTab(short)
  const parts = page.tagged('div').map((div) => div.class)
  expect(parts.indexOf('models-bar') < parts.indexOf('place-main single')).toBe(short)
})

it.each([
  ['a character', { key: 'f' }, 'models-search'],
  ['an IME composition', { key: 'Process', isComposing: true }, 'models-search'],
  ['a shortcut', { key: 'f', ctrlKey: true }, 'models-search folded'],
  ['a space, which scrolls the place', { key: ' ' }, 'models-search folded'],
])('only a character typed on the 模型库 opens its folded search: %s', async (_, key, after) => {
  const { page, press } = await modelsTab(true)
  const search = () => page.tagged('span').find((s) => s.class?.startsWith('models-search'))
  const before = { ...search() }
  await press(key)
  expect([before.class, before['data-tip'], search()?.class]).toEqual(['models-search folded', '搜索模型', after])
})

it('Ctrl+, in another place opens 设置, as it does on the canvas', async () => {
  vi.stubGlobal('HTMLElement', class {})
  const listening = vi.spyOn(window, 'addEventListener')
  const store = ownPage()
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const binding = APP_KEYBINDINGS.find((b) => b.command === 'settings')!
  const entries = [
    { ...app, kind: 'commands', id: 'settings', data: { id: 'settings', title: '设置', effect: 'read' } },
    { ...app, kind: 'keybindings', id: 'settings', data: binding },
  ] as Contribution[]
  store.set({
    contributions: { ...store.state.contributions, entries },
    place: { place: 'models', section: 'downloads' },
    lastSection: { settings: 'network' },
  })
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  const key = listening.mock.calls.findLast(([type]) => type === 'keydown')![1] as (e: object) => void
  const mod = navigator.platform.startsWith('Mac') ? { metaKey: true } : { ctrlKey: true }
  const event = {
    key: ',',
    code: 'Comma',
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    ...mod,
    target: null,
    preventDefault() {},
  }
  await page.settle(() => key(event))
  expect(store.state.place).toEqual({ place: 'settings', section: 'network' })
})

it.each([
  ['a place opened in a project', {}, true],
  ['one opened from the project page', { home: true }, false],
] as const)('of %s, the way back names the project it leads to', async (_, at, named) => {
  const store = ownPage()
  store.set({ ...at, workspace: 'script', place: { place: 'settings', section: 'network' } })
  const page = mount(<Stage store={store}>{null}</Stage>)
  await page.settle()
  expect(page.said().filter((name) => name.startsWith('回到') || name.startsWith('返回'))).toEqual(named ? ['回到「海边灯塔」'] : [])
})
