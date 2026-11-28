import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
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
const sketch = (backend: string) => ({ id: 'sketch', name: 'sketch', backend, tiers: ['high'], capabilities: ['text-to-image'] })

/** `sketch`, offered by the home backend `local` and the platform `cloud`, run where `runsOn` says. */
const offering = (runsOn: Record<string, string>) =>
  ({
    id: 'local',
    name: '本地',
    ready: true,
    capabilities: [],
    ...offered,
    models: [sketch('local'), sketch('cloud')],
    backends: [
      { id: 'local', name: '本地', plugin: 'p', ready: true, offers: offered },
      { id: 'cloud', name: '云端', plugin: 'q', ready: true, cloud: true, offers: offered },
    ],
    settings: [],
    credentials: [],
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
  await shown.settle(() => vi.advanceTimersByTime(400))
  expect(check).toHaveBeenCalledTimes(2)
  expect(shown.text()).toContain('20 秒 0.3')
})
