import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { createPicture, runWithModels } from './image'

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
