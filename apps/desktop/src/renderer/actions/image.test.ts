import type { BackendInfo, RunState, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, PROMPT, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { pictureFootprint } from '@picreation/kernel/shared/layout'
import type { NamedPlace, Offer } from '@picreation/kernel/shared/places'
import { callOf, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { recipeStop } from '../canvas/CardControls'
import { noteStepChecks, offerOf, stepChecksKey } from '../canvas/stepState'
import { noteSending, Store } from '../store'
import { toast } from '../toast'
import { storyOf } from '../storyboard/fakeStory'
import { dropFiles, endsInEdit, register } from '../unsaved'
import {
  applyFix,
  createPicture,
  createSweep,
  createVariant,
  pictureEdit,
  retrySteps,
  run,
  runAnew,
  runDraft,
  runSteps,
  runWithModels,
  type Draft,
} from './image'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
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

it('a run of several pictures carries where the button said the edit steps of each go, of those it has counted', async () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const step = { id: 's', on: true, kind: 'test.steps:instruct', version: 1, settings: {} }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [step], outputs: {} }
  const nodes = Object.fromEntries(['p', 'q'].map((id) => [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }]))
  const session = { document: { nodes, edges: {} }, rev: 1, runs: [], backend, contributions: { entries: [] }, plugins: { plugins: [] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const sent = vi.spyOn(api, 'run').mockResolvedValue({})
  const shown = { 'instruct-edit': null }
  const key = stepChecksKey(readImage(store.state.doc.nodes['p'])!, store.state)
  noteStepChecks(store.state.contributions.entries, 'p', key, [{ id: 's', costs: [], shown }], true)
  await run(store, ['p', 'q'])
  expect(sent.mock.lastCall).toEqual([['p', 'q'], { shown: { p: { s: { places: shown, cost: [] } } } }])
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
    (store) => runDraft(store, 'n', { inputs: [{ from: 'p', role: 'init' }], recipe: lighthouse } as unknown as Draft),
  ],
])('a mask that could not be stored does not keep back %s', async (_, make) => {
  const { store, ran } = await masked()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'n' } })
  await make(store)
  expect([ran(), vi.mocked(toast).mock.calls]).toEqual([[['n']], []])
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
/** Each button that makes the picture, by what it calls. */
const makes: [string, (store: Store) => Promise<unknown>][] = [
  ['生成', (store) => run(store, ['p'])],
  ['重新生成', (store) => runAnew(store, 'p')],
  ['生成 with models to compare', (store) => runWithModels(store, 'p', [])],
]
/**
 * What the page knew of the step by the press, for how many pictures: what it `checked` of it on the picture there is,
 * what the button `says`, which is of the picture to come, and what comes in `meanwhile`, as the press waits for a
 * change of the person's to be saved. What it costs by then is not asked again: the kernel holds the run to what it is
 * told was shown.
 */
const moments: [string, { checked?: number; says?: number; meanwhile?: number }, number | null][] = [
  ['no price of a step its button has not counted yet, though it was checked', { checked: 1 }, null],
  ['the price its button says, with the picture to come larger', { checked: 1, says: 4 }, 4],
  ['the price its button said at the press, though a higher one comes in as it waits', { says: 1, meanwhile: 4 }, 1],
  ['no price where one comes in only as it waits', { meanwhile: 1 }, null],
]
it.each(makes.flatMap(([button, press]) => moments.map(([what, known, carries]) => ({ button, what, known, carries, press }))))(
  '$button carries $what',
  async ({ known: { checked, says, meanwhile }, carries, press }) => {
    const { store, key, sent } = instructed()
    const { entries } = store.state.contributions
    if (checked) noteStepChecks(entries, 'p', key, [atFal(checked)])
    if (says) noteStepChecks(entries, 'p', key, [atFal(says)], true)
    // The pictures of other models, made beside it once it runs, are not added.
    vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code: 'declined', rev: 0 } as never)
    const saving = Promise.withResolvers<void>()
    if (meanwhile) void noteSending(saving.promise)
    const pressed = press(store)
    if (meanwhile) noteStepChecks(entries, 'p', key, [atFal(meanwhile)], true)
    saving.resolve()
    await pressed
    expect(sent.mock.calls.map(([, options]) => options?.shown?.['p'])).toEqual([carries === null ? undefined : carried(carries)])
  },
)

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
    // At the revision the tests before left the kernel at, so the sweep, which waits to be caught up, does not wait.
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
    plugins: { plugins: [], problems: [] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('a picture made without a line drawn to its draft, as its model takes no such input, says why', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['n'] }, rev: 1 })
  vi.mocked(toast).mockClear()
  await drafting({ inputs: [{ from: 'p', role: 'reference' }] })(addedTo())
  expect(vi.mocked(toast).mock.calls).toEqual([['当前模型不支持参考图']])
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
  ['a variant', (store) => createVariant(store, 'p'), []],
  // The picture itself ran before.
  ['a picture on another model', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), [['p']]],
  // Asked whether the budget has room for it before.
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
    (store) => runDraft(store, 'v', { at: { x: 0, y: 0 }, recipe: { ...lighthouse, prompt: '', output: 'video' }, inputs: [], moves: 'p' }),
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

it('a card with a prompt of its own starts though something typed in the film cannot be saved', async () => {
  const { store, did } = waiting(() => false)
  const p = store.state.doc.nodes['p']!
  const own = { ...p, params: { ...p.params, recipe: lighthouse } }
  store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, p: own } } })
  await run(store, ['p'])
  expect(did).toEqual(['run'])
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
