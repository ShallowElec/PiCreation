import type { ImportReport, Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { APP_COMMANDS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { afterEach, expect, it, vi } from 'vitest'
import { importedReport } from '../actions'
import { Navigation } from '../canvas/navigation'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { useClaimAsks } from '../ask/AskCard'
import { CANVAS } from '../places/places'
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
  [
    'a question’s card',
    (store: Store, page: ReturnType<typeof mount>) =>
      page.settle(() =>
        store.set({
          asks: [{ id: 'q', at: 0, title: '继续？', accept: '好', origin: { kind: 'app' }, expiresAt: 9e15 } as unknown as PendingAsk],
        }),
      ),
  ],
  ['a panel of the rail', (_: Store, page: ReturnType<typeof mount>) => page.click('更多')],
])('tells the page that %s is open', async (_, open) => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  const before = store!.state.cornerOpen
  await page.settle()
  await open(store!, page)
  expect([before, store!.state.cornerOpen]).toEqual([false, true])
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
] as const)('leaves nothing of the canvas’s tools on %s', async (_, at) => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  const adds = () => page.said().some((name) => name.startsWith('添加'))
  const before = adds()
  await page.settle(() => store!.set(at))
  expect([before, page.said()]).toEqual([true, []])
})

it('the rail has the tools, 搜索, 只看喜欢 and 更多; undo and 问小派 are the header’s', () => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const entries = [
    ...APP_COMMANDS.map((c) => ({ ...app, kind: 'commands', id: c.id, data: c })),
    ...APP_MENUS.map((m, i) => ({ ...app, kind: 'menus', id: String(i), data: m })),
  ]
  const said = rail('canvas', { contributions: { entries } }).said()
  expect(said.map((name) => name.trim())).toEqual(['添加', '选择', '平移', '搜索', '只看喜欢的图片', '更多'])
})
