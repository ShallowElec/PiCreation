import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, PROMPT, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { pictureFootprint } from '@picreation/kernel/shared/layout'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { recipeStop } from '../canvas/CardControls'
import { noteStepChecks, stepChecksKey } from '../canvas/stepState'
import { Store } from '../store'
import { toast } from '../toast'
import {
  applyFix,
  continueRuns,
  createPicture,
  createSweep,
  createVariant,
  pictureEdit,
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

it('a run of a picture carries where the page last showed its edit steps go, of those it has shown', async () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const step = { id: 's', on: true, kind: 'test.steps:instruct', version: 1, settings: {} }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [step], outputs: {} }
  const nodes = Object.fromEntries(['p', 'q'].map((id) => [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params }]))
  const session = { document: { nodes, edges: {} }, rev: 1, runs: [], backend, contributions: { entries: [] }, plugins: { plugins: [] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const sent = vi.spyOn(api, 'run').mockResolvedValue({})
  const shown = { 'instruct-edit': null }
  const key = stepChecksKey(readImage(store.state.doc.nodes['p'])!, store.state)
  noteStepChecks(store.state.contributions.entries, 'p', key, [{ id: 's', costs: [], shown }])
  await run(store, ['p', 'q'])
  expect(sent.mock.lastCall).toEqual([['p', 'q'], { shown: { p: { s: { places: shown, cost: [] } } } }])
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
    principal: { id: 'me' },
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

it.each<[string, (store: Store) => Promise<unknown>, string]>([
  ['生成', (store) => run(store, ['p']), '未生成'],
  ['重新生成', (store) => runAnew(store, 'p'), '未生成'],
  ['运行', (store) => runSteps(store, 'p'), '未运行'],
  ['继续', (store) => continueRuns(store, ['p']), '未生成'],
  ['a fix', (store) => applyFix(store, 'p', 0), '未生成'],
  ['a variant', (store) => createVariant(store, 'p'), '未生成'],
  ['a comparison', (store) => runWithModels(store, 'p', [{ model: 'b', tier: 'high' }]), '未生成'],
  ['a grid', (store) => createSweep(store, 'p', [{ row: 0, col: 0, name: '1', recipe: lighthouse }], '种子', () => true), '未生成'],
  [
    'a new picture',
    (store) => runDraft(store, 'new', { at: { x: 0, y: 0 }, recipe: lighthouse, inputs: [{ from: 't', role: PROMPT }] }),
    '未生成',
  ],
])('%s of a picture that a text feeds whose words the kernel did not take starts nothing, and says so', async (_, start, not) => {
  const sends = (['run', 'runSteps', 'continueRuns', 'applyFix', 'execute'] as const).map((call) => vi.spyOn(api, call).mockReset())
  vi.mocked(toast).mockClear()
  const store = addedTo()
  const node = { ...store.state.doc.nodes['t']!, params: { name: '提示词片段 1', text: '雾中' } }
  const asks = { command: 'node.create', args: {}, id: 'r' }
  store.set({ added: [{ key: 'k', asks, id: 't', node, notMade: { said: '操作未完成，请重试', retry: () => undefined } }] })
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
  await runDraft(store, 'new', { at: { x: 0, y: 0 }, recipe: lighthouse, inputs: [{ from: 'p', role: 'reference' }] })
  expect([asked.mock.calls.map(([ids]) => ids), vi.mocked(toast).mock.calls]).toEqual([[['new']], []])
  store.set({ added: [] })
  await waiting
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
