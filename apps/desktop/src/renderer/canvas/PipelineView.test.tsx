import type { PipelineInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { PipelineView } from './PipelineView'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('the 流程 of an imported picture says it has none, rather than reading one forever', async () => {
  const params = { name: '导入', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  expect(page.text()).toBe('导入的图片没有生成参数，也就没有流程。')
})

const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
it.each([
  ['a cloud platform’s, offered no VAE or sampler, has neither', offers, false],
  ['a local one, offered both, has both', { ...offers, vaes: [{ id: 'ft-mse', name: 'vae-ft-mse' }], samplers: ['euler'] }, true],
])('the 流程 shows the settings a model takes, as the inspector does, and 种子 always: %s', async (_, given, taken) => {
  const model = { id: 'cloud:a:flux-pro', name: 'M', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
  const backend = { models: [model], backends: [{ id: 'a', offers: given }], runsOn: {} }
  const recipe = defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔')
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  // The kernel's request names the model by the platform's own id, not the catalog's.
  const request = { ...recipe, model: 'flux-pro', kind: 'image', dir: '/run' }
  vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  const text = page.text()
  expect({ sampler: text.includes('采样器'), vae: text.includes('VAE'), seed: text.includes('种子') }).toEqual({
    sampler: taken,
    vae: taken,
    seed: true,
  })
})

it('the 流程’s 复制 gives the request with its files named, not where the machine keeps them', async () => {
  const model = { id: 'local:sd15', name: 'M', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
  const backend = { models: [model], backends: [{ id: 'a', offers }], runsOn: {} }
  const recipe = {
    ...defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔'),
    prompt: '/imagine 灯塔',
  }
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const request = {
    ...recipe,
    model: 'local:/home/ann/models/sd15.safetensors',
    kind: 'image',
    dir: '/home/ann/.picreation/runs/7/',
    init: { path: 'C:\\Users\\ann\\in.png', strength: 0.5 },
    references: ['~/refs/ref.png'],
  }
  vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  const copied: string[] = []
  vi.stubGlobal('navigator', { clipboard: { writeText: async (text: string) => void copied.push(text) } })
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  await page.click('复制')
  expect(JSON.parse(copied[0] ?? '{}')).toMatchObject({
    prompt: '/imagine 灯塔',
    model: 'local:sd15.safetensors',
    dir: '7',
    init: { path: 'in.png', strength: 0.5 },
    references: ['ref.png'],
  })
})
