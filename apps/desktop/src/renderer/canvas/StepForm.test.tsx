import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import type { Store } from '../store'
import { StepSettings } from './StepForm'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A step whose one setting is the model that cuts the subject out. */
const cutOut = {
  plugin: 'p',
  kind: 'editSteps',
  id: 'cut',
  data: { name: '去背景', version: 1, settings: { model: { type: 'model', title: '模型', task: 'remove-background' } } },
} as unknown as Contribution<'editSteps'>

const cutter = (backend: string) => ({ id: 'rmbg', name: 'RMBG', backend, tiers: ['standard'], capabilities: ['remove-background'] })

/** `rmbg`, offered by this machine's backend and by a platform, with no backend chosen for it yet. */
const offering = {
  models: [cutter('local'), cutter('cloud')],
  runsOn: {},
  backends: [
    { id: 'local', name: '本机', plugin: 'l', ready: true },
    { id: 'cloud', name: '云端', plugin: 'c', ready: true, cloud: true },
  ],
} as unknown as BackendInfo

it('a step’s model that several backends offer is listed once, and says where it runs when picked', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = mount(
    <StepSettings
      store={{} as Store}
      step={cutOut}
      settings={{ model: 'rmbg' }}
      input={null}
      check={undefined}
      models={offering}
      cannotSelect={undefined}
      onChange={() => undefined}
    />,
  )
  await page.settle()
  expect(page.said().filter((s) => s === 'RMBG')).toHaveLength(1)
  expect(page.text()).toContain('运行于')
  await page.click('云端')
  expect(runOn).toHaveBeenCalledWith('rmbg', 'cloud')
})
