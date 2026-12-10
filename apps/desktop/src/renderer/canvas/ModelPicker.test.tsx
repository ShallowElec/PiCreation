import type { BackendInfo, BackendSummary, EnvInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { runOrFix } from './CardControls'
import { ModelMenu, PlaceChooser, recipeRows, runBlocker } from './ModelPicker'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

/** Model `m`, offered by backend `b` alone, which is as `b` says. */
const offeredBy = (b: Partial<BackendSummary>): BackendInfo =>
  ({
    models: [{ id: 'm', name: 'M', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }],
    backends: [{ id: 'b', name: '引擎', plugin: 'p', ready: true, offers, ...b }],
    runsOn: {},
  }) as unknown as BackendInfo

const build = (state: 'available' | 'installed') => ({ items: [{ id: 'e', kind: 'engine', name: 'E', state }] })

/** A page of a project holding `nodes`, on backends `backend`, with the Python environments `envs`. */
const storeOf = (backend: BackendInfo, nodes: object = {}, envs: EnvInfo[] = []) =>
  new Store(
    {
      document: { nodes, edges: {} },
      envs,
      rev: 0,
      runs: [],
      backend,
      settings: { model: '', tier: '', width: 512, height: 512, count: 1 },
      principal: { scopes: ['view', 'edit', 'run'] },
      contributions: { entries: [] },
      models: { models: [] },
      plugins: { plugins: [], problems: [] },
      preferences: {},
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    } as unknown as Session,
    { state: 'idle' },
  )

it.each<[string, string, Partial<BackendSummary>]>([
  ['an engine whose build is not installed', '未安装', { ready: false, library: build('available') } as Partial<BackendSummary>],
  ['an engine installed but not running', '未启动', { ready: false, library: build('installed') } as Partial<BackendSummary>],
  ['a platform that refused its key', '需密钥', { cloud: true, key: { state: 'invalid', reason: '401' } }],
])('a model on %s cannot run, and says %s', (_, label, backend) => {
  const blocked = runBlocker(offeredBy(backend), 'm')
  expect({ label: blocked?.label, said: blocked?.reason.startsWith(`${label}：`) }).toEqual({ label, said: true })
})

it('a model on a platform the last check did not reach still runs, and its place says 未连接 where it is chosen', () => {
  const info = offeredBy({ cloud: true, key: { state: 'unknown', offline: true } })
  const page = mount(
    <PlaceChooser
      store={storeOf(info)}
      info={info}
      doc={{ nodes: {}, edges: {} }}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      model="m"
      tier=""
      ask
      choose={() => undefined}
      onKeys={() => undefined}
    />,
  )
  expect({ blocked: runBlocker(info, 'm'), said: page.text().includes('未连接：上次检查连不上「引擎」') }).toEqual({
    blocked: null,
    said: true,
  })
})

const HASH = 'd'.repeat(64)

it('the chooser of where a model runs names one nothing here offers as its recipe records it, never by its hash', () => {
  const page = mount(
    <PlaceChooser
      store={storeOf(offeredBy({}))}
      info={offeredBy({})}
      doc={{ nodes: {}, edges: {} }}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      model={`sha256:${HASH}`}
      refs={[{ kind: 'model', name: 'SDXL base', sha256: HASH }]}
      tier=""
      ask
      choose={() => undefined}
      onKeys={() => undefined}
    />,
  )
  expect({ named: page.text().includes('选择「SDXL base」的运行位置'), hashed: page.text().includes('sha256:') }).toEqual({
    named: true,
    hashed: false,
  })
})

it('running a picture whose model nothing here offers opens what it lacks, though a place was once chosen for that model', () => {
  const info = { ...offeredBy({}), runsOn: { gone: 'b' } }
  const recipe = { ...defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, info), model: 'gone' }
  const params = { name: '海', recipe, results: [], current: 0, size: 320 }
  const store = storeOf(info, { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } })
  const went: string[] = []
  const actions = { run: () => went.push('run'), askPrompt: () => went.push('prompt') }
  runOrFix(store, 'n', actions, { choose: () => went.push('choose'), lacking: () => went.push('lacking') })
  expect(went).toEqual(['lacking'])
})

/** The 模型 menu of a new picture on `info`, with `picked` its model, on a page whose Python environments are `envs`. */
function modelMenu(info: BackendInfo, picked: string, envs: EnvInfo[] = []) {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
  const recipe = defaultRecipe({ model: picked, tier: '', width: 512, height: 512, count: 1 }, info)
  return mount(
    <ModelMenu
      store={storeOf(info, {}, envs)}
      doc={{ nodes: {}, edges: {} }}
      info={info}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      listed={recipeRows(info, recipe, [])}
      picked={picked}
      tier=""
      pick={() => undefined}
      close={() => undefined}
      onKeys={() => undefined}
    />,
  )
}

it('a model that cannot run shows its state as a badge, and why only in its tip', () => {
  const page = modelMenu(offeredBy({ ready: false }), 'm', [
    { plugin: 'p', id: 'python', name: 'Python', state: 'absent', previous: false },
  ])
  const badge = page.tagged('span').find((a) => a.class === 'unavailable-badge')
  expect({ tip: badge?.['data-tip'], said: page.text().includes('需要「引擎」') }).toEqual({ tip: '未安装：需要「引擎」', said: false })
})

it('the model picked, and it alone, carries ✓', () => {
  const info = offeredBy({})
  const second = { id: 'n', name: 'Nimbus', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }
  const text = modelMenu({ ...info, models: [...info.models, second] }, 'n').text()
  expect({ checks: text.split('✓').length - 1, after: text.indexOf('✓') > text.indexOf('Nimbus') }).toEqual({ checks: 1, after: true })
})

it('a model on a platform the last check did not reach stays a choice, and says 未连接 where it says 云端', () => {
  const page = modelMenu(offeredBy({ cloud: true, key: { state: 'unknown', offline: true } }), '')
  const row = page.tagged('button').find((a) => a['aria-label'] === 'M')
  expect({ greyed: row?.['aria-disabled'], says: page.text().includes('未连接'), cloud: page.text().includes('云端') }).toEqual({
    greyed: undefined,
    says: true,
    cloud: false,
  })
})
