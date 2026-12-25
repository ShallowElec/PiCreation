import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { inputOptions } from './InputChoice'
import { invalidWires } from './wires'

vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

function shot() {
  const backend = {
    models: [{ id: 'model', capabilities: ['image-to-video', 'last-frame', 'references'], imageInputs: { maxImages: 2 } }],
    samplers: [],
    schedulers: [],
    controls: [],
  } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'model', tier: '', width: 64, height: 64, count: 1 }, backend), output: 'video' as const }
  const picture = (id: string) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 320, steps: [], outputs: {} },
  })
  const edge = { id: 'old', from: { node: 'a', port: 'image' }, to: { node: 'shot', port: 'first' } }
  const doc = { nodes: { a: picture('a'), b: picture('b'), shot: picture('shot') }, edges: { old: edge } }
  return { doc, backend }
}

it('a drop between two frame targets names the replacement without changing the existing line', () => {
  const { doc, backend } = shot()
  const options = inputOptions(doc, backend, { node: 'shot', from: 'b', zone: 'last', choose: true })
  expect(options.map((o) => [o.name, o.replace])).toEqual([
    ['参考图', undefined],
    ['替换首帧', 'old'],
    ['尾帧', undefined],
  ])
  expect(doc.edges.old.to.port).toBe('first')
})

it('warns only on unsupported and excess lines after switching models, not an unfilled required slot', () => {
  const { doc, backend } = shot()
  const edge = (id: string, port: string) => ({ ...doc.edges.old, id, to: { node: 'shot', port } })
  const edges = { a: edge('a', 'last'), b: edge('b', 'reference'), c: edge('c', 'reference'), d: edge('d', 'control') }
  expect([...invalidWires({ ...doc, edges }, backend)]).toEqual(['c', 'd'])
})

it.each([
  ['last', '最多添加 1 张尾帧'],
  ['reference', '最多添加 2 张图片'],
] as const)('refuses two files as %s before importing either of them', (zone, message) => {
  const { doc, backend } = shot()
  const options = inputOptions(doc, backend, { node: 'shot', zone, count: 2 })
  expect(options.map((o) => o.blocked)).toEqual([message])
})

it('a wire moved away from its original input can use the remaining slot', () => {
  const { doc, backend } = shot()
  const options = inputOptions(doc, backend, { node: 'shot', from: 'a', rewire: 'old', zone: 'last' })
  expect(options).toMatchObject([{ name: '尾帧', blocked: null, replace: undefined }])
})
