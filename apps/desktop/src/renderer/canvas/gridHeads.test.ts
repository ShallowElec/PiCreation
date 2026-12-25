import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { Names } from '@picreation/kernel/shared/sweep'
import { expect, it } from 'vitest'
import { gridHeads } from './gridHeads'

const catalog = { models: [], backends: [], runsOn: {} }
const names: Names = { model: () => '模型', lora: () => 'LoRA' }
const base = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, catalog as never, '灯塔')

/** Cell `id` of a CFG × 种子 grid, its picture's box at `x`, `y`, set to CFG `cfg` and seed `seed`. */
const cell = (id: string, cfg: number, seed: number, x: number, y: number, axes: object[] = [{ kind: 'cfg' }, { kind: 'seed' }]) => ({
  node: {
    id,
    type: IMAGE,
    position: { x, y },
    params: { name: id, recipe: { ...base, cfg, seed }, results: [], current: 0, size: 320, gridAxes: axes },
  },
  rect: { x, y, w: 300, h: 200 },
})

const headsOf = (cells: ReturnType<typeof cell>[]) =>
  gridHeads(
    cells.map((c) => c.node),
    (id) => cells.find((c) => c.node.id === id)?.rect ?? null,
    catalog as never,
    names,
  )

it.each([
  [
    'heads each column with its first axis’s value and each row with its second’s, at the middle of their pictures',
    [cell('a', 5, 1, 0, 0), cell('b', 7, 1, 400, 0), cell('c', 5, 2, 0, 300), cell('d', 7, 2, 400, 300)],
    {
      cols: [
        { word: 'CFG 5', at: 150 },
        { word: 'CFG 7', at: 550 },
      ],
      rows: [
        { word: '种子 1', at: 100 },
        { word: '种子 2', at: 400 },
      ],
    },
  ],
  // A cell set to another value in place stands under the head of what it now is, not of where it was made.
  [
    'puts a cell changed in place under the head of its new value',
    [cell('a', 5, 1, 0, 0), cell('b', 5, 1, 400, 0)],
    {
      cols: [{ word: 'CFG 5', at: 350 }],
      rows: [{ word: '种子 1', at: 100 }],
    },
  ],
  [
    'leaves out a picture of another kind of grid framed with them',
    [cell('a', 5, 1, 0, 0), cell('b', 7, 1, 400, 0, [{ kind: 'steps' }])],
    { cols: [{ word: 'CFG 5', at: 150 }], rows: [{ word: '种子 1', at: 100 }] },
  ],
])('%s', (_, cells, heads) => {
  expect(headsOf(cells)).toEqual(heads)
})
