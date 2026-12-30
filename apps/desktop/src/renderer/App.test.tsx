import type { Session } from '@picreation/kernel/shared/api'
import { catalogue } from '@picreation/kernel/shared/catalogue'
import { SHELL_ACTIONS } from '@picreation/kernel/shared/shellActions'
import type { ViewCommand } from '@picreation/kernel/shared/view'
import { pageAction, pageCaller, Views } from '@picreation/kernel/testing'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { act } from 'react'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { bindPage } from './actions/commands'
import { App } from './App'
import { api, client } from './bridge'
import { Part, SidePart } from './chrome/Part'
import { mount } from './fakeDom'
import { hearFaults } from './faults'
import { openPanel } from './panels'
import { Store } from './store'
import { register } from './unsaved'

// The page's modules read the window and location at import, and what listens on the window is kept for a test to tell it.
const { heard, broken } = vi.hoisted(() => {
  const heard = new Map<string, (event: object) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => heard.set(type, listener),
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1', reload: vi.fn() })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('getComputedStyle', () => ({ transform: 'none' }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  /** What throws as it is drawn. */
  return { heard, broken: new Set<string>() }
})

/** Throws where the test has `what` broken, else shows `what` works. */
const drawn = vi.hoisted(() => (what: string) => {
  if (broken.has(what)) throw new Error(`${what} is broken`)
  return `${what} works`
})
// It asks the browser whether the window has the focus, for the kernel, neither of which there is here.
vi.mock('./canvas/viewReport', () => ({ useViewReport: () => undefined, reportBeforePrompt: () => undefined }))
vi.mock('./film/FilmWorkspace', () => ({ FilmWorkspace: () => <p>{drawn('edit')}</p> }))
vi.mock('./storyboard/StoryEditor', () => ({ StoryEditor: ({ mode }: { mode: string }) => <p>{drawn(mode)}</p> }))
vi.mock('./canvas/Canvas', () => ({ Canvas: () => <p>{drawn('canvas')}</p> }))
vi.mock('./home/ProjectsHome', () => ({ ProjectsHome: () => <p>{drawn('projects')}</p> }))
vi.mock('./film/Library', async (original) => ({ ...(await original<object>()), Library: () => <p>{drawn('library')}</p> }))
vi.mock('./popover', async (original) => ({ ...(await original<object>()), Tips: () => drawn('tips') }))

beforeEach(() => {
  broken.clear()
  // React and the boundaries write each error they catch to the console.
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
vi.mock('./chrome/servers/Servers', () => ({ ServersPlace: () => <p>{drawn('servers')}</p>, useServerTrouble: () => false }))

/** The app with a project open on its page `workspace`. */
function app(workspace: 'canvas' | 'script' | 'board' | 'edit') {
  const film = { ...readFilm({}).film, episodes: [emptyEpisode('episode', '第 1 集')] }
  const nodes = filmEdit(readFilm({}).film, film, {}, 1).put.map(({ id, params }) => [
    id,
    { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params },
  ])
  const session = {
    documentId: 'document',
    document: { nodes: Object.fromEntries(nodes), edges: {} },
    rev: 0,
    project: { name: '潮汐来信', dir: '/projects/tide' },
    history: {},
    runs: [],
    downloads: { downloads: [] },
    asks: [],
    questions: [],
    plugins: { plugins: [], problems: [] },
    contributions: { entries: [] },
    backend: { models: [], backends: [], runsOn: {} },
    models: { models: [], folders: [], found: [] },
    preferences: defaultPreferences('1.0.0'),
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { name: '小林', kind: 'person', scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ home: false, workspace })
  bindPage(store)
  const logged = vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  return { store, logged, page: mount(<App store={store} />) }
}

it('opens the built-in prompt from the film header and keeps one unsent draft across the project pages', async () => {
  const { page, store } = app('edit')
  await page.click('问小派')
  await page.type('让 Agent 做', '剪一版 30 秒的预告片')
  await page.click('分镜')
  await page.click('画布')
  expect(page.valueOf('让 Agent 做')).toBe('剪一版 30 秒的预告片')
  await page.click('剪辑')
  await page.click('收起小派')
  expect(store.state.agentLine).toBe(false)
  await page.click('问小派')
  expect(page.valueOf('让 Agent 做')).toBe('剪一版 30 秒的预告片')
})
const entries = new Map(catalogue({ shell: SHELL_ACTIONS }).map((entry) => [entry.id, entry]))

/** Drive the real view listener with what a tool actually sent, from a workspace where the canvas is not mounted. */
function listening() {
  const subscriptions = vi.spyOn(api, 'on')
  const { page, store } = app('script')
  const receive = subscriptions.mock.calls.find(([channel]) => channel === 'view')![1] as (message: ViewCommand) => void
  const views = new Views({ present: () => true, emit: receive })
  views.report(client, { viewport: { x: 0, y: 0, width: 620, height: 480, zoom: 1 }, selection: [], focused: true })
  const ctx = pageCaller()
  const point = (id: string, args: unknown) =>
    act(async () => {
      await pageAction(entries.get(id)!, args, ctx, views)
    })
  const follow = (id: string) =>
    page.settle(() => store.set({ following: id, agents: [{ id, actor: 'external:one', name: 'Codex', colour: 0, runs: 0 }] }))
  return { store, page, point, follow, receive }
}

it.each([null, 'external:other', 'external:one'])('opens a page only on request or while following the right agent (%s)', async (id) => {
  const { store, page, point, follow } = listening()
  if (id) await follow(id)
  await point('page.settings', { section: 'keys' })
  const follows = id === 'external:one'
  expect(store.state.place.place).toBe(follows ? 'settings' : 'canvas')
  expect(page.text().includes('Codex 建议：设置')).toBe(!follows)
  if (!follows) await page.click('去看看')
  expect(store.state.place).toMatchObject({ place: 'settings', section: 'keys' })
  expect(page.text()).not.toContain('去看看')
})

it('offers an unfollowed recommendation until that card is requested, leaving other suggestions alone', async () => {
  const { store, page, receive } = listening()
  const command: ViewCommand = {
    account: 'owner',
    agent: 'turn',
    client,
    manual: false,
    title: '推荐候选图',
    target: { kind: 'focus', nodes: ['one'], recommend: true },
  }
  await page.settle(() => {
    store.set({ agentPrompts: [{ turn: 'turn', text: '选一张' }] })
    receive(command)
    receive({ ...command, account: 'another', title: '其他账号' })
    receive({ ...command, title: '展示图片', target: { kind: 'focus', nodes: ['two'] } })
    store.set({ showNode: 'two' })
  })
  expect(page.text()).toContain('Agent 建议：推荐候选图')
  expect(page.text()).not.toContain('其他账号')
  await page.settle(() => store.set({ showNode: 'one' }))
  expect(page.text()).not.toContain('推荐候选图')
  expect(page.text()).toContain('Agent 建议：展示图片')
  await page.click('去看看')
  expect(store.state.canvasHint).toMatchObject({ kind: 'focus', nodes: ['two'] })
  await page.settle(() => receive(command))
  await page.click('去看看')
  expect(store.state.canvasHint).toMatchObject({ kind: 'focus', nodes: ['one'] })
})

it('opens an attributed prompt draft on request and sends only what the person reviewed, leaving their own words alone', async () => {
  const { store, page, point, follow } = listening()
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  await follow('external:one')
  await point('agentPrompt', ['Draw the lighthouse\nat night'])
  expect(store.state.workspace).toBe('script')
  await page.click('去看看')
  expect(store.state.workspace).toBe('canvas')
  expect(page.valueOf('Codex 拟稿')).toBe('Draw the lighthouse\nat night')
  expect(page.valueOf('让 Agent 做')).toBe('')
  await page.type('让 Agent 做', 'My own draft')
  await page.type('Codex 拟稿', 'At sunrise')
  await page.press('Codex 拟稿', 'Enter')
  await point('agentPrompt', ['Second draft'])
  await page.click('去看看')
  expect(prompt).not.toHaveBeenCalled()
  expect(page.valueOf('Codex 拟稿')).toBe('At sunrise')
  await page.click('发送草稿')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('At sunrise')
  expect(page.valueOf('Codex 拟稿')).toBe('Second draft')
  await page.click('不用')
  expect(page.valueOf('让 Agent 做')).toBe('My own draft')
  expect(prompt).toHaveBeenCalledTimes(1)
})

it('does not open a proposed prompt after edit access was withdrawn', async () => {
  const { store, page, point } = listening()
  await point('agentPrompt', ['Draw the lighthouse'])
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view'] } }))
  await page.click('去看看')
  expect(store.state).toMatchObject({ workspace: 'script', agentDrafts: [], agentLine: false })
})

it('shows the full external address before a separate press opens it, even while following', async () => {
  const { page, point, follow } = listening()
  const open = vi.fn()
  Object.assign(window, { open })
  await follow('external:one')
  const url = 'https://example.org/draw?name=sea'
  await point('shell.openExternal', { url })
  await page.click('去看看')
  expect(page.text()).toContain(url)
  expect(open).not.toHaveBeenCalled()
  await page.click('打开网页')
  expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer')
})

it.each([
  ['canvas', '画布', '剪辑', 'edit'],
  ['script', '剧本', '画布', 'canvas'],
  ['board', '分镜', '剪辑', 'edit'],
  ['edit', '剪辑', '分镜', 'board'],
  // One editor draws both, which is drawn anew for the other.
  ['script', '剧本', '分镜', 'board'],
] as const)('a page that throws, %s, leaves the tabs to %s and %s, and comes back by 重新打开', async (id, tab, other, shows) => {
  broken.add(id)
  const { page, logged } = app(id)
  expect(page.text()).toContain('这个页面出错了')
  expect(logged).toHaveBeenCalledWith(`page ${id}`, `${id} is broken`, 'error')
  await page.click(other)
  expect(page.text()).toContain(`${shows} works`)
  await page.click(tab)
  expect(page.text()).toContain('这个页面出错了')
  broken.clear()
  await page.click('重新打开')
  expect(page.text()).toContain(`${id} works`)
  expect(page.text()).not.toContain('这个页面出错了')
})

it('tells what an error said only behind 详情', async () => {
  broken.add('edit')
  const { page } = app('edit')
  expect(page.text()).not.toContain('edit is broken')
  await page.click('详情')
  expect(page.text()).toContain('edit is broken')
})

it('keeps the error of a panel to the panel, which still closes', async () => {
  broken.add('library')
  const { page, store } = app('canvas')
  await page.settle(() => openPanel(store, 'left', true))
  expect(page.text()).toContain('canvas works')
  expect(page.text()).toContain('这个面板出错了')
  await page.click('关闭设定与素材')
  expect(page.text()).not.toContain('这个面板出错了')
})

it('keeps the error of a panel that its page writes itself to the panel', () => {
  const panel = (
    <SidePart id="panel shot" label="镜头详情">
      {() => drawn('shot')}
    </SidePart>
  )
  broken.add('shot')
  const page = mount(<main>分镜表{panel}</main>)
  expect(page.text()).toBe('分镜表镜头详情这个面板出错了重新打开详情')
})

it('leaves the way back of a view that takes the page over, as a picture’s does', async () => {
  const go = vi.fn()
  broken.add('picture')
  const Picture = () => drawn('picture')
  const page = mount(
    <Part id="page picture" leave={{ to: '分镜', go }}>
      <Picture />
    </Part>,
  )
  await page.click('回到分镜')
  expect(go.mock.calls).toEqual([[]])
})

it('keeps the error of a place to the place, whose way back stays', async () => {
  broken.add('servers')
  const { page, store } = app('edit')
  await page.settle(() => store.set({ place: { place: 'servers' } }))
  expect(page.text()).toContain('这个页面出错了')
  await page.click('回到「潮汐来信」')
  expect(store.state.place.place).toBe('canvas')
})

it('keeps the error of the project page to it', async () => {
  broken.add('projects')
  const { page, store } = app('canvas')
  await page.settle(() => store.set({ home: true }))
  broken.clear()
  await page.click('重新打开')
  expect(page.text()).toContain('projects works')
})

it('offers to load the page anew for an error outside every page, and keeps what waits to be saved', async () => {
  const keep = vi.fn()
  onTestFinished(register({ left: () => undefined, save: () => Promise.resolve(true), keep }))
  const active = { blur: vi.fn(), focus: vi.fn() }
  broken.add('tips')
  const { page } = app('edit')
  Object.assign(document, { activeElement: active })
  expect(page.text()).toContain('PiCreation 出错了')
  await page.click('重新载入')
  expect([keep, vi.mocked(location.reload)].map((called) => called.mock.calls.length)).toEqual([1, 1])
})

it('writes an error outside drawing in the log once a minute, with nothing said and the page as it was', () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const { page, logged } = app('edit')
  hearFaults()
  const before = page.text()
  const reason = new Error('no answer')
  const tell = () => heard.get('unhandledrejection')!({ reason })
  tell()
  tell()
  heard.get('error')!({ error: new TypeError('x is null') })
  heard.get('error')!({ error: null, message: 'ResizeObserver loop completed' })
  expect(logged.mock.calls).toEqual([
    ['page', 'no answer', 'error'],
    ['page', 'x is null', 'error'],
  ])
  vi.advanceTimersByTime(60_000)
  tell()
  expect(logged).toHaveBeenCalledTimes(3)
  expect(page.text()).toBe(before)
})

it('writes the fault of a part drawn again and again once a minute, whatever its words are', async () => {
  let drawnTimes = 0
  const Shot = () => {
    throw new Error(`no shot ${drawnTimes++}`)
  }
  const { logged } = app('edit')
  const panel = (at: number) => (
    <SidePart id="panel shot" label="镜头详情" at={at}>
      <Shot />
    </SidePart>
  )
  const page = mount(panel(1))
  await page.settle(() => page.show(panel(2)))
  await page.settle(() => page.show(panel(3)))
  expect(drawnTimes).toBeGreaterThan(2)
  expect(logged).toHaveBeenCalledOnce()
})
