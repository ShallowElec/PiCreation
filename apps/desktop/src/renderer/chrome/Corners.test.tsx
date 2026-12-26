import type { ImportReport, Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { APP_COMMANDS, APP_KEYBINDINGS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { afterEach, expect, it, vi } from 'vitest'
import { importedReport } from '../actions'
import { Navigation } from '../canvas/navigation'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { useClaimAsks } from '../ask/AskCard'
import { useStay } from '../modal'
import { CANVAS, placeAt } from '../places/places'
import { Store } from '../store'
import { Corners } from './Corners'
import { ENGINE_LOGS } from './settings/Engine'
import { ZoomCluster } from './ViewMenu'

// The page in a browser: its modules read the window, location and storage at import. React checks the window for a
// focused iframe on each commit, and `act` warns unless told it runs in a test. Nothing is laid out, so nothing resizes.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  // A question's card asks whether the focus is in a field as it opens.
  vi.stubGlobal('HTMLElement', class {})
  for (const watcher of ['ResizeObserver', 'MutationObserver'])
    vi.stubGlobal(
      watcher,
      class {
        observe() {}
        disconnect() {}
      },
    )
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The page loads with no import behind it unless a test says it does.
vi.mock(import('../actions'), async (original) => ({ ...(await original()), importedReport: vi.fn(() => null) }))
afterEach(() => vi.mocked(importedReport).mockReturnValue(null))

/** The corners of a page, or, as `shown` says, another part of it. */
const corners = (store: Store, view: View) => <Corners store={store} view={view} navigation={new Navigation(view)} />

/**
 * A page that may change its project, on the canvas or with the page of picture `n1` open, flat or in 3D; `more` puts
 * its own in the session, such as a document and its runs, and `then` sets its store before the page shows.
 */
function rail(at: 'canvas' | 'edit', more: object = {}, then: (store: Store) => void = () => undefined, shown: typeof corners = corners) {
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
    ...more,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const view = new View()
  if (at === 'edit') store.set({ edited: { node: 'n1', step: null } })
  then(store)
  return mount(shown(store, view))
}

it.each([
  [
    'the zoom menu',
    '缩放 100%',
    (store: Store, view: View) => <ZoomCluster store={store} view={view} navigation={new Navigation(view)} map={null} />,
  ],
  ['the rail’s ⋯', '更多', corners],
])('⇧T reads 整理画布 in %s', async (_, opener, shown) => {
  const page = rail('canvas', {}, undefined, shown)
  await page.click(opener)
  expect(page.said().find((name) => name.startsWith('整理'))).toMatch(/^整理画布/)
})

it('a part of the canvas that failed to draw opens the log at the page’s lines, with 返回 to the canvas', async () => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => {
    store = s
    s.set({ openLogs: 'page' })
  })
  await page.settle()
  expect(store?.state.place).toEqual({ ...ENGINE_LOGS, log: 'page', from: CANVAS })
})

it.each([
  ['on the canvas', 'canvas', true],
  ['not while the page of a picture is open', 'edit', false],
] as const)('the rail offers ＋ to add a node %s', (_, at, offered) => {
  expect(
    rail(at)
      .said()
      .some((name) => name.startsWith('添加')),
  ).toBe(offered)
})

/** The canvas with picture 灯塔 and its run, which failed as `more` says. */
const failing = (more: object) => {
  const run = { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', ...more }
  return rail('canvas', {
    document: { nodes: { n1: { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params: {} } }, edges: {} },
    runs: [run],
  })
}

it('with a failed run, the red ✦ says on its tip how many runs failed', () => {
  const page = failing({})
  const star = page.tagged('button').find((b) => b.class?.split(' ').includes('star'))
  expect([star?.class?.split(' ').includes('bad'), star?.['data-tip']]).toEqual([true, '页面：1 个运行失败'])
})

it('a run the app was closed on leaves the ✦ unmarked, as it did not fail', () => {
  const page = failing({ message: '已中断：应用关闭时还在生成', interrupted: true })
  const star = page.tagged('button').find((b) => b.class?.split(' ').includes('star'))
  expect([star?.class?.split(' ').includes('bad'), star?.['data-tip']]).toEqual([false, '页面'])
})

/** The page was loaded by importing the sample board, which lacks one model. */
function imported() {
  const report: ImportReport = {
    dir: '/projects/sample',
    name: '示例项目',
    pictures: 0,
    models: [{ ref: 'sdxl', name: 'SDXL base', kind: 'model', sources: [], present: false }],
    plugins: [],
  }
  vi.mocked(importedReport).mockReturnValue(report)
}

it.each([
  ['shows on the canvas', 'canvas', {}, true],
  ['hides while the page of a picture is open', 'edit', {}, false],
  ['hides while pictures are compared', 'canvas', { comparing: true }, false],
  ['hides while results are reviewed', 'canvas', { review: true }, false],
] as const)('what an imported project lacks %s', (_, at, focus, shown) => {
  imported()
  const page = rail(at, {}, (store) => store.set({ focus: { ...store.state.focus, ...focus } }))
  expect(page.text().includes('已导入「示例项目」')).toBe(shown)
})

it.each([
  ['waits while nothing can run, until a card of it is run', true, { models: [], backends: [], runsOn: {} }, false],
  ['shows once a card of it was run', false, { models: [], backends: [], runsOn: {} }, true],
  [
    'shows at once while a model can run',
    true,
    { models: [{ id: 'm', backend: 'b', capabilities: ['text-to-image'] }], backends: [{ id: 'b', ready: true }], runsOn: {} },
    true,
  ],
])('what the sample board lacks %s', (_, quietSample, backend, shown) => {
  imported()
  const page = rail('canvas', { backend }, (store) => store.set({ quietSample }))
  expect(page.text().includes('已导入「示例项目」')).toBe(shown)
})

it('a member’s ✦ row opens 引擎与平台, for their own cloud keys, and the 模型库 of the server’s models, but not the machine’s 插件', () => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const said = rail('canvas', {
    contributions: {
      entries: [
        ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
        ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
      ],
    },
  }).said()
  expect(['引擎与平台', '模型库', '插件'].map((place) => said.some((name) => name.startsWith(place)))).toEqual([true, true, false])
})

it('a server owner’s ✦ 成员 icon counts the downloads and workflows members asked for that wait for them', () => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const said = rail('canvas', {
    contributions: {
      entries: [
        ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
        ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
      ],
    },
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
    server: { name: '书房', role: 'owner' },
    serverState: { online: true, view: { waiting: 2 } },
  }).said()
  expect(said).toContain('成员：2 个请求等待批准')
})

it('a server owner’s folded ✦ is marked while downloads members asked for wait, and says so on its tip', () => {
  const page = rail('canvas', {
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
    server: { name: '书房', role: 'owner' },
    serverState: { online: true, view: { waiting: 2 } },
  })
  const star = page.tagged('button').find((b) => b.class?.split(' ').includes('star'))
  expect([star?.class?.split(' ').includes('marked'), star?.['data-tip']]).toEqual([true, '页面：2 个请求等待批准'])
})

it('a page started after the 模型库 was left at 获取模型 opens it at 获取模型 again', async () => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  let started: Store | undefined
  const page = rail(
    'canvas',
    {
      contributions: {
        entries: [
          ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
          ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
        ],
      },
      preferences: { keys: {}, remoteMachines: false, budget: null, modelsTab: 'sites' },
      principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
    },
    (store) => {
      started = store
    },
  )
  await page.click('模型库')
  expect(started?.state.place).toEqual({ place: 'models', section: 'sites' })
})

it.each<[string, (page: ReturnType<typeof mount>, store: Store) => Promise<void>]>([
  [
    'the page comes back to the canvas from 设置, opened from it',
    async (page, store) => {
      await page.click('设置')
      await page.settle(() => store.set({ place: CANVAS }))
    },
  ],
  ['the project page opens or closes', (page, store) => page.settle(() => store.set({ home: true }))],
  ['the page of a picture opens', (page, store) => page.settle(() => store.set({ edited: { node: 'n1', step: null } }))],
])('the unfolded ✦ row folds once %s', async (_, leave) => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const at: { store?: Store } = {}
  const page = rail(
    'canvas',
    {
      contributions: {
        entries: [
          ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
          ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
        ],
      },
    },
    undefined,
    (store, view) => {
      at.store = store
      return corners(store, view)
    },
  )
  const unfolded = () => page.tagged('button').find((b) => b['aria-label'] === '页面')?.['aria-expanded']
  await page.click('页面')
  const before = unfolded()
  await leave(page, at.store!)
  expect({ before, after: unfolded() }).toEqual({ before: true, after: false })
})

it('a ✦ icon does not take the window from a page that keeps it, such as a token shown once, and the page says why', async () => {
  const entry = (kind: string, id: string, data: object) => ({
    plugin: APP,
    version: '1.0.0',
    enabled: true,
    builtIn: true,
    kind,
    id,
    data,
  })
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [], backends: [], runsOn: {} },
    contributions: {
      entries: [...APP_COMMANDS.map((c) => entry('commands', c.id, c)), ...APP_MENUS.map((m, i) => entry('menus', String(i), m))],
    },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const at = placeAt('external-agents')
  store.set({ place: at })
  const view = new View()
  const refused = vi.fn()
  // Held as the page of a token just made holds it (chrome/settings/ExternalAgents.tsx).
  function Keeps() {
    useStay(refused)
    return null
  }
  const page = mount(
    <>
      <Corners store={store} view={view} navigation={new Navigation(view)} />
      <Keeps />
    </>,
  )
  await page.click('设置')
  expect(store.state.place).toEqual(at)
  expect(refused).toHaveBeenCalledOnce()
})

it.each([
  ['leaves a question a page claimed to that page, as the Agent page asks a login under its row', true, false],
  ['asks a question no page claimed', false, true],
])('the corner %s', (_, claiming, shown) => {
  const login: PendingAsk = {
    id: 'a1',
    title: '登录 OpenAI',
    accept: '继续',
    origin: { kind: 'login', label: '登录 OpenAI', provider: 'openai' },
    at: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
  }
  const claim = (ask: PendingAsk) => ask.origin.provider === 'openai'
  function Claims() {
    useClaimAsks(claim)
    return null
  }
  // Claimed by a page drawn beside the corner, which lets it go once the corner was looked at.
  const claimed = claiming ? mount(<Claims />) : null
  const text = rail('canvas', { asks: [login] }).text()
  void claimed?.show(null)
  expect(text.includes('登录 OpenAI')).toBe(shown)
})

it.each([
  ['the project page', { home: true }],
  ['剧本', { workspace: 'script' }],
] as const)('on %s only the ✦ is left of what is around the canvas', async (_, at) => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  const adds = () => page.said().some((name) => name.startsWith('添加'))
  const before = adds()
  await page.settle(() => store!.set(at))
  expect([before, adds(), page.said().includes('页面')]).toEqual([true, false, true])
})

it.each(['script', 'board', 'edit'] as const)('opens the Agent line in %s without leaving that workspace', async (workspace) => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const entries = [
    ...APP_COMMANDS.map((data) => ({ ...app, kind: 'commands', id: data.id, data })),
    ...APP_KEYBINDINGS.map((data) => ({ ...app, kind: 'keybindings', id: data.command, data })),
  ]
  let store!: Store
  const page = rail('canvas', { contributions: { entries } }, (s) => {
    store = s
    store.set({ workspace })
  })
  const slash = (isComposing: boolean, keyCode = 191) =>
    page.settle(() => void window.dispatchEvent(Object.assign(new Event('keydown'), { key: '/', altKey: false, isComposing, keyCode })))
  const hasLine = () => [...page.tagged('input'), ...page.tagged('textarea')].some((field) => field['aria-label'] === '让 Agent 做')
  await slash(true)
  expect(hasLine()).toBe(false)
  await slash(false, 229)
  expect(hasLine()).toBe(false)
  await slash(false)
  expect([page.valueOf('让 Agent 做'), store.state.workspace]).toEqual(['', workspace])
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view'] } }))
  await slash(false)
  expect(hasLine()).toBe(false)
})

it('the ✦ on the project page opens the places', async () => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  let store: Store | undefined
  const entries = [
    ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
    ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
  ]
  const page = rail('canvas', { contributions: { entries } }, (s) => {
    store = s
    s.set({ home: true })
  })
  await page.click('页面')
  await page.click('模型库')
  expect(store?.state.place).toMatchObject({ place: 'models' })
})
