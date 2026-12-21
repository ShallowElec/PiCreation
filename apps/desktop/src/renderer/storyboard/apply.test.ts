import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { applyShots, referenceChoices, type StoryPlan } from './apply'

vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
const recipe = defaultRecipe({ model: '', tier: '', width: 768, height: 512, count: 1 }, backend, '')
const result = { asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }
const page = (nodes = {}) =>
  new Store(
    {
      document: { nodes, edges: {} },
      rev: 0,
      runs: [],
      backend,
      settings: { model: '', tier: '', width: 768, height: 512, count: 1 },
    } as unknown as Session,
    { state: 'idle' },
  )
const shot = {
  id: 'station',
  number: '12',
  action: '船靠岸',
  people: '阿澈',
  scene: '雨夜码头',
  sound: '海浪',
  duration: '3 秒',
  references: '船，缺参考图',
  source: '船靠岸',
}
const plan = (imageIds: string[] = []): StoryPlan => ({ title: '夜航', script: '船靠岸。', shots: [{ ...shot, imageIds }] })

beforeEach(() => vi.restoreAllMocks())

it('lists only generated still images as reference choices', () => {
  const store = page({
    ready: {
      id: 'ready',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '阿澈', recipe, results: [result], current: 0, size: 320, steps: [], outputs: {} },
    },
    imported: {
      id: 'imported',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '导入的船', recipe: null, results: [result], current: 0, size: 320, steps: [], outputs: {} },
    },
    empty: {
      id: 'empty',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '未生成', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} },
    },
  })
  expect(referenceChoices(store.state.doc)).toEqual([
    { id: 'ready', name: '阿澈' },
    { id: 'imported', name: '导入的船' },
  ])
})

it('adds unrun shot cards, notes, a frame and deduplicated reference wires in one command', async () => {
  const store = page({
    ready: {
      id: 'ready',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '阿澈', recipe, results: [result], current: 0, size: 320, steps: [], outputs: {} },
    },
  })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'shot', 'note', 'script'] } })

  await expect(applyShots(store, plan(['ready', 'ready']), { x: 400, y: 300 })).resolves.toEqual(['shot'])

  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: {
      nodes: [
        { type: 'frame', params: { name: '夜航' } },
        { type: IMAGE, params: { name: '镜头 12', shotId: 'station', recipe: { prompt: '船靠岸，阿澈，雨夜码头' }, results: [] } },
        { type: 'note', params: { text: expect.stringContaining('声音：海浪') } },
        { type: 'note', params: { name: '夜航·剧本', text: '船靠岸。' } },
      ],
      edges: [{ from: 'ready', to: 'shot-0', port: 'reference', fromPort: 'image' }],
    },
  })
})

it('rejects a reference that is no longer a generated still before sending a command', async () => {
  const execute = vi.spyOn(api, 'execute')
  await expect(applyShots(page(), plan(['gone']), { x: 0, y: 0 })).rejects.toThrow('镜头 12 的参考图已失效，请重新选择')
  expect(execute).not.toHaveBeenCalled()
})

it('keeps sentence punctuation out of the joins in an editable prompt', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'shot', 'note', 'script'] } })
  const shots = [{ ...plan().shots[0]!, action: '阿澈走了。', people: '阿澈', scene: '码头' }]
  await applyShots(page(), { ...plan(), shots }, { x: 0, y: 0 })
  const request = execute.mock.calls[0]?.[0]
  const nodes = request?.args as { nodes: { type: string; params: { recipe?: { prompt: string } } }[] }
  expect(nodes.nodes.find((node) => node.type === IMAGE)?.params.recipe?.prompt).toBe('阿澈走了，阿澈，码头')
})
