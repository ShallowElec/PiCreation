import type { NodeRecord } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { downgrade, FORMAT, migrate, type RawProject } from './formats'
import { IMAGE, readImage, type Recipe } from './shared/image'

const asset = (n: number, ext = 'png') => `${n.toString(16).padStart(64, '0')}.${ext}`

const recipe: Recipe = {
  output: 'image',
  prompt: '灯塔',
  negative: '',
  model: 'moss',
  tier: 'high',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'moss',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: null,
  width: 512,
  height: 512,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
}
const adjust = { kind: 'adjust', crop: null, rotate: 90, flip: false, brightness: 0, contrast: 0, saturation: 0 } as const
const picture = (n: number, made?: object) => ({ asset: asset(n), width: 512, height: 512, ...(made ? { made } : {}) })

/** A project of the current format with nothing an older one cannot hold: two pictures, an edit step and a line. */
const plain: RawProject = {
  version: FORMAT,
  app: '0.3.0',
  name: '海边',
  document: {
    nodes: {
      a: {
        id: 'a',
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: {
          name: '灯塔',
          recipe,
          results: [
            picture(1, { recipe, inputs: [], seed: 1 }),
            picture(2, { recipe, inputs: [{ role: 'reference', node: 'b', asset: asset(3) }], seed: 2 }),
          ],
          current: 1,
          size: 300,
          steps: [{ id: 's', on: true, ...adjust }],
          outputs: { s: { ...picture(4), made: { input: asset(2), edit: adjust } } },
        },
      },
      b: {
        id: 'b',
        type: IMAGE,
        position: { x: 400, y: 0 },
        params: { name: '参考', recipe: null, results: [picture(3)], current: 0, size: 300 },
      },
    },
    edges: { e: { id: 'e', from: { node: 'b', port: 'image' }, to: { node: 'a', port: 'reference' } } },
  },
}

/** A file as the app reads it: each picture through its schema, so a field left at its default counts as there. */
function meaning(file: RawProject) {
  const document = file['document'] as { nodes: Record<string, NodeRecord>; edges: unknown }
  const nodes = Object.values(document.nodes).map((node) => {
    const params = readImage(node)
    if (!params) throw new Error(`node ${node.id} does not read as a picture`)
    return { ...node, params }
  })
  return { version: file.version, name: file['name'], nodes, edges: document.edges }
}

const below = Array.from({ length: FORMAT - 1 }, (_, i) => i + 1)

describe('downgrade', () => {
  it.each(below)('has a down step for every format below the current one (%i)', (to) => {
    expect(downgrade(plain, to).file.version).toBe(to)
  })

  it.each(below)('round-trips a project without lossy content down to format %i and up', (to) => {
    const { file, lost } = downgrade(plain, to)
    expect(lost).toEqual([])
    expect(meaning(migrate(file))).toEqual(meaning(plain))
  })

  it.each([
    {
      to: 2,
      params: {
        recipe: { ...recipe, output: 'video' },
        results: [
          picture(1),
          {
            kind: 'video',
            ...picture(5, { recipe: { ...recipe, output: 'video' }, inputs: [], seed: 1, cost: { amount: 1, currency: 'USD' } }),
            poster: asset(6),
          },
          { kind: 'audio', asset: asset(7, 'wav'), width: 512, height: 64, duration: 3 },
        ],
      },
      edge: 'first',
      lost: ['1 个视频结果', '1 个声音结果', '1 个视频配方', '1 条首帧或尾帧连线'],
    },
    {
      to: 1,
      params: { recipe: { ...recipe, shift: 7, control: { ...recipe.control, adapter: 'canny' } } },
      edge: 'reference',
      lost: ['1 个配方的 shift', '1 个配方的构图设置'],
    },
    {
      to: 2,
      params: { results: [picture(1, { recipe, inputs: [], seed: 1, cost: { amount: 0.04, currency: 'USD' } })] },
      edge: 'reference',
      lost: ['1 个费用记录'],
    },
  ])('says what going down to format $to drops: $lost', ({ to, params, edge, lost }) => {
    const nodes = plain['document'] as { nodes: Record<string, NodeRecord> }
    const a = nodes.nodes['a'] as NodeRecord
    const file = {
      ...plain,
      document: {
        nodes: { ...nodes.nodes, a: { ...a, params: { ...a.params, current: 0, ...params } } },
        edges: { e: { id: 'e', from: { node: 'b', port: 'image' }, to: { node: 'a', port: edge } } },
      },
    }
    expect(downgrade(file, to).lost.sort()).toEqual([...lost].sort())
  })

  it('goes on showing a picture once the video it showed is dropped', () => {
    const nodes = plain['document'] as { nodes: Record<string, NodeRecord> }
    const a = nodes.nodes['a'] as NodeRecord
    const results = [picture(1), picture(2), { kind: 'video', ...picture(5), poster: asset(6) }, picture(8)]
    const file = {
      ...plain,
      document: { ...(plain['document'] as object), nodes: { a: { ...a, params: { ...a.params, results, current: 2 } } } },
    }
    const params = (downgrade(file, 2).file['document'] as { nodes: Record<string, NodeRecord> }).nodes['a']?.params
    expect(params).toMatchObject({ results: [picture(1), picture(2), picture(8)], current: 1 })
  })
})
