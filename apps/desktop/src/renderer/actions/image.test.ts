import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { recipeStop } from '../canvas/CardControls'
import { Store } from '../store'
import { createPicture, createSweep, runWithModels } from './image'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = (id: string) => ({ id, name: id, backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] })
const backend = {
  models: [model('a'), model('b'), model('c')],
  runsOn: {},
  backends: [{ id: 'local', name: '本地', plugin: 'p', ready: true, offers }],
} as unknown as BackendInfo

it('compared with several models, each picture’s recipe refers only to its own model', async () => {
  // Imported with model `a`, which the recipe names by the file the other tool used.
  const recipe: Recipe = {
    ...defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔'),
    refs: [{ kind: 'model', name: 'a.safetensors' }],
  }
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [],
    backend,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q', 'r'] }, rev: 1 })

  await runWithModels(store, 'p', [
    { model: 'b', tier: 'high' },
    { model: 'c', tier: 'high' },
  ])
  const { nodes } = execute.mock.calls[0]?.[0].args as { nodes: { params: ImageParams }[] }
  expect(nodes.map(({ params }) => [params.recipe?.model, params.recipe?.refs])).toEqual([
    ['b', []],
    ['c', []],
  ])
})

it('a picture drafted from an empty input port feeds that port once it is made', async () => {
  const redraws = { ...model('a'), capabilities: ['text-to-image', 'image-to-image'] }
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '灯塔')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const node = (id: string) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })
  // The page's copy already holds the new picture `q`, as the kernel's broadcast of it brings it.
  const session = {
    document: { nodes: { p: node('p'), q: node('q') }, edges: {} },
    rev: 0,
    runs: [],
    backend: { ...backend, models: [redraws] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'q' }, rev: 1 })

  await createPicture(store, { at: { x: 0, y: 0 }, recipe, inputs: [], feeds: { node: 'p', role: 'init' } }, false)
  expect(execute.mock.calls.map(([request]) => [request.command, request.args])).toEqual([
    ['node.create', expect.anything()],
    ['edge.connect', { from: { node: 'q', port: 'image' }, to: { node: 'p', port: 'init' } }],
  ])
})

it('a sweep of a picture a text describes keeps the text on the cells whose description it did not change', async () => {
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, backend, '旧的描述')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: {
      nodes: {
        p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
        t: { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } },
      },
      edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'p', port: 'prompt' } } },
    },
    // At the revision the tests before left the kernel at, so the sweep, which waits to be caught up, does not wait.
    rev: 1,
    runs: [],
    backend,
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  vi.spyOn(api, 'run').mockResolvedValue({})
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })

  const cell = (col: number, prompt: string) => ({ row: 0, col, name: prompt, recipe: { ...recipe, prompt } })
  await createSweep(store, 'p', [cell(0, '雾中灯塔'), cell(1, '雪中灯塔')], '描述', () => true)
  const { edges } = execute.mock.calls.at(-1)?.[0].args as { edges: { to: string; port: string }[] }
  expect(edges).toEqual([{ from: 't', to: 'cell-0', port: 'prompt', fromPort: 'text' }])
})

it('a sweep adds every cell but starts, and weighs against the budget, only those that can run here', async () => {
  // Model `k` runs on a platform with no key, where the kernel would fail its cell.
  const keyless = {
    ...backend,
    models: [...backend.models, { ...model('k'), backend: 'cloud' }],
    runsOn: { k: 'cloud' },
    backends: [...backend.backends, { id: 'cloud', name: '云', plugin: 'q', ready: true, cloud: true, missing: 'API 密钥', offers }],
  } as unknown as BackendInfo
  const recipe = defaultRecipe({ model: 'a', tier: 'high', width: 64, height: 64, count: 1 }, keyless, '灯塔')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 1,
    runs: [],
    backend: keyless,
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const run = vi.spyOn(api, 'run').mockResolvedValue({ grant: 'g' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['f', 'c0', 'c1'] }, rev: 1 })

  const cell = (col: number, model: string) => ({ row: 0, col, name: model, recipe: { ...recipe, model } })
  await createSweep(store, 'p', [cell(0, 'a'), cell(1, 'k')], '模型', (r) => !recipeStop(store.state, r))
  const { nodes } = execute.mock.calls.at(-1)?.[0].args as { nodes: { key: string }[] }
  expect({ added: nodes.map((n) => n.key), runs: run.mock.calls }).toEqual({
    added: ['frame', 'cell-0', 'cell-1'],
    runs: [
      [[], { planned: [{ on: 'p', recipe: { ...recipe, model: 'a' } }] }],
      [['c0'], { grant: 'g' }],
    ],
  })
})
