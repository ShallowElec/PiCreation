import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import type { FilmEdit, OpenFilm } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE, OUT, PROMPT, readImage } from '@picreation/kernel/shared/image'
import { TEXT, TEXT_OUT } from '@picreation/kernel/shared/text'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store, useStore } from '../../store'
import { linOf, storyOf } from '../../storyboard/fakeStory'
import { changeFilm } from '../../film/project'
import { useStepChecks } from '../EditLayer'
import { useCheck, useEstimate, useNewCost, useStepsCost } from './useCheck'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const offered = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const sketch = (backend: string, amount = 1) => ({
  id: 'sketch',
  name: 'sketch',
  backend,
  tiers: ['high'],
  capabilities: ['text-to-image'],
  prices: [{ amount, currency: 'CNY', per: 'hour' }],
})

/** `sketch`, offered by the backend `local` and the platform `cloud`, which asks `price` an hour, run where `runsOn` says. */
const offering = (runsOn: Record<string, string>, price?: number) =>
  ({
    models: [sketch('local'), sketch('cloud', price)],
    backends: [
      { id: 'local', name: '本地', plugin: 'p', ready: true, offers: offered },
      { id: 'cloud', name: '云端', plugin: 'q', ready: true, cloud: true, offers: offered },
    ],
    runsOn,
  }) as unknown as BackendInfo

function page(backend: BackendInfo) {
  const recipe = defaultRecipe(
    { model: 'sketch', tier: 'high', width: 512, height: 512, count: 1 },
    { models: [], ...offered, capabilities: [] },
  )
  const node = { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params: { name: 'p', recipe, results: [], current: 0, size: 260 } }
  const session = {
    document: { nodes: { p: node }, edges: {} },
    rev: 0,
    runs: [],
    backend,
    settings: { model: 'sketch', tier: 'high', width: 512, height: 512, count: 1 },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: {},
    gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('checks a picture again on the backend its model is moved to, so the estimate is that backend’s', async () => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'local' }))
  // The kernel checks on the backend the model runs on: on this machine it is quick and free, on the platform it costs.
  const check = vi
    .spyOn(api, 'check')
    .mockImplementation(async () =>
      store.state.backend.runsOn.sketch === 'cloud'
        ? { ok: true, seconds: 20, cost: { amount: 0.3, currency: 'CNY' } }
        : { ok: true, seconds: 5 },
    )
  const Estimate = () => {
    const checks = useCheck(store, 'p', [])
    const result = checks?.[0]?.result
    return <p>{result ? `${result.seconds} 秒 ${result.cost?.amount ?? '免费'}` : '—'}</p>
  }
  const shown = mount(<Estimate />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(shown.text()).toContain('5 秒 免费')
  await shown.settle(() => store.set({ backend: offering({ sketch: 'cloud' }) }))
  expect(shown.text()).toBe('—')
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(check).toHaveBeenCalledTimes(2)
  expect(shown.text()).toContain('20 秒 0.3')
})

it.each<[string, (props: { store: Store }) => ReactNode]>([
  ['its run button', ({ store }) => <p>{useCheck(store, 'p', [])?.[0]?.result.cost?.amount}</p>],
  ['重试 on its card or in the queue', ({ store }) => <p>{useEstimate(store, ['p'])?.costs[0]?.amount}</p>],
])('the price %s says is asked again once a run stops on another', async (_, Button) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.3) })
  const shown = mount(<Button store={store} />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  const before = shown.text()
  check.mockResolvedValue({ ok: true, cost: usd(0.8) })
  const retry = { cost: usd(0.9), places: {} }
  await shown.settle(() => store.set({ runs: new Map([['p', { node: 'p', state: 'failed', kind: 'generate', message: '', retry }]]) }))
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([before, shown.text()]).toEqual(['0.3', '0.8'])
})

it('checks a picture again once the place it runs at asks another price, so its button names what a press costs', async () => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }, 1))
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const Checked = () => <p>{useCheck(store, 'p', [])?.length}</p>
  const shown = mount(<Checked />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  await shown.settle(() => store.set({ backend: offering({ sketch: 'cloud' }, 10) }))
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(check).toHaveBeenCalledTimes(2)
})

it('checks a picture whose layout is a photo again once an engine that reads its depth is installed', async () => {
  vi.useFakeTimers()
  const store = page(offering({}))
  const node = store.state.doc.nodes.p!
  const recipe = readImage(node)!.recipe!
  const params = { ...node.params, recipe: { ...recipe, control: { ...recipe.control, kind: 'depth', from: 'picture' } } }
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...node, params } } } })
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: false, reason: '没有能生成深度图的模型' })
  const Said = () => <p>{useCheck(store, 'p', [])?.[0]?.result.reason ?? '可以生成'}</p>
  const shown = mount(<Said />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  const before = shown.text()
  check.mockResolvedValue({ ok: true })
  const { models, backends, runsOn } = store.state.backend
  const reader = { id: 'depth', name: 'Depth', backend: 'onnx', tiers: [], capabilities: ['depth'] }
  const engine = { id: 'onnx', name: 'ONNX Runtime', plugin: 'r', ready: true, offers: offered }
  await shown.settle(() =>
    store.set({ backend: { models: [...models, reader], backends: [...backends, engine], runsOn } as unknown as BackendInfo }),
  )
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([before, shown.text()]).toEqual(['没有能生成深度图的模型', '可以生成'])
})

it('checks what another model would make of a shot’s card with the words of the shot, and keeps the answer as they change', async () => {
  vi.useFakeTimers()
  const store = page(offering({}))
  const node = store.state.doc.nodes['p']!
  const says = (action: string) => {
    const nodes = { p: { ...node, params: { ...node.params, shotId: 's1' } }, ...storyOf('s1', action) }
    store.set({ doc: { nodes, edges: {} } })
  }
  says('船靠岸')
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const others = [{ model: 'other', tier: 'high' }]
  const Checked = () => <p>{useCheck(store, 'p', others)?.length}</p>
  const shown = mount(<Checked />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  await shown.settle(() => says('船离岸'))
  const kept = shown.text()
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([kept, check.mock.calls.flatMap(([, recipe]) => (recipe ? [recipe.prompt] : []))]).toEqual(['2', ['船靠岸']])
})

it('a new picture is made at once where that is free, and says how long it takes once that is known', async () => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'local' }))
  vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true, seconds: 7 })
  const New = () => <p>{JSON.stringify(useNewCost(store, readImage(store.state.doc.nodes['p'])!.recipe!, [], [], {})?.seconds ?? null)}</p>
  const shown = mount(<New />)
  const before = shown.text()
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([before, shown.text()]).toEqual(['null', '7'])
})

it.each<[string, (props: { store: Store }) => ReactNode]>([
  ['a card’s run button', ({ store }) => <p>{useCheck(store, 'p', [])?.length}</p>],
  ['全部生成', ({ store }) => <p>{useEstimate(store, ['p'])?.costs.length}</p>],
  [
    'a new picture of the shot',
    ({ store }) => <p>{useNewCost(store, readImage(store.state.doc.nodes['p'])!.recipe!, [], [], { shotId: 's1' })?.costs.length}</p>,
  ],
])('the price %s says is not asked while the project lacks who was put in its shot', async (_, Button) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  const node = store.state.doc.nodes['p']!
  const p = { ...node, params: { ...node.params, shotId: 's1' } }
  store.set({ doc: { nodes: { p, ...storyOf('s1', '她回头'), ...linOf(undefined, 's1') }, edges: {} } })
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const checkNew = vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true })
  const asked = () => check.mock.calls.length + checkNew.mock.calls.length
  let save: (() => void) | undefined
  vi.spyOn(api, 'execute').mockImplementation(
    (request) =>
      new Promise((resolve) => {
        const { put } = request.args as FilmEdit
        save = () => {
          const saved = put.map(({ id, params }) => [id, { ...store.state.doc.nodes[id]!, params }] as const)
          const rev = store.state.rev + 1
          store.set({ rev, doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...Object.fromEntries(saved) } } })
          resolve({ ok: true, rev, result: null })
        }
      }),
  )
  const without = (film: OpenFilm) => ({
    ...film,
    episodes: film.episodes.map((e) => ({ ...e, shots: e.shots.map((s) => ({ ...s, references: [], chosen: true })) })),
  })
  void changeFilm(store, without)
  const shown = mount(<Button store={store} />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  const before = asked()
  await shown.settle(() => save?.())
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(before).toBe(0)
  expect(asked()).toBeGreaterThan(0)
})

/** Picture `p` of `page`'s store with `change` in its recipe, fed by `sources`, the lines from them ending at `port`. */
function fed(store: Store, change: object, sources: ProjectDocument['nodes'] = {}, port = PROMPT): void {
  const { params, ...node } = store.state.doc.nodes['p']!
  const p = { ...node, params: { ...params, recipe: { ...readImage({ ...node, params })!.recipe!, ...change } } }
  const lines = Object.values(sources).map(({ id, type }) => {
    const from = { node: id, port: type === TEXT ? TEXT_OUT : OUT }
    return [`${id}p`, { id: `${id}p`, from, to: { node: 'p', port } }] as const
  })
  store.set({ doc: { ...store.state.doc, nodes: { p, ...sources }, edges: Object.fromEntries(lines) } })
}
const at = { x: 0, y: 0 }
const text = (words: string) => ({ t: { id: 't', type: TEXT, position: at, params: { name: '光线', text: words } } })
const source = (results: object[]) => ({
  q: { id: 'q', type: IMAGE, position: at, params: { name: 'q', recipe: null, results, current: 0, size: 260 } },
})

it.each<[string, (store: Store) => void, (store: Store) => void]>([
  ['its own words are typed, from none', (s) => fed(s, { prompt: '' }), (s) => fed(s, { prompt: '江上的渡轮' })],
  ['its own words change', (s) => fed(s, { prompt: '渡轮' }), (s) => fed(s, { prompt: '江上的渡轮', negative: '人' })],
  ['those of the text that feeds it do', (s) => fed(s, {}, text('柔和的光')), (s) => fed(s, {}, text('正午的光'))],
])('the price a card’s run button says stays there as %s', async (_, before, after) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  before(store)
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: { amount: 0.3, currency: 'CNY' } })
  const Price = () => <p>{useCheck(store, 'p', [])?.[0]?.result.cost?.amount}</p>
  const shown = mount(<Price />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  await shown.settle(() => after(store))
  expect(shown.text()).toBe('0.3')
})

it.each<[string, (props: { store: Store }) => ReactNode]>([
  [
    'a card’s check',
    ({ store }) => {
      const [own] = useCheck(store, 'p', []) ?? []
      return <p>{own?.unavailable ? '未能预检' : own?.result.cost?.amount}</p>
    },
  ],
  ['a check of 全部生成', ({ store }) => <p>{useEstimate(store, ['p'])?.costs[0]?.amount ?? '未能预检'}</p>],
])('%s that could not be made is asked again, less often each time, until it answers', async (_, Said) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  const check = vi.spyOn(api, 'check').mockRejectedValue(new Error('fetch failed'))
  const shown = mount(<Said store={store} />)
  const said: [string, number][] = []
  for (const ms of [400, 800, 1600, 1600]) {
    await shown.settle(() => vi.advanceTimersByTime(ms))
    said.push([shown.text(), check.mock.calls.length])
  }
  check.mockResolvedValue({ ok: true, cost: { amount: 0.3, currency: 'CNY' } })
  for (const ms of [1600, 60_000]) {
    await shown.settle(() => vi.advanceTimersByTime(ms))
    said.push([shown.text(), check.mock.calls.length])
  }
  const failed = (times: number) => ['未能预检', times]
  expect(said).toEqual([failed(1), failed(2), failed(3), failed(3), ['0.3', 4], ['0.3', 4]])
})

it.each<[string, (props: { store: Store }) => ReactNode]>([
  ['a card', ({ store }) => <p>{useCheck(store, 'p', [])?.[0]?.result.cost?.amount ?? '无法生成'}</p>],
  [
    'a new picture',
    ({ store }) => {
      const written = readImage(useStore(store, (s) => s.doc).nodes['p'])!.recipe!
      return <p>{useNewCost(store, written, [], [], {})?.costs[0]?.amount ?? '无法生成'}</p>
    },
  ],
])('%s refused for its words is checked again once they change, and once only for each', async (_, Said) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  fed(store, { prompt: '很长的提示词' })
  const refused = { ok: false, reason: '提示词过长' }
  const ofCard = vi.spyOn(api, 'check').mockResolvedValue(refused)
  const ofNew = vi.spyOn(api, 'checkNew').mockResolvedValue(refused)
  const shown = mount(<Said store={store} />)
  const said: [string, number][] = []
  const wait = async () => {
    await shown.settle(() => vi.advanceTimersByTime(2_000))
    said.push([shown.text(), ofCard.mock.calls.length + ofNew.mock.calls.length])
  }
  await wait()
  for (const check of [ofCard, ofNew]) check.mockResolvedValue({ ok: true, cost: { amount: 0.3, currency: 'CNY' } })
  await wait()
  await shown.settle(() => fed(store, { prompt: '短' }))
  await wait()
  await shown.settle(() => fed(store, { prompt: '短些' }))
  await wait()
  expect(said).toEqual([
    ['无法生成', 1],
    ['无法生成', 1],
    ['0.3', 2],
    ['0.3', 2],
  ])
})

const made = { asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }
it.each<[string, (store: Store) => void, (store: Store) => void]>([
  ['a picture that feeds it is made', (s) => fed(s, {}, source([]), 'reference'), (s) => fed(s, {}, source([made]), 'reference')],
  ['a text no longer feeds it', (s) => fed(s, {}, text('光')), (s) => fed(s, {})],
])('what refuses a card is asked again once %s, on its button and beside others', async (_, before, after) => {
  vi.useFakeTimers()
  const store = page(offering({ sketch: 'cloud' }))
  before(store)
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: false, reason: '不支持' })
  const Said = () => (
    <p>{`${useCheck(store, 'p', [])?.[0]?.result.reason ?? '可生成'} ${useEstimate(store, ['p'])?.costs[0]?.amount ?? '无价格'}`}</p>
  )
  const shown = mount(<Said />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  const refused = shown.text()
  check.mockResolvedValue({ ok: true, cost: { amount: 0.3, currency: 'CNY' } })
  await shown.settle(() => after(store))
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([refused, shown.text()]).toEqual(['不支持 无价格', '可生成 0.3'])
})

/** Picture `p` of `page`'s store with an edit step `s`, as `useStepChecks` reads it, and what it says of the step. */
function withStep() {
  const kinds = new Map()
  const store = page(offering({ sketch: 'local' }))
  const node = store.state.doc.nodes.p!
  const step = { id: 's', on: true, kind: 'test.edit:crop', version: 1, settings: {} }
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...node, params: { ...node.params, steps: [step] } } } } })
  const p = readImage(store.state.doc.nodes.p)!
  const Said = ({ asked }: { asked: boolean }) => {
    const { checks, checked } = useStepChecks(store, 'p', asked ? p : null, kinds)
    return <p>{`${checks.get('s')?.blocker ?? '无'} ${checked ? '已查' : '未查'}`}</p>
  }
  return { store, Said }
}

const costing = (amount: number): StepCheck => ({ id: 's', costs: [{ amount, currency: 'CNY' }] })
const needsWords: StepCheck = { id: 's', costs: [], blocker: '原图没有提示词' }
const own = (store: Store, prompt: string) => fed(store, { prompt })
const byText = (store: Store, words: string) => fed(store, { prompt: '' }, text(words))
it.each<[string, typeof own, [string, string], StepCheck, string[]]>([
  ['stays as its words change', own, ['渡轮', '江上的渡轮'], costing(1), ['1', '1']],
  ['stays as it gets its first words, until it is told again', own, ['', '渡轮'], costing(1), ['1', '2']],
  ['is not known as it gets the words a step needs, until it is told', own, ['', '渡轮'], needsWords, ['未知', '2']],
  ['is not known as a text gets those', byText, ['', '渡轮'], needsWords, ['未知', '2']],
])('what the edit steps after a picture cost %s', async (_, say, [before, after], first, says) => {
  vi.useFakeTimers()
  const { store } = withStep()
  say(store, before)
  const check = vi.spyOn(api, 'checkSteps').mockResolvedValue([first])
  const Price = () => {
    const estimate = useStepsCost(store, 'p')
    return <p>{estimate ? estimate.costs[0]?.amount : '未知'}</p>
  }
  const shown = mount(<Price />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  check.mockResolvedValue([costing(2)])
  await shown.settle(() => say(store, after))
  const at = shown.text()
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect([at, shown.text()]).toEqual(says)
})

it('the checks of a picture’s steps are dropped while they are not asked for, so the next ask starts from none', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [], blocker: '显存不足', cause: 'refused' }])
  const { Said } = withStep()
  const shown = mount(<Said asked />)
  await shown.settle(() => vi.advanceTimersByTime(400))
  const first = shown.text()
  await shown.settle(() => shown.show(<Said asked={false} />))
  await shown.settle(() => shown.show(<Said asked />))
  expect({ first, again: shown.text() }).toEqual({ first: '显存不足 已查', again: '无 未查' })
})

it('two parts that check one picture’s steps at once ask the kernel once', async () => {
  vi.useFakeTimers()
  const asked = vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [] }])
  const { Said } = withStep()
  const shown = mount(
    <>
      <Said asked />
      <Said asked />
    </>,
  )
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect({ calls: asked.mock.calls.length, said: shown.text() }).toEqual({ calls: 1, said: '无 已查无 已查' })
})
