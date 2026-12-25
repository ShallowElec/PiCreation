import type { NodeRecord } from '@picreation/core'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { cardFootprint, CONTROL_ROW, intersects } from '@picreation/kernel/shared/layout'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { draftRect } from '../canvas/geometry'
import { Store } from '../store'
import { referenceChoices } from '@picreation/kernel/shared/storyboard'
import { applyShots, type StoryPlan } from './apply'
import { linOf, storyOf } from './fakeStory'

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

it('adds unrun shot cards with no prompt of their own, notes, a frame and deduplicated reference wires in one command', async () => {
  const store = page({
    ready: {
      id: 'ready',
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: '阿澈', recipe, results: [result], current: 0, size: 320, steps: [], outputs: {} },
    },
  })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'note', 'shot', 'script'] } })

  await expect(applyShots(store, plan(['ready', 'ready']), { x: 400, y: 300 })).resolves.toEqual({
    frame: 'frame',
    pictures: ['shot'],
  })

  expect(execute).toHaveBeenCalledTimes(1)
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: {
      nodes: [
        { type: 'frame', params: { name: '夜航' } },
        { type: 'note', params: { text: expect.stringContaining('声音：海浪') } },
        { type: IMAGE, params: { name: '镜头 12', shotId: 'station', recipe: { prompt: '' }, results: [] } },
        { type: 'note', params: { name: '夜航·剧本', text: '船靠岸。' } },
      ],
      edges: [{ from: 'ready', to: 'shot-0', port: 'reference', fromPort: 'image' }],
    },
  })
})

it('starts the card of a shot in the shape of its film', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'note', 'shot', 'script'] } })
  await applyShots(page(storyOf('station', '船靠岸')), plan(), { x: 0, y: 0 })
  const { nodes } = execute.mock.calls[0]![0].args as { nodes: { type: string; params: object }[] }
  expect(nodes.find(({ type }) => type === IMAGE)?.params).toMatchObject({ recipe: { width: 1344, height: 768 } })
})

it('puts its frame clear of a picture still being made there', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'note', 'shot', 'script'] } })
  const store = page()
  const making = { at: { x: 0, y: 0 }, recipe, inputs: [] }
  store.set({ making: [making] })
  await applyShots(store, plan(), { x: 0, y: 0 })
  const { nodes } = execute.mock.calls[0]![0].args as { nodes: { type: string; position: { x: number; y: number } }[] }
  const { position } = nodes.find(({ type }) => type === IMAGE)!
  expect(intersects({ ...position, w: 320, h: 320 }, draftRect(making))).toBe(false)
})

it('writes under a shot the length it has on the board, not one that was proposed for less than is said in it', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'note', 'shot', 'script'] } })
  const spoken = { ...plan().shots[0]!, sound: '林晚：船要开了，我们得走了，快一点，再晚就来不及了。' }
  await applyShots(page(), { ...plan(), shots: [spoken] }, { x: 0, y: 0 })
  const { nodes } = execute.mock.calls[0]![0].args as { nodes: { type: string; params: { text?: string } }[] }
  expect(nodes.find(({ type }) => type === 'note')?.params.text).toContain('时长：6.5s')
})

it('rejects a reference that is no longer a generated still before sending a command', async () => {
  const execute = vi.spyOn(api, 'execute')
  await expect(applyShots(page(), plan(['gone']), { x: 0, y: 0 })).rejects.toThrow('镜头 12 的参考图已失效，请重新选择')
  expect(execute).not.toHaveBeenCalled()
})

it('leaves each person who comes along with a shot room between its card and its note', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['frame', 'note', 'shot', 'script'] } })
  const between = async (nodes: Record<string, NodeRecord>) => {
    await applyShots(page(nodes), plan(), { x: 0, y: 0 })
    const laid = (execute.mock.lastCall![0].args as { nodes: { type: string; position: { y: number } }[] }).nodes
    return laid.find(({ type }) => type === 'note')!.position.y - laid.find(({ type }) => type === IMAGE)!.position.y
  }
  const alone = await between(storyOf('station', '船靠岸'))
  // Under the card its words, the controls it shows while selected, and the note's name.
  expect(alone).toBeCloseTo(cardFootprint({ x: 0, y: 0, w: 320, h: (320 * 768) / 1344 }).h + CONTROL_ROW)
  expect(await between({ ...storyOf('station', '船靠岸'), ...linOf(undefined, 'station') })).toBe(alone + 32)
})
