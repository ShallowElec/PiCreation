import type { BackendModel, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { newRecipe } from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { NewPictures } from './NewPictures'

// React checks the window for a focused iframe on each commit, an open menu listens to it, and `act` warns unless told it
// runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const kontext = (backend: string): BackendModel => ({
  id: 'flux-kontext',
  name: 'FLUX.1 Kontext',
  backend,
  tiers: ['high'],
  capabilities: ['text-to-image'],
})
const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const platform = (id: string, name: string) => ({ id, name, plugin: id, ready: true, cloud: true, offers })

/** The defaults with FLUX.1 Kontext, which BFL and fal both offer, as the model of a new picture. */
function defaults() {
  const session = {
    runs: [],
    backend: {
      models: [kontext('bfl'), kontext('fal')],
      backends: [platform('bfl', 'Black Forest Labs'), platform('fal', 'fal.ai')],
      runsOn: { 'flux-kontext': 'fal' },
    },
    settings: { model: 'flux-kontext', tier: 'high', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    contributions: { entries: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  return mount(<NewPictures store={new Store(session as unknown as Session, { state: 'idle' })} />)
}

it('lists a model several platforms offer once, and where it runs as a choice of its own', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const shown = defaults()
  expect(shown.said().filter((name) => name === 'FLUX.1 Kontext')).toHaveLength(1)
  await shown.click('Black Forest Labs')
  expect(runOn).toHaveBeenCalledWith('flux-kontext', 'bfl')
})

it('offers no tier to choose for a model with only one', () => {
  expect(defaults().text()).not.toContain('质量')
})

it('shows the default model on one picker, which lists only the models that can run and folds away the rest', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
  const gpt: BackendModel = { id: 'gpt-image', name: 'GPT Image', backend: 'openai', tiers: ['high'], capabilities: ['text-to-image'] }
  const session = {
    runs: [],
    document: { nodes: {}, edges: {} },
    backend: {
      models: [kontext('bfl'), gpt],
      backends: [platform('bfl', 'Black Forest Labs'), { ...platform('openai', 'OpenAI'), missing: 'API 密钥' }],
      runsOn: {},
    },
    settings: { model: 'flux-kontext', tier: 'high', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    gpu: { devices: [] },
    contributions: { entries: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const shown = mount(<NewPictures store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect(shown.said()).not.toContain('GPT Image')
  await shown.click('FLUX.1 Kontext')
  expect(shown.said().filter((name) => name === 'FLUX.1 Kontext')).toHaveLength(2)
  expect(shown.said()).not.toContain('GPT Image')
  expect(shown.text()).toContain('显示不可用的 1 个')
})

const tiny: BackendModel = { id: 'tiny', name: 'tiny-model', backend: 'diffusers', tiers: [], capabilities: ['text-to-image'] }
const engine = { id: 'diffusers', name: 'Diffusers', plugin: 'diffusers', ready: false, offers }

it.each([
  ['the first that can run, past one whose engine is not ready', [tiny, kontext('bfl')], 'FLUX.1 Kontext'],
  ['nothing while none can run, with the way to set one up', [tiny], '选择模型'],
])('with no default model chosen, a new picture starts from %s', (_, models, title) => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
  const session = {
    runs: [],
    envs: [],
    backend: { models, backends: [engine, platform('bfl', 'Black Forest Labs')], runsOn: {} },
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    contributions: { entries: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const shown = mount(<NewPictures store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect(shown.said()).toContain(title)
  expect(shown.said()).not.toContain('tiny-model')
  expect(shown.said().includes('去引擎与平台')).toBe(title === '选择模型')
})

it('with no default model chosen, shows the model a new picture on the canvas starts from: one that runs here before one whose platform was not reached', () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
  const local = { ...engine, ready: true }
  const away = { ...platform('bfl', 'Black Forest Labs'), key: { state: 'unknown', offline: true } }
  const session = {
    runs: [],
    envs: [],
    backend: { models: [kontext('bfl'), tiny], backends: [away, local], runsOn: {} },
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    contributions: { entries: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const shown = mount(<NewPictures store={store} />)
  expect({ settings: shown.said().includes('tiny-model'), canvas: newRecipe(store).model }).toEqual({ settings: true, canvas: 'tiny' })
})
