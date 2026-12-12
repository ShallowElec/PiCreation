import { describe, expect, it } from 'vitest'
import type { Offering, Recipe } from './image'
import { cellName, estimateSweep, parseNumbers, parseWords, sweep, type Axis, type Names, type PickCheck } from './sweep'

const recipe: Recipe = {
  output: 'image',
  prompt: '红色的灯塔',
  negative: '',
  model: 'xl',
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: '',
  shift: 5,
  steps: 28,
  cfg: 4.5,
  seed: 7,
  width: 1024,
  height: 1024,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
}

const catalog: Offering = {
  models: [
    {
      id: 'xl',
      name: 'XL',
      tiers: ['reference', 'high', 'turbo'],
      family: 'sdxl',
      capabilities: ['text-to-image', 'control'],
      backend: 'local',
    },
    { id: 'flux', name: 'Flux', tiers: ['reference', 'high', 'low'], family: 'flux', capabilities: ['text-to-image'], backend: 'local' },
    {
      id: 'turbo',
      name: 'Turbo',
      tiers: ['high'],
      family: 'sdxl',
      capabilities: ['text-to-image', 'control'],
      limits: { steps: { min: 1, max: 30 } },
      backend: 'cloud',
    },
  ],
  backends: [
    {
      id: 'local',
      offers: {
        vaes: [],
        loras: [{ id: 'detail', name: 'Detail', family: 'sdxl' }],
        samplers: ['euler', 'dpmpp_2m'],
        schedulers: ['normal'],
        controls: [{ id: 'depth', name: 'Depth', kinds: ['depth'] }],
      },
    },
    {
      id: 'cloud',
      offers: {
        vaes: [],
        loras: [],
        samplers: ['euler'],
        schedulers: ['normal'],
        controls: [{ id: 'depth', name: 'Depth', kinds: ['depth'] }],
      },
    },
  ],
}

/** The model ref of a recipe imported with the XL model, named as the tool that made it named the file. */
const xlRef = { kind: 'model' as const, name: 'sd_xl_base_1.0' }

const cells = (axes: Axis[], base = recipe) => {
  const result = sweep(base, axes, catalog, [], () => 0.5)
  if (!('cells' in result)) throw new Error(JSON.stringify(result))
  return result.cells.map(({ recipe: r, name, row, col }) => ({ name, row, col, r }))
}

describe('sweep', () => {
  it.each<[string, Axis[], { name: string; row: number; col: number; has: Partial<Recipe> }[]]>([
    [
      'one axis lays its values out in a row',
      [{ kind: 'cfg', values: [3, 5] }],
      [
        { name: 'CFG 3', row: 0, col: 0, has: { cfg: 3, seed: 7 } },
        { name: 'CFG 5', row: 0, col: 1, has: { cfg: 5, seed: 7 } },
      ],
    ],
    [
      'two axes make every pair, the first across and the second down',
      [
        { kind: 'cfg', values: [3, 5] },
        { kind: 'seed', values: [1, 2] },
      ],
      [
        { name: 'CFG 3 种子 1', row: 0, col: 0, has: { cfg: 3, seed: 1 } },
        { name: 'CFG 5 种子 1', row: 0, col: 1, has: { cfg: 5, seed: 1 } },
        { name: 'CFG 3 种子 2', row: 1, col: 0, has: { cfg: 3, seed: 2 } },
        { name: 'CFG 5 种子 2', row: 1, col: 1, has: { cfg: 5, seed: 2 } },
      ],
    ],
    [
      'a prompt axis replaces every match of its search word',
      [{ kind: 'prompt', search: '红', values: ['红', '蓝'] }],
      [
        { name: '红', row: 0, col: 0, has: { prompt: '红色的灯塔' } },
        { name: '蓝', row: 0, col: 1, has: { prompt: '蓝色的灯塔' } },
      ],
    ],
    [
      'a LoRA axis adds the LoRA at each weight',
      [{ kind: 'lora', id: 'detail', name: 'Detail', values: [0, 0.8] }],
      [
        { name: 'Detail 0', row: 0, col: 0, has: { loras: [{ id: 'detail', strength: 0 }] } },
        { name: 'Detail 0.8', row: 0, col: 1, has: { loras: [{ id: 'detail', strength: 0.8 }] } },
      ],
    ],
    [
      'a model axis fits each cell to its model, and only the source’s own model keeps the ref that names it',
      [
        {
          kind: 'model',
          values: [
            { model: 'xl', tier: 'high', name: 'XL' },
            { model: 'flux', tier: 'high', name: 'Flux' },
          ],
        },
      ],
      [
        { name: 'XL', row: 0, col: 0, has: { model: 'xl', loras: [{ id: 'detail', strength: 1 }], refs: [xlRef] } },
        { name: 'Flux', row: 0, col: 1, has: { model: 'flux', loras: [], refs: [] } },
      ],
    ],
    [
      'a model axis and a 质量 axis make each model at each level, at the tier the model names that level by',
      [
        {
          kind: 'model',
          values: [
            { model: 'xl', tier: 'high', name: 'XL' },
            { model: 'flux', tier: 'high', name: 'Flux' },
          ],
        },
        { kind: 'quality', values: ['极速', '高', '最高'] },
      ],
      [
        { name: 'XL 极速', row: 0, col: 0, has: { model: 'xl', tier: 'turbo' } },
        { name: 'Flux 极速', row: 0, col: 1, has: { model: 'flux', tier: 'low' } },
        { name: 'XL 高', row: 1, col: 0, has: { model: 'xl', tier: 'high' } },
        { name: 'Flux 高', row: 1, col: 1, has: { model: 'flux', tier: 'high' } },
        { name: 'XL 最高', row: 2, col: 0, has: { model: 'xl', tier: 'reference' } },
        { name: 'Flux 最高', row: 2, col: 1, has: { model: 'flux', tier: 'reference' } },
      ],
    ],
    [
      'a 质量 axis runs from the lowest level up, whatever order its levels were picked in',
      [{ kind: 'quality', values: ['高', '极速', '最高'] }],
      [
        { name: '极速', row: 0, col: 0, has: { tier: 'turbo' } },
        { name: '高', row: 0, col: 1, has: { tier: 'high' } },
        { name: '最高', row: 0, col: 2, has: { tier: 'reference' } },
      ],
    ],
    [
      'a 质量 axis across keeps its level on the model a model axis down picks',
      [
        { kind: 'quality', values: ['极速', '最高'] },
        { kind: 'model', values: [{ model: 'flux', tier: 'high', name: 'Flux' }] },
      ],
      [
        { name: '极速 Flux', row: 0, col: 0, has: { model: 'flux', tier: 'low' } },
        { name: '最高 Flux', row: 0, col: 1, has: { model: 'flux', tier: 'reference' } },
      ],
    ],
  ])('%s', (_, axes, expected) => {
    const base = axes[0]?.kind === 'model' ? { ...recipe, loras: [{ id: 'detail', strength: 1 }], refs: [xlRef] } : recipe
    const got = cells(axes, base)
    expect(got.map(({ name, row, col }) => ({ name, row, col }))).toEqual(expected.map(({ name, row, col }) => ({ name, row, col })))
    got.forEach(({ r }, i) => expect(r).toMatchObject(expected[i]?.has ?? {}))
  })

  it('gives a recipe that draws a new seed each run one seed for every cell', () => {
    const seeds = cells([{ kind: 'cfg', values: [3, 5, 7] }], { ...recipe, seed: null }).map(({ r }) => r.seed)
    expect(new Set(seeds).size).toBe(1)
    expect(seeds[0]).not.toBeNull()
  })

  it('leaves out the models that cannot take the inputs and says which', () => {
    const axis: Axis = {
      kind: 'model',
      values: [
        { model: 'xl', tier: 'high', name: 'XL' },
        { model: 'flux', tier: 'high', name: 'Flux' },
        { model: 'turbo', tier: 'high', name: 'Turbo' },
      ],
    }
    const result = sweep(recipe, [axis], catalog, ['control'])
    expect(result).toMatchObject({ skipped: ['Flux：当前模型没有可用的 ControlNet'] })
    expect('cells' in result && result.cells.map((c) => c.name)).toEqual(['XL', 'Turbo'])
  })

  it.each<[string, Axis[], string, Partial<Recipe>?]>([
    ['no axis', [], '先选一个轴'],
    ['one axis with one value, which compares nothing', [{ kind: 'cfg', values: [3] }], '至少要有两个值'],
    [
      'three axes',
      [
        { kind: 'cfg', values: [3] },
        { kind: 'steps', values: [20] },
        { kind: 'seed', values: [1] },
      ],
      '最多 2 个轴',
    ],
    [
      'more than 36 cells',
      [
        { kind: 'cfg', values: [1, 2, 3, 4, 5, 6, 7] },
        { kind: 'seed', values: [1, 2, 3, 4, 5, 6] },
      ],
      '最多 36 张，当前 42 张',
    ],
    [
      'two axes of one kind',
      [
        { kind: 'cfg', values: [3] },
        { kind: 'cfg', values: [5] },
      ],
      '两个轴不能是同一项',
    ],
    ['a search word the description does not have', [{ kind: 'prompt', search: '绿', values: ['蓝'] }], '提示词里没有「绿」'],
    [
      'a model axis with no model left',
      [{ kind: 'model', values: [{ model: 'flux', tier: 'high', name: 'Flux' }] }],
      '没有能用的模型：Flux：当前模型没有可用的 ControlNet',
    ],
    [
      'a model axis left with one model, saying why the other was left out',
      [
        {
          kind: 'model',
          values: [
            { model: 'xl', tier: 'high', name: 'XL' },
            { model: 'flux', tier: 'high', name: 'Flux' },
          ],
        },
      ],
      '至少要有两个值；跳过 Flux：当前模型没有可用的 ControlNet',
    ],
  ])('refuses %s', (_, axes, reason, base = {}) => {
    expect(sweep({ ...recipe, ...base }, axes, catalog, ['control'])).toEqual({ refused: reason })
  })

  it('waits for an axis with no values yet rather than refusing it', () => {
    expect(sweep(recipe, [{ kind: 'quality', values: [] }], catalog, [])).toEqual({ waiting: true })
  })

  const xlAndTurbo: Axis = {
    kind: 'model',
    values: [
      { model: 'xl', tier: 'high', name: 'XL' },
      { model: 'turbo', tier: 'high', name: 'Turbo' },
    ],
  }

  it.each<[string, Axis[], [string, string | undefined][], Partial<Recipe>?]>([
    [
      'a 质量 one model of a model axis does not have',
      [xlAndTurbo, { kind: 'quality', values: ['高', '最高'] }],
      [
        ['XL 高', undefined],
        ['Turbo 高', undefined],
        ['XL 最高', undefined],
        ['Turbo 最高', 'Turbo 没有质量「最高」'],
      ],
    ],
    [
      "a sampler one model's backend does not offer",
      [xlAndTurbo, { kind: 'sampler', values: ['euler', 'dpmpp_2m'] }],
      [
        ['XL euler', undefined],
        ['Turbo euler', undefined],
        ['XL dpmpp_2m', undefined],
        ['Turbo dpmpp_2m', 'Turbo 没有采样器「dpmpp_2m」'],
      ],
    ],
    [
      'steps past what its model takes',
      [{ kind: 'steps', values: [20, 40] }],
      [
        ['20 步', undefined],
        ['40 步', '「40 步」超出 Turbo 的上限 30'],
      ],
      { model: 'turbo' },
    ],
    [
      'a LoRA its model does not take',
      [{ kind: 'lora', id: 'detail', name: 'Detail', values: [0.5, 1] }],
      [
        ['Detail 0.5', 'Detail 不适用于这个模型'],
        ['Detail 1', 'Detail 不适用于这个模型'],
      ],
      { model: 'flux' },
    ],
  ])('keeps a cell its model cannot make as it is named, blocked with why: %s', (_, axes, expected, base = {}) => {
    const result = sweep({ ...recipe, ...base }, axes, catalog, ['control'], () => 0.5)
    expect('cells' in result && result.cells.map((c) => [c.name, c.blocked])).toEqual(expected)
  })

  it.each<[string, Axis[], Partial<Recipe>, Partial<Recipe>?]>([
    ['a 质量 its model does not have', [xlAndTurbo, { kind: 'quality', values: ['高', '最高'] }], { model: 'turbo', tier: 'reference' }],
    ['steps past what its model takes', [{ kind: 'steps', values: [20, 40] }], { model: 'turbo', steps: 40 }, { model: 'turbo' }],
    [
      'a word whose value holds the word itself, replaced once',
      [
        { kind: 'prompt', search: '灯塔', values: ['黑色灯塔', '灯塔'] },
        { kind: 'quality', values: ['高', '最高'] },
      ],
      { prompt: '红色的黑色灯塔', tier: 'reference' },
      { model: 'turbo' },
    ],
  ])('a cell its model cannot make holds the values its name says, not those fitting gives it: %s', (_, axes, has, base = {}) => {
    const result = sweep({ ...recipe, ...base }, axes, catalog, [], () => 0.5)
    expect('cells' in result && result.cells.find((c) => c.blocked)?.recipe).toMatchObject(has)
  })
})

describe('cellName', () => {
  const names: Names = {
    model: ({ model, tier }, withTier) => `${catalog.models.find((m) => m.id === model)?.name ?? model}${withTier ? ` ${tier}` : ''}`,
    lora: (_, id) => `LoRA ${id}`,
  }
  const models = (withTier: boolean): Axis => ({
    kind: 'model',
    values: ['xl', 'turbo'].map((model) => ({ model, tier: 'high', name: names.model({ model, tier: 'high', refs: [] }, withTier) })),
  })

  it.each<[string, Axis[]]>([
    ['models by 质量, a cell its model cannot make among them', [{ kind: 'quality', values: ['高', '最高'] }, models(false)]],
    ['models with their 质量 by CFG', [models(true), { kind: 'cfg', values: [3, 5] }]],
    [
      'steps by sampler',
      [
        { kind: 'steps', values: [20, 30] },
        { kind: 'sampler', values: ['euler', 'dpmpp_2m'] },
      ],
    ],
    [
      'seeds by LoRA weights',
      [
        { kind: 'seed', values: [1, 2] },
        { kind: 'lora', id: 'detail', name: 'LoRA detail', values: [0.5, 1] },
      ],
    ],
  ])('built again from a cell’s recipe is the name the grid gave it: %s', (_, axes) => {
    const result = sweep(recipe, axes, catalog, [], () => 0.5)
    if (!('cells' in result)) throw new Error(JSON.stringify(result))
    expect(result.cells.map((c) => c.gridAxes && cellName(c.recipe, c.gridAxes, catalog, names))).toEqual(result.cells.map((c) => c.name))
  })
})

describe('estimateSweep', () => {
  const modelAxis: Axis = {
    kind: 'model',
    values: [
      { model: 'xl', tier: 'high', name: 'XL' },
      { model: 'turbo', tier: 'high', name: 'Turbo' },
    ],
  }
  const grid = cells([modelAxis, { kind: 'cfg', values: [3, 5] }], { ...recipe, count: 2 }).map(({ r, name, row, col }) => ({
    recipe: r,
    name,
    row,
    col,
  }))
  const local: PickCheck = { pick: { model: 'xl', tier: 'high' }, result: { ok: true, seconds: 4 } }
  const cloud: PickCheck = {
    pick: { model: 'turbo', tier: 'high' },
    result: { ok: true, seconds: 10, cost: { amount: 0.5, currency: 'CNY' } },
  }

  it.each<[string, PickCheck[] | null, ReturnType<typeof estimateSweep>]>([
    [
      "sums each cell's own model's check, times the count for its time and its cost",
      [local, cloud],
      { seconds: 56, partial: false, costs: [{ amount: 2, currency: 'CNY' }], refused: [] },
    ],
    [
      "times the cells whose model's check has come, as partial, and knows no cost until all have",
      [local],
      { seconds: 16, partial: true, costs: null, refused: [] },
    ],
    [
      'lists a model whose check refuses once',
      [local, { pick: cloud.pick, result: { ok: false, reason: '缺少 API 密钥' } }],
      { seconds: 16, partial: true, costs: [], refused: [{ pick: cloud.pick, result: { ok: false, reason: '缺少 API 密钥' } }] },
    ],
    ['knows no time when no check says one', null, { seconds: null, partial: true, costs: null, refused: [] }],
  ])('%s', (_, checks, expected) => {
    expect(estimateSweep(grid, checks, 2)).toEqual(expected)
  })
})

describe('parseNumbers', () => {
  it.each<[Parameters<typeof parseNumbers>[0], string, number[] | string]>([
    ['cfg', '3, 5，7.5', [3, 5, 7.5]],
    ['steps', '20、30', [20, 30]],
    ['seed', '随机 2', [2 ** 31, 2 ** 31]],
    ['seed', '随机 40', '最多 36 张，当前 40 张'],
    ['steps', '20, 2.5', '「2.5」不是可用的步数值'],
    ['cfg', '3, 高', '「高」不是可用的 CFG 值'],
    ['cfg', '31', '「31」不是可用的 CFG 值'],
  ])('reads %s from 「%s」', (kind, text, expected) => {
    expect(parseNumbers(kind, text, () => 0.5)).toEqual(expected)
  })
})

describe('parseWords', () => {
  it('splits on commas of either width and 、, keeping spaces inside a value', () => {
    expect(parseWords('red hat, 蓝，绿、 ')).toEqual(['red hat', '蓝', '绿'])
  })
})
