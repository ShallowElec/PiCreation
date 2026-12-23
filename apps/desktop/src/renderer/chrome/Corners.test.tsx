import type { Receipt } from '@picreation/kernel/shared/agent'
import type { ImportReport, OpenRequest, RunState, Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { APP_COMMANDS, APP_MENUS } from '@picreation/kernel/shared/appContributions'
import { COLAB_LANE } from '@picreation/kernel/shared/calls/colab'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import type { JobStatus } from '@picreation/plugin-api'
import { afterEach, expect, it, vi } from 'vitest'
import { importedReport } from '../actions'
import { api } from '../bridge'
import { Navigation } from '../canvas/navigation'
import { View, type Open } from '../canvas/view'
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
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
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
 * A page that may change its project, on the canvas, with picture `n1` looked into or edited, or neither; `more`
 * puts its own in the session, such as a document and its runs, and `then` sets its store before the page shows.
 */
function rail(
  at: 'canvas' | 'focus' | 'edit',
  more: object = {},
  then: (store: Store) => void = () => undefined,
  shown: typeof corners = corners,
) {
  const session = {
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    asks: [],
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
  if (at === 'focus') view.setOpen({ node: 'n1', depth: 1 } as Open)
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

/** The canvas with the queue on its rail: card `n1`, whose last run ended as `ended`, and request `r1`, on card `node`. */
function openRequest(request: Partial<OpenRequest>, ended?: Partial<RunState>, node: string | null = 'n1') {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const offered = { models: [], samplers: [], schedulers: [], controls: [] } as never
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 4 }, offered)
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 200 }
  return rail('canvas', {
    document: { nodes: { n1: { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: ended ? [{ node: 'n1', state: 'failed', kind: 'generate', interrupted: true, request: 'r1', ...ended }] : [],
    openRequests: [
      { id: 'r1', title: '生成', ...(node === null ? {} : { node }), platform: '云平台', at: 1, status: 'stopped', ...request },
    ],
    contributions: {
      entries: [
        { ...app, kind: 'commands', id: 'queue', data: APP_COMMANDS.find((c) => c.id === 'queue') },
        { ...app, kind: 'menus', id: '0', data: { menu: 'star.row', command: 'queue', order: 10 } },
      ],
    },
  })
}

const PAGE = 'https://cloud.example/jobs'

it.each<[string, Partial<OpenRequest>, string, string, string[]]>([
  [
    'whose answer never came',
    { status: 'unknown', page: PAGE },
    '1 项待确认',
    '不确定「云平台」是否收到了这次请求，可能会计费',
    ['打开平台', '移出列表'],
  ],
  [
    'lost, whose card is there',
    { status: 'lost', reconnects: true, checkable: true, page: PAGE },
    '1 项待确认',
    '与「云平台」的连接中断，任务可能已经完成并计费',
    ['重新连接', '移出列表'],
  ],
  [
    'whose result is made and paid for but not stored',
    { status: 'lost', reconnects: true, checkable: true, unfetched: true, page: PAGE },
    '1 项待确认',
    '任务已完成并计费，结果还没有保存到项目',
    ['取回结果', '移出列表'],
  ],
  [
    'of someone who may not open the project any more',
    { status: 'lost', by: '小红', page: PAGE },
    '1 项待确认',
    '由 小红 提交',
    ['打开平台', '移出列表'],
  ],
  ['being cancelled', { status: 'cancelling' }, '1 项待确认', '正在等待「云平台」确认取消', []],
  [
    'cancelled, which the platform can be asked about',
    { checkable: true, page: PAGE },
    '1 项待确认',
    '已停止等待，「云平台」上的任务可能仍会计费',
    ['查询平台', '移出列表'],
  ],
  [
    'cancelled, of which only the platform’s own page tells',
    { page: PAGE },
    '1 项待确认',
    '已停止等待，「云平台」上的任务可能仍会计费',
    ['打开平台', '移出列表'],
  ],
  ['done all the same', { status: 'completed' }, '1 项有结果', '任务已完成并计费，结果已保存到「灯塔」', ['查看', '移出列表']],
  [
    'done, for an edit step',
    { status: 'made', title: '指令编辑' },
    '1 项有结果',
    '任务已完成并计费，再次运行「指令编辑」时直接使用结果',
    ['移出列表'],
  ],
  [
    'done, whose result its platform no longer has',
    { status: 'expired' },
    '1 项有结果',
    '任务已完成并计费，但结果已无法取回',
    ['移出列表'],
  ],
  ['that made nothing', { status: 'failed' }, '1 项有结果', '「云平台」上的任务失败，没有生成结果', ['移出列表']],
  ['not on disk', { unsaved: true }, '1 项待确认', '这条记录还没有保存', ['重新保存', '移出列表']],
])('the queue tells of a request %s, with the one way on', async (_, request, rail, text, ways) => {
  const page = openRequest(request)
  await page.click(`队列：${rail}`)
  expect(page.text()).toContain(text)
  const offered = [...page.said(), ...page.links().map((link) => link.name)]
  const known = ['重新保存', '重新连接', '取回结果', '查询平台', '打开平台', '重新生成', '查看', '移出列表']
  expect(known.filter((way) => offered.includes(way))).toEqual(ways)
})

it.each<[string, Partial<OpenRequest>]>([
  ['约 ¥2.00', { cost: { amount: 2, currency: 'CNY' } }],
  ['价格未知', {}],
])('the queue shows what an open request may cost: %s', async (text, request) => {
  const page = openRequest(request)
  await page.click('队列：1 项待确认')
  expect(page.text()).toContain(text)
})

it.each<[string, Partial<OpenRequest>]>([
  ['重新连接', { status: 'lost', reconnects: true, checkable: true, away: true }],
  ['查询平台', { checkable: true, away: true }],
])('%s is greyed in the queue while the platform’s plugin is off, which its tip says', async (way, request) => {
  const page = openRequest(request)
  await page.click('队列：1 项待确认')
  const button = page.tagged('button').find((b) => b['aria-label'] === way)
  expect(button).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '已停用：「云平台」插件没有在运行' })
})

it('the queue names a request of no card by what it was for', async () => {
  const page = openRequest({ status: 'unknown', title: '选择物体' }, undefined, null)
  await page.click('队列：1 项待确认')
  expect(page.text()).toContain('选择物体')
  expect(page.text()).not.toContain('已删除')
})

it('the queue has a run that made some of its pictures retried, though nothing failed', async () => {
  const page = openRequest({ status: 'completed' }, { message: '已生成 3 张，第 4 张未生成', partial: { made: 3, of: 4 }, request: 'r0' })
  await page.click('队列：1 项有结果')
  expect(page.said()).toContain('重试')
})

it('the queue tells of a request whose card is deleted', async () => {
  const page = openRequest({ status: 'completed' }, undefined, 'deleted')
  await page.click('队列：1 项有结果')
  expect(page.text()).toContain('任务已完成并计费，结果在已删除的卡片上')
})

it('a run that ended on an open request shows once, in its own words, and is made anew only as the person asks', async () => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const message = '已生成 2 张，第 3 张：不确定「云平台」是否收到了这次请求，可能会计费'
  const page = openRequest({ status: 'unknown' }, { message })
  await page.click('队列：1 项待确认')
  expect(page.text().split('可能会计费')).toHaveLength(2)
  expect(page.text()).toContain(message)
  expect(run).not.toHaveBeenCalled()
  await page.click('重新生成')
  expect(run.mock.calls).toEqual([[['n1'], { anew: true }]])
})

it.each<[string, Partial<OpenRequest>, JobStatus, string]>([
  ['still runs', {}, 'running', '刚刚查询，平台仍在运行这个任务'],
  ['is done though its card was deleted', { homeless: true }, 'completed', '任务已完成并计费，撤销删除后可以取回结果'],
])('asks the platform once about a request that %s, and says what it answered', async (_, request, says, text) => {
  const answer = Promise.withResolvers<JobStatus>()
  const check = vi.spyOn(api, 'checkRequest').mockReturnValue(answer.promise)
  const page = openRequest({ checkable: true, ...request })
  await page.click('队列：1 项待确认')
  await page.click('查询平台')
  await page.click('查询平台')
  expect(check.mock.calls).toEqual([['r1']])
  answer.resolve(says)
  await page.settle()
  expect(page.text()).toContain(text)
})

it.each([
  ['重新连接', 'reconnect', { status: 'lost', reconnects: true }, ['r1']],
  ['移出列表', 'dismissRequest', {}, ['r1']],
  ['重新保存', 'saveRequests', { unsaved: true }, []],
] as const)('%s on a request in the queue calls %s', async (way, call, request, args) => {
  const called = vi.spyOn(api, call).mockResolvedValue(undefined)
  const page = openRequest(request)
  await page.click('队列：1 项待确认')
  await page.click(way)
  expect(called.mock.calls).toEqual([args])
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
  ['not while a picture is looked into', 'focus', false],
  ['not while a picture is edited on its own', 'edit', false],
] as const)('the rail offers ＋ to add a node %s', (_, at, offered) => {
  expect(
    rail(at)
      .said()
      .some((name) => name.startsWith('添加')),
  ).toBe(offered)
})

/**
 * The canvas with picture 灯塔 of a recipe that makes `count`, and its run `run`, or with a picture of that recipe for
 * each of the runs `run`, by their nodes; `then` sets its store before it shows.
 */
function queued(count: number, run: RunState | RunState[], then?: (store: Store) => void) {
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 512, height: 512, count },
    { models: [], samplers: [], schedulers: [], controls: [] } as never,
    '灯塔',
  )
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const runs = Array.isArray(run) ? run : [run]
  return rail(
    'canvas',
    {
      document: {
        nodes: Object.fromEntries(runs.map(({ node }) => [node, { id: node, type: IMAGE, position: { x: 0, y: 0 }, params }])),
        edges: {},
      },
      runs,
      // The star row with its 队列 alone, as the kernel's index lists it.
      contributions: {
        entries: [
          { ...app, kind: 'commands', id: 'queue', data: APP_COMMANDS.find((c) => c.id === 'queue') },
          { ...app, kind: 'menus', id: '0', data: { menu: 'star.row', command: 'queue', order: 10 } },
        ],
      },
    },
    then,
  )
}

it.each([
  [4, '×4'],
  [1, null],
])('a queue row of a run that makes %i says how many with a badge: %s', async (count, badge) => {
  const page = queued(count, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 })
  await page.click('队列：1 项生成中')
  expect(/×\d+/.exec(page.text())?.[0] ?? null).toBe(badge)
})

it('a queue row of a run making 4 pictures that an edit step comes after says ×4 while it makes them', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [] }])
  const crop = { id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }
  const page = queued(4, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }, (store) => {
    const node = store.state.doc.nodes.n1!
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...node, params: { ...node.params, steps: [crop] } } } } })
  })
  await page.click('队列：1 项生成中')
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect({ chain: page.text().includes('生成中 1/2'), times: /×\d+/.exec(page.text())?.[0] }).toEqual({ chain: true, times: '×4' })
})

it.each([
  [{ index: 1, count: 2 }, '裁剪 2/2 50%'],
  [{ index: 0, count: 1 }, '裁剪 50%'],
])('a queue row of a run of edit steps at %o names the step it is on, as its card does, and no ×N: %s', async (step, words) => {
  const crop = (id: string) => ({ id, on: true, kind: 'test.edit:crop', version: 1, settings: {} })
  const page = queued(4, { node: 'n1', state: 'running', kind: 'steps', progress: 0.5, step }, (store) => {
    const node = store.state.doc.nodes.n1!
    const named = { kind: 'editSteps', plugin: 'test.edit', id: 'crop', enabled: true, data: { name: '裁剪' } }
    store.set({
      doc: { ...store.state.doc, nodes: { n1: { ...node, params: { ...node.params, steps: [crop('s1'), crop('s2')] } } } },
      contributions: { entries: [...store.state.contributions.entries, named] } as unknown as Store['state']['contributions'],
    })
  })
  await page.click('队列：1 项生成中')
  expect({ words: page.text().includes(words), times: /×\d+/.test(page.text()) }).toEqual({ words: true, times: false })
})

it('the queue closes once its last run has left it', async () => {
  let store: Store | undefined
  const page = queued(1, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }, (s) => (store = s))
  await page.click('队列：1 项生成中')
  await page.settle(() => store?.set({ runs: new Map() }))
  expect(page.text()).not.toContain('队列为空')
})

it('a run that ends under the pointer keeps its row’s place, without actions, until the pointer leaves the queue', async () => {
  let store: Store | undefined
  const runs: RunState[] = [
    { node: 'n1', state: 'running', kind: 'generate', progress: 0.9 },
    { node: 'n2', state: 'queued', kind: 'generate' },
    { node: 'n3', state: 'queued', kind: 'generate' },
  ]
  const names = { n1: '甲', n2: '乙', n3: '丙' }
  const page = queued(1, runs, (s) => {
    store = s
    const nodes = Object.fromEntries(
      Object.entries(s.state.doc.nodes).map(([id, n]) => [id, { ...n, params: { ...n.params, name: names[id as keyof typeof names] } }]),
    )
    s.set({ doc: { ...s.state.doc, nodes } })
  })
  await page.click('队列：1 项生成中，2 项排队中')
  const rows = () => page.said().filter((b) => Object.values(names).includes(b) || b === '取消')
  await page.fire('pointerover', 'queue-rows')
  const next = runs.slice(1).map((r, i) => (i === 0 ? { ...r, state: 'running', progress: 0 } : r) as RunState)
  await page.settle(() => store?.set({ runs: new Map(next.map((r) => [r.node, r])) }))
  const under = { rows: rows(), ended: page.text().includes('已结束') }
  // The pointer comes onto something else. What it was on is gone, so no `pointerout`, by which React tells of a leave.
  await page.tell('pointerover', {})
  expect({ under, left: rows() }).toEqual({
    under: { rows: ['甲', '乙', '取消', '丙', '取消'], ended: true },
    left: ['乙', '取消', '丙', '取消'],
  })
})

it('a run whose picture is deleted under the pointer keeps the picture’s name in its row’s place, as words and no link, until the pointer leaves', async () => {
  let store: Store | undefined
  const runs: RunState[] = [
    { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 },
    { node: 'n2', state: 'queued', kind: 'generate' },
  ]
  const names = { n1: '甲', n2: '乙' }
  const page = queued(1, runs, (s) => {
    store = s
    const nodes = Object.fromEntries(
      Object.entries(s.state.doc.nodes).map(([id, n]) => [id, { ...n, params: { ...n.params, name: names[id as keyof typeof names] } }]),
    )
    s.set({ doc: { ...s.state.doc, nodes } })
  })
  await page.click('队列：1 项生成中，1 项排队中')
  await page.fire('pointerover', 'queue-rows')
  // Deleted, and its run with it.
  await page.settle(() => {
    if (!store) return
    const nodes = Object.fromEntries(Object.entries(store.state.doc.nodes).filter(([id]) => id !== 'n1'))
    store.set({ doc: { ...store.state.doc, nodes }, runs: new Map(runs.slice(1).map((r) => [r.node, r])) })
  })
  const links = page.said().filter((b) => b === '甲' || b === '乙')
  expect({ links, name: page.text().includes('甲已结束'), ended: page.text().includes('已结束') }).toEqual({
    links: ['乙'],
    name: true,
    ended: true,
  })
})

it('a run of a picture with no name is called 未命名 in its queue row, and in its row’s place once it ends under the pointer', async () => {
  let store: Store | undefined
  const page = queued(1, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }, (s) => {
    store = s
    const n1 = s.state.doc.nodes.n1!
    s.set({ doc: { ...s.state.doc, nodes: { n1: { ...n1, params: { ...n1.params, name: '' } } } } })
  })
  await page.click('队列：1 项生成中')
  const running = page.said().includes('未命名')
  await page.fire('pointerover', 'queue-rows')
  await page.settle(() => store?.set({ runs: new Map() }))
  expect({ running, ended: page.said().includes('未命名') && page.text().includes('已结束') }).toEqual({ running: true, ended: true })
})

it('a failed run’s queue row offers 重试 and 移除 as icon buttons, each named by its tip', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' })
  await page.click('队列：1 项失败')
  const row = page.tagged('button').filter((b) => b['aria-label'] === '重试' || b['aria-label'] === '移除')
  expect(row.map((b) => [b['aria-label'], b['data-tip']])).toEqual([
    ['重试', '重试'],
    ['移除', '移除'],
  ])
  expect(page.text()).not.toMatch(/重试|移除/)
})

it.each([
  ['重试', {}, ['n1']],
  ['重试 · US$0.04', { retry: { cost: { amount: 0.04, currency: 'USD' }, places: {} } }, ['n1', 's1', { shown: {} }]],
])('%s in the queue row of steps that failed runs the steps alone, at a price only the one it is of', async (name, offers, ran) => {
  const [run, runSteps] = [vi.spyOn(api, 'run').mockResolvedValue({}), vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)]
  const step = { id: 's1', input: 'a', call: { kind: 'test.edit:crop', version: 1, settings: {} } }
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'steps', message: '「fal」已涨价', step, ...offers })
  await page.click('队列：1 项失败')
  await page.click(name)
  expect([run.mock.calls, runSteps.mock.calls]).toEqual([[], [ran]])
})

it('a failed run’s queue row opens what the engine said in place behind 详情', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', said: 'CUDA out of memory' })
  await page.click('队列：1 项失败')
  const before = page.text().includes('CUDA out of memory')
  await page.click('详情')
  expect({ before, after: page.text().includes('CUDA out of memory') }).toEqual({ before: false, after: true })
})

it('a failed run’s queue row waits for a job its picture lost before, in place of 重试, which would only do that', async () => {
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined as never)
  const openRequests: OpenRequest[] = [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status: 'lost', reconnects: true }]
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '余额不足' }, (store) => store.set({ openRequests }))
  await page.settle()
  await page.click(page.said().find((name) => name.startsWith('队列'))!)
  expect(page.said()).not.toContain('重试')
  await page.click('重新连接')
  expect(reconnect.mock.calls).toEqual([['r1']])
})

it('a failed task on Google Colab offers 移除 in its queue row but no 重试, which would run the card’s own recipe', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '网络已断开，请重试', lane: COLAB_LANE })
  await page.click('队列：1 项失败')
  expect(page.said().filter((b) => b === '重试' || b === '移除')).toEqual(['移除'])
})

const here: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }
it.each<[string, RunState, boolean, string]>([
  ['on this computer’s GPU', here, false, '这台电脑的显卡'],
  ['on the server’s GPU, on a server’s page, not the member’s computer', here, true, '服务器的显卡'],
  ['on Google Colab', { node: 'n1', state: 'queued', kind: 'generate', lane: COLAB_LANE }, false, 'Google Colab'],
  [
    'at a platform, by its name',
    { node: 'n1', state: 'queued', kind: 'generate', lane: { id: 'cloud:g', slots: 2 } },
    false,
    'Google Gemini',
  ],
])('a queue row says where its run waits its turn: %s', async (_, run, server, place) => {
  const gemini = { id: 'gemini', name: 'Google Gemini', plugin: 'g', cloud: true, ready: true }
  const page = queued(1, run, (store) =>
    store.set({ backend: { ...store.state.backend, backends: [gemini] } as never, ...(server && { server: {} as never }) }),
  )
  await page.click(run.state === 'queued' ? '队列：1 项排队中' : '队列：1 项生成中')
  expect(page.text()).toContain(place)
})

it('a queued run’s row says its place in the queue of where it runs', async () => {
  const page = queued(1, { node: 'n1', state: 'queued', kind: 'generate', lane: { id: 'cloud:g', slots: 2 } })
  await page.click('队列：1 项排队中')
  expect(page.text()).toContain('第 1 位')
})

it.each([
  ['its row’s 继续', '继续'],
  ['the queue’s 继续全部', '继续全部'],
])('a run held after a restart says 已暂停 in the queue, with no place in it, and %s lets it go', async (_, button) => {
  const continued = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const page = queued(1, { node: 'n1', state: 'queued', kind: 'generate', paused: true })
  await page.click('队列：1 项已暂停')
  const said = { paused: page.text().includes('已暂停'), place: page.text().includes('第 1 位'), cancel: page.said().includes('全部取消') }
  await page.click(button)
  expect({ said, continued: continued.mock.calls }).toEqual({ said: { paused: true, place: false, cancel: true }, continued: [[['n1']]] })
})

it('清除已中断 clears every run the app was closed on at once, and no other run', async () => {
  const cancelled = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const closedOn = (node: string): RunState => ({ node, state: 'failed', kind: 'generate', message: '已中断', interrupted: true })
  const page = queued(1, [closedOn('n1'), closedOn('n2'), { node: 'n3', state: 'failed', kind: 'generate', message: '显存不足' }])
  // The runs the app was closed on did not fail, and are not counted as failures.
  await page.click('队列：1 项失败')
  await page.click('清除已中断')
  expect(cancelled.mock.calls).toEqual([['n1'], ['n2']])
})

it('a run stopped on an edit step that still cannot run names the step and offers 编辑 on it, not 重试', async () => {
  vi.useFakeTimers()
  const asset = `${'a'.repeat(64)}.png`
  const upscale = { id: 's2', on: true, kind: 'test.steps:upscale', version: 1, settings: {} }
  const call = { kind: upscale.kind, version: 1, settings: {} }
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's2', costs: [], blocker: '显存不足', cause: 'refused' }])
  let store: Store | undefined
  const run: RunState = { node: 'n1', state: 'failed', kind: 'steps', message: '显存不足', step: { id: 's2', input: asset, call } }
  const page = queued(1, run, (s) => {
    store = s
    const node = s.state.doc.nodes.n1!
    const result = { asset, width: 512, height: 512 }
    const named = { kind: 'editSteps', plugin: 'test.steps', id: 'upscale', enabled: true, data: { name: '放大' } }
    s.set({
      doc: { ...s.state.doc, nodes: { n1: { ...node, params: { ...node.params, results: [result], steps: [upscale] } } } },
      contributions: { entries: [...s.state.contributions.entries, named] } as unknown as Store['state']['contributions'],
    })
  })
  await page.click('队列：1 项失败')
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.said()
  await page.click('编辑')
  expect({ line: page.text().includes('「放大」不支持：显存不足'), retry: said.includes('重试'), asked: store?.state.editNode }).toEqual({
    line: true,
    retry: false,
    asked: { node: 'n1', step: 's2' },
  })
})

it('with a failed run, the red ✦ says on its tip how many runs failed', () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' })
  const star = page.tagged('button').find((b) => b.class?.split(' ').includes('star'))
  expect([star?.class?.split(' ').includes('bad'), star?.['data-tip']]).toEqual([true, '页面：1 个运行失败'])
})

it('a run the app was closed on leaves the ✦ unmarked, as it did not fail', () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '已中断：应用关闭时还在生成', interrupted: true })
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

it('a page just imported shows the Agent’s receipt for the turn last asked, beside what the project lacks', () => {
  imported()
  const receipt: Receipt = {
    turn: 't1',
    label: 'Agent：画一只猫',
    at: 0,
    outcome: 'done',
    reply: '',
    entries: [],
    total: [],
    counts: { created: 1, changed: 0, generated: 0 },
    wrote: true,
  }
  const page = rail('canvas', {}, (store) =>
    store.set({
      agent: { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [receipt] } as never,
      agentPrompts: [{ turn: 't1', text: '画一只猫' }],
      agentLine: true,
    }),
  )
  expect([page.text().includes('已导入「示例项目」'), page.said().includes('撤销这一轮')]).toEqual([true, true])
})

it.each([
  ['shows on the canvas', 'canvas', {}, true],
  ['hides while a picture is looked into', 'focus', {}, false],
  ['hides while a picture is edited', 'edit', {}, false],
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
    { models: [{ id: 'm', backend: 'b' }], backends: [{ id: 'b', ready: true }], runsOn: {} },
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

it.each<[string, (page: ReturnType<typeof mount>, store: Store, view: View) => Promise<void>]>([
  [
    'the page comes back to the canvas from 设置, opened from it',
    async (page, store) => {
      await page.click('设置')
      await page.settle(() => store.set({ place: CANVAS }))
    },
  ],
  ['the project page opens or closes', (page, store) => page.settle(() => store.set({ home: true }))],
  ['a picture is edited', (page, store) => page.settle(() => store.set({ edited: { node: 'n1', step: null } }))],
  ['a picture is looked into', (page, _, view) => page.settle(() => view.setOpen({ node: 'n1', depth: 1 } as Open))],
])('the unfolded ✦ row folds once %s', async (_, leave) => {
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const at: { store?: Store; view?: View } = {}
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
      Object.assign(at, { store, view })
      return corners(store, view)
    },
  )
  const unfolded = () => page.tagged('button').find((b) => b['aria-label'] === '页面')?.['aria-expanded']
  await page.click('页面')
  const before = unfolded()
  await leave(page, at.store!, at.view!)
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

it('returns to the Projects Home page from the visible 项目 button and hides canvas clusters while home is open', async () => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  expect(page.said()).toContain('项目')
  expect(page.said()).toEqual(expect.arrayContaining(['画布', '剧本', '分镜']))
  await page.click('项目')
  expect(store?.state.home).toBe(true)
  expect(page.said().some((name) => name.startsWith('添加'))).toBe(false)
  expect(page.said()).not.toContain('剧本')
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

it('offers no other page until the camera is back from the projects', async () => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  const flying = (library: boolean) => page.settle(() => store?.set({ focus: { ...store.state.focus, library } }))
  const offered = () => page.said().filter((name) => name === '项目' || name === '剧本')
  await flying(true)
  const before = offered()
  await flying(false)
  expect([before, offered()]).toEqual([[], ['项目', '剧本']])
})

it('switches to 剧本 from the canvas view tabs and hides canvas-only clusters while keeping the corner star', async () => {
  let store: Store | undefined
  const page = rail('canvas', {}, (s) => (store = s))
  await page.click('剧本')
  expect(store?.state.workspace).toBe('script')
  expect(page.said().some((name) => name.startsWith('添加'))).toBe(false)
  expect(page.said()).toContain('页面')
})
