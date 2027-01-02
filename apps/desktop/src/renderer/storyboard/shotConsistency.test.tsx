import { builtinCommands, CommandBus, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { actorOf } from '@picreation/kernel/shared/auth'
import { filmId, readFilm } from '@picreation/kernel/shared/film'
import { castOf, defaultRecipe, inputEdges, OUT, readImage, runRecipe, shotPrompt } from '@picreation/kernel/shared/image'
import { cardsOf, shotShows } from '@picreation/kernel/shared/shots'
import { callOf } from '@picreation/kernel/shared/steps'
import { appCommands } from '@picreation/kernel/testing'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { LibraryPanel } from '../chrome/LibraryPanel'
import { mount } from '../fakeDom'
import { openPanel } from '../panels'
import { Store } from '../store'
import { linOf, storyOf } from './fakeStory'
import { StoryEditor } from './StoryEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const face = `${'a'.repeat(64)}.png`
const art = `${'b'.repeat(64)}.png`
const still = { asset: `${'c'.repeat(64)}.png`, width: 512, height: 512 }
const position = { x: 0, y: 0 }
const settings = { model: 'ink', tier: 'high', width: 1024, height: 1024, count: 1 }
const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = { id: 'ink', name: '水墨', tiers: ['high'], backend: 'local', capabilities: ['text-to-image'] }
const info = (more: object = {}) =>
  ({
    models: [{ ...model, ...more }],
    backends: [{ id: 'local', name: '本机', plugin: 'local', ready: true, cloud: false, offers }],
    runsOn: {},
    capabilities: [],
  }) as unknown as BackendInfo

/** Two shots of the same person, one other shot. Only the first two share her settings. */
function sequence() {
  const nodes = { ...storyOf('s1', '她转过身'), ...linOf(face, 's1') }
  const story = nodes[filmId('story', 'episode-1')]!
  const [first] = readFilm(nodes).film.episodes[0]!.story.shots
  const shots = [first!, { ...first!, id: 's2', action: '她走进雨里' }, { ...first!, id: 's3', action: '海面' }]
  const second = filmId('shot', 'episode-1', 's2')
  return {
    ...nodes,
    [story.id]: { ...story, params: { ...story.params, shots } },
    [second]: { ...nodes[filmId('shot', 'episode-1', 's1')]!, id: second },
  }
}

async function open(nodes: Record<string, NodeRecord>, backend = info(), edges: ProjectDocument['edges'] = {}) {
  vi.useFakeTimers()
  let next = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    document: { nodes, edges },
    newId: () => `id-${++next}`,
    onListenerError(error) {
      throw error
    },
  })
  const session = {
    documentId: 'board',
    project: { name: '归途', dir: '/film' },
    document: bus.document,
    rev: 0,
    history: {},
    backend,
    settings,
    runs: [],
    envs: [],
    openRequests: [],
    asks: [],
    plugins: { plugins: [], problems: [] },
    models: { models: [], folders: [] },
    contributions: { entries: [] },
    gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { id: 'owner', name: '小林', kind: 'owner', scopes: ['view', 'edit', 'run'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', focusShot: 's1' })
  bus.subscribe((broadcast) => store.update({ broadcast, history: {} }))
  vi.spyOn(api, 'execute').mockImplementation(async ({ command, args, id }) =>
    bus.execute({ command, args, actor: actorOf(store.state.principal), ...(id && { id }) }),
  )
  vi.spyOn(api, 'listProjects').mockResolvedValue([])
  const checkNew = vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true })
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const page = mount(
    <>
      <LibraryPanel store={store} />
      <StoryEditor store={store} mode="board" />
    </>,
  )
  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(1000)))
  const press = async (start: string) => {
    const label = page.said().find((word) => word.startsWith(start))
    if (!label) throw new Error(`Missing ${start} among ${page.said().join(', ')}`)
    await page.click(label)
    await settle()
  }
  await settle()
  return { store, bus, page, checkNew, check, run, press, settle }
}

it('shows the omitted picture before assignment and lets the writer describe just this shot before drawing', async () => {
  const nodes: Record<string, NodeRecord> = sequence()
  delete nodes[filmId('shot', 'episode-1', 's1')]
  const lin = nodes[filmId('entity', 'lin')]!
  const [revision] = readFilm(nodes).film.entities[0]!.revisions
  const blank = { ...lin, params: { ...lin.params, revisions: [{ ...revision, notes: '' }] } }
  const { store, page, press, bus, checkNew, run } = await open({ ...nodes, [lin.id]: blank })
  await page.settle(() => openPanel(store, 'left', true))
  await press('设定')
  expect(page.text()).toContain('模型不支持参考图，林夏的设定图不会上传')
  await press('用于此镜')
  expect(page.text()).not.toContain('已用于此镜')
  await press('关闭素材与设定')
  await press('单镜')
  await press('不支持参考图，请补写林夏的说明')
  await page.type('林夏 说明', '红围巾，短发')
  await press('保存新版本')
  expect(shotPrompt(bus.document, 's1', 'image')).toBe('她转过身。林夏：红围巾，短发。')
  expect(shotPrompt(bus.document, 's2', 'image')).toBe('她走进雨里')
  expect(checkNew.mock.lastCall?.[0].prompt).toBe('她转过身。林夏：红围巾，短发。')
  expect(run).not.toHaveBeenCalled()
})

it('previews and checks the same character, style and seed the batch uses, leaving unrelated shots random', async () => {
  const nodes: Record<string, NodeRecord> = sequence()
  const style = filmId('entity', 'paint')
  const references = [{ asset: art, name: '淡彩', kind: 'image' }]
  const revisions = [{ id: 'r1', created: 1, notes: '水彩晕染', references, avoid: '', variant: '' }]
  nodes[style] = { id: style, type: 'entity', position, params: { name: '淡彩', kind: 'style', revisions, current: 'r1', created: 1 } }
  for (const key of ['s1', 's2']) {
    const id = filmId('shot', 'episode-1', key)
    const references = [
      { entityId: 'lin', revisionId: 'v1' },
      { entityId: 'paint', revisionId: 'r1' },
    ]
    nodes[id] = { ...nodes[id]!, params: { references } }
  }
  const { page, checkNew, run, press, bus, store } = await open(nodes)
  await press('2 镜有设定图不上传')
  expect(page.text()).toContain('林夏、淡彩的设定图不会上传')
  expect(page.text()).toContain('提示词：她转过身。林夏：短发。淡彩：水彩晕染。')
  expect(page.text()).toContain('反向提示词：眼镜')
  expect(page.text()).toContain('不能保证外观一致')
  const preview = checkNew.mock.calls.map(([recipe]) => recipe)
  expect(preview[0]?.seed).toEqual(expect.any(Number))
  expect(preview.map(({ seed }) => seed)).toEqual([preview[0]!.seed, preview[0]!.seed, null])
  expect(page.text()).toContain(`种子：${preview[0]!.seed}`)
  await press('2 镜有设定图不上传')
  await press('生成缺少的画面')
  const actual = run.mock.calls[0]![0].map((id) => {
    const recipe = readImage(bus.document.nodes[id])!.recipe!
    expect(recipe.prompt).toBe('')
    expect(castOf(bus.document, id, recipe, store.state.backend).flatMap((member) => member.adds)).toEqual([])
    return runRecipe(bus.document, id, recipe)
  })
  expect(actual).toEqual(preview)
})

function withPortrait(seed: number | null): Record<string, NodeRecord> {
  const nodes: Record<string, NodeRecord> = sequence()
  const lin = nodes[filmId('entity', 'lin')]!
  const [revision] = readFilm(nodes).film.entities[0]!.revisions
  const references = [{ asset: face, name: '定妆', kind: 'image', nodeId: 'portrait' }]
  const revisions = [{ ...revision, references }]
  const recipe = { ...defaultRecipe(settings, info(), '林夏'), seed: 67 }
  const pinned = { ...still, asset: face, made: { recipe: { ...recipe, seed }, seed: 17, inputs: [] } }
  const later = { ...still, asset: art, made: { recipe, seed: 67, inputs: [] } }
  const params = { name: '定妆', recipe, current: 1, results: [pinned, later], size: 320 }
  return {
    ...nodes,
    [lin.id]: { ...lin, params: { ...lin.params, revisions } },
    portrait: { id: 'portrait', type: 'image', position, params },
  }
}

it.each([17, null])('uses the pinned portrait’s actual seed, not its requested %s or a later result', async (seed) => {
  const { checkNew } = await open(withPortrait(seed))
  expect(checkNew.mock.calls.map(([recipe]) => recipe.seed)).toEqual([17, 17, null])
})

it('leaves seeds alone when the selected model takes only a prompt', async () => {
  const { page, checkNew, press } = await open(sequence(), info({ takes: ['prompt'] }))
  await press('单镜')
  await press('不支持参考图')
  expect(page.text()).toContain('林夏：短发')
  expect(page.text()).not.toContain('种子')
  expect(checkNew.mock.calls.map(([recipe]) => recipe.seed)).toEqual([null, null, null])
})

it('keeps an explicit choice of random for just this shot instead of restoring the shared seed on the wall', async () => {
  const { press, checkNew, bus } = await open(sequence())
  const seed = checkNew.mock.calls[0]![0].seed
  await press('单镜')
  await press('参数')
  await press(String(seed))
  await press('随机')
  await press('总览')
  await press('生成缺少的画面')
  const seeds = ['s1', 's2', 's3'].map((id) => cardsOf(bus.document.nodes, id)[0]?.p.recipe?.seed)
  expect(seeds).toEqual([null, seed, null])
})

it.each([false, true])('keeps a seed chosen for one shot local, whether it was made first or not (%s)', async (first) => {
  const { press, bus, run, page, settle } = await open(withPortrait(null))
  await press('单镜')
  await press('参数')
  await press('17')
  await press('随机')
  await press('固定')
  await press('参数')
  if (first) {
    await press('生成画面')
    const id = run.mock.calls[0]![0][0]!
    const recipe = runRecipe(bus.document, id, readImage(bus.document.nodes[id])!.recipe!)
    const results = [{ ...still, made: { recipe, seed: recipe.seed, inputs: [] } }]
    await page.settle(() => {
      bus.execute({ command: 'node.setParams', args: { id, params: { results } }, actor: 'system' })
    })
    await settle()
  }
  await press('总览')
  await press('生成缺少的画面')
  const seeds = ['s1', 's2', 's3'].map((id) => cardsOf(bus.document.nodes, id)[0]?.p.recipe?.seed)
  expect(seeds).toEqual([0, 17, null])
  expect(run.mock.calls.map(([ids]) => ids.length)).toEqual(first ? [1, 2] : [3])
})

const photo = { id: 'photo', type: 'image', position, params: { name: '海边', recipe: null, results: [still], current: 0, size: 320 } }
const explicit = { ...storyOf('s1', '回头', { imageIds: ['photo'] }), ...linOf(face, 's1'), photo }

it.each(['built-in', 'imported'])('quotes a new seed for a %s workflow while the imported picture stays selected', async (workflow) => {
  const { press, page, checkNew, bus, run, settle } = await open({ ...storyOf('s1', '回头'), ...linOf(face, 's1'), photo })
  await press('选择已有图片')
  await press('海边')
  await press('单镜')
  await press('再来一张')
  const first = run.mock.calls[0]![0][0]!
  const recipe = runRecipe(bus.document, first, readImage(bus.document.nodes[first])!.recipe!)
  expect(recipe.seed).toEqual(expect.any(Number))
  const cost = { amount: 0.13, currency: 'USD' }
  checkNew.mockResolvedValue({ ok: true, cost })
  const kept =
    workflow === 'imported' ? { ...recipe, source: { model: 'ink', plugin: 'workflow', asset: `${'d'.repeat(64)}.json` } } : recipe
  const results = [{ ...still, asset: art, made: { recipe: kept, seed: recipe.seed, inputs: [] } }]
  await page.settle(() => {
    bus.execute({ command: 'node.setParams', args: { id: first, params: { results } }, actor: 'system' })
  })
  await settle()
  expect(shotShows(bus.document, 's1')?.source.asset).toBe(still.asset)
  expect(checkNew.mock.lastCall?.[0]).toEqual({ ...recipe, seed: null })
  await press('再来一张US$0.13')
  const second = run.mock.calls[1]![0][0]!
  expect(second).not.toBe(first)
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[first], [second]])
  expect(run.mock.calls[1]?.[1]?.prices?.[second]?.cost).toEqual(cost)
  expect(readImage(bus.document.nodes[second])?.recipe?.seed).toBeNull()
  expect(readImage(bus.document.nodes[first])?.recipe?.seed).toBe(recipe.seed)
})

it('reports an explicitly selected portrait as a source before generation and sends it exactly once', async () => {
  const backend = info({ capabilities: ['image-to-image', 'references'], imageInputs: { mode: 'source', maxImages: 1 } })
  const { page, press, store, bus, checkNew, run } = await open({ ...explicit, ...linOf(still.asset, 's1') }, backend)
  expect(page.text()).toContain('林夏的设定图将作为原图上传')
  expect(checkNew.mock.calls[0]?.[1]).toEqual([{ node: 'photo', role: 'reference' }])
  await press('单镜')
  await press('参数')
  await page.settle(() => openPanel(store, 'left', true))
  await press('设定')
  expect(page.text()).not.toMatch(/不支持参考图|设定图不会上传/)
  await press('关闭素材与设定')
  await press('生成画面')
  const id = run.mock.calls[0]![0][0]!
  expect(inputEdges(bus.document, id).map(({ edge }) => edge.from.node)).toEqual(['photo'])
  const recipe = readImage(bus.document.nodes[id])!.recipe!
  expect(castOf(bus.document, id, recipe, backend)).toMatchObject([{ sent: [still.asset], adds: [] }])
})

it('discloses a portrait connected as a base image even when the model has no reference input', async () => {
  const backend = info({ capabilities: ['text-to-image', 'image-to-image'] })
  const recipe = defaultRecipe(settings, backend)
  const params = { name: '回头', shotId: 's1', recipe, results: [], current: 0, size: 320 }
  const made = { id: 'made', type: 'image', position, params }
  const nodes = { ...storyOf('s1', '回头'), ...linOf(still.asset, 's1'), photo, made }
  const { page, press, store, bus } = await open(nodes, backend, {
    base: { id: 'base', from: { node: 'photo', port: OUT }, to: { node: 'made', port: 'init' } },
  })
  await press('单镜')
  await press('参数')
  await page.settle(() => openPanel(store, 'left', true))
  await press('设定')
  expect(page.text()).toContain('林夏的设定图将作为原图上传')
  expect(page.text()).not.toContain('设定图不会上传')
  expect(castOf(bus.document, 'made', recipe, backend)).toMatchObject([{ sent: [still.asset], adds: [] }])
  expect(inputEdges(bus.document, 'made')).toMatchObject([{ role: 'init', edge: { from: { node: 'photo' } } }])
})

it('blocks an explicit reference rather than treating it as an optional picture of the cast', async () => {
  const { page, press, bus, checkNew, run } = await open(explicit)
  await press('生成缺少的画面')
  expect(page.text()).toContain('请换模型或移除手选参考图')
  expect(page.said()).toContain('移除参考图 海边')
  expect(cardsOf(bus.document.nodes, 's1')).toEqual([])
  expect(checkNew).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('keeps the hand-picked picture when the last slot is taken and names the omitted setting', async () => {
  const backend = info({ capabilities: ['text-to-image', 'references'], imageInputs: { maxReferences: 1 } })
  const { page, press, bus, checkNew, run } = await open(explicit, backend)
  expect(page.text()).toContain('参考图已满，林夏改用文字')
  expect(checkNew.mock.calls[0]?.[1]).toEqual([{ node: 'photo', role: 'reference' }])
  await press('生成缺少的画面')
  const [id] = run.mock.calls[0]![0]
  expect(inputEdges(bus.document, id!).map(({ edge }) => edge.from.node)).toEqual(['photo'])
})

it.each<[number, number | null]>([
  [0, null],
  [42, 42],
])('keeps seed %s local, varies an unchanged successful take and honors an edit', async (seed, next) => {
  const nodes = withPortrait(null)
  const recipe = { ...defaultRecipe(settings, info()), seed }
  const params = { name: '林夏', shotId: 's1', recipe, current: 0, size: 320 }
  nodes['made'] = { id: 'made', type: 'image', position, params: { ...params, results: [] } }
  const cast = [{ entityId: 'lin', revisionId: 'v1', pictures: [face] }]
  const made = { seed: 0, recipe: runRecipe({ nodes, edges: {} }, 'made', { ...recipe, seed: 0 }), inputs: [], cast }
  nodes['made'] = { ...nodes['made'], params: { ...params, results: [{ ...still, made }] } }
  const { press, checkNew, check, run, bus } = await open(nodes)
  expect(checkNew.mock.calls[0]?.[0].seed).toBe(17)
  await press('单镜')
  const override = next === null ? { seed: null, prompt: '她转过身。林夏：短发。' } : undefined
  expect(check.mock.lastCall).toMatchObject(['made', override])
  await press('再来一张')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['made']])
  const selected = readImage(bus.document.nodes['made'])!
  expect(selected.recipe?.seed).toBe(next)
  expect(selected.results[0]?.made?.seed).toBe(0)
  expect(cardsOf(bus.document.nodes, 's2')).toEqual([])
})

it('quotes and authorizes a current edit step again when the next take will use a new seed', async () => {
  const recipe = { ...defaultRecipe(settings, info(), '海面'), seed: 9 }
  const made = { seed: 9, recipe, inputs: [], cast: [] }
  const step = { id: 'clean', kind: 'test.steps:clean', on: true, settings: {}, version: 1 }
  const clean = { ...still, asset: art, made: { step: callOf(step), input: still.asset, seed: 1 } }
  const params = {
    name: '海面',
    recipe,
    results: [{ ...still, made }],
    current: 0,
    size: 320,
    shotId: 's1',
    steps: [step],
    outputs: { clean },
  }
  const cost = { amount: 0.13, currency: 'USD' }
  vi.spyOn(api, 'checkSteps').mockImplementation(async (_, options) => [{ id: 'clean', costs: options?.anew ? [cost] : [], shown: {} }])
  const { page, press, run } = await open({ ...storyOf('s1', '海面'), card: { id: 'card', type: 'image', position, params } })
  await press('单镜')
  expect(page.said()).toContain('再来一张US$0.13')
  await press('再来一张')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['card']])
  expect(run.mock.calls[0]?.[1]?.shown?.['card']?.['clean']?.cost).toEqual([cost])
})
