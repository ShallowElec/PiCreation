import type { OpenRequest, RunState, Session } from '@picreation/kernel/shared/api'
import { COLAB_LANE } from '@picreation/kernel/shared/calls/colab'
import { emptyEpisode, filmEdit, filmPlace, FIRST_CUT, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { emptyCut, type StoredCut } from '@picreation/kernel/shared/timeline'
import type { JobStatus } from '@picreation/plugin-api'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { noteStepChecks } from '../canvas/stepState'
import { makePicture } from '../film/assemble'
import { Store, type Workspace } from '../store'
import { newShot } from '../storyboard/draft'
import { QueuePill } from './QueuePill'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The fake DOM has no layout to open a menu by.
vi.mock('../popover', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

afterEach(() => vi.restoreAllMocks())

/** The first cut of an episode once somebody has left only the shot s1 in it. */
const ONLY_S1 = storedCut({ ...emptyCut(FIRST_CUT), clips: [{ ...makePicture(24), id: 'k1', shotId: 's1' }] })

/**
 * The header's queue on project 灯塔 with `cards`, each a picture called after its id, of the shot given, and `runs`. Its
 * episode has the shots s1 and s2, and the cut `cut`.
 */
function queue(cards: Record<string, object>, runs: RunState[], then: (store: Store) => void = () => undefined, cut: StoredCut = ONLY_S1) {
  const episode = emptyEpisode('episode', '第 1 集')
  episode.story.shots = ['s1', 's2'].map((id) => ({ ...newShot({ action: id }), id }))
  episode.cuts = [cut]
  const film = { ...readFilm({}).film, episodes: [episode] }
  const nodes = [
    ...filmEdit(readFilm({}).film, film, {}, 1).put.map(({ id, params }) => ({ id, type: filmPlace(id)!.type, params })),
    ...Object.entries(cards).map(([id, params]) => ({
      id,
      type: IMAGE,
      params: { name: id, recipe: null, results: [], current: 0, size: 320, ...params },
    })),
  ]
  const session = {
    documentId: 'document',
    document: { nodes: Object.fromEntries(nodes.map((node) => [node.id, { ...node, position: { x: 0, y: 0 } }])), edges: {} },
    project: { name: '灯塔', dir: '/projects/lighthouse' },
    rev: 0,
    runs,
    contributions: { entries: [] },
    plugins: { plugins: [] },
    backend: { models: [], backends: [], runsOn: {} },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run', 'own'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  then(store)
  return mount(<QueuePill store={store} film={openFilm(film, { cuts: {} })} />)
}

/** The queue with a picture 灯塔 for each of `run`, of a recipe that makes `count`. */
function queued(count: number, run: RunState | RunState[], then?: (store: Store) => void) {
  const recipe = defaultRecipe(
    { model: 'm', tier: '', width: 512, height: 512, count },
    { models: [], samplers: [], schedulers: [], controls: [] } as never,
    '灯塔',
  )
  const runs = Array.isArray(run) ? run : [run]
  return queue(Object.fromEntries(runs.map(({ node }) => [node, { name: '灯塔', recipe, steps: [], outputs: {} }])), runs, then)
}

const RUNNING = { state: 'running', kind: 'generate', progress: 0.5 } as const
const WAITING = { state: 'queued', kind: 'generate' } as const
const HELD = { ...WAITING, paused: true } as const
const FAILED = { state: 'failed', kind: 'generate', message: '显存不足' } as const
const CLOSED_ON = { ...FAILED, interrupted: true } as const

it.each<[string, object[], (string | undefined)[], ...OpenRequest['status'][]]>([
  ['nothing with nothing in the queue', [], []],
  ['how many run and wait', [RUNNING, WAITING], ['生成中 2', '1 项生成中，1 项排队中']],
  ['what goes on before what is held or failed', [WAITING, HELD, FAILED], ['生成中 1', '1 项排队中，1 项已暂停，1 项失败']],
  ['what is held, once nothing goes on', [HELD, HELD, FAILED], ['已暂停 2', '2 项已暂停，1 项失败']],
  ['what failed, once that is all', [FAILED, CLOSED_ON], ['失败 1', '1 项失败，1 项已中断']],
  ['what the app was closed on, which did not fail', [CLOSED_ON], ['已中断 1', '1 项已中断']],
  ['what may cost money, before what is held', [HELD], ['待确认 1', '1 项已暂停，1 项待确认，1 项有结果'], 'lost', 'expired'],
  ['the run, not its request, while that goes on', [RUNNING], ['生成中 1', '1 项生成中，1 项待确认'], 'unknown'],
  ['what became of a request, once that is all', [], ['有结果 1', '1 项有结果'], 'completed'],
  ['a run that ended on a listed request once', [{ ...CLOSED_ON, request: 'r0' }], ['待确认 1', '1 项待确认'], 'lost'],
])('says in the header %s', (_, runs, said, ...requests) => {
  const shown = queued(
    1,
    runs.map((run, i) => ({ ...run, node: `n${i}` }) as RunState),
    (store) => store.set({ openRequests: requests.map((status, i) => ({ id: `r${i}`, title: '生成', at: 1, status })) }),
  ).tagged('button')
  expect(shown.flatMap((b) => [b['aria-label'], b['aria-description']])).toEqual(said)
})

it.each<[string, Workspace, string | undefined, Partial<Record<'workspace' | 'focusShot' | 'showNode', string | null>>]>([
  ['selects its shot on 分镜', 'board', 's2', { workspace: 'board', focusShot: 's2', showNode: null }],
  ['selects its shot on 剪辑', 'edit', 's1', { workspace: 'edit', focusShot: 's1', showNode: null }],
  ['shows its card on the canvas from 剪辑 when the cut has not its shot', 'edit', 's2', { workspace: 'canvas', showNode: '灯塔' }],
  ['shows its card on the canvas from 分镜 when it is no shot’s', 'board', undefined, { workspace: 'canvas', showNode: '灯塔' }],
  ['shows its card on the canvas from 剧本', 'script', 's1', { workspace: 'canvas', showNode: '灯塔' }],
  ['shows its card on the canvas', 'canvas', 's1', { workspace: 'canvas', showNode: '灯塔' }],
])('a press on a row %s', async (_, workspace, shotId, then) => {
  let store: Store | undefined
  const page = queue({ 灯塔: shotId ? { shotId } : {} }, [{ node: '灯塔', ...RUNNING }], (s) => {
    store = s
    s.set({ workspace })
  })
  await page.click('生成中 1')
  await page.click('灯塔')
  await page.settle()
  expect(store?.state).toMatchObject(then)
})

it('a press on a row selects its shot on 剪辑 while the cut is the storyboard, as nobody has edited it', async () => {
  let store: Store | undefined
  const opened = (s: Store) => (store = s).set({ workspace: 'edit' })
  const page = queue({ 灯塔: { shotId: 's2' } }, [{ node: '灯塔', ...RUNNING }], opened, emptyCut(FIRST_CUT))
  await page.click('生成中 1')
  await page.click('灯塔')
  await page.settle()
  expect(store?.state).toMatchObject({ workspace: 'edit', focusShot: 's2' })
})

it.each([
  [4, '×4'],
  [1, null],
])('a queue row of a run that makes %i says how many with a badge: %s', async (count, badge) => {
  const page = queued(count, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 })
  await page.click('生成中 1')
  expect(/×\d+/.exec(page.text())?.[0] ?? null).toBe(badge)
})

it('a queue row of the rest of a run held after a restart says how many pictures that makes, and about what they cost', async () => {
  const page = queued(3, { ...HELD, node: 'n1', partial: { made: 1, of: 3 }, cost: { amount: 1.2, currency: 'USD' } })
  await page.click('已暂停 1')
  expect([/×\d+/.exec(page.text())?.[0], page.text().includes('约 US$1.20')]).toEqual(['×2', true])
})

it('a queue row of a run making 4 pictures that an edit step comes after says ×4 while it makes them', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [] }])
  const crop = { id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }
  const page = queued(4, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }, (store) => {
    const node = store.state.doc.nodes.n1!
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...node, params: { ...node.params, steps: [crop] } } } } })
  })
  await page.click('生成中 1')
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect({ chain: page.text().includes('生成中 1/2'), times: /×\d+/.exec(page.text())?.[0] }).toEqual({ chain: true, times: '×4' })
})

it.each([
  [{ id: 's2', index: 1, count: 2 }, '裁剪 2/2 50%'],
  [{ id: 's1', index: 0, count: 1 }, '裁剪 50%'],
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
  await page.click('生成中 1')
  expect({ words: page.text().includes(words), times: /×\d+/.test(page.text()) }).toEqual({ words: true, times: false })
})

it('the queue closes once its last run has left it', async () => {
  let store: Store | undefined
  const page = queued(1, { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }, (s) => (store = s))
  await page.click('生成中 1')
  await page.settle(() => store?.set({ runs: new Map() }))
  expect(page.text()).toBe('')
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
  await page.click('生成中 3')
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
  await page.click('生成中 2')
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
  await page.click('生成中 1')
  const running = page.said().includes('未命名')
  await page.fire('pointerover', 'queue-rows')
  await page.settle(() => store?.set({ runs: new Map() }))
  expect({ running, ended: page.said().includes('未命名') && page.text().includes('已结束') }).toEqual({ running: true, ended: true })
})

it('a failed run’s queue row offers 重试 and 移除 as icon buttons, each named by its tip', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' })
  await page.click('失败 1')
  const row = page.tagged('button').filter((b) => b['aria-label'] === '重试' || b['aria-label'] === '移除')
  expect(row.map((b) => [b['aria-label'], b['data-tip']])).toEqual([
    ['重试', '重试'],
    ['移除', '移除'],
  ])
  expect(page.text()).not.toMatch(/重试|移除/)
})

it.each([
  ['重试', {}, ['n1']],
  ['重试', { until: 's2' }, ['n1', 's2']],
  [
    '重试 · US$0.04',
    { until: 's2', retry: { cost: { amount: 0.04, currency: 'USD' }, places: {} } },
    ['n1', 's1', { shown: { s1: { places: {}, cost: [{ amount: 0.04, currency: 'USD' }] } } }],
  ],
])('%s in the queue row of steps that failed (%j) runs the steps alone, at a price only the one it is of', async (name, offers, ran) => {
  const [run, runSteps] = [vi.spyOn(api, 'run').mockResolvedValue({}), vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)]
  const step = { id: 's1', input: 'a', call: { kind: 'test.edit:crop', version: 1, settings: {} } }
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'steps', message: '「fal」已涨价', step, ...offers })
  await page.click('失败 1')
  await page.click(name)
  await page.settle()
  expect([run.mock.calls, runSteps.mock.calls]).toEqual([[], [ran]])
})

it('重试 of a generation that stopped on its price pays that and no more in the queue row, though it has edit steps', async () => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const cost = { amount: 2.4, currency: 'USD' }
  const failed = { node: 'n1', state: 'failed', kind: 'generate', message: '重试约 US$2.40', retry: { cost, places: {} } } as const
  const page = queued(1, failed, (store) => {
    const n1 = store.state.doc.nodes.n1!
    const steps = [{ id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }]
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...n1, params: { ...n1.params, steps } } } } })
    noteStepChecks(store.state.contributions.entries, 'n1', '', [{ id: 's1', costs: [cost], shown: {} }], true)
  })
  await page.click('失败 1')
  await page.click('重试 · US$2.40')
  await page.settle()
  expect(run.mock.calls).toEqual([[['n1'], { prices: { n1: { cost } } }]])
})

it.each<[string, string, string, OpenRequest[]]>([
  ['重试 · US$0.04', 'the queue row of steps that failed', '失败 1', []],
  [
    '重新生成 · US$0.04',
    'the row of a request that steps ended on',
    '待确认 1',
    [{ id: 'r1', title: '抠图', node: 'n1', kind: 'steps', at: 1, status: 'unknown' }],
  ],
])('%s in %s carries the price it names', async (name, _, header, openRequests) => {
  vi.useFakeTimers()
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const cost = [{ amount: 0.04, currency: 'USD' }]
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: cost, shown: {} }])
  const request = openRequests[0]?.id
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'steps', message: '显存不足', ...(request && { request }) }, (store) => {
    const n1 = store.state.doc.nodes.n1!
    const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }]
    const params = { ...n1.params, results, steps: [{ id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }] }
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...n1, params } } }, openRequests })
  })
  await page.click(header)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  await page.click(name)
  await page.settle()
  expect(runSteps.mock.calls).toEqual([['n1', null, { shown: { s1: { places: {}, cost } } }]])
})

it.each<[string, string, string, OpenRequest[]]>([
  ['the queue row of a generation that failed', '重试 2 张 · US$0.12', '失败 1', []],
  [
    'the row of a request that a generation ended on',
    '重新生成 · US$0.12',
    '待确认 1',
    [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status: 'unknown' }],
  ],
])('%s names what making its 2 pictures again and the edit step after them cost: %s', async (_, name, header, openRequests) => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [cost] }])
  const page = queued(2, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', request: 'r1' }, (store) => {
    const n1 = store.state.doc.nodes.n1!
    const steps = [{ id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }]
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...n1, params: { ...n1.params, steps } } } }, openRequests })
  })
  await page.click(header)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.tagged('button').some((b) => String(b['aria-label']).startsWith(name)) || page.said().includes(name)).toBe(true)
})

it.each<[string, string, OpenRequest[]]>([
  ['重试 · US$0.08', '失败 1', []],
  ['重新生成 · US$0.08', '待确认 1', [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status: 'unknown' }]],
])(
  '%s in the queue carries that, though dearer steps are in and it waits for what the picture costs',
  async (name, header, openRequests) => {
    vi.useFakeTimers()
    const usd = (amount: number) => ({ amount, currency: 'USD' })
    const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
    const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.04) })
    const checkSteps = vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [usd(0.04)], shown: {} }])
    const request = openRequests[0]?.id
    let store: Store | undefined
    const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', ...(request && { request }) }, (s) => {
      store = s
      const n1 = s.state.doc.nodes.n1!
      const steps = [{ id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }]
      s.set({ doc: { ...s.state.doc, nodes: { n1: { ...n1, params: { ...n1.params, steps } } } }, openRequests })
    })
    await page.click(header)
    await page.settle(() => vi.advanceTimersByTime(400))
    check.mockReturnValue(new Promise(() => undefined))
    checkSteps.mockResolvedValue([{ id: 's1', costs: [usd(0.4)], shown: {} }])
    const model = {
      id: 'm',
      name: 'm',
      backend: 'c',
      tiers: [],
      capabilities: [],
      prices: [{ ...usd(0.4), tier: '', per: 'run' as const }],
    }
    await page.settle(() => store?.set({ backend: { ...store.state.backend, models: [model] } }))
    await page.settle(() => vi.advanceTimersByTime(400))
    vi.useRealTimers()
    await page.click(name)
    await page.settle()
    const { shown, prices } = run.mock.lastCall?.[1] ?? {}
    expect({ shown, prices }).toEqual({
      shown: { n1: { s1: { places: {}, cost: [usd(0.04)] } } },
      prices: { n1: { cost: usd(0.04) } },
    })
  },
)

it('a failed run’s queue row opens what the engine said in place behind 详情', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', detail: 'CUDA out of memory' })
  await page.click('失败 1')
  const before = page.text().includes('CUDA out of memory')
  await page.click('详情')
  expect({ before, after: page.text().includes('CUDA out of memory') }).toEqual({ before: false, after: true })
})

it('a failed run’s queue row waits for a job its picture lost before, in place of 重试, which would only do that', async () => {
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined as never)
  const openRequests: OpenRequest[] = [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status: 'lost', reconnects: true }]
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '余额不足' }, (store) => store.set({ openRequests }))
  await page.click('待确认 1')
  expect(page.said()).not.toContain('重试')
  await page.click('重新连接')
  expect(reconnect.mock.calls).toEqual([['r1']])
})

it('a failed task on Google Colab offers 移除 in its queue row but no 重试, which would run the card’s own recipe', async () => {
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '网络已断开，请重试', lane: COLAB_LANE })
  await page.click('失败 1')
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
  await page.click('生成中 1')
  expect(page.text()).toContain(place)
})

it('a queued run’s row says its place in the queue of where it runs', async () => {
  const page = queued(1, { node: 'n1', state: 'queued', kind: 'generate', lane: { id: 'cloud:g', slots: 2 } })
  await page.click('生成中 1')
  expect(page.text()).toContain('第 1 位')
})

it('a run that asks the person says 等待确认 in the queue, with no share done', async () => {
  const page = queued(1, { ...here, phase: '等待确认', asking: true })
  await page.click('生成中 1')
  expect([page.text().includes('等待确认'), page.text().includes('%')]).toEqual([true, false])
})

it('a run whose engine does not answer the stop says so in the queue, and its row restarts the engine', async () => {
  const restarted = vi.spyOn(api, 'restartEngine').mockResolvedValue(undefined)
  const page = queued(1, { ...here, stopping: true, unanswered: true })
  await page.click('生成中 1')
  expect([page.text().includes('引擎还没有停止'), page.text().includes('%')]).toEqual([true, false])
  await page.click('重新启动引擎：引擎中的其他任务也会中断')
  expect(restarted).toHaveBeenCalledOnce()
})

it.each([
  ['its row’s 继续', '继续'],
  ['the queue’s 继续全部', '继续全部'],
])('a run held after a restart says 已暂停 in the queue, with no place in it, and %s lets it go', async (_, button) => {
  const continued = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  // As one an agent started, which was held to no price then: its row says it, and the press carries it.
  const price = { cost: { amount: 0.04, currency: 'USD' } }
  const page = queued(1, { node: 'n1', state: 'queued', kind: 'generate', paused: true, ...price, asks: { price, steps: {} } })
  await page.click('已暂停 1')
  const said = { paused: page.text().includes('已暂停'), place: page.text().includes('第 1 位'), cancel: page.said().includes('全部取消') }
  await page.click(button)
  expect({ said, continued: continued.mock.calls }).toEqual({
    said: { paused: true, place: false, cancel: true },
    continued: [[['n1'], { prices: { n1: price } }]],
  })
})

it('a run held after a restart says in the queue that nobody knows what it costs', async () => {
  const page = queued(1, { ...HELD, node: 'n1', unpriced: true })
  await page.click('已暂停 1')
  expect(page.text()).toContain('价格未知')
})

it('清除已中断 clears every run the app was closed on at once, and no other run', async () => {
  const cancelled = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const closedOn = (node: string): RunState => ({ node, state: 'failed', kind: 'generate', message: '已中断', interrupted: true })
  const page = queued(1, [closedOn('n1'), closedOn('n2'), { node: 'n3', state: 'failed', kind: 'generate', message: '显存不足' }])
  // The runs the app was closed on did not fail, and are not counted as failures.
  await page.click('失败 1')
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
  await page.click('失败 1')
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.said()
  await page.click('编辑')
  await page.settle()
  expect({ line: page.text().includes('「放大」不支持：显存不足'), retry: said.includes('重试'), asked: store?.state.editNode }).toEqual({
    line: true,
    retry: false,
    asked: { node: 'n1', state: 's2' },
  })
})

/** The queue with card `n1`, whose last run ended as `ended`, and request `r1`, on card `node`. */
function openRequest(request: Partial<OpenRequest>, ended?: Partial<RunState>, node: string | null = 'n1') {
  const run = { node: 'n1', state: 'failed', kind: 'generate', interrupted: true, request: 'r1', ...ended } as RunState
  const open = { id: 'r1', title: '生成', ...(node === null ? {} : { node }), platform: '云平台', at: 1, status: 'stopped', ...request }
  return queue({ n1: { name: '灯塔' } }, ended ? [run] : [], (store) => store.set({ openRequests: [open as OpenRequest] }))
}

const PAGE = 'https://cloud.example/jobs'

it.each<[string, Partial<OpenRequest>, string, string, string[]]>([
  [
    'whose answer never came',
    { status: 'unknown', page: PAGE },
    '待确认 1',
    '不确定「云平台」是否收到了这次请求，可能会计费',
    ['打开平台', '移出列表'],
  ],
  [
    'lost, whose card is there',
    { status: 'lost', reconnects: true, checkable: true, page: PAGE },
    '待确认 1',
    '与「云平台」的连接中断，任务可能已经完成并计费',
    ['重新连接', '移出列表'],
  ],
  [
    'whose result is made and paid for but not stored',
    { status: 'lost', reconnects: true, checkable: true, unfetched: true, page: PAGE },
    '待确认 1',
    '任务已完成并计费，结果还没有保存到项目',
    ['取回结果', '移出列表'],
  ],
  [
    'charged for with nothing made',
    { status: 'lost', reconnects: true, checkable: true, empty: 'charged', cost: { amount: 0.2, currency: 'USD' }, page: PAGE },
    '待确认 1',
    '「云平台」已计费 US$0.20，但没有给出结果',
    ['取回结果', '移出列表'],
  ],
  [
    'with nothing made, which may be charged for',
    { status: 'unknown', empty: 'unsure', page: PAGE },
    '待确认 1',
    '「云平台」没有给出结果，可能已经计费',
    ['打开平台', '移出列表'],
  ],
  [
    'of someone who may not open the project any more',
    { status: 'lost', by: '小红', page: PAGE },
    '待确认 1',
    '由 小红 提交',
    ['打开平台', '移出列表'],
  ],
  ['being cancelled', { status: 'cancelling' }, '待确认 1', '正在等待「云平台」确认取消', []],
  [
    'cancelled, which the platform can be asked about',
    { checkable: true, page: PAGE },
    '待确认 1',
    '已停止等待，「云平台」上的任务可能仍会计费',
    ['查询平台', '移出列表'],
  ],
  [
    'cancelled, whose result was made and paid for by then',
    { checkable: true, unfetched: true, page: PAGE },
    '待确认 1',
    '任务已完成并计费，结果还没有保存到项目',
    ['查询平台', '移出列表'],
  ],
  [
    'cancelled, of which only the platform’s own page tells',
    { page: PAGE },
    '待确认 1',
    '已停止等待，「云平台」上的任务可能仍会计费',
    ['打开平台', '移出列表'],
  ],
  ['done all the same', { status: 'completed' }, '有结果 1', '任务已完成并计费，结果已保存到「灯塔」', ['查看', '移出列表']],
  [
    'done, for an edit step',
    { status: 'made', title: '指令编辑' },
    '有结果 1',
    '任务已完成并计费，再次运行「指令编辑」时直接使用结果',
    ['移出列表'],
  ],
  ['done, whose result its platform no longer has', { status: 'expired' }, '有结果 1', '任务已完成并计费，但结果已无法取回', ['移出列表']],
  ['that made nothing', { status: 'failed' }, '有结果 1', '「云平台」上的任务失败，没有生成结果', ['移出列表']],
  ['not on disk', { unsaved: true }, '待确认 1', '这条记录还没有保存', ['重新保存', '移出列表']],
])('the queue tells of a request %s, with the one way on', async (_, request, word, text, ways) => {
  const page = openRequest(request)
  await page.click(word)
  expect(page.text()).toContain(text)
  const offered = [...page.said(), ...page.links().map((link) => link.name)]
  const known = ['重新保存', '重新连接', '取回结果', '查询平台', '打开平台', '重新生成', '查看', '移出列表']
  expect(known.filter((way) => offered.includes(way))).toEqual(ways)
})

it.each<[string, OpenRequest['status'], string]>([
  ['待确认', 'unknown', '待确认 1'],
  ['未花费', 'failed', '失败 1'],
])('the queue says of what was spent %s beside a request that is %s', async (text, status, pill) => {
  const openRequests: OpenRequest[] = [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status }]
  const page = queued(1, { node: 'n1', state: 'failed', kind: 'generate', message: '余额不足' }, (store) => store.set({ openRequests }))
  await page.click(pill)
  expect(page.text()).toContain(`本项目已花费${text}`)
})

it.each<[string, Partial<OpenRequest>]>([
  ['约 ¥2.00', { cost: { amount: 2, currency: 'CNY' } }],
  ['价格未知', {}],
])('the queue shows what an open request may cost: %s', async (text, request) => {
  const page = openRequest(request)
  await page.click('待确认 1')
  expect(page.text()).toContain(text)
})

it.each<[string, Partial<OpenRequest>]>([
  ['重新连接', { status: 'lost', reconnects: true, checkable: true, away: true }],
  ['查询平台', { checkable: true, away: true }],
])('%s is greyed in the queue while the platform’s plugin is off, which its tip says', async (way, request) => {
  const page = openRequest(request)
  await page.click('待确认 1')
  const button = page.tagged('button').find((b) => b['aria-label'] === way)
  expect(button).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '已停用：「云平台」插件没有在运行' })
})

it('the queue names a request of no card by what it was for', async () => {
  const page = openRequest({ status: 'unknown', title: '选择物体' }, undefined, null)
  await page.click('待确认 1')
  expect(page.text()).toContain('选择物体')
  expect(page.text()).not.toContain('已删除')
})

it.each<[string, string, string, Partial<RunState>]>([
  ['that made some of its pictures', '重试', '已中断 1', { partial: { made: 3, of: 4 }, request: undefined }],
  ['of steps that left some out', '继续', '已中断 1', { kind: 'steps', request: undefined }],
  ['whose result is gone', '重新生成：提交新的任务，会再次计费', '失败 1', { code: 'expired', interrupted: undefined, request: undefined }],
  ['whose request was taken off the list', '重试：提交新的任务，会再次计费', '失败 1', { interrupted: undefined, request: 'r0' }],
])('the queue has a run %s made anew by 「%s」', async (_, button, word, ended) => {
  const page = openRequest({ status: 'completed' }, { message: '第 4 张未生成', ...ended })
  await page.click(word)
  expect(page.said()).toContain(button)
})

it('the queue tells of a request whose card is deleted', async () => {
  const page = openRequest({ status: 'completed' }, undefined, 'deleted')
  await page.click('有结果 1')
  expect(page.text()).toContain('任务已完成并计费，结果在已删除的卡片上')
})

it('a run that ended on an open request shows once, in its own words, and is made anew only as the person asks', async () => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const message = '已生成 2 张，第 3 张：不确定「云平台」是否收到了这次请求，可能会计费'
  const page = openRequest({ status: 'unknown' }, { message })
  await page.click('待确认 1')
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
  await page.click('待确认 1')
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
  await page.click('待确认 1')
  await page.click(way)
  expect(called.mock.calls).toEqual([args])
})
