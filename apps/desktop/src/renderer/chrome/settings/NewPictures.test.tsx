import type { BackendModel, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { NewPictures } from './NewPictures'

// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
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
const platform = (id: string, name: string) => ({ id, name, plugin: id, ready: true, cloud: true, offers: {} })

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
  expect(defaults().text()).not.toContain('质量档位')
})
