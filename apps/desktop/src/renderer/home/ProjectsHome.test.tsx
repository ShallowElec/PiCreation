import type { ProjectSummary, Session } from '@picreation/kernel/shared/api'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import * as shell from '../shell'
import { Store } from '../store'
import { OnServer } from '../ui/labels'
import { ProjectsHome } from './ProjectsHome'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1', pathname: '/' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock('../popover', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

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
  bounds: { x: 0, y: 0, w: 0, h: 0 },
  layout: [{ x: 0, y: 0, w: 400, h: 300, thumb: 'a.png' }],
  ...over,
})

function homeStore(over: object = {}) {
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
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

it('renders a <main aria-label="项目"> region with real thumbnails and marks the open project aria-current="true"', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港', open: false }),
  ])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  expect(page.tagged('main')).toEqual([expect.objectContaining({ 'aria-label': '项目' })])
  const openBtn = page.tagged('button').find((b) => b['aria-label'] === '打开「海边灯塔」')
  const otherBtn = page.tagged('button').find((b) => b['aria-label'] === '打开「雾港」')
  expect([openBtn?.['aria-current'], otherBtn?.['aria-current']]).toEqual(['true', undefined])
  expect(page.tagged('img').map((img) => img.src)).toContain('library/k2/thumbs/512/a.png')

  await page.click('打开「海边灯塔」')
  expect(store.state.home).toBe(false)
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

  await page.click('打开文件夹…')
  await page.click('导入项目…')
  await page.click('打开「雾港」')
  expect([openFolder.mock.calls.length, importPicked.mock.calls.length, openOther.mock.calls]).toEqual([1, 1, [['/projects/harbor']]])

  // Re-mount cleanly to trigger create without busy lock from the previous pending open.
  const fresh = mount(<ProjectsHome store={homeStore()} />)
  await fresh.settle()
  await fresh.click('新建项目')
  expect(create).toHaveBeenCalledOnce()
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

it('shows 暂无封面 without 0 张 for empty covers and preserves failure reasons in both grid and list views', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/empty', name: '未命名项目', open: true, pictures: 0, bytes: 0, layout: [] }),
    item({ key: 'k2', dir: '/projects/broken', name: '损坏稿', pictures: 0, bytes: 0, layout: [], problem: '项目文件损坏' }),
  ])
  const page = mount(<ProjectsHome store={homeStore({ project: { name: '未命名项目', dir: '/projects/empty' } })} />)
  await page.settle()

  expect(page.text()).toContain('暂无封面')
  expect(page.text()).not.toContain('0 张')
  expect(page.text()).toContain('项目文件损坏')

  await page.click('列表视图')
  expect(page.text()).toContain('暂无封面')
  expect(page.text()).not.toContain('0 张')
  expect(page.text()).toContain('项目文件损坏')
})

it('shows active-episode shots, duration and series count without adding empty metadata', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ open: true, shots: 5, duration: 5.5, episodes: 2 }),
    item({ key: 'empty', dir: '/projects/empty', name: '空项目', pictures: 0, bytes: 0, layout: [] }),
  ])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.text()).toContain('5 镜')
  expect(page.text()).toContain('5.5s')
  expect(page.text()).toContain('2 集')
  expect(page.text()).not.toContain('0 镜')
})

it('falls back to 暂无封面 when a thumbnail fails to load and shows a new image when the cover or project changes', async () => {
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
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true, layout: [{ x: 0, y: 0, w: 400, h: 300, thumb: a }] }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港', open: false, layout: [{ x: 0, y: 0, w: 400, h: 300, thumb: b }] }),
  ])
  const store = homeStore({
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    document: { nodes: { n1: imageNode('n1', a) }, edges: {} },
  })
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  expect(page.tagged('img').map((img) => img.src)).toEqual([`thumbs/512/${a}`, `library/k2/thumbs/512/${b}`])

  // Trigger error on the first cover image; it falls back to 暂无封面 while the second stays intact.
  await page.fire('error', 'home-cover-img')
  expect(page.tagged('img').map((img) => img.src)).toEqual([`library/k2/thumbs/512/${b}`])
  expect(page.text()).toContain('暂无封面')

  // Updating the open project's cover replaces the broken fallback with the new thumbnail.
  await page.settle(() => {
    store.set({ doc: { nodes: { n2: imageNode('n2', c) }, edges: {} } })
  })
  expect(page.tagged('img').map((img) => img.src)).toEqual([`thumbs/512/${c}`, `library/k2/thumbs/512/${b}`])
  expect(page.text()).not.toContain('暂无封面')

  // Break the current cover again, then switch to another project; both projects get fresh URLs and recover.
  await page.fire('error', 'home-cover-img')
  expect(page.text()).toContain('暂无封面')
  await page.settle(() => {
    store.set({
      project: { name: '雾港', dir: '/projects/harbor' },
      doc: { nodes: { n3: imageNode('n3', d) }, edges: {} },
    })
  })
  expect(page.tagged('img').map((img) => img.src)).toEqual([`thumbs/512/${d}`, `library/k1/thumbs/512/${a}`])
  expect(page.text()).not.toContain('暂无封面')
})

it('offers a project whose folder is gone the folder it is in now, or to leave the list', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/gone/old', name: '旧稿', missing: true }),
  ])
  const forget = vi.spyOn(act.projects, 'forget').mockImplementation(() => undefined)
  const pick = vi.spyOn(shell, 'pickPath').mockResolvedValue('/projects/recovered')
  const open = vi.spyOn(api, 'openProject').mockResolvedValue(null)
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  expect(page.text()).toContain('找不到文件夹')
  await page.click('重新定位')
  expect(pick).toHaveBeenCalledWith('folder', '重新定位「旧稿」')
  // The kernel takes the gone one off the list, and only once the folder opened.
  expect(open).toHaveBeenCalledWith('/projects/recovered', '/gone/old')
  expect(forget).not.toHaveBeenCalled()
  await page.click('从列表移除')
  expect(forget).toHaveBeenCalledOnce()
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
  const disabled = page
    .tagged('button')
    .filter((b) => b['aria-disabled'] === 'true')
    .map((b) => b['data-tip'])
  expect(disabled).toEqual(expect.arrayContaining(['仅所有者：由 阿明 共享']))
})

it('organizes projects locally with a named group and favorite filter', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([
    item({ dir: '/projects/lighthouse', name: '海边灯塔', open: true }),
    item({ key: 'k2', dir: '/projects/harbor', name: '雾港' }),
  ])
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.click('整理')
  await page.type('新建分组', '短片')
  await page.click('添加')
  await page.click('更多操作：雾港')
  await page.click('收藏')
  await page.click('更多操作：雾港')
  await page.click('移到「短片」')

  expect(page.text()).toContain('短片')
  await page.click('收藏')
  expect(page.text()).toContain('雾港')
  expect(page.text()).not.toContain('海边灯塔')
})

it('keeps the chosen search, layout and scroll position for a return to the project page', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const saved = vi.spyOn(sessionStorage, 'setItem')
  const page = mount(<ProjectsHome store={homeStore()} />)
  await page.settle()

  await page.type('搜索项目', '灯塔')
  await page.click('列表视图')
  await page.fire('scroll', 'home-scroll', {}, { scrollTop: 180 })

  expect(saved).toHaveBeenLastCalledWith(expect.stringContaining('.view'), expect.stringContaining('"scrollTop":180'))
  expect(saved.mock.calls.map(([, value]) => value)).toEqual(
    expect.arrayContaining([expect.stringContaining('"query":"灯塔"'), expect.stringContaining('"layout":"list"')]),
  )
})

it('navigates from the home topbar to 模型库 and 设置 places', async () => {
  vi.spyOn(api, 'listProjects').mockResolvedValue([item({ open: true })])
  const store = homeStore()
  const page = mount(<ProjectsHome store={store} />)
  await page.settle()

  await page.click('模型库')
  expect(store.state.place.place).toBe('models')
  await page.click('设置')
  expect(store.state.place.place).toBe('settings')
})
