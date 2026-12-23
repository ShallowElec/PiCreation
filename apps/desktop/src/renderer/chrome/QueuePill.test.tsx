import type { RunState, Session } from '@picreation/kernel/shared/api'
import { COLAB_LANE } from '@picreation/kernel/shared/calls/colab'
import { emptyEpisode, filmEdit, filmPlace, FIRST_CUT, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { emptyCut, type StoredCut } from '@picreation/kernel/shared/timeline'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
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
    runs,
    contributions: { entries: [] },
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

it.each<[string, object[], (string | undefined)[]]>([
  ['nothing with nothing in the queue', [], []],
  ['how many run and wait', [RUNNING, WAITING], ['生成中 2', '1 项生成中，1 项排队中']],
  ['what goes on before what is held or failed', [WAITING, HELD, FAILED], ['生成中 1', '1 项排队中，1 项已暂停，1 项失败']],
  ['what is held, once nothing goes on', [HELD, HELD, FAILED], ['已暂停 2', '2 项已暂停，1 项失败']],
  ['what failed, once that is all', [FAILED, CLOSED_ON], ['失败 1', '1 项失败，1 项已中断']],
  ['what the app was closed on, which did not fail', [CLOSED_ON], ['已中断 1', '1 项已中断']],
])('says in the header %s', (_, runs, said) => {
  const shown = queued(
    1,
    runs.map((run, i) => ({ ...run, node: `n${i}` }) as RunState),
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

it.each([
  ['its row’s 继续', '继续'],
  ['the queue’s 继续全部', '继续全部'],
])('a run held after a restart says 已暂停 in the queue, with no place in it, and %s lets it go', async (_, button) => {
  const continued = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const page = queued(1, { node: 'n1', state: 'queued', kind: 'generate', paused: true })
  await page.click('已暂停 1')
  const said = { paused: page.text().includes('已暂停'), place: page.text().includes('第 1 位'), cancel: page.said().includes('全部取消') }
  await page.click(button)
  expect({ said, continued: continued.mock.calls }).toEqual({ said: { paused: true, place: false, cancel: true }, continued: [[['n1']]] })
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
    asked: { node: 'n1', step: 's2' },
  })
})
