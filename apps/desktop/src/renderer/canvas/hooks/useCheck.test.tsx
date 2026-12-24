import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { useStepChecks } from '../EditLayer'
import { useCheck } from './useCheck'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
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

it('checks what another model would make of a shot’s card with the words of the shot, again once they change', async () => {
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
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(check.mock.calls.flatMap(([, recipe]) => (recipe ? [recipe.prompt] : []))).toEqual(['船靠岸', '船离岸'])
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
