import type { ProjectDocument } from '@picreation/core'
import type { PipelineInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, PROMPT } from '@picreation/kernel/shared/image'
import { TEXT, TEXT_OUT } from '@picreation/kernel/shared/text'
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

it('the 提交内容 of an imported picture says it has none, rather than reading one forever', async () => {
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
  expect(page.text()).toBe('导入的图片没有生成参数，也就没有提交内容。')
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
  expect({
    sampler: text.includes('采样器'),
    vae: text.includes('VAE'),
    seed: text.includes('种子'),
    request: page.said().includes('原始请求'),
  }).toEqual({
    sampler: taken,
    vae: taken,
    seed: true,
    request: true,
  })
})

it('the 流程 names a single-source input and omits a redraw strength it will not submit', async () => {
  const model = {
    id: 'cloud:a:edit',
    name: 'Edit',
    tiers: [''],
    capabilities: ['image-to-image', 'references'],
    backend: 'a',
    imageInputs: { mode: 'source' as const, maxImages: 1, strength: false },
  }
  const backend = { models: [model], backends: [{ id: 'a', offers }], runsOn: {} }
  const recipe = defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔')
  const session = {
    document: {
      nodes: {
        p: {
          id: 'p',
          type: IMAGE,
          position: { x: 0, y: 0 },
          params: { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} },
        },
        source: {
          id: 'source',
          type: IMAGE,
          position: { x: 0, y: 0 },
          params: { name: '人物底稿', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} },
        },
      },
      edges: { e: { id: 'e', from: { node: 'source', port: 'image' }, to: { node: 'p', port: 'reference' } } },
    },
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const request = { ...recipe, model: 'edit', kind: 'image', dir: '/run', init: { asset: 'source', strength: 0.7 } }
  vi.spyOn(api, 'pipeline').mockResolvedValue({
    request,
    models: [],
    inputs: [{ node: 'source', role: 'reference' }],
    steps: [],
  } as unknown as PipelineInfo)
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  expect({ source: page.text().includes('原图'), strength: page.text().includes('重绘幅度') }).toEqual({ source: true, strength: false })
})

const feeding = { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'p', port: PROMPT } }
it.each<[string, boolean, (doc: ProjectDocument) => ProjectDocument]>([
  [
    'its words change',
    true,
    (doc) => ({ ...doc, nodes: { ...doc.nodes, t: { ...doc.nodes.t!, params: { name: '提示词片段 1', text: '油画' } } } }),
  ],
  [
    'its join changes',
    true,
    (doc) => ({ ...doc, nodes: { ...doc.nodes, p: { ...doc.nodes.p!, params: { ...doc.nodes.p!.params, textMode: 'before' } } } }),
  ],
  ['it is connected', false, (doc) => ({ ...doc, edges: { e: feeding } })],
])('the 流程 asks the kernel again once a snippet changes what the picture runs with: %s', async (_, fed, change) => {
  const model = { id: 'cloud:a:flux-pro', name: 'M', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
  const backend = { models: [model], backends: [{ id: 'a', offers }], runsOn: {} }
  const recipe = defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔')
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {}, textMode: 'after' }
  const doc: ProjectDocument = {
    nodes: {
      p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
      t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } },
    },
    edges: fed ? { e: feeding } : {},
  }
  const session = {
    document: doc,
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const request = { ...recipe, model: 'flux-pro', kind: 'image', dir: '/run' }
  const pipeline = vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  pipeline.mockClear()
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const page = mount(<PipelineView store={store} id="p" />)
  await page.settle()
  await page.settle(() => store.set({ doc: change(store.state.doc) }))
  expect(pipeline).toHaveBeenCalledTimes(2)
})

it('the 提交内容 of an older result made with other words of the snippet that still feeds the picture marks 提示词 as the snippet’s', async () => {
  const model = { id: 'cloud:a:flux-pro', name: 'M', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
  const backend = { models: [model], backends: [{ id: 'a', offers }], runsOn: {} }
  const recipe = (prompt: string) => defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, prompt)
  const result = (at: string, prompt: string) => ({
    asset: `${at.repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: recipe(prompt), ownPrompt: '猫', inputs: [], seed: 7 },
  })
  const results = [result('c', '猫，水彩'), result('d', '猫，油画')]
  const params = { name: '猫', recipe: recipe('猫'), results, current: 0, size: 320, steps: [], outputs: {}, textMode: 'after' }
  const session = {
    document: {
      nodes: {
        p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
        t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '油画' } },
      },
      edges: { e: feeding },
    },
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const request = { ...recipe('猫，水彩'), model: 'flux-pro', kind: 'image', dir: '/run' }
  vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  const chips = page.tagged('span').flatMap((a) => (a.class === 'focus-diff' ? [a['data-tip']] : []))
  expect({ older: page.text().includes('这张结果的提交内容'), chips }).toEqual({ older: true, chips: ['提示词片段不同'] })
})
