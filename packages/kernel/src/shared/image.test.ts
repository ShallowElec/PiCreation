import { emptyDocument, type ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { connectBlocker, freshness, IMAGE, nameFromPrompt, OUT, runBlocker, type ImageParams, type Recipe, type Role } from './image'

const recipe: Recipe = {
  prompt: '灯塔',
  negative: '',
  model: 'm',
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: 'auto',
  shift: 5,
  steps: 28,
  cfg: 4.5,
  seed: null,
  width: 1024,
  height: 768,
  count: 1,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
}

/** A well-formed asset id that differs for each picture and result. */
const assetId = (id: string, i: number) => `${[...id].map((c) => c.charCodeAt(0).toString(16)).join('')}${i}`.padEnd(64, '0') + '.png'

/** A picture whose current result was made from `made` (default: its own recipe) with `inputs`. */
function picture(
  id: string,
  opts: { recipe?: Recipe | null; made?: Recipe; inputs?: { role: Role; node: string; asset: string }[]; results?: number } = {},
) {
  const own = opts.recipe === undefined ? recipe : opts.recipe
  const results = Array.from({ length: opts.results ?? 1 }, (_, i) => ({
    asset: assetId(id, i),
    width: 1024,
    height: 768,
    ...(own ? { made: { recipe: opts.made ?? own, inputs: opts.inputs ?? [], seed: i } } : {}),
  }))
  const params: ImageParams = {
    name: id,
    recipe: own,
    results,
    current: Math.max(0, results.length - 1),
    size: 260,
    steps: [],
    outputs: {},
  }
  return { id, type: IMAGE, position: { x: 0, y: 0 }, params }
}

function doc(nodes: ReturnType<typeof picture>[], edges: [string, string, Role][] = []): ProjectDocument {
  return {
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: Object.fromEntries(
      edges.map(([from, to, role], i) => [`e${i}`, { id: `e${i}`, from: { node: from, port: OUT }, to: { node: to, port: role } }]),
    ),
  }
}

describe('freshness', () => {
  it.each([
    ['a picture made from its recipe and inputs as they are', doc([picture('a')]), 'a', 'fresh'],
    ['a picture with no result yet', doc([picture('a', { results: 0 })]), 'a', 'empty'],
    ['an imported picture', doc([picture('a', { recipe: null })]), 'a', 'fresh'],
    ['a picture whose recipe changed after its run', doc([picture('a', { made: { ...recipe, steps: 10 } })]), 'a', 'stale-recipe'],
    [
      'a picture whose input was connected after its run',
      doc([picture('src'), picture('a')], [['src', 'a', 'reference']]),
      'a',
      'stale-inputs',
    ],
    [
      'a picture whose input has a newer current result than the one it used',
      doc(
        [picture('src', { results: 2 }), picture('a', { inputs: [{ role: 'reference', node: 'src', asset: assetId('src', 0) }] })],
        [['src', 'a', 'reference']],
      ),
      'a',
      'stale-inputs',
    ],
    [
      'a picture made from the input it still has',
      doc([picture('src'), picture('a', { inputs: [{ role: 'init', node: 'src', asset: assetId('src', 0) }] })], [['src', 'a', 'init']]),
      'a',
      'fresh',
    ],
  ])('%s is %s', (_, d, id, expected) => {
    expect(freshness(d, id)).toBe(expected)
  })
})

describe('connectBlocker', () => {
  const three = doc([picture('a'), picture('b'), picture('c'), picture('photo', { recipe: null })], [['a', 'b', 'init']])
  it.each([
    ['a picture to itself', 'a', 'a', 'reference' as Role, '不能连到自己'],
    ['into an imported picture', 'a', 'photo', 'reference' as Role, '导入的图不能有输入'],
    ['the same pair twice', 'a', 'b', 'reference' as Role, '已经连过了'],
    ['a second picture to redraw from', 'c', 'b', 'init' as Role, '已经有一张重绘的图'],
    ['back into its own source', 'b', 'a', 'reference' as Role, '会连成一个圈'],
    ['a new picture as a second picture to redraw from', null, 'b', 'init' as Role, '已经有一张重绘的图'],
    ['a new picture into an imported one', null, 'photo', 'reference' as Role, '导入的图不能有输入'],
  ])('refuses %s', (_, from, to, role, reason) => {
    expect(connectBlocker(three, from, to, role)).toBe(reason)
  })

  it('allows any number of references', () => {
    const d = doc([picture('a'), picture('b'), picture('c')], [['a', 'c', 'reference']])
    expect(connectBlocker(d, 'b', 'c', 'reference')).toBeNull()
  })
})

describe('runBlocker', () => {
  it.each([
    ['an imported picture', doc([picture('a', { recipe: null })]), '导入的图不需要生成'],
    ['a picture with no description', doc([picture('a', { recipe: { ...recipe, prompt: '  ' } })]), '还没有描述'],
    [
      'a picture whose input has no picture yet',
      doc([picture('src', { results: 0 }), picture('a')], [['src', 'a', 'reference']]),
      '输入「src」还没有图',
    ],
    ['a node that is gone', emptyDocument(), '这不是一张图'],
  ])('keeps %s from running', (_, d, reason) => {
    expect(runBlocker(d, 'a')).toBe(reason)
  })
})

describe('nameFromPrompt', () => {
  it.each([
    ['清晨的海边灯塔，薄雾，胶片质感', '清晨的海边灯塔'],
    ['a very long description without any break at all', 'a very long …'],
    ['   ', '未命名'],
  ])('names %j %j', (prompt, name) => {
    expect(nameFromPrompt(prompt)).toBe(name)
  })
})
