import { emptyDocument, type ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import type { BackendCatalog } from '@picreation/plugin-api'
import type { BackendInfo, BackendModel, BackendSummary } from './api'
import {
  draftSampling,
  initialSampling,
  connectBlocker,
  fitBlocker,
  fitChange,
  fitRecipe,
  freshness,
  IMAGE,
  inputIssue,
  modelBlocker,
  modelInputs,
  money,
  nameFromPrompt,
  offersFor,
  olderMade,
  OUT,
  pastBudget,
  placeOf,
  PROMPT,
  projectCost,
  recipeSchema,
  replacedLine,
  resultSchema,
  runBlocker,
  runnableModels,
  runRecipe,
  takes,
  type ImageParams,
  type Offering,
  type Recipe,
  type RecipeRef,
  type Role,
  type Socket,
} from './image'
import { NOTE, TEXT, TEXT_OUT, type TextMode } from './text'

const nothingOffered = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

const recipe: Recipe = {
  output: 'image',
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
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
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
    ['a picture asked to make more next time', doc([picture('a', { made: { ...recipe, count: recipe.count + 3 } })]), 'a', 'fresh'],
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
      'a picture whose recipe and input both changed after its run',
      doc([picture('src'), picture('a', { made: { ...recipe, steps: 10 } })], [['src', 'a', 'reference']]),
      'a',
      'stale-both',
    ],
    [
      'a picture made from the input it still has',
      doc([picture('src'), picture('a', { inputs: [{ role: 'init', node: 'src', asset: assetId('src', 0) }] })], [['src', 'a', 'init']]),
      'a',
      'fresh',
    ],
    [
      'a picture whose layout line was drawn and taken away again',
      doc([picture('a', { recipe: { ...recipe, control: { ...recipe.control, from: 'picture' } }, made: recipe })]),
      'a',
      'fresh',
    ],
    [
      'a picture that followed its layout as a map and now reads its depth first',
      doc(
        [
          picture('src'),
          picture('a', {
            recipe: { ...recipe, control: { ...recipe.control, from: 'picture' } },
            made: recipe,
            inputs: [{ role: 'control', node: 'src', asset: assetId('src', 0) }],
          }),
        ],
        [['src', 'a', 'control']],
      ),
      'a',
      'stale-recipe',
    ],
  ])('%s is %s', (_, d, id, expected) => {
    expect(freshness(d, id)).toBe(expected)
  })
})

describe('olderMade', () => {
  /** Picture `p` set to `own`, its results made from these prompts, a run each, the one at `current` shown. */
  const shown = (prompts: string[], current: number, own = recipe): ProjectDocument => {
    const node = picture('p', { recipe: own })
    const results = prompts.map((prompt, i) => ({
      asset: assetId('p', i),
      width: 1024,
      height: 768,
      made: { recipe: { ...recipe, prompt }, inputs: [], seed: i },
    }))
    return doc([{ ...node, params: { ...node.params, results, current } }])
  }

  it.each([
    ['an older result made from other settings than the picture runs now is told', shown(['雪山', '灯塔'], 0), '雪山'],
    [
      'an older result of the newest run is told once the picture’s settings changed since',
      shown(['雪山', '雪山'], 0, { ...recipe, prompt: '海边' }),
      '雪山',
    ],
    [
      'an older result made from what the picture runs now is not, though the newest was made otherwise',
      shown(['灯塔', '雪山'], 0),
      undefined,
    ],
    ['the newest result is not, made otherwise or not', shown(['雪山', '雪山'], 1), undefined],
  ])('how the result a picture shows was made: %s', (_, document, prompt) => {
    expect(olderMade(document, 'p')?.recipe.prompt).toBe(prompt)
  })
})

describe('connectBlocker', () => {
  const three = doc([picture('a'), picture('b'), picture('c'), picture('photo', { recipe: null })], [['a', 'b', 'init']])
  it.each([
    ['a picture to itself', 'a', 'a', 'reference' as Role, '不能连到自己'],
    ['into an imported picture', 'a', 'photo', 'reference' as Role, '导入的图片不能有输入'],
    ['the same pair twice', 'a', 'b', 'reference' as Role, '已经连过了'],
    ['back into its own source', 'b', 'a', 'reference' as Role, '会连成一个圈'],
    ['a new picture into an imported one', null, 'photo', 'reference' as Role, '导入的图片不能有输入'],
  ])('refuses %s', (_, from, to, role, reason) => {
    expect(connectBlocker(three, from, to, role)).toBe(reason)
  })

  it.each<[string, string | null, Socket, string | undefined, string | null]>([
    ['a second picture to redraw from replaces the first', 'c', 'init', undefined, 'e0'],
    ['a new picture to redraw from replaces the first', null, 'init', undefined, 'e0'],
    ['a reference is added beside the others', 'c', 'reference', undefined, null],
    ['the line moved there replaces nothing', 'c', 'init', 'e0', null],
  ])('%s', (_, from, role, moving, replaced) => {
    expect(connectBlocker(three, from, 'b', role, undefined, moving)).toBeNull()
    expect(replacedLine(three, 'b', role, moving)?.id ?? null).toBe(replaced)
  })

  it('allows any number of references', () => {
    const d = doc([picture('a'), picture('b'), picture('c')], [['a', 'c', 'reference']])
    expect(connectBlocker(d, 'b', 'c', 'reference')).toBeNull()
  })

  const catalog = {
    models: [
      { id: 'm', name: 'm', tiers: [] },
      { id: 'v', name: 'v', tiers: [], capabilities: ['text-to-video', 'image-to-video'] },
    ],
    capabilities: ['text-to-image', 'image-to-image'],
    ...nothingOffered,
  } satisfies Pick<BackendCatalog, 'models' | 'capabilities' | 'vaes' | 'loras' | 'samplers' | 'schedulers' | 'controls'>
  const moving = {
    ...picture('clip'),
    params: { ...picture('clip').params, results: [{ kind: 'video' as const, asset: assetId('clip', 0), width: 64, height: 36 }] },
  }
  const media = doc([picture('a'), picture('v', { recipe: { ...recipe, output: 'video', model: 'v' } }), moving])
  it.each([
    ['a first frame into a picture', 'a', 'clip', 'first' as Role, '首帧不适用于图片'],
    ['a picture to redraw into a video', 'a', 'v', 'init' as Role, '底图不适用于视频'],
    ['a last frame into a video whose model cannot end on one', 'a', 'v', 'last' as Role, '当前模型不能指定尾帧'],
    ['a video as a first frame', 'clip', 'v', 'first' as Role, '只有图片能作为首帧'],
  ])('refuses %s', (_, from, to, role, reason) => {
    expect(connectBlocker(media, from, to, role, catalog)).toBe(reason)
  })

  it('refuses an unrendered sound as an image reference without dropping a usable previous still', () => {
    const audio = { ...recipe, output: 'audio' as const }
    const board = doc([
      picture('empty', { recipe: audio, results: 0 }),
      picture('still', { recipe: audio, made: recipe }),
      picture('target'),
    ])
    expect(connectBlocker(board, 'empty', 'target', 'reference')).toBe('只有图片能作为参考')
    expect(connectBlocker(board, 'still', 'target', 'reference')).toBeNull()
  })

  it('lets a picture be a video’s first frame when its model can start from one', () => {
    expect(connectBlocker(media, 'a', 'v', 'first', catalog)).toBeNull()
  })
})

/**
 * Two backends: a local one running an SDXL and a Flux model, with LoRAs, a VAE and a control adapter for SDXL, and a
 * cloud one with a sampler of its own and nothing else.
 */
const sdxl = { family: 'sdxl' }
const localOffers = {
  vaes: [{ id: 'xl-vae', name: 'xl-vae', ...sdxl }],
  loras: [
    { id: 'xl-lora', name: 'xl-lora', ...sdxl },
    { id: 'any-lora', name: 'any-lora' },
  ],
  samplers: ['euler', 'dpmpp'],
  schedulers: ['normal', 'karras'],
  controls: [{ id: 'xl-depth', name: 'xl-depth', kinds: ['depth', 'canny'], ...sdxl }],
}
const cloudOffers = { vaes: [], loras: [], samplers: ['flow'], schedulers: [], controls: [] }
const two: Parameters<typeof fitRecipe>[1] = {
  models: [
    { id: 'xl', name: 'xl', tiers: ['high'], capabilities: ['text-to-image', 'image-to-image', 'control'], backend: 'local', ...sdxl },
    { id: 'flux', name: 'flux', tiers: ['high'], capabilities: ['text-to-image'], backend: 'local', family: 'flux' },
    { id: 'cloud', name: 'cloud', tiers: ['high'], capabilities: ['text-to-image', 'control'], backend: 'cloud' },
  ],
  backends: [
    { id: 'local', offers: localOffers },
    { id: 'cloud', offers: cloudOffers },
  ],
}

it.each([
  [
    'an out-of-frame coordinate',
    [
      { x: 0, y: 0, t: 0 },
      { x: 1.1, y: 1, t: 1 },
    ],
  ],
  [
    'a zero-length interval',
    [
      { x: 0, y: 0, t: 0 },
      { x: 1, y: 1, t: 0 },
      { x: 0, y: 0, t: 1 },
    ],
  ],
  [
    'an incomplete trip',
    [
      { x: 0, y: 0, t: 0 },
      { x: 1, y: 1, t: 0.5 },
    ],
  ],
])('rejects a saved path with %s before it can become prompt guidance', (_, points) => {
  expect(recipeSchema.safeParse({ ...recipe, creation: { motion: { subject: '落叶', points } } }).success).toBe(false)
})
describe('fitRecipe', () => {
  it.each(['pose', 'lineart'])('does not reuse the other family’s adapter or relabel a %s drawing as depth', (kind) => {
    const models = ['z', 'q'].map((id) => ({
      id,
      family: id,
      name: id,
      tiers: [],
      capabilities: ['text-to-image', 'control'],
      creative: { drawing: { kinds: ['pose' as const, 'scribble' as const], fullRange: true } },
    }))
    const controls = [
      { id: 'ca', family: 'z', name: 'A', kinds: ['depth', 'pose', 'scribble'] },
      { id: 'cb', family: 'q', name: 'B', kinds: ['depth', 'pose', 'scribble', 'lineart'] },
    ]
    const current = { ...recipe, model: 'q', control: { ...recipe.control, adapter: 'cb', kind, start: 0.2 } }
    const available = { ...nothingOffered, models, controls, capabilities: [] }
    const next = fitChange(current, { model: 'z' }, available)
    expect(next.control).toEqual({ ...recipe.control, adapter: '', kind, start: 0.2 })
    const resized = fitChange(next, { width: 768 }, available)
    expect(resized.control).toEqual(next.control)
  })
  const catalog = {
    ...nothingOffered,
    models: [
      { id: 'm', name: 'm', tiers: ['high'] },
      {
        id: 'v',
        name: 'v',
        tiers: ['std'],
        capabilities: ['text-to-video' as const],
        limits: {
          sizes: [
            { width: 1280, height: 720 },
            { width: 720, height: 1280 },
          ],
          durations: [4, 8],
          fps: [24],
        },
      },
    ],
    capabilities: ['text-to-image' as const],
  }

  it('gives a recipe turned into a video the model that makes videos, at its size of the nearest shape and its nearest length', () => {
    const fitted = fitRecipe({ ...recipe, output: 'video', width: 768, height: 1024, duration: 5, fps: 30 }, catalog)
    expect(fitted).toMatchObject({ model: 'v', tier: 'std', width: 720, height: 1280, duration: 4, fps: 24 })
  })

  it('leaves a picture’s size alone when its model makes any size', () => {
    expect(fitRecipe({ ...recipe, model: 'v', width: 768, height: 1024 }, catalog)).toMatchObject({ model: 'm', width: 768, height: 1024 })
  })

  const onXl: Recipe = {
    ...recipe,
    model: 'xl',
    loras: [
      { id: 'xl-lora', strength: 0.8 },
      { id: 'any-lora', strength: 1 },
    ],
    vae: 'xl-vae',
    sampler: 'dpmpp',
    scheduler: 'karras',
    control: { ...recipe.control, adapter: 'xl-depth', kind: 'canny' },
  }
  it.each<[string, Partial<Recipe>, Partial<Recipe>]>([
    [
      'drops the LoRAs and VAE of another family when the model changes',
      { model: 'flux' },
      { loras: [{ id: 'any-lora', strength: 1 }], vae: '' },
    ],
    ['drops a VAE its backend does not offer', { vae: 'gone' }, { vae: '' }],
    [
      'gives a model of another backend that backend’s sampler, and keeps the scheduler when it lists none',
      { model: 'cloud' },
      { loras: [], vae: '', sampler: 'flow', scheduler: 'karras', control: { ...onXl.control, adapter: '' } },
    ],
    [
      'drops a control adapter its backend does not offer, and takes the first kind of the one it falls back to',
      { control: { ...onXl.control, adapter: 'gone', kind: 'seg' } },
      { control: { ...onXl.control, adapter: '', kind: 'depth' } },
    ],
    ['changes nothing its model’s backend offers', {}, {}],
  ])('%s', (_, patch, changed) => {
    expect(fitRecipe({ ...onXl, ...patch }, two)).toEqual({ ...onXl, ...patch, ...changed })
  })
})

describe('fitChange', () => {
  const model: RecipeRef = { kind: 'model', name: 'Juggernaut XL' }
  const xlLora: RecipeRef = { kind: 'lora', name: 'xl-detail', family: 'sdxl' }
  const anyLora: RecipeRef = { kind: 'lora', name: 'ink' }
  const imported: Recipe = { ...recipe, model: 'xl', refs: [model, xlLora, anyLora] }
  it.each<[string, Partial<Recipe>, RecipeRef[]]>([
    ['drops the model ref and the LoRA refs of another family when another model is picked', { model: 'flux' }, [anyLora]],
    ['keeps every ref while the model stays', { model: 'xl', width: 768 }, [model, xlLora, anyLora]],
  ])('%s', (_, patch, refs) => {
    expect(fitChange(imported, patch, two).refs).toEqual(refs)
  })

  const source = { model: 'xl', plugin: 'acme.flow', asset: `${'f'.repeat(64)}.json` }
  it.each<[string, Partial<Recipe>, Recipe['source']]>([
    ['another model is picked', { model: 'flux' }, undefined],
    ['the model stays', { model: 'xl', width: 768 }, source],
  ])('keeps the file the model was brought in by only while it keeps the model: %s', (_, patch, kept) => {
    expect(fitChange({ ...recipe, model: 'xl', source }, patch, two).source).toEqual(kept)
  })
})

describe('fitChange keeps the 质量 level across models', () => {
  // A platform names its levels its own way (`levels`); the engines use the known ids.
  const levels: Parameters<typeof fitRecipe>[1] = {
    ...nothingOffered,
    capabilities: ['text-to-image'],
    models: [
      { id: 'cloud', name: 'cloud', tiers: ['standard', 'fast'], levels: { fast: 'turbo', standard: 'standard' } },
      { id: 'sft', name: 'sft', tiers: ['reference', 'high', 'turbo'] },
      { id: 'base', name: 'base', tiers: ['reference', 'high'] },
      { id: 'mid', name: 'mid', tiers: ['high', 'turbo'] },
    ],
  }
  it.each<[string, Pick<Recipe, 'model' | 'tier'>, string, string]>([
    ['a platform’s 极速 stays 极速 on an engine that has it', { model: 'cloud', tier: 'fast' }, 'sft', 'turbo'],
    ['an engine’s 极速 stays 极速 on a platform that has it', { model: 'sft', tier: 'turbo' }, 'cloud', 'fast'],
    ['a level the new model lacks gives way to its nearest', { model: 'cloud', tier: 'fast' }, 'base', 'high'],
    ['of two levels as near, the lower is taken', { model: 'cloud', tier: 'standard' }, 'mid', 'turbo'],
  ])('%s', (_, from, model, tier) => {
    expect(fitChange({ ...recipe, ...from }, { model }, levels).tier).toBe(tier)
  })
})

it('starts a new video with what its model states, not what suits a picture', () => {
  const model = { id: 'v', name: 'V', tiers: [], backend: 'b', capabilities: ['text-to-video'], samplingDefaults: { steps: 50, cfg: 6 } }
  const video: Recipe = { ...recipe, model: 'v', output: 'video' }
  expect(initialSampling(video, { runsOn: {}, backends: [], models: [model] } as BackendInfo)).toMatchObject({ steps: 50, cfg: 6 })
})

describe('a new picture with a model that says all it starts from', () => {
  const START = { steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras', negative: 'blurry' }
  const info = {
    runsOn: {},
    backends: [
      { id: 'b', offers: { samplers: ['euler', 'dpmpp_2m'], schedulers: ['normal', 'karras'], vaes: [], loras: [], controls: [] } },
    ],
    models: [
      { id: 'small', samplingDefaults: { pixels: 512 * 512 } },
      { id: 'full', samplingDefaults: { ...START, pixels: 1024 * 1024 } },
      { id: 'plain' },
    ].map((m) => ({ name: m.id, tiers: [], backend: 'b', capabilities: ['text-to-image'], ...m })),
  } as unknown as BackendInfo
  const PLAIN = { steps: 30, cfg: 3, sampler: 'euler', scheduler: 'normal', negative: '' }
  const size = (width: number, height: number) => ({ width, height })
  const asked = { ...recipe, ...PLAIN, ...size(1024, 768) }
  const start = (model: string, more: Partial<Recipe> = {}, set?: Partial<Recipe>) =>
    initialSampling({ ...asked, ...more, model }, info, set)

  it.each([
    ['full', {}, { ...START, ...size(1184, 880) }],
    ['full', size(1344, 768), size(1344, 768)],
    ['small', size(768, 1344), { ...PLAIN, ...size(384, 672) }],
    ['plain', {}, { ...PLAIN, ...size(1024, 768) }],
  ])('%s from %o', (model, more, expected) => {
    expect(start(model, more)).toMatchObject(expected)
  })

  it.each([
    [64 ** 2, {}, 112, 64],
    [4096 ** 2, { side: 8192 }, 4096, 2336],
    [1024 ** 2, { grid: 128, side: 1000 }, 896, 512],
    [1024 ** 2, { grid: 64, pixels: { native: 512 ** 2, max: 512 ** 2 } }, 640, 384],
    [64 ** 2, { pixels: { native: 64 ** 2, max: 64 ** 2 } }, 64, 64],
  ] as const)('fits a %i-pixel recommendation within the recipe and model limits %j', (pixels, limits, width, height) => {
    const model = { ...info.models[0]!, samplingDefaults: { pixels }, limits }
    const wide = { ...asked, ...size(1344, 768), model: model.id }
    expect(initialSampling(wide, { ...info, models: [model] })).toMatchObject({ width, height })
  })

  it.each([
    [0, ''],
    [1, ''],
    [1.5, 'blurry'],
  ] as const)('uses the final CFG %s for automatic negative prompts on creation and model changes', (cfg, negative) => {
    const before = { ...start('small'), cfg }
    expect(start('full', { cfg }, { cfg })).toMatchObject({ cfg, negative })
    expect(draftSampling(before, { ...before, model: 'full' }, info, { cfg: true })).toMatchObject({ cfg, negative })
    expect(start('full', {}, { cfg, negative: 'blurry' }).negative).toBe('blurry')
  })

  it('fits a draft to a new model’s size limits even without sampling defaults', () => {
    const limited = { ...info.models[2]!, id: 'limited', limits: { grid: 64, side: 800 } }
    const before = start('plain')
    const next = draftSampling(before, { ...before, model: limited.id }, { ...info, models: [...info.models, limited] })
    expect(next).toMatchObject(size(768, 576))
  })

  it('only toggles automatic negative prompts when a draft crosses CFG 1', () => {
    const original = start('full')
    const low = draftSampling(original, { ...original, cfg: 1 }, info, { cfg: true })
    expect(low.negative).toBe('')
    expect(draftSampling(low, { ...low, cfg: 2 }, info, { cfg: true }).negative).toBe('blurry')
    expect(draftSampling(original, { ...original, cfg: 1 }, info, { negative: true }).negative).toBe('blurry')
  })

  it('takes nothing of the model it was first drafted with, and goes back to the size asked for', () => {
    expect(initialSampling({ ...start('full'), model: 'plain' }, info)).toEqual(start('plain'))
    expect(draftSampling(start('full'), { ...start('full'), model: 'plain' }, info)).toEqual(start('plain'))
  })

  it('does not apply a model’s sampler pair to steps the person supplied', () => {
    const own = { steps: 4 }
    const expected = { ...own, cfg: 7, sampler: 'euler', scheduler: 'normal', negative: 'blurry' }
    expect(start('full', own, own)).toMatchObject(expected)
    const automatic = start('full')
    expect(draftSampling(automatic, { ...automatic, ...own }, info, { steps: true })).toMatchObject(expected)
    const before = start('plain', own, own)
    expect(draftSampling(before, { ...before, model: 'full' }, info, { steps: true })).toMatchObject(expected)
    const custom = { ...own, sampler: 'dpmpp_2m', scheduler: 'normal' }
    expect(start('full', custom, custom)).toMatchObject(custom)
  })

  it('keeps what somebody asked for, a size of their own and words to avoid', () => {
    const set = { ...size(640, 640), sampler: 'euler', negative: '' }
    expect(start('full', set, set)).toMatchObject({ ...set, steps: 25, scheduler: 'karras' })
    expect(start('full', { negative: '文字' })).toMatchObject({ negative: '文字' })
    const own = { ...start('small'), ...size(900, 500), negative: '文字', sampler: 'euler' }
    expect(draftSampling(own, { ...own, model: 'full' }, info, { sampler: true })).toMatchObject({
      ...{ ...size(900, 500), negative: '文字', sampler: 'euler' },
      ...{ steps: 25, scheduler: 'karras' },
    })
  })
})

describe('takes', () => {
  const workflow = { id: 'workflow:1', name: '工作流', tiers: [], capabilities: ['text-to-image' as const], backend: 'local' }
  const info = {
    ...two,
    models: [
      ...two.models,
      { id: 'clip', name: 'clip', tiers: ['high'], capabilities: ['text-to-video' as const], backend: 'local' },
      { ...workflow, takes: ['prompt' as const, 'seed' as const, 'size' as const] },
    ],
  }
  it.each<[string, Pick<Recipe, 'model' | 'output' | 'vae'>, boolean]>([
    ['a picture on a backend that lists VAEs takes one', { model: 'xl', output: 'image', vae: '' }, true],
    ['a video on that backend takes none, as it decodes with its own', { model: 'clip', output: 'video', vae: '' }, false],
  ])('%s', (_, r, vae) => {
    expect(takes(info, { ...r, refs: [] }).vae).toBe(vae)
  })

  it('takes only the settings a model declares, and no sampler, VAE or LoRA of the recipe’s', () => {
    expect(takes(info, { model: 'workflow:1', output: 'image', vae: '', refs: [] })).toEqual({
      prompt: true,
      negative: false,
      seed: true,
      steps: false,
      cfg: false,
      size: true,
      duration: false,
      sampler: false,
      vae: false,
      loras: false,
    })
  })

  it('takes no sampler, VAE or LoRA for a model an importer kept that its backend does not list yet', () => {
    const kept = { kind: 'model' as const, name: 'workflow:2', backend: 'comfyui' }
    expect(takes(info, { model: 'workflow:2', output: 'image', vae: '', refs: [kept] })).toMatchObject({
      prompt: true,
      steps: true,
      sampler: false,
      vae: false,
      loras: false,
    })
  })
})

describe('fitBlocker', () => {
  it('refuses a size the model does not list', () => {
    const sizes = [
      { width: 1024, height: 1024 },
      { width: 1344, height: 768 },
      { width: 768, height: 1344 },
      { width: 1184, height: 864 },
      { width: 864, height: 1184 },
    ]
    const catalog = {
      ...nothingOffered,
      capabilities: ['text-to-image' as const],
      models: [{ id: 'm', name: 'Gemini', tiers: ['high'], limits: { sizes } }],
    }
    expect(fitBlocker(catalog, recipe)).toBe('Gemini 没有尺寸「1024×768」')
  })
})

describe('modelBlocker', () => {
  it.each<[string, string, Role[], string | null]>([
    ['nothing for a model without inputs', 'flux', [], null],
    ['nothing for a model that takes every input', 'xl', ['init', 'control'], null],
    ['the first input a model cannot take', 'flux', ['reference', 'init'], '当前模型不支持参考图'],
    ['a layout for a model whose own backend has no control adapter', 'cloud', ['control'], '当前模型没有可用的 ControlNet'],
  ])('says %s', (_, model, roles, reason) => {
    expect(modelBlocker(two, model, roles)).toBe(reason)
  })
})

describe('offersFor', () => {
  const offers = (sampler: string) => ({ vaes: [], loras: [], samplers: [sampler], schedulers: [], controls: [] })
  const info = {
    models: [
      { id: 'both', backend: 'local' },
      { id: 'cloud-only', backend: 'cloud' },
      { id: 'both', backend: 'cloud' },
    ],
    backends: [
      { id: 'local', offers: offers('euler') },
      { id: 'cloud', offers: offers('cloud-sampler') },
    ],
  } as unknown as BackendInfo

  it.each([
    ['the first listed backend’s for a model several offer', 'both', ['euler']],
    ['another backend’s for a model only it runs', 'cloud-only', ['cloud-sampler']],
    ['none for a model no backend offers', 'gone', []],
  ])('are %s', (_, model, samplers) => {
    expect(offersFor(info, model).samplers).toEqual(samplers)
  })
})

describe('runnableModels', () => {
  it('neither makes a speech-only engine a generator nor fits a sound prompt to its voice model', () => {
    const voice = {
      id: 'kokoro',
      name: 'Kokoro',
      backend: 'local',
      tiers: [],
      capabilities: ['text-to-speech'],
      takes: ['prompt' as const],
    }
    const info: BackendInfo = {
      models: [voice],
      backends: [{ id: 'local', name: 'Local', plugin: 'p', ready: true, offers: nothingOffered }],
      runsOn: {},
    }
    expect(runnableModels(info)).toEqual([])
    info.models.push({ ...voice, id: 'foley', capabilities: ['text-to-audio'] })
    expect(fitRecipe({ ...recipe, output: 'audio', prompt: '风声' }, info).model).toBe('foley')
  })

  it('keeps a dialogue card on its reader, even while unavailable, but never carries speech to a replacement model', () => {
    const backend = { id: 'desk', name: 'Local', plugin: 'p', ready: true, offers: nothingOffered }
    const info: BackendInfo = {
      models: [{ id: 'sound', name: 'Wind', tiers: [], capabilities: ['text-to-audio'], backend: 'desk' }],
      backends: [backend],
      runsOn: {},
    }
    const heard: Recipe = { ...recipe, model: 'reader', output: 'audio', speech: { backend: 'desk', plugin: 'p' } }
    expect(fitRecipe(heard, info)).toEqual(heard)
    info.models.push({ id: 'reader', name: 'Reader', tiers: [], capabilities: ['text-to-speech'], backend: 'desk' })
    expect(fitChange(heard, { prompt: '换一句' }, info)).toMatchObject({ model: 'reader', speech: heard.speech })
    const sound = fitChange(heard, { model: 'sound' }, info)
    expect(sound.model).toBe('sound')
    expect(sound.speech).toBeUndefined()
    expect(fitChange(heard, { output: 'image' }, info).speech).toBeUndefined()
  })

  const b = (id: string, ready: boolean, missing?: string) => ({ id, ready, ...(missing ? { missing } : {}) })
  const draws = (id: string, backend: string) => ({ id, backend, capabilities: ['text-to-image'] })
  const models = [draws('sft', 'moss'), draws('flux', 'cloud'), { id: 'sam', backend: 'onnx', capabilities: ['segment'] }]
  it.each([
    ['a platform’s with its key, though no engine on this machine is ready', [b('moss', false), b('cloud', true)], ['flux']],
    ['an engine’s on this machine', [b('moss', true), b('cloud', true, 'API 密钥')], ['sft']],
    ['none of a backend that is not ready or lacks its credentials', [b('moss', false), b('cloud', true, 'API 密钥')], []],
    ['none that only does a task on a picture there is', [b('onnx', true)], []],
  ])('are %s', (_, backends, runnable) => {
    expect(runnableModels({ models, backends } as unknown as BackendInfo).map((m) => m.id)).toEqual(runnable)
  })
})

describe('resultSchema', () => {
  const mesh = `${'a'.repeat(64)}.glb`
  const preview = { asset: assetId('p', 0), width: 768, height: 768, mesh }

  it('keeps a model on a still or video copied to a new card without the original recipe', () => {
    const video = { ...preview, asset: `${'b'.repeat(64)}.webm`, kind: 'video', poster: preview.asset }
    for (const copy of [preview, video]) expect(resultSchema.parse(copy)).toEqual(copy)
  })

  it.each([
    ['a mesh as the picture', { asset: mesh }],
    ['an audio preview', { kind: 'audio', asset: `${'c'.repeat(64)}.wav` }],
    ['a hidden audio file', { asset: `${'c'.repeat(64)}.wav` }],
    ['an external model', { mesh: `../${mesh}` }],
    ['a picture as the model', { mesh: preview.asset }],
  ] as const)('rejects %s', (_, patch) => {
    expect(resultSchema.safeParse({ ...preview, ...patch }).success).toBe(false)
  })

  it('reads a result stored before results recorded when, how fast and by what they were made', () => {
    const old = { asset: `${'0'.repeat(64)}.png`, width: 1024, height: 768, made: { recipe, inputs: [], seed: 7 } }
    expect(resultSchema.parse(old)).toEqual(old)
  })
})

describe('recipeSchema', () => {
  it('does not let a model file stand in for a workflow to give to an importer', () => {
    const source = { model: 'm', plugin: 'acme', asset: `${'a'.repeat(64)}.glb` }
    expect(recipeSchema.safeParse({ ...recipe, source }).success).toBe(false)
  })

  it('reads a recipe stored before recipes kept the models they name by hash, as naming none', () => {
    const { refs: _, ...old } = recipe
    expect(recipeSchema.parse(old).refs).toEqual([])
  })
})

describe('projectCost', () => {
  it('sums what every result cost, per currency', () => {
    const costing = (id: string, costs: [number, string][]) => {
      const p = picture(id, { results: costs.length })
      p.params.results = p.params.results.map((r, i) => ({
        ...r,
        made: { recipe, inputs: [], seed: i, cost: { amount: costs[i]?.[0] ?? 0, currency: costs[i]?.[1] ?? '' } },
      }))
      return p
    }
    const d = doc([
      costing('a', [
        [0.5, 'CNY'],
        [0.25, 'CNY'],
      ]),
      costing('b', [[0.04, 'USD']]),
      picture('c'),
    ])
    expect(projectCost(d)).toEqual([
      { amount: 0.75, currency: 'CNY' },
      { amount: 0.04, currency: 'USD' },
    ])
  })

  it('counts a result two pictures hold once, as a paste was not paid for again', () => {
    const made = { recipe, inputs: [], seed: 0, cost: { amount: 1, currency: 'CNY' } }
    const holding = (id: string) => {
      const p = picture(id)
      p.params.results = [{ asset: assetId('a', 0), width: 1024, height: 768, made }]
      return p
    }
    expect(projectCost(doc([holding('a'), holding('b')]))).toEqual([{ amount: 1, currency: 'CNY' }])
  })
})

describe('pastBudget', () => {
  const cny = (amount: number) => ({ amount, currency: 'CNY' })
  it.each([
    ['a run that takes the spend past the budget', 1, [cny(0.75)], [cny(0.5)], 1.25],
    ['a costing run once the budget is spent', 1, [cny(1.5)], [cny(0.1)], 1.6],
    ['a run that spends exactly what is left', 0.3, [cny(0.1)], [cny(0.2)], null],
    ['a free run once the budget is spent', 1, [cny(2)], [], null],
    ['a run in another currency', 1, [cny(0.9)], [{ amount: 5, currency: 'USD' }], null],
    ['a run after spending in another currency', 1, [{ amount: 9, currency: 'USD' }], [cny(0.5)], null],
  ])('weighs %s', (_, budget, spent, more, total) => {
    expect(pastBudget(cny(budget), spent, more)).toEqual(total === null ? null : cny(total))
  })
})

describe('money', () => {
  it.each([
    [{ amount: 0.5, currency: 'CNY' }, '¥0.50'],
    [{ amount: 0.035, currency: 'USD' }, 'US$0.035'],
    [{ amount: 12.5, currency: 'CNY' }, '¥12.50'],
    [{ amount: 120, currency: 'credits' }, '120 credits'],
  ])('shows %j as %s', (cost, text) => {
    expect(money(cost)).toBe(text)
  })
})

/** No backend's models: each model takes every setting. */
const noModels: Offering = { models: [], backends: [] }
/** A workflow on backend `b` that takes only a size, as an App that marks no prompt does. */
const sizeOnly: Offering = {
  models: [{ id: 'm', name: 'm', tiers: [], capabilities: ['text-to-image'], takes: ['size'], backend: 'b' }],
  backends: [{ id: 'b', offers: nothingOffered }],
}

describe('what a model can actually receive', () => {
  const model = { id: 'm', name: 'Clip', tiers: [] }
  const catalog = (extra: Partial<BackendCatalog['models'][number]>): BackendCatalog => ({
    ...nothingOffered,
    ready: true,
    capabilities: [],
    models: [{ ...model, ...extra }],
  })

  it('distinguishes a text-only video, a required first frame and optional paired frames', () => {
    const text = catalog({ capabilities: ['text-to-video'] })
    const first = catalog({ capabilities: ['image-to-video'] })
    const both = catalog({ capabilities: ['text-to-video', 'image-to-video', 'last-frame'] })
    expect(modelInputs(text, 'm', 'video').images).toEqual([])
    expect(modelInputs(first, 'm', 'video').images).toEqual([{ role: 'first', name: '首帧', min: 1, max: 1 }])
    expect(inputIssue(first, 'm', 'video', [])).toContain('首帧')
    expect(inputIssue(both, 'm', 'video', [])).toBeNull()
    expect(inputIssue(both, 'm', 'video', ['last'])).toContain('首帧')
    expect(inputIssue(both, 'm', 'video', ['first', 'last'])).toBeNull()
  })

  it('counts neither the picture it starts from nor its layout among the most references of a model', () => {
    const able = {
      capabilities: ['text-to-image' as const, 'image-to-image' as const, 'references' as const, 'control' as const],
      imageInputs: { maxReferences: 4 },
    }
    const info = { ...catalog(able), controls: [{ id: 'depth', name: 'Depth', kinds: ['depth'] }] }
    const names = ['a', 'b', 'c', 'd', 'base', 'lay', 'e', 'to']
    const lines = (['reference', 'reference', 'reference', 'reference', 'init', 'control'] as const).map(
      (role, i): [string, string, Role] => [names[i]!, 'to', role],
    )
    const full = doc(
      names.map((id) => picture(id)),
      lines,
    )
    expect(runBlocker(full, 'to', info)).toBeNull()
    expect(connectBlocker(full, 'e', 'to', 'reference', info)).toBe('最多添加 4 张参考图')
    expect(
      runBlocker(
        doc(
          names.map((id) => picture(id)),
          [...lines, ['e', 'to', 'reference']],
        ),
        'to',
        info,
      ),
    ).toBe('最多添加 4 张参考图')
  })

  it('exposes redraw strength only for workflows that can set denoise', () => {
    const info = catalog({ capabilities: ['image-to-image'], imageInputs: { required: ['init'] } })
    expect(modelInputs(info, 'm', 'image').strength).toBe(false)
    const redraw = catalog({ capabilities: ['image-to-image'], imageInputs: { required: ['init'], strength: true } })
    expect(modelInputs(redraw, 'm', 'image').strength).toBe(true)
  })

  it('counts both legacy input names against a single source before connecting or running', () => {
    const info = catalog({ capabilities: ['image-to-image', 'references'], imageInputs: { mode: 'source', maxImages: 1, strength: false } })
    const pictures = [picture('a'), picture('b'), picture('c')]
    const one = doc(pictures, [['a', 'b', 'reference']])
    expect(modelInputs(info, 'm', 'image')).toEqual({
      prompt: true,
      strength: false,
      maxImages: 1,
      images: [{ role: 'init', name: '原图', min: 1, max: 1 }],
    })
    expect(runBlocker(one, 'b', info)).toBeNull()
    expect(connectBlocker(one, 'c', 'b', 'init', info)).toContain('1 张')
    expect(connectBlocker(one, 'c', 'b', 'init', info, 'e0')).toBeNull()
    const old = doc(pictures, [
      ['a', 'b', 'reference'],
      ['c', 'b', 'init'],
    ])
    expect(runBlocker(old, 'b', info)).toBe('最多添加 1 张原图')
    expect(inputIssue(info, 'm', 'image', [])).toContain('原图')
  })

  it('only offers one use for a shared image list and accepts an old base image', () => {
    const info = catalog({
      capabilities: ['text-to-image', 'references', 'image-to-image', 'control'],
      imageInputs: { mode: 'references', strength: false },
    })
    expect(modelInputs(info, 'm', 'image').images).toEqual([{ role: 'reference', name: '参考图', min: 0 }])
    expect(inputIssue(info, 'm', 'image', ['reference', 'init'])).toBeNull()
  })

  it('prevents missing or extra references in a workflow with two marked slots', () => {
    const info = catalog({ capabilities: ['text-to-image', 'references'], imageInputs: { references: 2 } })
    expect(inputIssue(info, 'm', 'image', ['reference'])).toContain('2 张')
    expect(inputIssue(info, 'm', 'image', ['reference', 'reference'])).toBeNull()
    expect(inputIssue(info, 'm', 'image', ['reference', 'reference', 'reference'])).toContain('2 张')
  })
})

describe('runBlocker', () => {
  it.each([
    ['an imported picture', doc([picture('a', { recipe: null })]), '导入的图片不需要生成'],
    ['a picture with no description', doc([picture('a', { recipe: { ...recipe, prompt: '  ' } })]), '还没有提示词'],
    [
      'a picture whose input has no picture yet',
      doc([picture('src', { results: 0 }), picture('a')], [['src', 'a', 'reference']]),
      '输入「src」还没有图片',
    ],
    ['a node that is gone', emptyDocument(), '这不是图片'],
    [
      'a video with a picture to redraw, connected while it made pictures',
      doc([picture('src'), picture('a', { recipe: { ...recipe, output: 'video' } })], [['src', 'a', 'init']]),
      '「src」不能作视频的底图：改接或断开',
    ],
  ])('keeps %s from running', (_, d, reason) => {
    expect(runBlocker(d, 'a', noModels)).toBe(reason)
  })

  it('lets a picture whose model takes no prompt run without one', () => {
    expect(runBlocker(doc([picture('a', { recipe: { ...recipe, prompt: '' } })]), 'a', sizeOnly)).toBeNull()
  })
})

describe('a text feeding a picture’s description', () => {
  const text = (id: string, words: string) => ({ id, type: TEXT, position: { x: 0, y: 0 }, params: { name: id, text: words } })
  /** `nodes` with a line from text `from` into each of `into`'s descriptions. */
  const fed = (nodes: ProjectDocument['nodes'][string][], from: string, into: string[]): ProjectDocument => ({
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges: Object.fromEntries(
      into.map((to, i) => [`t${i}`, { id: `t${i}`, from: { node: from, port: TEXT_OUT }, to: { node: to, port: PROMPT } }]),
    ),
  })
  const fromText = { ...recipe, prompt: '海边的灯塔' }

  it.each([
    ['made from the text as it is', fed([text('t', '海边的灯塔'), picture('a', { made: fromText })], 't', ['a']), 'fresh'],
    ['made from the text before it changed', fed([text('t', '雪中的灯塔'), picture('a', { made: fromText })], 't', ['a']), 'stale-recipe'],
    ['made from the text, now cut off from it', fed([text('t', '海边的灯塔'), picture('a', { made: fromText })], 't', []), 'stale-recipe'],
  ])('a picture %s is %s', (_, d, expected) => {
    expect(freshness(d, 'a')).toBe(expected)
  })

  it.each([
    ['an empty text over a description of its own', fed([text('t', ' '), picture('a')], 't', ['a']), '提示词片段「t」还是空的'],
    [
      'no description of its own under a text',
      fed([text('t', '灯塔'), picture('a', { recipe: { ...recipe, prompt: '' } })], 't', ['a']),
      null,
    ],
  ])('a picture with %s runs as the text says', (_, d, reason) => {
    expect(runBlocker(d, 'a', noModels)).toBe(reason)
  })

  it('keeps a picture fed an empty text from running, though its model takes no prompt', () => {
    const d = fed([text('t', ' '), picture('a', { recipe: { ...recipe, prompt: '' } })], 't', ['a'])
    expect(runBlocker(d, 'a', sizeOnly)).toBe('提示词片段「t」还是空的')
  })

  it('will not offer a shared prompt to a workflow that has no prompt binding, even through an old connection', () => {
    const nodes = [text('t', '海边'), picture('a')]
    expect(connectBlocker(fed(nodes, 't', []), 't', 'a', PROMPT, sizeOnly)).toContain('不接收提示词')
    expect(runBlocker(fed(nodes, 't', ['a']), 'a', sizeOnly)).toContain('不接收提示词')
  })

  /** Picture a with prompt `own`, fed text `words` by `mode`; with none, by a line drawn before lines had one. */
  const joined = (own: string, words: string, mode?: TextMode) => {
    const a = picture('a', { recipe: { ...recipe, prompt: own } })
    return fed([text('t', words), { ...a, params: { ...a.params, ...(mode && { textMode: mode }) } }], 't', ['a'])
  }
  it.each<[string, string, string, TextMode | undefined, string]>([
    ['after the picture’s own', '灯塔', '水彩，柔和的光', 'after', '灯塔，水彩，柔和的光'],
    ['before it', '灯塔', '水彩', 'before', '水彩，灯塔'],
    ['around it where they say {prompt}', '灯塔', '一幅{prompt}的水彩画', 'after', '一幅灯塔的水彩画'],
    [
      'around it where they say {prompt}, whichever way the line joins',
      'a lighthouse',
      'watercolour of {prompt}',
      'before',
      'watercolour of a lighthouse',
    ],
    [
      'around it where they say {prompt}, a $ in the picture’s own as written',
      'a $& sign, $$5',
      'watercolour of {prompt}',
      'after',
      'watercolour of a $& sign, $$5',
    ],
    ['after English words by a comma and a space', 'a lighthouse', 'watercolour', 'after', 'a lighthouse, watercolour'],
    ['after a prompt ending in a comma by that one comma', '灯塔，', '水彩', 'after', '灯塔，水彩'],
    ['after a sentence by a space', 'A lighthouse.', 'Soft light.', 'after', 'A lighthouse. Soft light.'],
    ['on their own when the picture has no prompt', '', '水彩', 'after', '水彩'],
    ['in place of the picture’s own', '灯塔', '水彩', 'replace', '水彩'],
    [
      'in place of the picture’s own but around it where they say {prompt}',
      'a lighthouse',
      'watercolour of {prompt}',
      'replace',
      'watercolour of a lighthouse',
    ],
    ['in place of the picture’s own when the line was drawn before lines joined', '灯塔', '水彩', undefined, '水彩'],
    [
      'as they stand, {prompt} too, when the line was drawn before lines joined',
      '灯塔',
      '一幅{prompt}的水彩画',
      undefined,
      '一幅{prompt}的水彩画',
    ],
  ])('a picture runs with the words of its text %s', (_, own, words, mode, prompt) => {
    expect(runRecipe(joined(own, words, mode), 'a', { ...recipe, prompt: own }).prompt).toBe(prompt)
  })

  const note = { id: 'n', type: NOTE, position: { x: 0, y: 0 }, params: { name: 'n', text: '客户要暖色' } }
  const board = fed([text('t', '灯塔'), text('u', '雪'), note, picture('a'), picture('b'), picture('photo', { recipe: null })], 't', ['a'])
  it.each<[string, string | null, string, Socket, string | null]>([
    ['a text into a picture’s description', 'u', 'b', PROMPT, null],
    ['a text as a reference', 'u', 'b', 'reference', '提示词片段只能接到「文本」插口，不能作为参考'],
    ['a picture into a description', 'a', 'b', PROMPT, '只有提示词片段能接到这里'],
    ['a dropped picture into a description', null, 'b', PROMPT, '只有提示词片段能接到这里'],
    ['a note into a description', 'n', 'b', PROMPT, '只有提示词片段能接到这里'],
    ['a text into another text', 't', 'u', PROMPT, '提示词片段只能接到图片上'],
    ['a text into an imported picture', 'u', 'photo', PROMPT, '导入的图片不能有输入'],
    ['a second text into one description, which replaces the first', 'u', 'a', PROMPT, null],
    ['the same text twice', 't', 'a', PROMPT, '已经连过了'],
  ])('connecting %s', (_, from, to, socket, reason) => {
    expect(connectBlocker(board, from, to, socket)).toBe(reason)
  })

  it('lets the line being moved land back where it was', () => {
    expect(connectBlocker(board, 't', 'a', PROMPT, undefined, 't0')).toBeNull()
  })
})

describe('placeOf', () => {
  const price = { tier: '', per: 'hour' as const, amount: 2, currency: 'CNY' }
  /**
   * Model `m` offered by each of `places`, with `rented` billed by the time, the platforms named `keyless…` without the
   * person's key and `chosen` the person's choice.
   */
  const info = (places: string[], chosen?: string) =>
    ({
      models: places.map((backend) => ({ id: 'm', backend })),
      runsOn: chosen ? { m: chosen } : {},
      backends: places.map((id) => ({
        id,
        ...(id === 'rented' ? { billed: true as const } : {}),
        ...(id.startsWith('keyless') ? { missing: 'API Key' } : {}),
      })),
    }) as unknown as Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>

  it.each([
    ['the only place that offers it', ['local'], undefined, 'local'],
    ['nowhere yet when only a billed machine offers it', ['rented'], undefined, undefined],
    ['a billed machine the person chose', ['rented'], 'rented', 'rented'],
    ['nowhere yet when several offer it', ['local', 'rented'], undefined, undefined],
    ['the one place of several that needs no key it lacks', ['keyless', 'cloud'], undefined, 'cloud'],
    ['the only platform that offers it, though it lacks a key', ['keyless'], undefined, 'keyless'],
    ['nowhere yet when every platform offering it lacks a key', ['keyless', 'keyless2'], undefined, undefined],
  ])('runs a model on %s', (_, places, chosen, at) => {
    expect(placeOf(info(places, chosen), 'm')).toBe(at)
  })

  const here = { ready: true, local: true as const }
  it.each<[string, Partial<BackendSummary>[], Partial<BackendModel>, string | undefined]>([
    ['it, the other not running', [here, { ready: false }], {}, '0'],
    ['it once the person says so, the other running too', [here, here], {}, undefined],
    ['it once the person says so, the other still starting its engine', [here, { ready: false, busy: '正在启动' }], {}, undefined],
    ['it once the person says so, its owner having set a price', [here, { ready: false }], { prices: [price] }, undefined],
    ['a platform once the person says so', [{ ready: true, cloud: true }, { ready: false }], {}, undefined],
    ['a remote machine once the person says so', [{ ready: true, machine: 'box' }, { ready: false }], {}, undefined],
  ])('the one place of two that can run a model now gets %s', (_, two, model, at) => {
    const offered = {
      models: two.map((_, i) => ({ id: 'm', backend: `${i}`, ...model })),
      runsOn: {},
      backends: two.map((b, i) => ({ id: `${i}`, ...b })),
    } as unknown as Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>
    expect(placeOf(offered, 'm')).toBe(at)
  })
})

describe('nameFromPrompt', () => {
  it.each([
    ['清晨的海边灯塔，薄雾，胶片质感', '清晨的海边灯塔'],
    ['a very long description without any break at all', 'a very long description'],
    ['a cozy reading nook by a rainy window', 'a cozy reading nook'],
    ['lighthouse at dusk', 'lighthouse at dusk'],
    ['一座立在悬崖边上被海浪拍打着的古老白色灯塔在暴风雨的夜里发出光', '一座立在悬崖边上被海浪拍打着的古老白色灯塔在暴风'],
    ['Supercalifragilisticexpialidocious and more', 'Supercalifragilisticexpi'],
    ['AI 绘制的一座立在悬崖边上被海浪拍打着的古老白色灯塔在夜里', 'AI 绘制的一座立在悬崖边上被海浪拍打着的古老白'],
    ['8k 超清海边灯塔在暴风雨的夜里发出光芒照亮整片海面和远处的渔船', '8k 超清海边灯塔在暴风雨的夜里发出光芒照亮整片'],
    ['a Supercalifragilisticexpialidocious lighthouse', 'a Supercalifragilisticex'],
    ['   ', '未命名'],
  ])('names %j %j', (prompt, name) => {
    expect(nameFromPrompt(prompt)).toBe(name)
  })
})
