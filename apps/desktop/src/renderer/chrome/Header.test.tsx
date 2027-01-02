import type { SaveState, Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { filmId } from '@picreation/kernel/shared/film'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import type { ReactNode } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import * as act from '../actions'
import * as commands from '../actions/commands'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { gateway } from '../gateway'
import { holdModal } from '../modal'
import { useAskToLeave } from '../pages'
import { NO_FOCUS, Store, type Workspace } from '../store'
import { endsInEdit, register } from '../unsaved'
import { DeliveryHost } from './ExportCard'
import { AgentsFrame } from '../agent/AtWork'
import { Header, presenceLabel, VIEW_ONLY } from './Header'
import { LibraryPanel } from './LibraryPanel'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const heard = vi.hoisted(() => {
  const heard = new Set<(e: KeyboardEvent) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: () => void) => type === 'keydown' && heard.add(listener),
    removeEventListener: (type: string, listener: () => void) => type === 'keydown' && heard.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})

// The fake DOM has no layout to open a menu by.
vi.mock('../popover', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

afterEach(() => vi.restoreAllMocks())

const APP_ENTRY = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
/** The app's own commands and keys, as the kernel lists them. */
const ENTRIES = [
  ...APP_COMMANDS.map((data) => ({ ...APP_ENTRY, kind: 'commands', id: data.id, data })),
  ...APP_KEYBINDINGS.map((data, i) => ({ ...APP_ENTRY, kind: 'keybindings', id: String(i), data })),
]

const OWNER = ['view', 'edit', 'run', 'own']
const EDITOR = ['view', 'edit', 'run']

const setting = (id: string, kind: 'character' | 'voice', pictured = false) => ({
  id,
  kind,
  name: id,
  created: 0,
  current: 'r',
  revisions: [
    {
      id: 'r',
      created: 0,
      notes: '',
      avoid: '',
      references: pictured ? [{ asset: `${'a'.repeat(64)}.png`, kind: 'image', name: id }] : [],
      variant: '',
    },
  ],
})

/**
 * A page on project 海边灯塔, open on `at`, that has spent `spent` yuan, with a budget of `budget` yuan or none; with
 * `owner`, the project is theirs, shared with the page's person. It has `episodes` of them, and `settings`. Its file
 * stands as `saved` when the page opens.
 */
function page({
  at = 'canvas' as Workspace,
  spent = 0,
  budget = null as number | null,
  scopes = OWNER,
  owner = undefined as string | undefined,
  saved = { state: 'saved' } as SaveState,
  history = {} as object,
  episodes = 1,
  settings = [] as ReturnType<typeof setting>[],
} = {}) {
  const records = [
    ...Array.from(
      { length: episodes },
      (_, i) => [filmId('episode', `episode-${i + 1}`), 'episode', { name: `第 ${i + 1} 集`, created: i }] as const,
    ),
    ...settings.map(({ id, ...params }) => [filmId('entity', id), 'entity', params] as const),
  ]
  const session = {
    documentId: 'tide',
    rev: 3,
    saved,
    history,
    runs: [],
    downloads: { downloads: [] },
    document: {
      nodes: Object.fromEntries(records.map(([id, type, params]) => [id, { id, type, position: { x: 0, y: 0 }, params }])),
      edges: {},
    },
    project: { name: '海边灯塔', dir: '/projects/lighthouse', ...(owner ? { owner } : {}) },
    llmSpent: [],
    questions: [],
    asks: [],
    plugins: { plugins: [] },
    spent: spent ? [{ amount: spent, currency: 'CNY' }] : [],
    preferences: { keys: {}, remoteMachines: false, budget: budget === null ? null : { amount: budget, currency: 'CNY' } },
    principal: { scopes },
    contributions: { entries: ENTRIES },
    backend: { models: [], backends: [], runsOn: {} },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: at })
  return store
}

/** Presses `key` with Ctrl, as the window hears it. */
const press = (key: string) => {
  const event = { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target: null }
  for (const hear of heard) hear({ ...event, preventDefault: () => undefined } as unknown as KeyboardEvent)
}

it.each(['canvas', 'script', 'board', 'edit'] as const)('names the pages the same on %s and marks the one open', (at) => {
  const shown = mount(<Header store={page({ at })} />)
  const pages = ['画布', '剧本', '分镜', '剪辑']
  expect(shown.said().filter((name) => pages.includes(name))).toEqual(pages)
  expect(shown.tagged('button').filter((b) => b['aria-current'] === 'page')).toHaveLength(1)
})

it.each(['canvas', 'script', 'board', 'edit'] as const)('says on %s who is at work, with 停止', async (at) => {
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
  const store = page({ at })
  const codex = { id: 'external:c', actor: 'external:c', name: 'Codex', colour: 0, runs: 0 } as const
  store.set({ agents: [codex] })
  const shown = mount(
    <AgentsFrame store={store}>
      <Header store={store} />
    </AgentsFrame>,
  )
  await shown.settle()
  expect(shown.said()).toEqual(expect.arrayContaining(['Agent：Codex', '停止「Codex」']))
})

it.each([
  ['a dot while one was at work just now', 60_000, true],
  ['none for one that called an hour ago', 3_600_000, false],
])('leads to the external agents, with %s', async (_, ago, dot) => {
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
  vi.spyOn(api, 'devices').mockResolvedValue([
    { id: 'a', kind: 'agent', name: 'Claude Code', scopes: ['view'], createdAt: 0, expiresAt: null, lastUsedAt: Date.now() - ago },
  ])
  const store = page({ scopes: [...OWNER, 'admin'] })
  const shown = mount(
    <AgentsFrame store={store}>
      <Header store={store} />
    </AgentsFrame>,
  )
  await shown.settle()

  expect(shown.tagged('span').some((span) => span['aria-label'] === '已连接')).toBe(dot)
  await shown.click('外部 Agent')
  await shown.click('接入与管理')
  expect(store.state.place).toMatchObject({ place: 'settings', section: 'external-agents' })
})

it.each([
  ['canvas', '画布'],
  ['script', '剧本'],
  ['board', '分镜'],
  ['edit', '剪辑'],
] as const)('%s has its name as its first heading', (at, name) => {
  expect(mount(<Header store={page({ at })} />).headings()).toEqual([name])
})

it('画布 leads back to the canvas from a picture’s page, and does nothing on the canvas itself', async () => {
  const store = page()
  const shown = mount(<Header store={store} />)
  await shown.click('画布')
  const onCanvas = store.state.leavePicture
  await shown.settle(() => store.set({ edited: { node: 'p', step: null } }))
  await shown.click('画布')
  expect([onCanvas, store.state.leavePicture]).toEqual([false, true])
})

it.each([
  ['a page of the project', {}],
  ['a place', { place: { place: 'models' } }],
] as const)('goes from %s to the page pressed', async (_, at) => {
  const store = page()
  store.set(at)
  const shown = mount(<Header store={store} />)
  await shown.click('剪辑')
  await shown.settle()
  expect([store.state.workspace, store.state.place]).toEqual(['edit', { place: 'canvas' }])
})

it.each([
  ['the owner', OWNER, ['菜单', '海边灯塔', '撤销', '重做'], false],
  ['who may edit', EDITOR, ['菜单', '海边灯塔', '撤销', '重做'], false],
  ['who may only look', ['view'], ['菜单'], true],
])('at the left of every page gives %s what they may do', (_, scopes, buttons, viewOnly) => {
  const shown = mount(<Header store={page({ at: 'canvas', scopes, history: { undo: '修改剧本', redo: '添加镜头' } })} />)
  const said = shown.said()
  expect(said.slice(0, said.indexOf('画布'))).toEqual(buttons)
  expect(shown.text()).toContain('海边灯塔')
  expect(shown.text().includes('仅查看')).toBe(viewOnly)
})

it.each([
  ['the owner of a project', {}, ['重命名', '新建剧集', '导出项目', '清理未使用的文件']],
  ['one who may edit a project', { scopes: EDITOR }, ['新建剧集']],
])('the menu under the project’s name gives %s what they may do', async (_, over, rows) => {
  const shown = mount(<Header store={page(over)} />)
  const before = shown.said()
  await shown.click('海边灯塔')
  const at = before.indexOf('海边灯塔') + 1
  const opened = shown.said().slice(at, at + shown.said().length - before.length)
  // Showing the folder needs the desktop app, as this page is in a browser.
  expect(opened.filter((name) => !name.includes('在文件夹中显示'))).toEqual(rows)
})

it.each([
  ['to edit, leaves renaming it to its owner', OWNER, ['仅所有者：由 阿明 共享']],
  [
    'only to look, leaves cleaning it up to those who may change it too',
    ['view', 'own'],
    ['仅所有者：由 阿明 共享', `仅查看：${VIEW_ONLY}`],
  ],
])('the menu of a project another person shared %s', async (_, scopes, unavailable) => {
  const shown = mount(<Header store={page({ scopes, owner: '阿明' })} />)
  await shown.click('海边灯塔')
  await shown.click('重命名')
  expect(shown.tagged('input')).toEqual([])
  const tips = shown
    .tagged('button')
    .filter((b) => b['aria-disabled'] === 'true')
    .map((b) => b['data-tip'])
  expect(tips.filter((tip) => !tip?.startsWith('需桌面版'))).toEqual(unavailable)
})

it('renames the project in place', async () => {
  const shown = mount(<Header store={page()} />)
  await shown.click('海边灯塔')
  await shown.click('重命名')
  expect(shown.tagged('input').map((a) => a['aria-label'])).toEqual(['项目名称'])
})

it('shares the owner’s project on a server in place, adding people only to look unless chosen otherwise', async () => {
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 1000)
  vi.stubGlobal('DOMRect', class {})
  vi.spyOn(gateway, 'projects.members').mockResolvedValue({ members: [], people: [{ id: 'c', name: '小刚' }] })
  const share = vi.spyOn(gateway, 'projects.share').mockResolvedValue(undefined)
  const store = page()
  store.set({ server: { name: '机房', role: 'member' } })
  const shown = mount(
    <>
      <Header store={store} />
      <DeliveryHost store={store} />
    </>,
  )
  await shown.click('海边灯塔')
  await shown.click('共享给成员')
  await shown.click('共享给 小刚')
  // Under the page's own.
  expect([store.state.place, shown.headings()[1], share.mock.calls]).toEqual([{ place: 'canvas' }, '共享「海边灯塔」', [['', 'c', 'view']]])
})

it('names the server and the person’s part on it beside the project, in a window on a server', () => {
  const store = page()
  store.set({ server: { name: '机房', role: 'member' } })
  const shown = mount(<Header store={store} />)
  const chip = shown.tagged('span').find((a) => a.class === 'server-chip')
  expect([chip?.['data-tip'], shown.text().includes('机房成员')]).toEqual(['这个窗口连着「机房」，你是成员', true])
})

it.each([
  ['nothing with one episode', 1, false],
  ['the open one with two', 2, true],
])('names of the episodes %s', (_, episodes, named) => {
  expect(
    mount(<Header store={page({ at: 'script', episodes })} />)
      .said()
      .includes('第 1 集'),
  ).toBe(named)
})

it('has the page asked before another episode is opened from the list of them', async () => {
  const store = page({ at: 'edit', episodes: 2 })
  const ask = vi.fn<(go: () => void) => void>()
  function Page() {
    useAskToLeave({ loses: () => true, ask })
    return <Header store={store} />
  }
  const shown = mount(<Page />)
  await shown.click('第 1 集')
  await shown.click('第 2 集')
  expect(store.state.opened.episode).not.toBe('episode-2')
  await shown.settle(() => ask.mock.lastCall![0]())
  expect(store.state.opened.episode).toBe('episode-2')
})

it('opens another episode from the list of them, though something here cannot be saved', async () => {
  const store = page({ at: 'script', episodes: 2 })
  onTestFinished(register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) }))
  const shown = mount(<Header store={store} />)
  await shown.click('第 1 集')
  await shown.click('第 2 集')
  expect(store.state.opened.episode).toBe('episode-2')
})

it.each([
  ['the owner', OWNER],
  ['one who may only look', ['view']],
])('has the episodes in the project’s menu for %s where their own has no room', async (_, scopes) => {
  fitsFrom(3)
  const store = page({ episodes: 2, scopes })
  const shown = mount(<Header store={store} />)
  await shown.click('海边灯塔')
  await shown.click('第 2 集')
  expect(store.state.opened.episode).toBe('episode-2')
})

it('makes an episode under the name asked for in the menu, with the next number as its first', async () => {
  const sent = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 3, result: null })
  const shown = mount(<Header store={page({ episodes: 2 })} />)
  await shown.click('海边灯塔')
  await shown.click('新建剧集')
  expect(shown.valueOf('剧集名称')).toBe('第 3 集')
  await shown.type('剧集名称', '番外')
  await shown.fire('submit', 'new-episode')
  await shown.settle()
  const put = sent.mock.calls.flatMap(([{ args }]) => (args as { put: { params: object }[] }).put.map(({ params }) => params))
  expect(put).toContainEqual(expect.objectContaining({ name: '番外' }))
})

const NOTHING_TO_UNDO = { ok: false, code: 'nothing_to_undo', message: '', rev: 0 } as const

it.each([
  ['by its button', async (shown: ReturnType<typeof mount>) => shown.click('撤销')],
  ['by its key', () => press('z')],
])('undoes %s only once what is still being written is saved', async (_, go) => {
  const steps: string[] = []
  vi.spyOn(api, 'undo').mockImplementation(async () => (steps.push('undone'), NOTHING_TO_UNDO))
  const store = page({ at: 'board', history: { undo: '修改镜头' } })
  const release = register({ left: () => '剧本：正在保存', save: async () => steps.push('saved') > 0 })
  const shown = mount(<Header store={store} />)
  expect(shown.tagged('button').find((b) => b['aria-label'] === '撤销')?.['data-tip']).toContain('撤销「修改镜头」')
  await go(shown)
  await shown.settle()
  release()
  expect(steps).toEqual(['saved', 'undone'])
})

it('has undo and redo in the project’s menu where the bar has no room for them', async () => {
  fitsFrom(5)
  const undo = vi.spyOn(act, 'undo').mockResolvedValue(undefined)
  const shown = mount(<Header store={page({ history: { undo: '修改镜头' } })} />)
  await shown.click('海边灯塔')
  await shown.click('撤销「修改镜头」')
  expect(undo).toHaveBeenCalledOnce()
})

it.each([
  ['it is a turn of 小派', '小派：加了 3 张图', '撤销小派的「加了 3 张图」'],
  ['it took such a turn back', '撤销：小派：加了 3 张图', '撤销「撤销小派的『加了 3 张图』」'],
])('says on the undo button whose the step is when %s', (_, undo, tip) => {
  const shown = mount(<Header store={page({ history: { undo } })} />)
  expect(shown.tagged('button').find((b) => b['aria-label'] === '撤销')?.['data-tip']).toContain(tip)
})

it.each(['comparing', 'review'] as const)(
  'has nothing to undo or redo while %s covers the canvas, and on the next page again',
  async (over) => {
    const store = page({ history: { undo: '添加图片', redo: '移动' } })
    store.set({ focus: { ...NO_FOCUS, [over]: true } })
    const shown = mount(<Header store={store} />)
    const off = () => ['撤销', '重做'].map((name) => shown.tagged('button').find((b) => b['aria-label'] === name)?.disabled !== undefined)
    const covered = off()
    await shown.settle(() => store.set({ workspace: 'board' }))
    expect([covered, off()]).toEqual([
      [true, true],
      [false, false],
    ])
  },
)

it('closes 小派’s line by Escape on its button too, which the press that opened it left the focus on', async () => {
  const store = page()
  store.set({ agentLine: true })
  const shown = mount(<Header store={store} />)
  await shown.fire('keydown', '问小派', { key: 'Escape' })
  expect(store.state.agentLine).toBe(false)
})

it.each([
  ['lets go of the focus as a click closes 小派’s line on the canvas', 'canvas', 1, 1],
  ['keeps the focus as a key closes it there', 'canvas', 0, 0],
  ['keeps the focus as a click closes it on another page', 'board', 1, 0],
] as const)('%s', async (_, at, detail, times) => {
  const store = page({ at })
  store.set({ agentLine: true })
  const blur = vi.fn()
  await mount(<Header store={store} />).fire('click', '问小派', { detail }, { blur })
  expect([store.state.agentLine, blur.mock.calls.length]).toEqual([false, times])
})

it('leaves its keys to a menu or a drawer open over the page', async () => {
  const undo = vi.spyOn(act, 'undo').mockResolvedValue(undefined)
  const shown = mount(<Header store={page({ at: 'board', history: { undo: '修改镜头' } })} />)
  const close = holdModal('menu', { covers: false })
  await shown.settle(() => press('z'))
  const under = undo.mock.calls.length
  close()
  await shown.settle(() => press('z'))
  expect([under, undo.mock.calls.length]).toEqual([0, 1])
})

it('undoes nothing while what is being written cannot be saved', async () => {
  const undo = vi.spyOn(api, 'undo').mockResolvedValue(NOTHING_TO_UNDO)
  const release = register({ left: () => '剧本：正在保存', save: () => Promise.resolve(false) })
  const shown = mount(<Header store={page({ at: 'board', history: { undo: '修改镜头' } })} />)
  await shown.click('撤销')
  await shown.settle()
  release()
  expect(undo).not.toHaveBeenCalled()
})

it.each([
  ['nothing while the file is written', { state: 'saving' }, undefined],
  ['nothing once it is', { state: 'saved' }, undefined],
  ['why the file could not be written', { state: 'failed', reason: '磁盘已满' }, '磁盘已满'],
  ['a system’s error in words', { state: 'failed', reason: 'ENOSPC: no space left on device' }, '磁盘空间不足'],
])('says of saving %s', (_, saved, why) => {
  const shown = mount(<Header store={page({ at: 'script', saved: saved as SaveState })} />)
  const says = saved.state === 'failed'
  expect([shown.text().includes('保存失败'), shown.said().includes('重试'), shown.text().includes('已保存')]).toEqual([says, says, false])
  expect(shown.text()).toContain(why ?? '剧本')
})

it('leads to the notice about what is not saved, which says more and has the ways on', async () => {
  const release = register({ left: () => '剧本：未连接', save: () => Promise.resolve(false), hasFailed: () => true })
  const shown = mount(<Header store={page({ at: 'script' })} />)
  const focus = vi.fn()
  const found = vi.spyOn(document, 'querySelector').mockReturnValue({ focus } as unknown as Element)
  expect([shown.said().includes('重试'), shown.text().includes('未连接')]).toEqual([false, false])
  await shown.click('未保存')
  release()
  expect([found.mock.lastCall, focus.mock.calls.length]).toEqual([['.film-save-issue'], 1])
})

it('saves again what no notice is about, as what was typed on a picture’s page', async () => {
  const save = vi.fn(() => Promise.resolve(true))
  const release = register({ left: () => '局部重绘：磁盘已满', save, hasFailed: () => true })
  const shown = mount(<Header store={page()} />)
  vi.spyOn(document, 'querySelector').mockReturnValue(null)
  await shown.click('未保存')
  release()
  expect(save).toHaveBeenCalledOnce()
})

it('says why, and what the system said of it, where a mask stored again from there fails again', async () => {
  const tell = vi.spyOn(commands, 'tell').mockReturnValue()
  const detail = "ENOSPC: no space left on device, open 'x'"
  const shown = mount(<Header store={page()} />)
  await shown.settle(() => void endsInEdit({ name: '局部重绘', card: 'p', place: 'p', store: () => Promise.reject(new Error(detail)) }))
  vi.spyOn(document, 'querySelector').mockReturnValue(null)
  await shown.click('未保存')
  await shown.settle()
  expect(tell.mock.calls).toEqual([[{ message: '局部重绘：磁盘空间不足，腾出空间后重试', detail }]])
})

it('writes a project’s file again on 重试', async () => {
  const sent = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 3, result: null })
  const shown = mount(<Header store={page({ at: 'script', saved: { state: 'failed', reason: '磁盘已满' } })} />)
  await shown.click('重试')
  await shown.settle()
  expect(sent).toHaveBeenCalledWith({ command: 'film.save', args: { put: [], remove: [] }, baseRev: 3, documentId: 'tide' })
})

it.each([
  ['below 80 % of it plainly', 30, 'ui-neutral'],
  ['from 80 % of it as a warning', 40, 'ui-warn'],
  ['once it is reached as an error', 50, 'ui-danger'],
])('shows the project’s spend against its budget %s', (_, spent, tone) => {
  const shown = mount(<Header store={page({ spent, budget: 50 })} />)
  expect(shown.text()).toContain(`¥${spent}`)
  expect(shown.tagged('span').map((a) => a.class)).toContain(`ui-meter-fill ${tone}`)
})

/** Lays the bar out: what is in a half of it fits once that steps back to `level`. */
function fitsFrom(level: number) {
  const node = Object.getPrototypeOf(document.body) as object
  Object.defineProperties(node, {
    clientWidth: { configurable: true, value: 1 },
    scrollWidth: {
      configurable: true,
      get(this: { attrs: Record<string, string> }) {
        return (this.attrs['data-tight']!.match(/\d/g)?.length ?? 0) < level ? 2 : 1
      },
    },
  })
  onTestFinished(() => ['clientWidth', 'scrollWidth'].forEach((width) => Reflect.deleteProperty(node, width)))
}

// The styles, which these tests go without, take them out of the bar at the same levels.
it.each<[string, number, string[], string[]]>([
  ['has neither while there is room', 0, OWNER, []],
  ['has neither while the words and names stepping back make the room', 3, OWNER, []],
  ['has the people first', 4, EDITOR, ['presence']],
  ['then has the spend too', 5, OWNER, ['presence', 'spend']],
  ['is there then for one who may only look, too', 6, ['view'], ['presence', 'spend']],
])('of the people and the spend, the menu under the project’s name %s', async (_, level, scopes, moved) => {
  fitsFrom(level)
  const store = page({ spent: 32, scopes })
  const there = { kind: 'person' as const, devices: [], selected: [], since: 1 }
  store.set({ clients: ['小林', '小陈'].map((name) => ({ ...there, principalId: name, account: name, name })) })
  const shown = mount(<Header store={store} />)
  const facts = () => shown.tagged('span').flatMap((span) => (['presence', 'spend'].includes(span.class ?? '') ? [span.class!] : []))
  const inBar = facts()
  await shown.click('海边灯塔')
  expect([inBar, facts().slice(0, -2)]).toEqual([['presence', 'spend'], moved])
})

it('shows no spend while nothing is spent and there is no budget', () => {
  expect(mount(<Header store={page()} />).text()).not.toContain('本项目')
})

it('counts beside 设定与素材 the settings without a picture, but for voices', () => {
  const settings = [setting('林舟', 'character'), setting('灯塔', 'character', true), setting('旁白', 'voice')]
  const shown = mount(<Header store={page({ settings })} />)
  expect(shown.tagged('button').find((b) => b['aria-label'] === '设定与素材')?.['aria-description']).toBe('1 项缺参考图')
})

it.each(['canvas', 'script', 'board'] as const)('opens 设定与素材 beside %s, lit meanwhile, and closes it again', async (at) => {
  const store = page({ at })
  const shown = mount(
    <>
      <Header store={store} />
      <LibraryPanel store={store} />
    </>,
  )
  const lit = () => shown.tagged('button').find((b) => b['aria-label'] === '设定与素材')?.['aria-expanded']
  const seen = [[lit(), shown.said().includes('关闭素材与设定')]]
  await shown.click('设定与素材')
  seen.push([lit(), shown.said().includes('关闭素材与设定')])
  await shown.click('设定与素材')
  seen.push([lit(), shown.said().includes('关闭素材与设定')])
  expect(seen).toEqual([
    [false, false],
    [true, true],
    [false, false],
  ])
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
