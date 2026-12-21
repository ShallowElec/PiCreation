import type { SaveState, Session } from '@picreation/kernel/shared/api'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { VIEW_ONLY } from '../canvas/library/ProjectBar'
import { Store } from '../store'
import { gateway } from '../gateway'
import { DeliveryHost } from './ExportCard'
import { PeopleCluster, presenceLabel, ProjectCluster, WorkspaceTabs } from './TopClusters'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The fake DOM does not animate, which the menu's flyout does as it opens.
vi.mock('./Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

/**
 * A page on project 海边灯塔 that has spent `spent` yuan, with a budget of `budget` yuan or none; with
 * `owner`, the project is theirs, shared with the page's person. Its file stands as `saved` when the page opens.
 */
function page({
  spent = 0,
  budget = null as number | null,
  scopes = ['view', 'edit', 'own'],
  owner = undefined as string | undefined,
  saved = { state: 'saved' } as SaveState,
} = {}) {
  const session = {
    saved,
    runs: [],
    document: { nodes: {}, edges: {} },
    project: { name: '海边灯塔', dir: '/projects/lighthouse', ...(owner ? { owner } : {}) },
    llmSpent: [],
    spent: spent ? [{ amount: spent, currency: 'CNY' }] : [],
    preferences: { remoteMachines: false, budget: budget === null ? null : { amount: budget, currency: 'CNY' } },
    principal: { scopes },
    contributions: { entries: [] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  ['below 80 % of it plainly', 30, 'ui-neutral'],
  ['from 80 % of it as a warning', 40, 'ui-warn'],
  ['once it is reached as an error', 50, 'ui-danger'],
])('shows the project’s spend against its budget %s', (_, spent, tone) => {
  const shown = mount(<PeopleCluster store={page({ spent, budget: 50 })} people={null} />)
  expect(shown.text()).toContain(`¥${spent}`)
  expect(shown.tagged('span').map((a) => a.class)).toContain(`ui-meter-fill ${tone}`)
})

it('shows no spend while nothing is spent and there is no budget', () => {
  const shown = mount(<PeopleCluster store={page()} people={null} />)
  expect(shown.text()).not.toContain('本项目')
})

it.each([
  ['its owner renames it and opens its menu', ['view', 'edit', 'own'], true],
  ['a page that may not own it only reads its name', ['view', 'edit'], false],
])('the project’s name: %s', (_, scopes, owns) => {
  const shown = mount(<ProjectCluster store={page({ scopes })} back={null} />)
  expect(shown.text()).toContain('海边灯塔')
  expect(shown.said().includes('项目菜单')).toBe(owns)
  expect(shown.said().includes('重命名「海边灯塔」')).toBe(owns)
})

it.each([
  ['a page that may only look says so beside the name', ['view'], true],
  ['a page that may edit does not', ['view', 'edit', 'run'], false],
])('the project bar: %s', (_, scopes, viewOnly) => {
  const shown = mount(<ProjectCluster store={page({ scopes })} back={null} />)
  expect(shown.text().includes('仅查看')).toBe(viewOnly)
})

it.each([
  ['saved', { state: 'saved' }, 'ui-dot ui-ok', '已保存'],
  ['failed before the page opened, and why', { state: 'failed', reason: '磁盘已满' }, 'ui-dot ui-danger', '保存失败：磁盘已满'],
] as const)('the dot beside the project’s name shows its file %s, as the page opens', (_, saved, dot, label) => {
  const shown = mount(<ProjectCluster store={page({ saved })} back={null} />)
  expect(shown.tagged('span').filter((a) => a.class?.startsWith('ui-dot'))).toEqual([
    expect.objectContaining({ class: dot, 'aria-label': label }),
  ])
})

it.each([
  ['to edit, leaves renaming it to its owner', ['view', 'edit', 'run', 'own'], ['仅所有者：由 阿明 共享']],
  [
    'only to look, leaves cleaning it up to those who may change it too',
    ['view', 'own'],
    ['仅所有者：由 阿明 共享', `仅查看：${VIEW_ONLY}`],
  ],
])('the menu of a project another person shared %s', async (_, scopes, unavailable) => {
  const shown = mount(<ProjectCluster store={page({ scopes, owner: '阿明' })} back={null} />)
  expect(shown.said()).not.toContain('重命名「海边灯塔」')
  await shown.click('项目菜单')
  await shown.click('重命名')
  expect(shown.tagged('input')).toEqual([])
  // Showing the folder needs the desktop app, as this page is in a browser.
  const tips = shown
    .tagged('button')
    .filter((b) => b['aria-disabled'] === 'true')
    .map((b) => b['data-tip'])
  expect(tips.filter((tip) => !tip?.startsWith('需桌面版'))).toEqual(unavailable)
})

it('shares the owner’s project on a server in place, under its name, adding people only to look unless chosen otherwise', async () => {
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 1000)
  vi.stubGlobal('DOMRect', class {})
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined
      disconnect = () => undefined
    },
  )
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({ members: [], people: [{ id: 'c', name: '小刚' }] })
  const share = vi.spyOn(gateway, 'projects.share').mockResolvedValue(undefined)
  const store = page()
  store.set({ server: { name: '机房', role: 'member' } })
  const shown = mount(
    <>
      <ProjectCluster store={store} back={null} />
      <DeliveryHost store={store} />
    </>,
  )
  await shown.click('项目菜单')
  await shown.click('共享给成员')
  await shown.click('共享给 小刚')
  expect([store.state.place, shown.headings()[0], share.mock.calls]).toEqual([{ place: 'canvas' }, '共享「海边灯塔」', [['', 'c', 'view']]])
})

it('names the server and the person’s part on it beside the project, in a window on a server', () => {
  const store = page()
  store.set({ server: { name: '机房', role: 'member' } })
  const shown = mount(<ProjectCluster store={store} back={null} />)
  const chip = shown.tagged('span').find((a) => a.class === 'server-chip')
  expect([chip?.['data-tip'], shown.text().includes('机房成员')]).toEqual(['这个窗口连着「机房」', true])
})

it('opens 设置 from the project’s menu, where it was left last', async () => {
  const store = page()
  store.set({ lastSection: { settings: 'keys' } })
  const shown = mount(<ProjectCluster store={store} back={null} />)
  await shown.click('项目菜单')
  await shown.click('设置')
  expect(store.state.place).toEqual({ place: 'settings', section: 'keys' })
})

it('renames the project in place from its name', async () => {
  const shown = mount(<ProjectCluster store={page()} back={null} />)
  await shown.click('重命名「海边灯塔」')
  expect(shown.tagged('input').map((a) => a['aria-label'])).toEqual(['项目名称'])
})

it('names each person there once, with the devices their pages are on and how many pictures they selected', () => {
  const device = (id: string) => ({ id, name: id, kind: 'browser' as const })
  const people = [
    {
      principalId: 'a',
      name: '阿明',
      kind: 'person' as const,
      account: 'a',
      devices: [device('笔记本'), device('手机')],
      selected: ['n1', 'n2'],
      since: 1,
    },
    { principalId: 'b', name: '小红', kind: 'person' as const, account: 'b', devices: [], selected: [], since: 2 },
  ]
  expect(presenceLabel(people)).toBe('在线 2 人：阿明（笔记本、手机，选中了 2 张图）、小红')
})

it('shows a visible 项目 return button on the canvas when onHome is provided', async () => {
  const onHome = vi.fn()
  const shown = mount(<ProjectCluster store={page()} back={null} onHome={onHome} />)
  expect(shown.said()).toContain('项目')
  await shown.click('项目')
  expect(onHome).toHaveBeenCalledOnce()
})

it('switches between the four project workspaces', async () => {
  const onSelect = vi.fn()
  const shown = mount(<WorkspaceTabs active="canvas" onSelect={onSelect} floating />)
  expect(shown.said()).toEqual(['画布', '剧本', '分镜', '剪辑'])
  await shown.click('剪辑')
  expect(onSelect).toHaveBeenCalledWith('edit')
  expect(shown.tagged('button').find((b) => b['aria-current'] === 'page')).toBeDefined()
  await shown.click('剧本')
  expect(onSelect).toHaveBeenCalledWith('script')
})
