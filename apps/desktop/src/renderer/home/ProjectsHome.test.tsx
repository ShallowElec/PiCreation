import type { AgentState } from '@picreation/kernel/shared/agent'
import { libraryThumbUrl, thumbUrl, type Navigation, type ProjectSummary, type RunState, type Session } from '@picreation/kernel/shared/api'
import { activeEpisode, replaceEpisode } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import type { Recipe } from '@picreation/kernel/shared/image'
import { act as reactAct, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { useHosting } from '../collaboration/Collaboration'
import { mount } from '../fakeDom'
import { useFilm, type FilmEditor } from '../film/project'
import { goTo, startAsked } from '../pages'
import * as shell from '../shell'
import { keepPage, Store } from '../store'
import { useToasts, type Toast } from '../toast'
import { OnServer } from '../ui/labels'
import { homeOrganizationKey, type HomeOrganization } from './home'
import { AgentsFrame } from '../agent/AtWork'
import { ProjectsHome } from './ProjectsHome'

const { storages } = vi.hoisted(() => {
  const storage = () => {
    const items = new Map<string, string>()
    return {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
      clear: () => items.clear(),
    }
  }
  const [session, local] = [storage(), storage()]
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', pathname: '/' })
  vi.stubGlobal('sessionStorage', session)
  vi.stubGlobal('localStorage', local)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return { storages: [session, local] }
})

vi.mock(import('../collaboration/Collaboration'), async (original) => ({ ...(await original()), useHosting: vi.fn(() => false) }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
vi.mock('../popover', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

beforeEach(() => {
  for (const storage of storages) storage.clear()
  vi.mocked(useHosting).mockReturnValue(false)
  vi.spyOn(api, 'firstRun').mockResolvedValue({ sampleBoard: true } as FirstRunInfo)
  vi.spyOn(api, 'unusedFiles').mockResolvedValue({ count: 0, bytes: 0 })
})
afterEach(() => vi.restoreAllMocks())

const item = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  key: 'k1',
  dir: '/projects/lighthouse',
  name: '海边灯塔',
  modified: Date.now() - 60_000,
  pictures: 3,
  videos: 0,
  bytes: 4096,
  format: 1,
  open: false,
  cover: 'a.png',
  ...over,
})

function homeStore(over: object = {}) {
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    unseenLogs: 0,
    backend: { models: [{ id: 'm', backend: 'b' }], backends: [{ id: 'b', ready: true }], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
    ...over,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ home: true })
  return store
}

/** Writes the script of the project, which the kernel never answers for. */
function writeScript(store: Store, script: string) {
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  let editor!: FilmEditor
  function Page() {
    editor = useFilm(store)
    return null
  }
  mount(<Page />)
  const episode = activeEpisode(editor.film)
  reactAct(() => void editor.change(replaceEpisode(editor.film, { ...episode, story: { ...episode.story, script } })))
}

let toasts: Toast[] = []
/** Reads the page's toasts, which the page itself does not show. */
function Toasts() {
  toasts = useToasts()
  return null
}

it('shows each project by its cover, and goes back into the open one as it is', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港', open: false }),
  ])
  const open = vi.spyOn(api, 'openProject')
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  expect(page.tagged('main')).toEqual([expect.objectContaining({ 'aria-label': '项目' })])
  expect(page.tagged('img').map((img) => img.src)).toEqual([libraryThumbUrl('k2', 'a.png', 512)])

  await page.click('打开「海边灯塔」')
  expect([store.state.home, open.mock.calls.length]).toEqual([false, 0])
})

it('opens another project, creates a new project, opens a folder and imports a bundle via existing actions', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港', open: false }),
  ])
  const openOther = vi.spyOn(act.projects, 'open').mockResolvedValue(undefined)
  const create = vi.spyOn(act.projects, 'create').mockResolvedValue(undefined)
  const openFolder = vi.spyOn(act, 'openProject').mockResolvedValue(undefined)
  const importPicked = vi.spyOn(act.projects, 'importPicked').mockResolvedValue(undefined)

  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.click('打开')
  await page.click('打开文件夹…')
  await page.click('打开')
  await page.click('导入项目文件…')
  await page.click('打开「雾港」')
  expect([openFolder.mock.calls.length, importPicked.mock.calls.length, openOther.mock.calls]).toEqual([1, 1, [['/projects/harbor']]])

  // Re-mount cleanly to trigger create without busy lock from the previous pending open.
  const fresh = mount(<ProjectsHome store={homeStore()} />)
  await fresh.settle()
  await fresh.click('新建项目')
  expect(create).toHaveBeenCalledOnce()
})

it.each([
  ['its picture', 'home-card-open'],
  ['its name', 'home-card-name'],
  ['what it holds', 'home-fact'],
  ['the room around them', 'home-card'],
])('goes into a project by a click on %s', async (_, part) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  await page.fire('click', part)
  expect(store.state.home).toBe(false)
})

it('does not go into a project by a click on its star, in its menu or in its name being changed', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  await page.click('收藏「海边灯塔」')
  await page.click('更多操作：海边灯塔')
  await page.fire('click', 'home-menu-facts')
  await page.click('重命名')
  await page.fire('click', 'rename')
  expect(store.state.home).toBe(true)
})

it.each([
  ['stops a double-click on a card at the project page', 'home-card', ['click 2', 'dblclick 2', 'click 1'], ['click 1']],
  ['stops a double-click on a page of the open project at the project page', '剪辑', ['click 2', 'dblclick 2', 'click 1'], ['click 1']],
  ['leaves the canvas a double-click of its own', 'home-card', ['click 1', 'click 2', 'dblclick 2'], ['click 1', 'click 2', 'dblclick 2']],
] as const)('%s', async (_, part, clicks, reaching) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.fire('click', part)
  const reached = clicks.filter((click) => {
    const [type = '', count] = click.split(' ')
    return window.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { detail: Number(count) }))
  })
  expect(reached).toEqual(reaching)
})

it('keeps the open project within reach when the gallery is filtered to another one', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true }), harbor])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.type('搜索项目', '雾港')
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港'])

  await page.click('打开「海边灯塔」')
  expect([store.state.home, store.state.project.name]).toEqual([false, '海边灯塔'])
})

it('keeps an unsent idea through IME confirmation, a newline, Escape and a return to the studio', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const send = vi.spyOn(api, 'agentPrompt')
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.enter('问小派', '小巷')
  await page.fire('keydown', '问小派', { key: 'Enter', isComposing: true })
  await page.fire('keydown', '问小派', { key: 'Enter', shiftKey: true })
  await page.type('问小派', '小巷\n雾港')
  await page.press('问小派', 'Escape')
  expect([store.state.home, page.focused()]).toEqual([true, undefined])

  page.show(null)
  page.show(<ProjectsHome store={store} />)
  await page.settle()
  await page.click('跟画室里的小派说话')
  expect([page.focused(), page.valueOf('问小派')]).toEqual(['问小派', '小巷\n雾港'])
  expect(send).not.toHaveBeenCalled()
})

it('greys 问小派 in a project shared to be looked at, whose pages open and beside which the person starts their own', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true, owner: '阿明', role: 'view' })])
  const create = vi.spyOn(act.projects, 'create').mockResolvedValue(undefined)
  const store = homeStore({ principal: { scopes: ['view', 'own'] } })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  expect(page.tagged('textarea')).toEqual([])
  expect(
    page
      .tagged('button')
      .filter((b) => b['aria-disabled'])
      .map((b) => [b['aria-label'], b['data-tip']]),
  ).toEqual([['问小派', '仅查看：不能修改或生成']])
  await page.click('剪辑')
  expect([store.state.home, store.state.workspace]).toEqual([false, 'edit'])
  await page.click('新建项目：剧本')
  expect(create).toHaveBeenCalledOnce()
})

it('greys every way to make or bring in a project where the page may not', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const create = vi.spyOn(act.projects, 'create')
  const page = mount(<ProjectsHome store={homeStore({ principal: { scopes: ['view', 'edit', 'run'] } })} />)
  await page.settle()
  const starts = ['新建项目', '新建项目：图片', '新建项目：视频', '新建项目：剧本', '新建项目：分镜', '打开']
  for (const start of starts) await page.click(start)
  expect(create).not.toHaveBeenCalled()
  expect(
    page
      .tagged('button')
      .filter((b) => b['data-tip'] === '仅所有者')
      .map((b) => b['aria-label']),
  ).toEqual(starts)
})

const EMPTY = { name: '未命名项目 2', dir: '/projects/empty' }
/** Where a server has the page of the project it made. */
const MADE = '/p/fedcba9876543210/'

/** A window at the project page, which goes where it is sent. */
function atHome() {
  const at = { hostname: '127.0.0.1', pathname: '/', assign: (to: string) => void (at.pathname = to) }
  vi.stubGlobal('location', at)
  return at
}

it.each<[string, () => Promise<Navigation | null>, object]>([
  [
    'the page of the new project starts with it, once',
    () => Promise.resolve({ navigate: MADE }),
    { workspace: 'board', homeAction: 'board' },
  ],
  [
    'no page starts with it when no project was made',
    () => Promise.reject(new Error('磁盘已满')),
    { workspace: 'canvas', homeAction: null },
  ],
])('starts 分镜 in a new project, never in the open one: %s', async (_, made, there) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  atHome()
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  vi.spyOn(api, 'newProject').mockImplementation(made)
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.click('新建项目：分镜')
  await page.settle()
  expect(store.state).toMatchObject({ home: true, workspace: 'canvas', homeAction: null })

  const [next, later] = [homeStore({ project: EMPTY }), homeStore({ project: EMPTY })]
  startAsked(next)
  startAsked(later)
  expect([next.state, later.state]).toMatchObject([there, { workspace: 'canvas', homeAction: null }])
})

const card = { id: 'n1', kind: 'text', x: 0, y: 0, text: '灯塔' }

it.each<[string, string, string, object, object]>([
  ['with a start', '新建项目：剧本', MADE, { project: EMPTY }, { agentDraft: '雾里的灯塔', homeAction: 'script' }],
  ['without one', '新建项目', MADE, { project: EMPTY }, { agentDraft: '雾里的灯塔', homeAction: null, home: false }],
  ['at another address', '新建项目：剧本', '/p/0123456789abcdef/', { project: EMPTY }, { agentDraft: '', homeAction: null }],
  ['in a project with a name', '新建项目：剧本', MADE, {}, { agentDraft: '', homeAction: null }],
  [
    'in a project that holds a card',
    '新建项目：剧本',
    MADE,
    { project: EMPTY, document: { nodes: { n1: card }, edges: {} } },
    { agentDraft: '', homeAction: null },
  ],
  [
    'for someone else',
    '新建项目：剧本',
    MADE,
    { project: EMPTY, principal: { account: 'lin', scopes: ['view', 'edit', 'run', 'own'] } },
    { agentDraft: '', homeAction: null },
  ],
])('hands the start and the words typed for 问小派, unsent, only to the new project: %s', async (_, start, at, session, there) => {
  const window = atHome()
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  vi.spyOn(api, 'newProject').mockResolvedValue({ navigate: MADE })
  const send = vi.spyOn(api, 'agentPrompt')
  const store = homeStore()
  store.set({ agentDraft: '雾里的灯塔' })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.click(start)
  await page.settle()

  window.pathname = at
  const next = homeStore(session)
  startAsked(next)
  expect(next.state).toMatchObject(there)
  expect(send).not.toHaveBeenCalled()
})

it('keeps the words typed for 问小派 where they are when no project could be made', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  vi.spyOn(api, 'newProject').mockRejectedValue(new Error('磁盘已满'))
  const store = homeStore()
  store.set({ agentDraft: '雾里的灯塔' })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.click('新建项目：剧本')
  await page.settle()

  expect(store.state).toMatchObject({ home: true, agentDraft: '雾里的灯塔' })
  const next = homeStore({ project: EMPTY })
  startAsked(next)
  expect(next.state.agentDraft).toBe('')
})

it('goes to the new project, which opens, while this window can keep nothing', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const window = atHome()
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  vi.spyOn(api, 'newProject').mockResolvedValue({ navigate: MADE })
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()
  const refused = new Error('SecurityError')
  const refuse = () => {
    throw refused
  }
  vi.spyOn(sessionStorage, 'setItem').mockImplementation(refuse)
  vi.spyOn(sessionStorage, 'getItem').mockImplementation(refuse)
  await page.click('新建项目：剧本')
  await page.settle()
  expect(window.pathname).toBe(MADE)

  const next = homeStore({ project: EMPTY })
  startAsked(next)
  expect(next.state.homeAction).toBeNull()
  expect(logged.mock.calls.filter(([, error]) => error === refused)).toHaveLength(2)
})

it('says which page the open project was left on, and its card goes back there, after a restart too', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const before = homeStore()
  before.set({ home: false })
  keepPage(before)
  goTo(before, { workspace: 'board' })
  goTo(before, { home: true })

  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  expect(page.text()).toContain('停在分镜')
  await page.click('打开「海边灯塔」')
  expect(store.state).toMatchObject({ home: false, workspace: 'board' })
})

it.each([
  ['画布', 'canvas'],
  ['剧本', 'script'],
  ['分镜', 'board'],
  ['剪辑', 'edit'],
])('goes straight to %s of the open project', async (label, workspace) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.click(label)
  expect(store.state).toMatchObject({ home: false, workspace, homeAction: null })
})

it('remembers when the studio was paused while the project was open', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  await page.click('暂停动效')
  page.show(null)
  page.show(<ProjectsHome store={store} />)
  await page.settle()
  expect(page.said()).toContain('开启动效')
  await page.click('开启动效')
  expect(page.said()).toContain('暂停动效')
})

it('filters projects by search query and lets the user clear an empty search', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港' }),
  ])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.type('搜索项目', '不存在')
  expect(page.text()).toContain('没有匹配的项目')
  expect(page.text()).not.toContain('没有找到包含')
  await page.click('清除搜索')
  expect(page.text()).toContain('雾港')
})

it.each([
  ['新建项目', { workspace: 'canvas', homeAction: null }],
  ['新建项目：图片', { workspace: 'canvas', homeAction: 'image' }],
  ['新建项目：剧本', { workspace: 'script', homeAction: 'script' }],
])('%s reuses the open empty project until it holds something or has a name', async (start, there) => {
  const empty = { name: '未命名项目', dir: '/projects/empty' }
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ ...empty, open: true, pictures: 0, bytes: 0, cover: undefined }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港' }),
  ])
  const create = vi.spyOn(act.projects, 'create').mockResolvedValue(undefined)
  const store = homeStore({ project: empty })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()
  expect(page.headings()).toEqual(['项目', '雾港'])

  await page.click(start)
  expect([store.state, create.mock.calls.length]).toMatchObject([{ home: false, ...there }, 0])
  await page.settle(() => store.set({ project: { ...empty, name: '海边灯塔' } }))
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港'])
  await page.click(start)
  expect(create).toHaveBeenCalledOnce()
})

it.each<[string, (store: Store) => void]>([
  ['people are let into it', () => vi.mocked(useHosting).mockReturnValue(true)],
  ['its empty canvas holds words', (store) => store.set({ start: { recipe: { prompt: '海边的灯塔' } as Recipe } })],
  ['a new picture in it is not made yet', (store) => store.set({ drafts: [{ recipe: { prompt: '海边的灯塔' } } as act.Draft] })],
  ['its script is not saved yet', (store) => writeScript(store, '灯塔亮了。')],
])('lists the open project though it is empty, and makes another, while %s', async (_, holding) => {
  const empty = { name: '未命名项目', dir: '/projects/empty' }
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ ...empty, open: true, pictures: 0, bytes: 0, cover: undefined })])
  const create = vi.spyOn(act.projects, 'create').mockResolvedValue(undefined)
  const store = homeStore({ project: empty })
  holding(store)
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  expect(page.headings()).toEqual(['未命名项目', '项目'])
  await page.click('新建项目')
  expect(create).toHaveBeenCalledOnce()
})

it('offers one new project button and the sample instead of gallery filters while there is no project', async () => {
  const empty = { name: '未命名项目', dir: '/projects/empty' }
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ ...empty, open: true, pictures: 0, bytes: 0, cover: undefined })])
  const sample = vi.spyOn(act.projects, 'openSampleBoard').mockResolvedValue(undefined)
  const page = mount(<ProjectsHome store={homeStore({ project: empty })} />)
  await page.settle()

  expect(page.tagged('article')).toEqual([])
  expect(page.said().filter((name) => ['打开', '新建项目', '打开示例', '排序'].includes(name))).toEqual(['新建项目', '打开', '打开示例'])
  await page.click('打开示例')
  expect(sample).toHaveBeenCalledOnce()
})

it('shows a project without a picture by its script’s first words, and why one cannot be read', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ key: 'k2', dir: '/projects/letter', name: '潮汐来信', pictures: 0, cover: undefined, words: '第一场 码头' }),
    item({ key: 'k3', dir: '/projects/broken', name: '损坏稿', pictures: 0, cover: undefined, problem: '项目文件损坏' }),
  ])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.text()).toContain('第一场 码头')
  expect(page.text()).toContain('项目文件损坏')
})

it.each<[string, Partial<ProjectSummary>, string[]]>([
  ['the episodes and shots of a series', { shots: 5, duration: 5.5, episodes: 2 }, ['2 集', '5 个镜头，时长 6 秒']],
  ['the pictures and videos of a project without shots', { shots: 0, pictures: 4, videos: 1 }, ['3 张图片', '1 段视频']],
  ['nothing of an empty one', { pictures: 0 }, []],
])('counts %s', async (_, over, told) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ key: 'k2', dir: '/projects/harbor', name: '雾港', ...over })])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  const facts = page.tagged('span').filter((span) => span.class?.startsWith('home-fact'))
  expect(facts.map((fact) => fact['aria-label'])).toEqual(told)
})

it('leaves out a cover that fails to load, and shows a new image when the cover or project changes', async () => {
  const asset = (ch: string) => `${ch.repeat(64)}.png`
  const imageNode = (id: string, file: string) => ({
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    params: {
      name: id,
      recipe: null,
      results: [{ asset: file, width: 512, height: 512 }],
      current: 0,
      size: 512,
    },
  })
  const a = asset('a')
  const b = asset('b')
  const c = asset('c')
  const d = asset('d')
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true, cover: a }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港', open: false, cover: b }),
  ])
  const store = homeStore({
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    document: { nodes: { n1: imageNode('n1', a) }, edges: {} },
  })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  expect(page.tagged('img').map((img) => img.src)).toEqual([thumbUrl(a, 512), libraryThumbUrl('k2', b, 512)])

  // Trigger error on the first cover image; it goes while the second stays intact.
  await page.fire('error', 'home-cover-img')
  expect(page.tagged('img').map((img) => img.src)).toEqual([libraryThumbUrl('k2', b, 512)])

  // Updating the open project's cover replaces the broken fallback with the new thumbnail.
  await page.settle(() => {
    store.set({ doc: { nodes: { n2: imageNode('n2', c) }, edges: {} } })
  })
  expect(page.tagged('img').map((img) => img.src)).toEqual([thumbUrl(c, 512), libraryThumbUrl('k2', b, 512)])

  // Break the current cover again, then switch to another project; both projects get fresh URLs and recover.
  await page.fire('error', 'home-cover-img')
  await page.settle(() => {
    store.set({
      project: { name: '雾港', dir: '/projects/harbor' },
      doc: { nodes: { n3: imageNode('n3', d) }, edges: {} },
    })
  })
  expect(page.tagged('img').map((img) => img.src)).toEqual([thumbUrl(d, 512), libraryThumbUrl('k1', a, 512)])
})

it('lets a project whose folder is gone leave the list', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/gone/old', name: '旧稿', missing: true }),
  ])
  const forget = vi.spyOn(act.projects, 'forget').mockImplementation(() => undefined)
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.text()).toContain('找不到文件夹')
  await page.click('从列表移除')
  expect(forget).toHaveBeenCalledOnce()
})

const old = item({ key: 'k2', dir: '/gone/old', name: '旧稿' })
const harbor = item({ key: 'k3', dir: '/projects/harbor', name: '雾港' })
it.each([
  ['goes with it to the folder it is in now', [item({ key: 'k9', dir: '/found/old', name: '旧稿', open: true }), harbor]],
  [
    'stays its own when another project of the list was picked',
    [
      { ...harbor, open: true },
      { ...old, missing: true as const },
    ],
  ],
])('asks which folder a project whose folder is gone is in now, and its star %s', async (_, after) => {
  let listed = [item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }), harbor, old]
  vi.spyOn(api, 'listProjects').mockImplementation(() => Promise.resolve(listed))
  const pick = vi.spyOn(shell, 'pickPath').mockResolvedValue('/found/old')
  const open = vi.spyOn(api, 'openProject').mockImplementation(() => {
    listed = after
    return Promise.resolve(null)
  })
  const before = mount(<ProjectsHome store={homeStore()} />)
  await before.settle()
  await before.click('收藏「旧稿」')
  listed = listed.map((p) => (p === old ? { ...old, missing: true } : p))
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()
  await page.click('重新定位')
  await page.settle()
  expect([pick.mock.calls, open.mock.calls]).toEqual([[['folder', '重新定位「旧稿」']], [['/found/old', '/gone/old']]])

  // The kernel then has the page load anew with the project it opened.
  const { name, dir } = after[0]!
  const anew = mount(<ProjectsHome store={homeStore({ project: { name, dir } })} />)
  await anew.settle()
  await anew.click('收藏')
  expect(anew.headings()).toEqual([name, '项目', '旧稿'])
})

const gone = { ...harbor, missing: true as const }
it.each<[string, ProjectSummary, ProjectSummary, (page: ReturnType<typeof mount>) => Promise<void>]>([
  ['a project does not open', harbor, gone, (page) => page.click('打开「雾港」')],
  ['one whose folder is gone does not open from the folder picked', gone, harbor, (page) => page.click('重新定位')],
  ['the person comes back to the window', harbor, gone, (page) => page.settle(() => window.dispatchEvent(new Event('focus')))],
])('lists the projects again when %s', async (_, before, after, happen) => {
  const list = vi.spyOn(api, 'listProjects').mockResolvedValue([before])
  vi.spyOn(shell, 'pickPath').mockResolvedValue('/found/harbor')
  vi.spyOn(api, 'openProject').mockRejectedValue(new Error('找不到文件夹「harbor」'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  list.mockResolvedValue([after])
  await happen(page)
  await page.settle()
  expect(page.said().includes('重新定位')).toBe(after === gone)
})

it('has the next project of its own that can be opened take the place of the open one, to delete that', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ open: true }),
    item({ key: 'k4', dir: '/usb/film', name: '外盘的', missing: true, opened: 1 }),
    item({ key: 'k5', dir: '/projects/broken', name: '坏稿', problem: '无法读取', opened: 2 }),
    item({ key: 'k6', dir: '/srv/shared', name: '合作片', owner: '阿明', role: 'view', opened: 3 }),
    { ...harbor, opened: 5 },
    { ...old, opened: 4 },
  ])
  const open = vi.spyOn(api, 'openProject').mockResolvedValue(null)
  const trash = vi.spyOn(api, 'trashProject')
  // Held since the app was closed, a run is not under way.
  const paused: RunState = { node: 'p', state: 'queued', kind: 'generate', paused: true }
  const page = mount(<ProjectsHome store={homeStore({ runs: [paused] })} />)
  await page.settle()

  await page.click('更多操作：海边灯塔')
  await page.click('删除')
  await page.settle()
  // Still this page's, the project is the next page's to delete.
  expect([open.mock.calls, trash.mock.calls]).toEqual([[[old.dir]], []])
})

it.each<[string, (store: Store) => void, string]>([
  ['people are let into it', () => vi.mocked(useHosting).mockReturnValue(true), '先结束协作'],
  [
    'a picture of it is being made',
    (store) => store.set({ runs: new Map([['p', { node: 'p', state: 'running', kind: 'generate', progress: 0 }]]) }),
    '先停止进行中的任务',
  ],
  ['the agent works on it', (store) => store.set({ agent: { running: [{}] } as AgentState }), '先停止进行中的任务'],
  ['its film is being exported', (store) => store.set({ filmJob: { state: 'running' } as FilmJob }), '先停止进行中的任务'],
  ['its film waits for others on its server', (store) => store.set({ filmJob: { state: 'queued' } as FilmJob }), '先停止进行中的任务'],
])('keeps the open project, and says what to do first, while %s', async (_, holding, why) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true }), harbor])
  const open = vi.spyOn(api, 'openProject').mockResolvedValue(null)
  const store = homeStore()
  holding(store)
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  await page.click('更多操作：海边灯塔')
  await page.click('删除')
  expect([page.tagged('button').some((b) => b['data-tip'] === why), open.mock.calls]).toEqual([true, []])
})

it.each([
  ['deletes', false],
  ['takes off the list', true],
])('%s the project this window had open until now, whose card never shows, and brings it back with 撤销', async (_, forget) => {
  let there = true
  const list = vi.spyOn(api, 'listProjects').mockImplementation(() => Promise.resolve(there ? [harbor, old] : [harbor]))
  const trash = vi.spyOn(api, 'trashProject').mockImplementation(() => {
    there = false
    return Promise.resolve({ batch: '旧稿-1' })
  })
  vi.spyOn(api, 'restoreProject').mockImplementation(() => {
    there = true
    return Promise.resolve()
  })
  const store = homeStore({ project: { name: harbor.name, dir: harbor.dir } })
  store.set({ toRemove: { key: old.key, dir: old.dir, name: old.name, forget, keyed: false } })
  const page = mount(
    <>
      <ProjectsHome store={store} />
      <Toasts />
    </>,
  )
  await page.settle()
  expect([page.headings(), trash.mock.calls.length, list.mock.calls.length]).toEqual([['雾港', '项目'], forget ? 0 : 1, 1])

  await page.settle(() => toasts.findLast((toast) => toast.text.includes('旧稿'))?.action?.run())
  expect(page.headings()).toEqual(['雾港', '项目', '旧稿'])
  // Shown again later, as after a look at the canvas, the page has nothing left to remove.
  page.show(null)
  page.show(<ProjectsHome store={store} />)
  await page.settle()
  expect(page.headings()).toEqual(['雾港', '项目', '旧稿'])
})

it.each<[string, Partial<HomeOrganization>]>([
  ['收藏', { favorites: ['key:k3'] }],
  ['归档', { archived: ['key:k3'] }],
  ['短片', { groups: { 短片: ['key:k3'] } }],
])('leaves a new project in the folder of one deleted out of its %s, which 撤销 brings back', async (filter, kept) => {
  // The new one is there by the time the page lists the projects again.
  let there = harbor
  vi.spyOn(api, 'listProjects').mockImplementation(() => Promise.resolve([there]))
  vi.spyOn(api, 'trashProject').mockImplementation(() => {
    there = { ...harbor, name: '夜航' }
    return Promise.resolve({ batch: '雾港-1' })
  })
  vi.spyOn(api, 'restoreProject').mockImplementation(() => {
    there = harbor
    return Promise.resolve()
  })
  const store = homeStore()
  localStorage.setItem(homeOrganizationKey(store.state.principal), JSON.stringify(kept))
  const page = mount(
    <>
      <ProjectsHome store={store} />
      <Toasts />
    </>,
  )
  await page.settle()
  await page.click(filter)
  await page.click('更多操作：雾港')
  await page.click('删除')
  await page.settle()
  const deleted = [page.headings().includes('夜航'), page.said().includes(filter)]
  await page.settle(() => toasts.findLast((toast) => toast.text === '已删除「雾港」')?.action?.run())
  expect([deleted, page.said().includes(filter)]).toEqual([[true, false], true])
})

it('says in Chinese why the projects cannot be read, as with the kernel gone', async () => {
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  vi.spyOn(api, 'listProjects').mockRejectedValue(new TypeError('Failed to fetch'))
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.text()).toContain('无法读取项目列表操作未完成，请重试')
  expect(page.text()).not.toContain('Failed to fetch')
})

it('keeps its list when that cannot be read again, and reads it as the connection comes back', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const list = vi.spyOn(api, 'listProjects').mockResolvedValue([harbor])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  list.mockRejectedValue(new Error('Failed to fetch'))
  await page.settle(() => window.dispatchEvent(new Event('focus')))
  await page.settle(() => store.set({ online: false }))
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港'])

  list.mockResolvedValue([{ ...harbor, name: '夜港' }])
  await page.settle(() => store.set({ online: true }))
  expect(page.headings()).toEqual(['海边灯塔', '项目', '夜港'])
})

it('asks for the projects again as the connection comes back, not as it goes', async () => {
  const list = vi.spyOn(api, 'listProjects').mockResolvedValue([harbor])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  const asked = [list.mock.calls.length]
  for (const online of [false, true]) {
    await page.settle(() => store.set({ online }))
    asked.push(list.mock.calls.length)
  }
  expect(asked).toEqual([1, 1, 2])
})

it('leaves another person’s project whose folder is gone to them', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([{ ...gone, name: '合作片', owner: '阿明', role: 'edit' }])
  const page = mount(<ProjectsHome store={homeStore({ server: { name: '机房', role: 'member' } })} />)
  await page.settle()

  expect(page.text()).toContain('找不到文件夹')
  expect(page.said()).not.toContain('重新定位')
  expect(page.said()).not.toContain('从列表移除')
})

it.each([
  ['edit', '可编辑'],
  ['view', '仅查看'],
] as const)('marks a project shared to %s with its owner and the person’s role, so two of one name tell apart', async (role, said) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ key: 'k3', dir: '/srv/shared', name: '合作片', owner: '阿明', role })])
  const page = mount(<ProjectsHome store={homeStore({ server: { name: '机房', role: 'member' } })} />)
  await page.settle()

  expect([page.text().includes('阿明'), page.text().includes(said)]).toEqual([true, true])
})

it('blocks owner-only actions on a project shared with the person', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k3', dir: '/srv/shared', name: '合作片', owner: '阿明', role: 'view' }),
  ])
  const page = mount(
    <OnServer value>
      <ProjectsHome store={homeStore({ server: { name: '机房', role: 'member' } })} />
    </OnServer>,
  )
  await page.settle()

  await page.click('更多操作：合作片')
  const theirs = page.tagged('button').filter((b) => b['aria-disabled'] === 'true' && b['data-tip'] === '仅所有者：由 阿明 共享')
  expect(theirs.map((b) => b['aria-label'])).toEqual(['重命名', '删除'])
})

it.each([
  ['with its filter, while that was on', '短片', ['海边灯塔', '项目', '雾港']],
  ['and leaves all projects shown, while they were', '全部', ['海边灯塔', '项目', '雾港', '夜航']],
])('makes a group from a project’s menu, and brings it back once deleted %s', async (_, shown, headings) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港' }),
    item({ key: 'k3', dir: '/projects/night', name: '夜航' }),
  ])
  const page = mount(
    <>
      <ProjectsHome store={homeStore()} />
      <Toasts />
    </>,
  )
  await page.settle()

  await page.click('更多操作：雾港')
  await page.click('移到分组›')
  await page.click('新建分组…')
  await page.fire('focusout', '分组名称', {}, { value: '短片' })
  await page.click(shown)
  expect(page.headings()).toEqual(headings)

  await page.click('更多操作：雾港')
  await page.click('移到分组短片 ›')
  await page.click('删除分组「短片」')
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港', '夜航'])
  await page.settle(() => toasts.findLast((toast) => toast.text === '已删除分组「短片」')?.action?.run())
  expect(page.said()).toContain('短片')
  expect(page.headings()).toEqual(headings)
})

it.each<[string, (page: ReturnType<typeof mount>) => Promise<unknown>, object]>([
  ['Enter keeps the name and', (page) => page.press('项目名称', 'Enter'), { named: ['海边'], pressed: true, keys: '打开「雾港」' }],
  ['Esc keeps the old one and', (page) => page.press('项目名称', 'Escape'), { named: [], pressed: false, keys: '打开「雾港」' }],
  ['a press elsewhere keeps the name but never', (page) => page.fire('focusout', '项目名称'), { named: ['海边'], keys: undefined }],
])('renaming a project, %s gives the keys back to its card', async (_, end, expected) => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ dir: '/projects/harbor', name: '雾港' })])
  const rename = vi.spyOn(api, 'renameProject').mockResolvedValue(undefined)
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.click('更多操作：雾港')
  await page.click('重命名')
  await page.fire('input', '项目名称', {}, { value: '海边' })
  // Whether the key goes no further than the field: the rest of Enter would press the card and open its project.
  const pressed = await end(page)
  expect({ named: rename.mock.calls.map(([name]) => name), pressed, keys: page.focused() }).toEqual(expected)
})

it('stars a project on its cover, and shows the starred ones by a filter, over once none is left', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港' }),
    item({ key: 'k3', dir: '/projects/night', name: '夜航' }),
  ])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.said()).not.toContain('收藏')
  await page.click('收藏「雾港」')
  await page.click('收藏')
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港'])
  await page.click('取消收藏「雾港」')
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港', '夜航'])
  // The next one starred does not bring the filter back by itself.
  await page.click('收藏「海边灯塔」')
  expect(page.headings()).toEqual(['海边灯塔', '项目', '雾港', '夜航'])
})

it('keeps the chosen search, order, layout and scroll position for a return to the project page', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ key: 'k2', dir: '/projects/second', name: '灯塔 2' }),
    item({ key: 'k3', dir: '/projects/first', name: '灯塔 1' }),
    item({ key: 'k4', dir: '/projects/harbor', name: '雾港' }),
  ])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  await page.type('搜索项目', '灯塔')
  await page.click('排序')
  await page.click('名称')
  await page.click('排序')
  await page.click('列表')
  await page.fire('scroll', 'home-scroll', {}, { scrollTop: 180 })

  const again = mount(<ProjectsHome store={store} />)
  await again.settle()
  expect(again.valueOf('搜索项目')).toBe('灯塔')
  expect(again.headings()).toEqual(['海边灯塔', '项目', '灯塔 1', '灯塔 2', '海边灯塔'])
  expect(again.tagged('div').map((div) => div.class)).toContain('home-grid list')
  // Where it stands is what it keeps as it scrolls.
  const kept = vi.spyOn(sessionStorage, 'setItem')
  await again.fire('scroll', 'home-scroll')
  expect(kept).toHaveBeenLastCalledWith(expect.any(String), expect.stringContaining('"scrollTop":180'))
})

it('offers the running task and its activity from home even without permission to manage agents', async () => {
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore({ agents: [{ id: 'external:a', actor: 'external:a', name: 'Claude Code', colour: 0, runs: 1 }] })
  const page = mount(
    <AgentsFrame store={store}>
      <ProjectsHome store={store} />
    </AgentsFrame>,
  )
  await page.settle()

  expect(page.said()).toContain('停止「Claude Code」')
  await page.click('Agent：Claude Code')
  expect(page.said()).not.toContain('接入与管理')
  await page.click('全部活动')
  expect(store.state.place).toMatchObject({ place: 'activity' })
})
