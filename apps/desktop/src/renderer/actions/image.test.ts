import type { BackendInfo, RunState, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, fitChange, IMAGE, PROMPT, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { pictureFootprint } from '@picreation/kernel/shared/layout'
import type { NamedPlace, Offer, ShownPrice } from '@picreation/kernel/shared/places'
import { callOf, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { TEXT } from '@picreation/kernel/shared/text'
import { createElement } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { api } from '../bridge'
import { recipeStop } from '../canvas/CardControls'
import { useDrawn, variantOf, type SaidCost, type SaidCosts } from '../canvas/prices'
import { noteStepChecks, offerOf, stepChecksKey } from '../canvas/stepState'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { dismiss, toast } from '../toast'
import { storyOf } from '../storyboard/fakeStory'
import { dropFiles, endsInEdit, register } from '../unsaved'
import {
  applyFix,
  cancelRuns,
  continueRuns,
  createPicture,
  createSweep,
  createVariant,
  modelRecipe,
  newRecipe,
  patchDraft,
  pictureEdit,
  retryPicture,
  retrySteps,
  run,
  runAnew,
  runDraft,
  runSteps,
  runWithModels,
  stopRun,
  type Draft,
} from './image'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(), dismiss: vi.fn() }))

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = (id: string) => ({ id, name: id, backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] })
const backend = {
  models: [model('a'), model('b'), model('c')],
  runsOn: {},
  backends: [{ id: 'local', name: '本地', plugin: 'p', ready: true, offers }],
} as unknown as BackendInfo

it('a picture edit includes its shared prompt among the model input sockets', () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const session = {
    document: {
      nodes: {
        p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '灯塔', recipe, results: [], current: 0, size: 256 } },
        t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '片段', text: '雾中' } },
      },
      edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
    },
    rev: 0,
    runs: [],
    backend,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  expect(pictureEdit(store, 'p').inputs?.(store.state.doc)).toEqual([PROMPT])
})

it('compared with several models, each picture’s recipe refers only to its own model', async () => {
  // Imported with model `a`, which the recipe names by the file the other tool used.
  const recipe: Recipe = {
    ...defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔'),
    refs: [{ kind: 'model', name: 'a.safetensors' }],
  }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [],
    backend,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q', 'r'] }, rev: 1 })

  await runWithModels(store, 'p', [
    { model: 'b', tier: 'high' },
    { model: 'c', tier: 'high' },
  ])
  const { nodes } = execute.mock.calls[0]?.[0].args as { nodes: { params: ImageParams }[] }
  expect(nodes.map(({ params }) => [params.recipe?.model, params.recipe?.refs])).toEqual([
    ['b', []],
    ['c', []],
  ])
})

const unstored = "ENOSPC: no space left on device, open 'x'"
/** Pictures `p`, whose mask could not be stored, `q`, which it feeds, `r`, which that feeds, and `s`; `ran` says what started. */
async function masked() {
  vi.mocked(toast).mockClear()
  onTestFinished(() => void dropFiles())
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const params: ImageParams = { name: '', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const nodes = Object.fromEntries(
    Object.entries({ p: '灯塔', q: '海边', r: '渡轮', s: '沙漠' }).map(([id, name]) => [
      id,
      { id, type: IMAGE, position: { x: 0, y: 0 }, params: { ...params, name } },
    ]),
  )
  const feeds = (from: string, to: string) => [
    from + to,
    { id: from + to, from: { node: from, port: 'image' }, to: { node: to, port: 'init' } },
  ]
  const session = {
    document: { nodes, edges: Object.fromEntries([feeds('q', 'r'), feeds('p', 'q')]) },
    rev: 1,
    runs: [],
    backend,
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const sent = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const lost = (card: string, name: string) =>
    endsInEdit({ name: `「${name}」的局部重绘`, card, place: `${card}/s/mask`, store: () => Promise.reject(new Error(unstored)) })
  await lost('p', '灯塔')
  return { store, lost, ran: () => sent.mock.calls.map(([ids]) => ids) }
}

it.each([
  ['refused, is not theirs', new KernelError('invalid', '提示词为空'), ['before']],
  ['whose answer was lost, may be theirs yet', new TypeError('Failed to fetch'), ['before', 's']],
])('a run the person asked for, %s, and what they ran before it stays so', async (_, error, ordered) => {
  const { store } = await masked()
  store.set({ ordered: ['before'] })
  vi.spyOn(api, 'run').mockRejectedValue(error)
  await run(store, ['s'])
  expect(store.state.ordered).toEqual(ordered)
})

it('masks that could not be stored keep back their pictures and what those feed of a press, and no other, and one toast names them all', async () => {
  const { store, lost, ran } = await masked()
  await run(store, ['r', 'q', 'p', 's'])
  await run(store, ['q'])
  await lost('s', '沙漠')
  await run(store, ['p', 's'])
  expect(ran()).toEqual([['s'], ['q']])
  const why = '未生成，选区没有保存：磁盘空间不足，腾出空间后重试'
  expect(vi.mocked(toast).mock.calls).toEqual([
    [`「渡轮」、「海边」、「灯塔」${why}`, 8000, undefined, unstored],
    [`「灯塔」、「沙漠」${why}`, 8000, undefined, unstored],
  ])
})

it.each<[string, (store: Store) => Promise<unknown>]>([
  ['another picture like its own, which takes none of its steps', (store) => createVariant(store, 'p')],
  [
    'a new picture its own feeds',
    (store) => runDraft(store, 'n', { inputs: [{ from: 'p', role: 'init' }], recipe: lighthouse } as unknown as Draft, {}),
  ],
])('a mask that could not be stored does not keep back %s', async (_, make) => {
  const { store, ran } = await masked()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'n' } })
  await make(store)
  expect([ran().at(-1), vi.mocked(toast).mock.calls]).toEqual([['n'], []])
})

const instruct: Step = { id: 'a', on: true, kind: 'test.steps:instruct', version: 1, settings: {} }
const usd = (amount: number) => ({ amount, currency: 'USD' })
const fal: NamedPlace = {
  backend: 'fal',
  name: 'fal',
  model: 'm',
  tier: 'high',
  card: { output: 'image', model: 'm', tier: '', width: 512, height: 512, duration: 5 },
  paid: { cost: usd(0.04) },
}
/** What the edit step `a` costs at fal for `count` pictures. */
const atFal = (count: number): StepCheck => ({ id: 'a', costs: [usd(0.04 * count)], shown: { 'instruct-edit': fal } })
const onFal: Offer = { to: 'fal', cost: usd(0.04), places: { 'instruct-edit': fal } }
const stopped: Extract<RunState, { state: 'failed' }> = {
  node: 'p',
  state: 'failed',
  kind: 'steps',
  message: '连接中断',
  step: { id: 'a', input: '', call: callOf(instruct) },
}
/** Picture `p` with its step `a`, which has made something when `made`, and the calls that run it. */
function instructed(made = false) {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const result = { asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }
  const output = { ...result, asset: `${'b'.repeat(64)}.png`, made: { input: result.asset, step: callOf(instruct) } }
  const params: ImageParams = {
    name: 'p',
    recipe,
    results: [result],
    current: 0,
    size: 260,
    steps: [instruct],
    outputs: made ? { a: output } : {},
  }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const session = { document, rev: 1, runs: [], backend, contributions: { entries: [] }, plugins: { plugins: [] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  return {
    store,
    key: stepChecksKey(readImage(store.state.doc.nodes['p'])!, store.state),
    sent: vi.spyOn(api, 'run').mockReset().mockResolvedValue({}),
    steps: vi.spyOn(api, 'runSteps').mockReset().mockResolvedValue(undefined),
  }
}

/** What a run carries of step `a` at fal for `count` pictures. */
const carried = (count: number) => ({ a: { places: { 'instruct-edit': fal }, cost: [usd(0.04 * count)] } })
/** What a button says that picture `p` costs, and its step `a` on as many pictures as `steps`. */
const saying = (price: ShownPrice | undefined, steps = 0): SaidCosts => ({
  p: { price, steps: steps ? carried(steps) : {} },
  [variantOf('p')]: { price, steps: {} },
})
/** A control of the page that says `said`, which draws something else, or nothing, once called with that. */
function drawing(store: Store, said: SaidCosts | null) {
  const Button = ({ said }: { said: SaidCosts | null }) => (useDrawn(store, said), null)
  const page = mount(createElement(Button, { said }))
  return (now: SaidCosts | null) => page.show(createElement(Button, { said: now }))
}

/** Each button that makes the picture, by what it calls, and whether it runs the picture's own edit steps after. */
const presses: [string, (store: Store) => Promise<unknown>, boolean][] = [
  ['生成', (store) => run(store, ['p']), true],
  ['生成 with models to compare', (store) => runWithModels(store, 'p', []), true],
  ['变体', (store) => createVariant(store, 'p'), false],
]
it.each(presses)(
  '%s carries what its button says as it is pressed, not what it says by the time a change is saved',
  async (_, press, steps) => {
    const { store, sent } = instructed()
    vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'v', ids: ['v'] }, rev: 1 })
    const redraw = drawing(store, saying({ cost: usd(0.3) }, 1))
    const saving = Promise.withResolvers<void>()
    void store.noteSending(saving.promise)
    const pressed = press(store)
    redraw(saying({ cost: usd(0.9) }, 4))
    saving.resolve()
    await pressed
    const { shown, prices } = sent.mock.calls.find(([ids]) => ids.length)?.[1] ?? {}
    expect([Object.values(prices ?? {}), Object.values(shown ?? {})]).toEqual([[{ cost: usd(0.3) }], steps ? [carried(1)] : []])
  },
)

it.each(presses)(
  '%s carries no price while the run button says none, though the steps were checked and it said one before',
  async (_, press) => {
    const { store, key, sent } = instructed()
    noteStepChecks(store.state.contributions.entries, 'p', key, [atFal(1)], true)
    vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'v', ids: ['v'] }, rev: 1 })
    drawing(store, saying({ cost: usd(0.3) }, 1))(null)
    await press(store)
    const { shown, prices } = sent.mock.calls[0]?.[1] ?? {}
    expect([prices, shown]).toEqual([undefined, undefined])
  },
)

/** Picture `p` at a platform, and what a press of 变体 on it did. */
function paidVariants() {
  const { store, sent } = instructed()
  store.set({ backend: { ...backend, backends: [{ ...backend.backends[0]!, cloud: true }] } })
  const added = vi
    .spyOn(api, 'execute')
    .mockReset()
    .mockResolvedValue({ ok: true, result: { id: 'v' }, rev: 1 })
  vi.mocked(toast).mockClear()
  return { store, sent, added }
}

it('a variant uses the confirmed quantity and price for both the budget and the new card, not the toolbar’s batch', async () => {
  const { store, sent, added } = paidVariants()
  const source = store.state.doc.nodes.p!
  const recipe = { ...readImage(source)!.recipe!, count: 4, seed: 71 }
  store.set({ doc: { nodes: { p: { ...source, params: { ...source.params, recipe } } }, edges: {} } })
  drawing(store, saying({ cost: usd(1) }))
  const price = { cost: usd(0.5) }
  await createVariant(store, 'p', { count: 2, said: { price, steps: {} } })
  const batch = { ...recipe, count: 2, seed: null }
  expect(sent.mock.calls).toEqual([
    [[], { planned: [{ on: 'p', recipe: batch, price }] }],
    [['v'], { prices: { v: price } }],
  ])
  expect(added.mock.calls[0]?.[0]).toMatchObject({ command: 'node.create', args: { params: { recipe: batch, from: 'p', steps: [] } } })
  expect(readImage(store.state.doc.nodes.p)?.recipe).toEqual(recipe)
})

it('a variant approved for a previous document cannot add a card or start it in the replacement', async () => {
  const { store, sent, added } = paidVariants()
  sent.mockImplementationOnce(async () => {
    store.set({ documentId: 'another' })
    return {}
  })
  const price = { cost: usd(0.8) }
  await createVariant(store, 'p', { count: 1, said: { price, steps: {} } })
  expect(sent.mock.calls.map(([ids]) => ids)).toEqual([[]])
  expect(added).not.toHaveBeenCalled()
})

it('a paid variant whose price is not in sight starts nothing but says it, and the next press pays that', async () => {
  const { store, sent, added } = paidVariants()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.8) })
  expect(await createVariant(store, 'p')).toBeNull()
  expect([sent.mock.calls, added.mock.calls, vi.mocked(toast).mock.calls.map(([said]) => said)]).toEqual([
    [],
    [],
    ['变体 1 张：US$0.80，再按一次生成'],
  ])
  expect(await createVariant(store, 'p')).toBe('v')
  expect(sent.mock.lastCall).toEqual([['v'], { prices: { v: { cost: usd(0.8) } } }])
})

it.each<[string, (key: () => Promise<unknown>, button: () => void) => void | Promise<unknown>]>([
  ['the key and, while that is on its way, the button', (key, button) => (void key(), button())],
  ['the key and then the button', (key, button) => key().then(button)],
  ['the button and, while that is on its way, the key', (key, button) => (button(), void key())],
])('a price told in a toast is paid once by %s, and the toast goes', async (_, press) => {
  const { store, added } = paidVariants()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.8) })
  vi.mocked(toast).mockReturnValue(7)
  await createVariant(store, 'p')
  const { run } = vi.mocked(toast).mock.lastCall![2]!
  await press(() => createVariant(store, 'p'), run)
  // A second one would come as the first did, a few promises after the press.
  await vi.waitFor(() => expect(added).toHaveBeenCalled())
  await new Promise((resolve) => setImmediate(resolve))
  expect([added.mock.calls.length, vi.mocked(dismiss).mock.lastCall]).toEqual([1, [7]])
})

it('presses of 变体 while one is on its way start one card, at the one price shown', async () => {
  const { store, added } = paidVariants()
  drawing(store, saying({ cost: usd(0.8) }))
  await Promise.all([1, 2, 3].map(() => createVariant(store, 'p')))
  expect(added).toHaveBeenCalledOnce()
})

it('a variant that the budget has no room for leaves no card', async () => {
  const { store, sent, added } = paidVariants()
  drawing(store, saying({ cost: usd(0.8) }))
  sent.mockRejectedValue(new Error('超出预算'))
  expect(await createVariant(store, 'p')).toBeNull()
  expect(sent.mock.calls).toEqual([[[], { planned: [expect.objectContaining({ on: 'p', price: { cost: usd(0.8) } })] }]])
  expect(added).not.toHaveBeenCalled()
})

it('a run stopped says what came of it, even after the stop, and what that cost', async () => {
  const { store } = paidVariants()
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const going: RunState = { node: 'p', state: 'running', kind: 'generate', progress: 0.5 }
  store.set({ runs: new Map([['p', going]]) })
  stopRun(store, 'p')
  await vi.waitFor(() => expect(api.cancel).toHaveBeenCalled())
  const node = store.state.doc.nodes['p']!
  const p = readImage(node)!
  const came = { asset: `${'c'.repeat(64)}.png`, width: 4, height: 4, made: { recipe: p.recipe!, inputs: [], seed: 1, cost: usd(0.2) } }
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...node, params: { ...p, results: [...p.results, came] } } } } })
  store.set({ runs: new Map() })
  await vi.waitFor(() => expect(vi.mocked(toast).mock.calls).toEqual([['已停止，完成 1 张，花费 US$0.20']]))
})

it('stopping two says what they made till they ended, not a new run of one meanwhile, and what is still unconfirmed', async () => {
  const { store } = paidVariants()
  vi.spyOn(api, 'cancel').mockReset().mockResolvedValue(undefined)
  const going = (node: string): RunState => ({ node, state: 'running', kind: 'generate', progress: 0.5 })
  const node = store.state.doc.nodes['p']!
  const nodes = { p: node, q: { ...node, id: 'q' } }
  store.set({
    doc: { ...store.state.doc, nodes },
    runs: new Map([
      ['p', going('p')],
      ['q', going('q')],
    ]),
  })
  /** Card `id` with one more result, `asset`, which cost 0.2. */
  const made = (id: 'p' | 'q', asset: string) => {
    const at = store.state.doc.nodes[id]!
    const p = readImage(at)!
    const came = { asset: `${asset.repeat(64)}.png`, width: 4, height: 4, made: { recipe: p.recipe!, inputs: [], seed: 1, cost: usd(0.2) } }
    const next = { ...at, params: { ...p, results: [...p.results, came] } }
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, [id]: next } } })
  }
  await cancelRuns(store, [going('p'), going('q')])
  made('p', 'c')
  store.set({ runs: new Map([['q', going('q')]]) })
  // Run again, and done, before the other has stopped.
  store.set({
    runs: new Map([
      ['p', going('p')],
      ['q', going('q')],
    ]),
  })
  made('p', 'd')
  store.set({ openRequests: [{ id: 'r', title: '生成', node: 'q', at: 1, status: 'stopped' }], runs: new Map() })
  expect(vi.mocked(toast).mock.calls).toEqual([['已停止，完成 1 张，花费 US$0.20，另有任务可能仍会计费']])
})

it('a run of several pictures carries what the button says of each, of those it names a price of', async () => {
  const { store, sent } = instructed()
  const { doc } = store.state
  store.set({ doc: { ...doc, nodes: { ...doc.nodes, q: { ...doc.nodes['p']!, id: 'q' } } } })
  drawing(store, saying({ cost: usd(0.3) }, 1))
  await run(store, ['p', 'q'])
  expect(sent.mock.lastCall).toEqual([['p', 'q'], { shown: { p: carried(1) }, prices: { p: { cost: usd(0.3) } } }])
})

it('a run carries what the control says that drew its price last, where two of the page say one', async () => {
  const { store, sent } = instructed()
  const inspector = drawing(store, saying({ cost: usd(0.3) }))
  drawing(store, saying({ cost: usd(0.3) }))
  inspector(saying({ cost: usd(0.2) }))
  await run(store, ['p'])
  expect(sent.mock.lastCall?.[1]?.prices).toEqual({ p: { cost: usd(0.2) } })
})

it.each<[string, SaidCost['copies'], ShownPrice | undefined]>([
  ['the price its button said of it', [{ model: 'b', tier: 'high', price: { cost: usd(0.5) } }], { cost: usd(0.5) }],
  ['none where its button said none', undefined, undefined],
])('a copy that 对比 makes is weighed and started at %s, beside the grant', async (_, copies, price) => {
  const { store, sent } = instructed()
  sent.mockResolvedValue({ grant: 'g' })
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['c'] }, rev: 1 })
  await runWithModels(store, 'p', [{ model: 'b', tier: 'high' }], {
    p: { price: { cost: usd(0.04) }, steps: {}, ...(copies && { copies }) },
  })
  expect(sent.mock.calls.map(([ids, how]) => [ids, how?.grant, how?.planned?.map((p) => p.price), how?.prices])).toEqual([
    [['p'], undefined, [price], { p: { cost: usd(0.04) } }],
    [['c'], 'g', undefined, price && { c: price }],
  ])
})

it('a grid weighs and starts each cell at the price its form said of it, past one that is added without starting', async () => {
  const { store, sent } = instructed()
  sent.mockResolvedValue({ grant: 'g' })
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'x', 'y', 'z'] }, rev: 1 })
  const { recipe } = readImage(store.state.doc.nodes['p'])!
  const cell = (col: number, blocked?: string) => ({ row: 0, col, name: `${col}`, recipe: recipe!, ...(blocked && { blocked }) })
  const prices = [undefined, { cost: usd(0.1) }, { cost: usd(0.2) }]
  await createSweep(store, 'p', [cell(0, '没有这个质量'), cell(1), cell(2)], '质量', () => true, prices)
  expect(sent.mock.calls.map(([ids, how]) => [ids, how?.grant, how?.planned?.map((p) => p.price), how?.prices])).toEqual([
    [[], undefined, prices.slice(1), undefined],
    [['y', 'z'], 'g', undefined, { y: prices[1], z: prices[2] }],
  ])
})

/** The failure of a run of picture `p` that stopped on its price, with `retry` what its 重试 names. */
const stoppedAt = (retry: ShownPrice) => ({ ...stopped, kind: 'generate' as const, retry: { ...retry, places: {} } })
const hourly = { rate: usd(2), card: { output: 'image' as const, model: 'a', tier: 'high', width: 64, height: 64, duration: 5, count: 1 } }
it.each<[string, (store: Store) => Promise<unknown>, ShownPrice | undefined, boolean]>([
  ['重试 of a run that stopped on its price', (s) => retryPicture(s, stoppedAt({ cost: usd(0.9) })), { cost: usd(0.9) }, false],
  ['重试 of one charged by the time', (s) => retryPicture(s, stoppedAt({ cost: usd(0.9), hourly })), { cost: usd(0.9), hourly }, false],
  ['重试 · 价格未知', (s) => retryPicture(s, stoppedAt({})), {}, false],
  ['重试 of any other failure', (s) => retryPicture(s, { ...stopped, kind: 'generate' }), { cost: usd(0.3) }, true],
  ['重试 of the queue', (s) => retryPicture(s, { ...stopped, kind: 'generate' }, saying({ cost: usd(0.2) }, 1)), { cost: usd(0.2) }, true],
  ['重新生成 of ⋯ or the queue', (s) => runAnew(s, 'p', saying({ cost: usd(0.2) }, 1)['p']), { cost: usd(0.2) }, true],
  ['重新生成 that names no price', (s) => runAnew(s, 'p', undefined), undefined, false],
])('%s carries the price it names itself, and its edit steps only where that is of them too', async (_, press, price, steps) => {
  const { store, sent } = instructed()
  drawing(store, saying({ cost: usd(0.3) }, 1))
  await press(store)
  const { shown, prices } = sent.mock.lastCall?.[1] ?? {}
  expect([prices?.['p'], shown?.['p']]).toEqual([price, steps ? carried(1) : undefined])
})

it('重试 of a press for shots without a picture has those that got one since left out, and says so where all have', async () => {
  const { store, sent } = instructed()
  const { nodes } = store.state.doc
  const shown = nodes['p']!
  const waiting = { ...shown, id: 'w', params: { ...shown.params, shotId: 's1', results: [], steps: [] } }
  store.set({ doc: { nodes: { w: waiting }, edges: {} } })
  const failure = stoppedAt({ cost: usd(0.9) })
  const press = () => retryPicture(store, { ...failure, node: 'w', retry: { ...failure.retry, missing: true } })
  await press()
  expect(sent.mock.lastCall).toEqual([['w'], { missing: true, prices: { w: { cost: usd(0.9) } } }])
  sent.mockClear()
  store.set({ doc: { nodes: { w: waiting, p: { ...shown, params: { ...shown.params, shotId: 's1' } } }, edges: {} } })
  await press()
  expect(sent).not.toHaveBeenCalled()
  expect(vi.mocked(toast).mock.lastCall).toEqual(['镜头已有画面，未重新生成'])
})

it('a 重试 that names the price of the step it stopped on carries that alone, not what was counted of those before it', async () => {
  const { store, steps } = instructed()
  const before = { places: {}, cost: [usd(0.02)] }
  await retrySteps(store, { ...stopped, retry: { ...onFal, cost: usd(0.08) } }, { before, ...carried(1) })
  expect(steps.mock.calls).toEqual([['p', 'a', { shown: carried(2) }]])
})

it.each<[string, (store: Store) => Promise<unknown>]>([
  ['重试', (store) => retrySteps(store, { ...stopped, until: 'a' })],
  ['改用 fal · US$0.04', (store) => runSteps(store, 'p', 'a', { again: true, shown: offerOf(onFal, 'a').places })],
])('%s of a step that was run for more results makes more of them, though it is current', async (_, press) => {
  const { store, steps } = instructed(true)
  await press(store)
  expect(steps.mock.calls).toEqual([['p', 'a', expect.objectContaining({ again: true })]])
})

const lighthouse = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
const drafting = (draft: Partial<Draft>) => (store: Store) =>
  createPicture(store, { at: { x: 0, y: 0 }, recipe: lighthouse, inputs: [], ...draft })
const line = (from: string, to: string, port: string) => ({ from, to, port, fromPort: 'image' })
it.each<[string, (store: Store) => Promise<unknown>, object[]]>([
  [
    'a picture drafted with inputs has a line from each, less those it cannot have,',
    drafting({
      inputs: [
        { from: 'p', role: 'reference' },
        { from: 'gone', role: 'reference' },
      ],
    }),
    [line('p', 'new', 'reference')],
  ],
  [
    'a picture drafted from an empty input port feeds that port',
    drafting({ feeds: { node: 'q', role: 'init' } }),
    [line('new', 'q', 'init')],
  ],
  [
    'a picture drafted from a port taken meanwhile feeds it in place of the line there',
    drafting({ feeds: { node: 'p', role: 'init' } }),
    [{ ...line('new', 'p', 'init'), replace: 'e' }],
  ],
  ['a variant has its original’s lines', (store) => createVariant(store, 'p'), [line('q', 'new', 'init')]],
])('%s as it is made, in one step to undo', async (_, make, lines) => {
  const params: ImageParams = { name: '灯塔', recipe: lighthouse, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const node = (id: string) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })
  const session = {
    document: {
      nodes: { p: node('p'), q: node('q') },
      edges: { e: { id: 'e', from: { node: 'q', port: 'image' }, to: { node: 'p', port: 'init' } } },
    },
    rev: 0,
    runs: [],
    backend: { ...backend, models: [{ ...model('a'), capabilities: ['text-to-image', 'image-to-image', 'references'] }] },
  }
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, result: { ids: ['n'] }, rev: 1 })
  await make(new Store(session as unknown as Session, { state: 'idle' }))
  expect(execute.mock.calls.map(([{ command, args }]) => [command, (args as { edges?: object[] }).edges])).toEqual([
    ['canvas.paste', lines],
  ])
})

it('a sweep of a picture a text describes keeps the text on the cells whose description it did not change', async () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '旧的描述')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: {
      nodes: {
        p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
        t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } },
      },
      edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
    },
    rev: 1,
    runs: [],
    backend,
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })

  const cell = (col: number, prompt: string) => ({ row: 0, col, name: prompt, recipe: { ...recipe, prompt } })
  await createSweep(store, 'p', [cell(0, '雾中灯塔'), cell(1, '雪中灯塔')], '描述', () => true)
  const { edges } = execute.mock.calls.at(-1)?.[0].args as { edges: { to: string; port: string }[] }
  expect(edges).toEqual([{ from: 't', to: 'cell-0', port: 'prompt', fromPort: 'text' }])
})

/** Picture `p`, its own prompt 灯塔, and text `t`, 水彩, whose words go after it along line `e`. */
function addedTo(): Store {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {}, textMode: 'after' }
  const session = {
    document: {
      nodes: {
        p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
        t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } },
      },
      edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
    },
    rev: 1,
    runs: [],
    backend,
    models: { models: [] },
    principal: { id: 'me' },
    plugins: { plugins: [], problems: [] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('starts a new draft with the selected model’s sampling, without changing saved or hand-set values', () => {
  const store = addedTo()
  const info: BackendInfo = {
    ...backend,
    models: [
      { ...model('a'), takes: ['prompt', 'steps', 'cfg'], samplingDefaults: { steps: 16, cfg: 5 } },
      { ...model('b'), takes: ['prompt', 'steps', 'cfg'], samplingDefaults: { steps: 12, cfg: 7 } },
      model('c'),
    ],
  }
  store.set({ backend: info, settings: { ...store.state.settings, model: 'a', tier: 'high', width: 512, height: 512, count: 1 } })
  const draft: Draft = { at: { x: 0, y: 0 }, recipe: newRecipe(store), inputs: [] }
  expect(draft.recipe).toMatchObject({ model: 'a', steps: 16, cfg: 5 })
  expect(modelRecipe(store, { ref: { kind: 'model', name: 'b' }, model: 'b' })).toMatchObject({ model: 'b', steps: 12, cfg: 7 })
  const choose = fitChange(draft.recipe, { model: 'b' }, info)
  const picked = patchDraft(store, draft, choose)
  expect(picked.recipe).toMatchObject({ steps: 12, cfg: 7 })
  const explicit = patchDraft(store, draft, { cfg: 5 })
  expect(patchDraft(store, explicit, choose).recipe).toMatchObject({ steps: 12, cfg: 5 })
  const changed = patchDraft(store, picked, { cfg: 0 })
  const plain = patchDraft(store, changed, fitChange(changed.recipe, { model: 'c' }, info))
  expect(plain.recipe).toMatchObject({ steps: lighthouse.steps, cfg: 0 })
  expect(readImage(store.state.doc.nodes['p'])?.recipe).toEqual(lighthouse)
})

it('a picture made without a line drawn to its draft, as its model takes no such input, says why', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['n'] }, rev: 1 })
  vi.mocked(toast).mockClear()
  await drafting({ inputs: [{ from: 'p', role: 'reference' }] })(addedTo())
  expect(vi.mocked(toast).mock.calls).toEqual([['当前模型不支持参考图']])
})

it('creative tools stop a comparison before the first run if another model accepts fewer colors', async () => {
  const store = addedTo()
  const node = store.state.doc.nodes['p']!
  const recipe = readImage(node)!.recipe!
  const creation = { style: { palette: ['#447799', '#88FFFF'] } }
  const models: BackendInfo['models'] = backend.models.map((m) => ({
    ...m,
    creative: { layout: { modes: ['generate'], palette: { global: m.id === 'a' ? 2 : 1, region: 1 } } },
  }))
  store.set({
    backend: { ...backend, models },
    doc: {
      ...store.state.doc,
      nodes: { ...store.state.doc.nodes, p: { ...node, params: { ...node.params, recipe: { ...recipe, creation } } } },
    },
  })
  const asked = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  vi.mocked(toast).mockClear()
  expect(await runWithModels(store, 'p', [{ model: 'b', tier: 'high' }])).toEqual([])
  expect(vi.mocked(toast).mock.calls).toEqual([['b：全图最多使用 1 种颜色']])
  expect(asked).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('does not start the first comparison when another model cannot take its shared prompt', async () => {
  const store = addedTo()
  store.set({ backend: { ...backend, models: backend.models.map((m) => (m.id === 'b' ? { ...m, takes: ['size'] } : m)) } })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  expect(await runWithModels(store, 'p', [{ model: 'b', tier: 'high' }])).toEqual([])
  expect(run).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it.each<[string, (store: Store) => Promise<unknown>, string]>([
  ['生成', (store) => run(store, ['p']), '未生成'],
  ['重新生成', (store) => runAnew(store, 'p', undefined), '未生成'],
  ['运行', (store) => runSteps(store, 'p'), '未运行'],
  ['继续', (store) => continueRuns(store, ['p']), '未生成'],
  ['a fix', (store) => applyFix(store, 'p', 0), '未生成'],
  ['a variant', (store) => createVariant(store, 'p'), '未生成'],
  ['a comparison', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), '未生成'],
  ['a grid', (store) => createSweep(store, 'p', [{ row: 0, col: 0, name: '1', recipe: lighthouse }], '种子', () => true), '未生成'],
  [
    'a new picture',
    (store) => runDraft(store, 'new', { at: { x: 0, y: 0 }, recipe: lighthouse, inputs: [{ from: 't', role: PROMPT }] }, {}),
    '未生成',
  ],
])('%s of a picture that a text feeds whose words the kernel did not take starts nothing, and says so', async (_, start, not) => {
  const sends = (['run', 'runSteps', 'continueRuns', 'applyFix', 'execute'] as const).map((call) => vi.spyOn(api, call).mockReset())
  vi.mocked(toast).mockClear()
  const store = addedTo()
  const node = { ...store.state.doc.nodes['t']!, params: { name: '提示词片段 1', text: '雾中' } }
  const asks = { command: 'node.create', args: {}, id: 'r' }
  store.set({ added: [{ key: 'k', asks, id: 't', node, notMade: { message: '操作未完成，请重试', retry: () => undefined } }] })
  await start(store)
  expect([sends.flatMap((s) => s.mock.calls), vi.mocked(toast).mock.calls]).toEqual([[], [[`提示词片段 1 未保存，${not}`]]])
})

it('a new picture made from one that waits for the words of its own text is started at once', async () => {
  const asked = vi.spyOn(api, 'run').mockReset().mockResolvedValue({})
  vi.mocked(toast).mockClear()
  const store = addedTo()
  const node = store.state.doc.nodes['t']
  store.set({ added: [{ key: 'k', asks: { command: 'node.create', args: {}, id: 'r' }, id: 't', node }] })
  const waiting = run(store, ['p'])
  await runDraft(store, 'new', { at: { x: 0, y: 0 }, recipe: lighthouse, inputs: [{ from: 'p', role: 'reference' }] }, {})
  expect([asked.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([[['new']], []])
  store.set({ added: [] })
  await waiting
})

it('a picture that waits for the words of a text as the connection is lost does not start, and says so at once', async () => {
  const asked = vi.spyOn(api, 'run').mockReset()
  vi.mocked(toast).mockClear()
  const store = addedTo()
  store.set({ added: [{ key: 'k', asks: { command: 'node.create', args: {}, id: 'r' }, id: 't', node: store.state.doc.nodes['t'] }] })
  const running = run(store, ['p'])
  store.set({ online: false })
  await running
  expect([asked.mock.calls, vi.mocked(toast).mock.calls, store.state.starting.size]).toEqual([[], [['未连接，未生成']], 0])
})

it('a grid whose words changed while it waited for them is not made of the old ones, which it says', async () => {
  const execute = vi.spyOn(api, 'execute').mockReset()
  vi.mocked(toast).mockClear()
  const store = addedTo()
  const { t, p } = store.state.doc.nodes
  store.set({ added: [{ key: 'k', asks: { command: 'node.create', args: {}, id: 'r' }, id: 't', node: t! }] })
  const making = createSweep(store, 'p', [{ row: 0, col: 0, name: '1', recipe: lighthouse }], '种子', () => true)
  await vi.waitFor(() => expect(store.state.starting.has('p')).toBe(true))
  store.set({
    doc: { ...store.state.doc, nodes: { p: p!, t: { ...t!, params: { ...t!.params, text: '雾中' } } } },
    added: [{ ...store.state.added[0]!, node: undefined }],
  })
  expect([await making, execute.mock.calls, vi.mocked(toast).mock.calls]).toEqual([null, [], [['提示词已更新，请重新生成网格']]])
})

it.each([
  ['a variant', (store: Store) => createVariant(store, 'p')],
  ['each picture compared with other models', (store: Store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }])],
])('%s of a picture a text adds to joins the text’s words to its prompt as the original does', async (_, make) => {
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['v'] }, rev: 1 })
  execute.mockClear()
  await make(addedTo())
  const made = execute.mock.calls.flatMap(([r]) => (r.args as { nodes: { params: ImageParams }[] }).nodes)
  expect(made.map(({ params }) => params.textMode)).toEqual(['after'])
})

it.each<[string, (store: Store) => Promise<unknown>, (true | undefined)[]]>([
  ['a variant', (store) => createVariant(store, 'p'), [true]],
  ['a picture on another model', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), [true]],
  [
    'a cell of a grid, but for one with other words,',
    (store) => {
      const cell = (col: number, prompt: string) => ({ row: 0, col, name: prompt, recipe: { ...lighthouse, prompt } })
      return createSweep(store, 'p', [cell(0, '灯塔'), cell(1, '雪中灯塔')], '提示词', () => true)
    },
    [true, undefined],
  ],
])('%s made of a card whose shot is gone follows the shot again once that is back', async (_, make, follows) => {
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, result: { ids: ['v', 'w'] }, rev: 1 })
  const store = addedTo()
  const { t: _text, p } = store.state.doc.nodes
  const gone = { ...p!, params: { ...p!.params, recipe: lighthouse, shotId: 's1', lastWords: true as const } }
  store.set({ doc: { nodes: { p: gone }, edges: {} } })
  await make(store)
  const made = execute.mock.calls.flatMap(([r]) => (r.args as { nodes: { type: string; params: ImageParams }[] }).nodes)
  expect(made.filter(({ type }) => type === IMAGE).map(({ params }) => params.lastWords)).toEqual(follows)
})

it.each<[string, (store: Store) => Promise<unknown>, string[][]]>([
  // Asked whether the budget has room for it before.
  ['a variant', (store) => createVariant(store, 'p'), [[]]],
  // The picture itself ran before.
  ['a picture on another model', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), [['p']]],
  ['a grid’s cell', (store) => createSweep(store, 'p', [{ row: 0, col: 0, name: '灯塔', recipe: lighthouse }], '提示词', () => true), [[]]],
])('%s that the kernel makes only as a lost connection is back does not run', async (_, make, ran) => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const store = addedTo()
  vi.spyOn(api, 'execute').mockImplementation(async () => {
    store.set({ online: false })
    store.set({ online: true })
    return { ok: true, result: { ids: ['v', 'w'] }, rev: 1 }
  })
  vi.mocked(toast).mockClear()
  await make(store)
  expect([run.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([ran, [['连接中断，未生成']]])
})

it('a sweep of a picture a text adds to keeps its own prompt and the text on the cells whose prompt it did not change', async () => {
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })
  const store = addedTo()
  const recipe = readImage(store.state.doc.nodes['p'])!.recipe!
  const cell = (col: number, prompt: string) => ({ row: 0, col, name: prompt, recipe: { ...recipe, prompt } })
  await createSweep(store, 'p', [cell(0, '灯塔，水彩'), cell(1, '雪中灯塔，水彩')], '提示词', () => true)
  const { nodes, edges } = execute.mock.calls.at(-1)?.[0].args as { nodes: { params: ImageParams }[]; edges: { to: string }[] }
  expect({
    cells: nodes.slice(1).map(({ params }) => [params.recipe?.prompt, params.textMode]),
    lines: edges.map((e) => e.to),
  }).toEqual({
    cells: [
      ['灯塔', 'after'],
      ['雪中灯塔，水彩', undefined],
    ],
    lines: ['cell-0'],
  })
})

it('a sweep adds every cell but starts, and weighs against the budget, only those that can run here', async () => {
  // Model `k` runs on a platform with no key, where the kernel would fail its cell.
  const keyless = {
    ...backend,
    models: [...backend.models, { ...model('k'), backend: 'cloud' }],
    runsOn: { k: 'cloud' },
    backends: [...backend.backends, { id: 'cloud', name: '云', plugin: 'q', ready: true, cloud: true, missing: 'API 密钥', offers }],
  } as unknown as BackendInfo
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, keyless, '灯塔')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 1,
    runs: [],
    backend: keyless,
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const run = vi.spyOn(api, 'run').mockResolvedValue({ grant: 'g' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })

  const cell = (col: number, model: string) => ({ row: 0, col, name: model, recipe: { ...recipe, model } })
  await createSweep(store, 'p', [cell(0, 'a'), cell(1, 'k')], '模型', (r) => !recipeStop(store.state, r))
  const { nodes } = execute.mock.calls.at(-1)?.[0].args as { nodes: { key: string }[] }
  expect({ added: nodes.map((n) => n.key), runs: run.mock.calls }).toEqual({
    added: ['frame', 'cell-0', 'cell-1'],
    runs: [
      [[], { planned: [{ on: 'p', recipe: { ...recipe, model: 'a' } }] }],
      [['c0'], { grant: 'g' }],
    ],
  })
})

/** A store holding picture `p` of `recipe`, 256 wide at the origin, caught up with the kernel. */
const sweepStore = (recipe: Recipe) => {
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 1,
    runs: [],
    backend,
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** The nodes a sweep of a 2 × 2 grid of square pictures hands the kernel, the frame first; cell (1, 1) `blocked` if given. */
async function sweep2x2(blocked?: string) {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const run = vi.spyOn(api, 'run').mockResolvedValue({ grant: 'g' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1', 'c2', 'c3'] }, rev: 1 })
  const cells = [0, 1].flatMap((row) =>
    [0, 1].map((col) => ({ row, col, name: `${row}${col}`, recipe, ...(blocked && row === 1 && col === 1 && { blocked }) })),
  )
  await createSweep(sweepStore(recipe), 'p', cells, '网格', () => true)
  const { nodes } = execute.mock.calls.at(-1)?.[0].args as {
    nodes: { position: { x: number; y: number }; params: { w: number; h: number } }[]
  }
  return { nodes, run }
}

it('a sweep’s cells lie a card’s whole footprint apart, and its frame holds every footprint', async () => {
  const [frame, ...pictures] = (await sweep2x2()).nodes
  const feet = pictures.map(({ position }) => pictureFootprint({ ...position, w: 256, h: 256 }))
  const [first, right, below] = feet
  const box = frame && { ...frame.position, ...frame.params }
  const inside = (f: { x: number; y: number; w: number; h: number }) =>
    !!box && f.x >= box.x && f.y >= box.y && f.x + f.w <= box.x + box.w && f.y + f.h <= box.y + box.h
  expect({
    across: !!first && !!right && right.x - first.x > first.w,
    down: !!first && !!below && below.y - first.y > first.h,
    framed: feet.every(inside),
  }).toEqual({ across: true, down: true, framed: true })
})

it('a sweep adds a blocked cell in its place in the frame but starts only the others', async () => {
  const [whole] = (await sweep2x2()).nodes
  const { nodes, run } = await sweep2x2('b 没有质量「最高」')
  const [frame, ...pictures] = nodes
  expect({
    cells: pictures.length,
    started: run.mock.calls.at(-1)?.[0],
    frame: frame && { ...frame.position, ...frame.params },
  }).toEqual({ cells: 4, started: ['c0', 'c1', 'c2'], frame: whole && { ...whole.position, ...whole.params } })
})

it('a sweep’s cells keep the axes their names were built from, for the names to follow their values', async () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })
  const gridAxes = [{ kind: 'cfg' as const }]
  const cells = [5, 7].map((cfg, col) => ({ row: 0, col, name: `CFG ${cfg}`, recipe: { ...recipe, cfg }, gridAxes }))
  await createSweep(sweepStore(recipe), 'p', cells, '网格', () => false)
  const { nodes } = execute.mock.calls.at(-1)?.[0].args as { nodes: { params: { gridAxes?: unknown } }[] }
  expect(nodes.slice(1).map((n) => n.params.gridAxes)).toEqual([gridAxes, gridAxes])
})

/** A store with picture `p`, which is made with the words of its shot, 灯塔亮着, while an edit of the film waits to be saved. */
function waiting(save: (store: Store) => boolean) {
  const params = { name: '镜头 1', shotId: 's1', recipe: { ...lighthouse, prompt: '' }, results: [], current: 0, size: 256 }
  const nodes = { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }, ...storyOf('s1', '灯塔亮着') }
  const session = { document: { nodes, edges: {} }, rev: 1, runs: [], backend }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const did: string[] = []
  let waits = true
  onTestFinished(
    register({
      left: () => (waits ? '剧本与分镜：未连接' : undefined),
      save: async () => {
        waits = !save(store)
        did.push('save')
        return !waits
      },
    }),
  )
  vi.mocked(toast).mockClear()
  vi.spyOn(api, 'run').mockImplementation(async () => {
    did.push('run')
    return {}
  })
  vi.spyOn(api, 'applyFix').mockImplementation(async () => void did.push('run'))
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['v', 'w'] }, rev: 1 })
  return { store, did }
}
const grid = (store: Store) => {
  const cell = (col: number, model: string) => ({ row: 0, col, name: model, recipe: { ...lighthouse, model, prompt: '灯塔亮着' } })
  return createSweep(store, 'p', [cell(0, 'a'), cell(1, 'b')], '模型', () => true)
}
const MAKERS: [string, (store: Store) => Promise<unknown>][] = [
  ['生成', (store) => run(store, ['p'])],
  ['a fix of a failed run', (store) => applyFix(store, 'p', 0)],
  ['a variant', (store) => createVariant(store, 'p')],
  ['each picture compared with other models', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }])],
  ['a grid', grid],
  [
    'a new video of it',
    (store) =>
      runDraft(store, 'v', { at: { x: 0, y: 0 }, recipe: { ...lighthouse, prompt: '', output: 'video' }, inputs: [], moves: 'p' }, {}),
  ],
]

it.each(MAKERS)('%s of a shot’s card starts once what was typed in the film is saved', async (_, make) => {
  const { store, did } = waiting(() => true)
  await make(store)
  await vi.waitFor(() => expect(did.slice(0, 2)).toEqual(['save', 'run']))
})

it.each(MAKERS)('%s of a shot’s card does not start, and says why, while what was typed in the film cannot be saved', async (_, make) => {
  const { store, did } = waiting(() => false)
  await make(store)
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith('剧本与分镜：未连接，未生成'))
  expect(did).toEqual(['save'])
})

it.each<[string, object, string[]]>([
  ['of a shot does not start', { shotId: 's1' }, ['save']],
  ['with people of its own does not start', { cast: [{ entityId: 'lin', revisionId: 'v1' }] }, ['save']],
  ['of no shot starts', {}, ['run']],
])('a card %s while something typed in the film cannot be saved, though its prompt is its own', async (_, of, done) => {
  const { store, did } = waiting(() => false)
  const p = store.state.doc.nodes['p']!
  const { shotId: _shot, ...params } = p.params
  const own = { ...p, params: { ...params, ...of, recipe: lighthouse } }
  store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, p: own } } })
  await run(store, ['p'])
  expect(did).toEqual(done)
})

it('makes no grid of the words its shot had before what was typed was saved', async () => {
  const { store, did } = waiting((store) => {
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...storyOf('s1', '灯塔灭了') } } })
    return true
  })
  expect(await grid(store)).toBeNull()
  expect(did).toEqual(['save'])
  expect(toast).toHaveBeenCalledWith('提示词已更新，请重新生成网格')
})

/** Orders of a set of pictures made of `p`: the ids the kernel gives its cards, and those of them that run. */
const SETS: [string, (store: Store) => Promise<unknown>, string[], string[]][] = [
  ['对比', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), ['b1'], ['b1']],
  ['生成网格', grid, ['f', 'c0', 'c1'], ['c0', 'c1']],
]
/** A page whose kernel makes cards `ids`, with what it was asked to add and the cards it was asked to start. */
function ordering(ids: string[]) {
  const store = sweepStore(lighthouse)
  const run = vi.spyOn(api, 'run').mockReset().mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockReset().mockResolvedValue({ ok: true, result: { ids }, rev: 1 })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  return { store, run, execute, asked: () => execute.mock.calls.map(([ask]) => ask), ran: () => run.mock.calls.flatMap(([cards]) => cards) }
}

it.each(SETS)('%s pressed again before the kernel answered orders no second set, and is free once it has', async (_, press, ids) => {
  const { store, run, execute } = ordering(ids)
  const answer = Promise.withResolvers<{ grant?: string }>()
  run.mockReturnValueOnce(answer.promise)
  const first = press(store)
  await press(store)
  expect(store.state.starting.size).toBe(1)
  answer.resolve({})
  await first
  expect(execute).toHaveBeenCalledTimes(1)
  expect(store.state.starting.size).toBe(0)
  await press(store)
  expect(new Set(execute.mock.calls.map(([ask]) => ask.id)).size).toBe(2)
})

it.each(SETS)('%s pressed again after a refusal is a new order', async (_, press, ids) => {
  const { store, run, asked } = ordering(ids)
  run.mockRejectedValueOnce(new KernelError('refused', '超出预算'))
  await press(store)
  expect([asked(), store.state.starting.size]).toEqual([[], 0])
  await press(store)
  expect(asked()).toHaveLength(1)
})

it.each(SETS)('%s whose cards the kernel never told of asks for the same ones when pressed again', async (_, press, ids, cards) => {
  const { store, execute, asked, ran } = ordering(ids)
  execute.mockRejectedValueOnce(new TypeError('fetch failed')).mockRejectedValueOnce(new TypeError('fetch failed'))
  await press(store)
  expect(ran().filter((id) => id !== 'p')).toEqual([])
  // They were made, and stand where the page would put them now.
  const { p } = store.state.doc.nodes
  const there = Object.fromEntries(ids.map((id) => [id, { ...p!, id, position: { x: 340, y: 0 } }]))
  store.set({ doc: { nodes: { p: p!, ...there }, edges: {} } })
  await press(store)
  expect(asked()).toHaveLength(3)
  expect(new Set(asked().map((ask) => JSON.stringify(ask))).size).toBe(1)
  expect(ran().filter((id) => id !== 'p')).toEqual(cards)
})

it.each(SETS)('%s whose start the kernel never told of starts only what did not start when pressed again', async (_, press, ids, cards) => {
  const { store, run, asked, ran } = ordering(ids)
  run.mockResolvedValueOnce({}).mockRejectedValueOnce(new TypeError('fetch failed'))
  await press(store)
  const { p } = store.state.doc.nodes
  const made = { ...p!, params: { ...p!.params, results: [{ asset: `${'a'.repeat(64)}.png`, width: 8, height: 8 }] } }
  const [done, ...left] = cards
  store.set({ doc: { nodes: { p: made, ...Object.fromEntries(ids.map((id) => [id, { ...(id === done ? made : p!), id }])) }, edges: {} } })
  run.mockClear()
  await press(store)
  expect(ran()).toEqual(left)
  expect(new Set(asked().map(({ id }) => id)).size).toBe(1)
})
