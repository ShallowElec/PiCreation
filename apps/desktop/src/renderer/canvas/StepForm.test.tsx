import type { BackendInfo, Contribution, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { StepSettings } from './StepForm'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Where a chip's menu
// opens is measured against the window.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

/** A step whose one setting is the model that cuts the subject out. */
const cutOut = {
  plugin: 'p',
  kind: 'editSteps',
  id: 'cut',
  data: { name: '去背景', version: 1, settings: { model: { type: 'model', title: '模型', task: 'remove-background' } } },
} as unknown as Contribution<'editSteps'>

const cutter = (id: string, name: string, backend: string) => ({
  id,
  name,
  backend,
  tiers: ['standard'],
  capabilities: ['remove-background'],
})

/** `rmbg`, offered by this machine's backend and by a platform, with no backend chosen for it yet, and `birefnet` here. */
const offering = {
  models: [cutter('rmbg', 'RMBG', 'local'), cutter('rmbg', 'RMBG', 'cloud'), cutter('birefnet', 'BiRefNet', 'local')],
  runsOn: {},
  backends: [
    { id: 'local', name: '本机', plugin: 'l', ready: true },
    { id: 'cloud', name: '云端', plugin: 'c', ready: true, cloud: true },
  ],
} as unknown as BackendInfo

const store = (backend: BackendInfo = offering) =>
  new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      backend,
      settings: { model: '', tier: '', width: 512, height: 384, count: 1 },
      models: { models: [] },
      preferences: {},
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )

const settings = (onChange: (patch: Record<string, unknown>) => void = () => undefined, models: BackendInfo = offering) => (
  <StepSettings
    store={store(models)}
    step={cutOut}
    settings={{ model: 'rmbg' }}
    input={null}
    check={undefined}
    models={models}
    cannotSelect={undefined}
    onChange={onChange}
  />
)

it('a step’s model is one chip, whose menu lists each model that can do the step once, to pick from', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  const onChange = vi.fn()
  const page = mount(settings(onChange))
  await page.settle()
  expect(page.said()).not.toContain('BiRefNet')
  await page.click('RMBG')
  expect(page.said().filter((s) => s === 'RMBG')).toHaveLength(2)
  await page.click('BiRefNet')
  expect(onChange).toHaveBeenCalledWith({ model: 'birefnet' })
})

it('where a step’s model runs is a chip of its own, whose menu tells the kernel the place chosen', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = mount(settings())
  await page.settle()
  await page.click('选择位置')
  await page.click('云端')
  expect(runOn).toHaveBeenCalledWith('rmbg', 'cloud')
})

it('a step kept on a model no longer offered can still pick the one model that can do it', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  const onChange = vi.fn()
  const page = mount(settings(onChange, { ...offering, models: [cutter('birefnet', 'BiRefNet', 'local')] }))
  await page.settle()
  await page.click('rmbg')
  await page.click('BiRefNet')
  expect(onChange).toHaveBeenCalledWith({ model: 'birefnet' })
})
