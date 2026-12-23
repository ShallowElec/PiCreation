import type { Session } from '@picreation/kernel/shared/api'
import { COLAB_LANE } from '@picreation/kernel/shared/calls/colab'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { OpenFilm } from '@picreation/kernel/shared/film'
import type { StoryDraft } from '@picreation/kernel/shared/story'
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { ShotPanel } from './ShotPanel'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const actions = vi.hoisted(() => ({ run: vi.fn(), connect: vi.fn() }))
vi.mock('../actions/image', () => ({ run: actions.run }))
vi.mock('../actions/commands', () => ({ connect: actions.connect }))
const asset = (letter: string) => `${letter.repeat(64)}.png`
const recipe = defaultRecipe(
  { model: 'm', tier: '', width: 512, height: 512, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  '雨夜防波堤',
)
const node = {
  id: 'node-1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name: '镜头 1',
    shotId: 's1',
    recipe,
    current: 0,
    size: 320,
    steps: [],
    outputs: {},
    results: [
      { asset: asset('a'), width: 512, height: 512, made: { recipe, inputs: [], cost: { amount: 0.04, currency: 'USD' }, at: 1 } },
      { asset: asset('b'), kind: 'video', width: 512, height: 512, duration: 1, fps: 24, made: { recipe, inputs: [], at: 2 } },
    ],
  },
}
const story: StoryDraft = {
  title: '潮汐来信',
  script: '',
  shots: [
    {
      id: 's1',
      number: '1',
      action: '林遥走向防波堤',
      source: '',
      people: '',
      scene: '',
      sound: '',
      duration: '',
      references: '',
      imageIds: [],
    },
  ],
}
const film: OpenFilm = {
  activeEpisode: 'e1',
  materials: [],
  entities: [
    {
      id: 'entity',
      name: '林遥',
      kind: 'character',
      current: 'new',
      revisions: [
        { id: 'old', created: 1, notes: '', avoid: '', references: [], variant: '' },
        { id: 'new', created: 2, notes: '', avoid: '', references: [{ asset: asset('c'), kind: 'image', name: '林遥参考' }], variant: '' },
      ],
    },
  ],
  episodes: [
    {
      id: 'e1',
      name: '第 1 集',
      story,
      history: [],
      activeCut: 'cut',
      takes: [],
      shots: [{ id: 's1', references: [{ entityId: 'entity', revisionId: 'old' }] }],
      reviews: [],
      exports: [],
      cuts: [
        {
          id: 'cut',
          name: '剪辑',
          fps: 24,
          width: 1920,
          height: 1080,
          clips: [],
          sounds: [],
          captions: [],
          locked: [],
          muted: [],
          solo: [],
          sync: [],
        },
      ],
    },
  ],
}
const rawStore = {
  state: { doc: { nodes: { 'node-1': node }, edges: {} }, runs: new Map(), backend: { models: [], backends: [], runsOn: {} } },
}

beforeEach(() => {
  actions.run.mockClear()
  actions.connect.mockClear()
})

function render(over: Partial<React.ComponentProps<typeof ShotPanel>> = {}) {
  const onChange = vi.fn().mockResolvedValue(true)
  const live = new Store({ runs: [], spent: [] } as unknown as Session, { state: 'idle' })
  live.set((over.store ?? rawStore).state as Store['state'])
  const props = {
    film,
    story,
    shotId: 's1',
    readOnly: false,
    onChange,
    onClose: vi.fn(),
    onCanvas: vi.fn(),
    onReferences: vi.fn(),
    ...over,
    store: live,
  }
  return { page: mount(<ShotPanel {...props} />), props, onChange }
}

function withNext(
  model: string,
  output = 'image',
  edges = {},
  extra = {},
  capabilities = ['references', 'image-to-image', 'control', 'image-to-video', 'last-frame'],
  filmOverride = film,
  imageInputs = undefined as { mode?: 'references' | 'source'; maxImages?: number } | undefined,
) {
  const target = { ...node, id: 'next', params: { ...node.params, shotId: 's2', recipe: { ...recipe, model, output }, results: [] } }
  const backend = {
    runsOn: {},
    models: [{ id: 'm', backend: 'local', capabilities, ...(imageInputs && { imageInputs }) }],
    backends: [{ id: 'local', offers: { controls: [{ id: 'depth' }] } }],
  }
  const local = {
    state: { ...rawStore.state, backend, doc: { nodes: { [node.id]: node, next: target, ...extra }, edges } },
  } as never
  return render({
    film: filmOverride,
    store: local,
    story: { ...story, shots: [...story.shots, { ...story.shots[0]!, id: 's2', number: '2B' }] },
  })
}

it.each([
  ['image', ['参考图', '底图', '构图'], '构图', 'control'],
  ['video', ['参考图', '首帧', '尾帧'], '尾帧', 'last'],
] as const)(
  'offers only supported %s inputs and connects the shown picture without generating or changing the cut',
  async (output, labels, label, port) => {
    const { page, props, onChange } = withNext('m', output)
    expect(page.said().filter((name) => name.startsWith('用作镜头 2B'))).toEqual(labels.map((item) => '用作镜头 2B 的' + item))
    await page.click('用作镜头 2B 的' + label)
    expect(actions.connect).toHaveBeenCalledWith(props.store, node.id, 'next', port)
    expect(actions.run).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  },
)

it('keeps the existing input until its replacement is explicitly confirmed', async () => {
  const edge = { id: 'in', from: { node: 'other', port: 'image' }, to: { node: 'next', port: 'init' } }
  const { page, props } = withNext('m', 'image', { in: edge })
  await page.click('用作镜头 2B 的底图')
  expect(page.text()).toContain('替换镜头 2B 的底图')
  await page.click('取消')
  expect(actions.connect).not.toHaveBeenCalled()
  await page.click('用作镜头 2B 的底图')
  await page.click('确认替换')
  expect(actions.connect).toHaveBeenCalledWith(props.store, node.id, 'next', 'init')
})

it('opens a next shot with no model on the canvas without guessing its inputs', async () => {
  const { page, props } = withNext('')
  await page.click('为镜头 2B 选择模型')
  expect(props.onCanvas).toHaveBeenCalledWith('next')
  expect(actions.connect).not.toHaveBeenCalled()
})

it('asks for a target card before offering any input when the next shot has two cards', () => {
  const extra = { ...node, id: 'other', params: { ...node.params, name: '备选', shotId: 's2' } }
  const { page } = withNext('m', 'image', {}, { other: extra })
  expect(page.tagged('select')).toContainEqual(expect.objectContaining({ 'aria-label': '选择镜头 2B 的图卡' }))
  expect(page.said().some((text) => text.startsWith('用作镜头'))).toBe(false)
})

it('shows the actual role of a connected picture without offering another connection', () => {
  const edge = { id: 'linked', from: { node: node.id, port: 'image' }, to: { node: 'next', port: 'init' } }
  const { page } = withNext('m', 'image', { linked: edge })
  expect(page.text()).toContain('已连接 · 底图')
  expect(page.said().some((text) => text.startsWith('用作镜头'))).toBe(false)
})

it('labels a canvas input when it differs from the version selected for the cut', async () => {
  const selected: OpenFilm = {
    ...film,
    episodes: [
      {
        ...film.episodes[0]!,
        takes: [
          {
            id: 'take-b',
            shotId: 's1',
            source: { asset: asset('b'), kind: 'image', width: 512, height: 512, name: '镜头 1' },
            created: 2,
            references: [],
            notes: '',
            by: '本机',
          },
        ],
        shots: [{ ...film.episodes[0]!.shots[0]!, selected: 'take-b' }],
      },
    ],
  }
  const { page, props } = withNext('m', 'image', {}, {}, undefined, selected)
  expect(page.text()).toContain('画布图（与已选版本不同） → 镜头 2B（图片）')
  await page.click('查看画布图')
  expect(props.onCanvas).toHaveBeenCalledWith(node.id)
})

it('names an incompatible next shot and opens it for a model change', async () => {
  const { page, props } = withNext('m', 'image', {}, {}, ['text-to-image'])
  expect(page.text()).toContain('下一镜模型不支持图片输入')
  await page.click('换模型')
  expect(props.onCanvas).toHaveBeenCalledWith('next')
  expect(actions.connect).not.toHaveBeenCalled()
})

it('names a supported legacy reference by its actual use on a single-source model', () => {
  const edge = { id: 'linked', from: { node: node.id, port: 'image' }, to: { node: 'next', port: 'reference' } }
  const { page } = withNext('m', 'image', { linked: edge }, {}, ['image-to-image', 'references'], film, { mode: 'source', maxImages: 1 })
  expect(page.text()).toContain('已连接 · 原图')
  expect(page.text()).not.toContain('当前模型不支持')
})

it('keeps an old incompatible connection visible and sends its repair to the target card', async () => {
  const edge = { id: 'linked', from: { node: node.id, port: 'image' }, to: { node: 'next', port: 'reference' } }
  const { page, props } = withNext('m', 'image', { linked: edge }, {}, ['image-to-image'], film, { mode: 'source', maxImages: 1 })
  expect(page.text()).toContain('已连接 · 参考 · 当前模型不支持')
  await page.click('换模型')
  expect(props.onCanvas).toHaveBeenCalledWith('next')
})

it('blocks a second source picture at a declared input limit', async () => {
  const edge = { id: 'in', from: { node: 'other', port: 'image' }, to: { node: 'next', port: 'reference' } }
  const { page, props } = withNext('m', 'image', { in: edge }, {}, ['text-to-image', 'references'], film, {
    mode: 'references',
    maxImages: 1,
  })
  expect(page.text()).toContain('最多添加 1 张图片')
  await page.click('换模型')
  expect(props.onCanvas).toHaveBeenCalledWith('next')
  expect(actions.connect).not.toHaveBeenCalled()
})

it('can start assigning references even if this shot has no settings or warnings yet', async () => {
  const { page, props } = render({ film: { ...film, entities: [] } })
  await page.click('设定')
  expect(props.onReferences).toHaveBeenCalledWith('s1')
})

it('pins an explicitly chosen real canvas asset without changing the cut', async () => {
  const { page, onChange } = render()
  expect(page.text()).toContain('设定已更新')
  expect(page.text()).toContain('价格未知')
  await page.click('选用')
  const next = onChange.mock.calls[0]?.[0] as OpenFilm
  expect(next.episodes[0]!.takes[0]).toMatchObject({ shotId: 's1', source: { asset: asset('a') }, references: [{ revisionId: 'old' }] })
  expect(next.episodes[0]!.shots[0]!.selected).toBe(next.episodes[0]!.takes[0]!.id)
  expect(next.episodes[0]!.cuts).toEqual(film.episodes[0]!.cuts)
  await vi.waitFor(() => expect(page.text()).toContain('已选用'))
})

it('confirms a replacement and names only cuts and later shots that still use the old take', async () => {
  const oldTake = {
    id: 'take-old',
    shotId: 's1',
    source: { asset: asset('a'), kind: 'image' as const, width: 512, height: 512, name: '镜头 1' },
    created: 1,
    references: [],
    notes: '',
    by: '本机',
  }
  const selectedFilm: OpenFilm = {
    ...film,
    episodes: [
      {
        ...film.episodes[0]!,
        takes: [oldTake],
        shots: [{ id: 's1', references: [], selected: oldTake.id }],
        cuts: [
          {
            ...film.episodes[0]!.cuts[0]!,
            name: '粗剪',
            clips: [
              {
                id: 'clip-old',
                shotId: 's1',
                name: '开场',
                source: oldTake.source,
                inFrame: 0,
                frames: 24,
                speed: 1,
                fit: 'cover',
                transition: 'cut',
                transitionFrames: 0,
                volume: 1,
              },
            ],
          },
        ],
      },
    ],
  }
  const nextNode = {
    ...node,
    id: 'node-2',
    params: {
      ...node.params,
      name: '镜头 2',
      shotId: 's2',
      results: [
        {
          asset: asset('c'),
          width: 512,
          height: 512,
          made: { recipe, inputs: [{ node: 'node-1', role: 'first', asset: asset('a') }], seed: 3 },
        },
      ],
    },
  }
  const unrelatedNode = {
    ...node,
    id: 'node-3',
    params: {
      ...node.params,
      name: '镜头 3',
      shotId: 's3',
      results: [
        {
          asset: asset('d'),
          width: 512,
          height: 512,
          made: { recipe, inputs: [{ node: 'node-1', role: 'first', asset: asset('b') }], seed: 4 },
        },
      ],
    },
  }
  const selectedStory: StoryDraft = {
    ...story,
    shots: [
      story.shots[0]!,
      { ...story.shots[0]!, id: 's2', number: '2', action: '林遥经过灯塔' },
      { ...story.shots[0]!, id: 's3', number: '3', action: '林遥走向渡轮' },
    ],
  }
  const changedStore = {
    state: {
      ...rawStore.state,
      doc: {
        nodes: { 'node-1': node, 'node-2': nextNode, 'node-3': unrelatedNode },
        edges: { 'next-first': { id: 'next-first', from: { node: 'node-1', port: 'image' }, to: { node: 'node-2', port: 'first' } } },
      },
    },
  } as never
  const { page, onChange, props } = render({ film: selectedFilm, story: selectedStory, store: changedStore })

  await page.click('选用')
  expect(onChange).not.toHaveBeenCalled()
  expect(page.text()).toContain('更换选片')
  expect(page.text()).toContain('剪辑：粗剪')
  expect(page.text()).toContain('后续镜头：镜头 2')
  expect(page.text()).not.toContain('后续镜头：镜头 3')
  await page.click('取消')
  expect(onChange).not.toHaveBeenCalled()

  await page.click('选用')
  await page.click('确认更换')
  const next = onChange.mock.calls[0]?.[0] as OpenFilm
  expect(next.episodes[0]!.shots[0]!.selected).not.toBe(oldTake.id)
  expect(next.episodes[0]!.cuts).toEqual(selectedFilm.episodes[0]!.cuts)
  expect(props.onCanvas).not.toHaveBeenCalled()
})

it('keeps an open review in sync with progress and a new take without changing the selected version', () => {
  const { page, props, onChange } = render({ shotId: undefined })
  const live = props.store
  act(() => live.set({ runs: new Map([[node.id, { node: node.id, kind: 'generate', state: 'running', progress: 0.42 }]]) }))
  expect(page.text()).toContain('生成中 42%')
  expect(page.tagged('input')).toContainEqual(expect.objectContaining({ 'aria-label': '选择 1', disabled: '' }))
  const more = {
    ...node,
    params: { ...node.params, current: 2, results: [...node.params.results, { asset: asset('c'), width: 512, height: 512 }] },
  }
  act(() => live.set({ doc: { nodes: { [node.id]: more }, edges: {} }, runs: new Map() }))
  expect(page.text()).toContain('3 个候选')
  expect(page.text()).not.toContain('生成中')
  expect(page.tagged('img')).toContainEqual(expect.objectContaining({ src: `assets/${asset('c')}` }))
  expect(onChange).not.toHaveBeenCalled()
})

it('requires confirmation before retrying only failed shot nodes', async () => {
  const failedStore = {
    state: { ...rawStore.state, runs: new Map([['node-1', { node: 'node-1', state: 'failed', kind: 'generate', message: '显存不足' }]]) },
  } as never
  const { page, props } = render({ store: failedStore, shotId: undefined })
  await page.click('重试失败')
  expect(actions.run).not.toHaveBeenCalled()
  await page.click('确认')
  expect(actions.run).toHaveBeenCalledWith(props.store, ['node-1'])
})

describe('a failed task on Google Colab, which running the card again would not retry,', () => {
  /** The panel as the card's task on Google Colab failed, and the runs of `others`, further cards of the shot. */
  const failing = (shotId: string | undefined, ...others: string[]) => {
    const failure = (id: string, more = {}) => [id, { node: id, state: 'failed', kind: 'generate', message: '', ...more }] as const
    const state = {
      ...rawStore.state,
      doc: { nodes: Object.fromEntries([node.id, ...others].map((id) => [id, { ...node, id }])), edges: {} },
      runs: new Map([failure(node.id, { lane: COLAB_LANE }), ...others.map((id) => failure(id))]),
    }
    return render({ store: { state } as never, shotId })
  }

  it.each([undefined, 's1'])('is counted, with no retry offered (shot: %s)', (shotId) => {
    const { page } = failing(shotId)
    expect(page.text()).toContain('生成失败 · 1 个')
    expect(page.said()).not.toContain('重试失败')
  })

  it.each([undefined, 's1'])('is left out as the other failures are retried (shot: %s)', async (shotId) => {
    const { page, props } = failing(shotId, 'node-2')
    await page.click('重试失败')
    await page.click('确认')
    expect(actions.run).toHaveBeenCalledExactlyOnceWith(props.store, ['node-2'])
  })
})

it('uses the list position for an unnumbered shot without repeating its full action', () => {
  const action = '她在码头等最后一班船。'
  const { page } = render({ shotId: undefined, story: { ...story, shots: [{ ...story.shots[0]!, number: '', action }] } })
  expect(page.text().split(action)).toHaveLength(2)
  expect(page.tagged('input')).toContainEqual(expect.objectContaining({ 'aria-label': '选择 1' }))
})

it('directs an unconfigured shot to model selection and keeps it out of batch generation', async () => {
  const blank = { ...node, params: { ...node.params, recipe: { ...recipe, model: '' }, results: [] } }
  const local = { state: { ...rawStore.state, doc: { nodes: { [node.id]: blank }, edges: {} } } } as never
  const { page, props } = render({ store: local, shotId: undefined })
  expect(page.tagged('input')).toContainEqual(expect.objectContaining({ 'aria-label': '选择 1', disabled: '' }))
  await page.click('为镜头 1 选择模型')
  expect(props.onCanvas).toHaveBeenCalledWith(node.id)
  expect(actions.run).not.toHaveBeenCalled()
})

it('keeps batch generation in review until an explicitly checked shot is confirmed', async () => {
  const { page, props } = render({ shotId: undefined })
  await page.type('选择 1', '')
  expect(page.text()).toContain('已选 1 镜')
  expect(actions.run).not.toHaveBeenCalled()
  await page.click('生成')
  expect(actions.run).not.toHaveBeenCalled()
  await page.click('确认')
  expect(actions.run).toHaveBeenCalledWith(props.store, ['node-1'])
})

it('keeps a batch retry in this story and skips unrelated cards and failed editing steps', async () => {
  const unrelated = { ...node, id: 'other', params: { ...node.params, shotId: 'other-shot' } }
  const step = { ...node, id: 'step' }
  const failedStore = {
    state: {
      ...rawStore.state,
      doc: { nodes: { 'node-1': node, other: unrelated, step }, edges: {} },
      runs: new Map(['node-1', 'other', 'step'].map((id) => [id, { state: 'failed', kind: id === 'step' ? 'steps' : 'generate' }])),
    },
  } as never
  const { page, props } = render({ store: failedStore, shotId: undefined })
  await page.click('重试失败')
  await page.click('确认')
  expect(actions.run).toHaveBeenCalledWith(props.store, ['node-1'])
})

it('totals the selected jobs by currency without counting a machine or an unpriced platform as free cloud generation', async () => {
  const models = ['local', 'remote', 'a', 'b', 'c', 'unknown']
  const batch = {
    state: {
      ...rawStore.state,
      backend: {
        runsOn: {},
        backends: models.map((id) => ({
          id,
          ready: true,
          cloud: id !== 'local' && id !== 'remote',
          ...(id === 'remote' ? { machine: 'studio' } : {}),
        })),
        models: models.map((id) => ({
          id,
          backend: id,
          prices: ['a', 'b', 'c'].includes(id) ? [{ tier: '', per: 'run', amount: 0.25, currency: id === 'c' ? 'credits' : 'USD' }] : [],
        })),
      },
      doc: {
        nodes: Object.fromEntries(
          models.map((id) => [
            id,
            { ...node, id, params: { ...node.params, shotId: id, recipe: { ...recipe, model: id, count: 2 }, results: [] } },
          ]),
        ),
        edges: {},
      },
    },
  } as never
  const { page } = render({
    store: batch,
    story: { ...story, shots: models.map((id) => ({ ...story.shots[0]!, id, number: id })) },
    shotId: undefined,
  })
  for (const id of models) await page.type('选择 ' + id, '')
  await page.click('生成')
  expect(page.text()).toContain('本机 1 · 远程 1 · 云端 4')
  expect(page.text()).toContain('US$1.00 + 0.5 credits')
  expect(page.text()).toContain('价格未知 1')
  expect(actions.run).not.toHaveBeenCalled()
})

it('selects only out-of-date recipes for regeneration and retains successful siblings', async () => {
  const stale = { ...node, id: 'old', params: { ...node.params, recipe: { ...recipe, prompt: '晴天' } } }
  const local = { state: { ...rawStore.state, doc: { nodes: { 'node-1': node, old: stale }, edges: {} } } } as never
  const { page, props } = render({ store: local, shotId: undefined, film: { ...film, entities: [] } })
  await page.click('选择过期')
  await page.click('生成')
  await page.click('确认')
  expect(actions.run).toHaveBeenCalledWith(props.store, ['old'])
})

it('uses a native playable video when a generated video has no poster', () => {
  const { page } = render()
  expect(page.tagged('video')).toContainEqual(expect.objectContaining({ src: `assets/${asset('b')}` }))
})

it('checks pictured character place and prop separately without treating a voice as a missing picture', () => {
  const settings: OpenFilm = {
    ...film,
    entities: [
      ...film.entities,
      {
        id: 'place',
        name: '防波堤',
        kind: 'place',
        current: 'place-1',
        revisions: [{ id: 'place-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
      {
        id: 'prop',
        name: '录音机',
        kind: 'prop',
        current: 'prop-1',
        revisions: [{ id: 'prop-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
      {
        id: 'voice',
        name: '父亲',
        kind: 'voice',
        current: 'voice-1',
        revisions: [{ id: 'voice-1', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
    ],
  }
  const referencedStory: StoryDraft = {
    ...story,
    shots: [{ ...story.shots[0]!, people: '林遥', scene: '防波堤', action: '林遥拿起录音机', sound: '父亲的录音' }],
  }
  const { page } = render({ film: settings, story: referencedStory })
  expect(page.text()).toContain('缺图：林遥、防波堤、录音机')
  expect(page.text()).not.toContain('父亲')
})

it('shows two adjacent shots side by side only after an explicit continuity check', async () => {
  const nextNode = {
    ...node,
    id: 'node-2',
    params: {
      ...node.params,
      name: '镜头 2',
      shotId: 's2',
      results: [{ ...node.params.results[0]!, asset: asset('d') }],
    },
  }
  const continuityStore = {
    state: { ...rawStore.state, doc: { ...rawStore.state.doc, nodes: { 'node-1': node, 'node-2': nextNode } } },
  } as never
  const continuityStory: StoryDraft = {
    ...story,
    shots: [
      { ...story.shots[0]!, people: '林遥', action: '林遥向左走，看向左侧灯塔。' },
      { ...story.shots[0]!, id: 's2', number: '2', people: '林遥', action: '林遥向右走，望向右边渡轮。' },
    ],
  }
  const { page } = render({ store: continuityStore, story: continuityStory, shotId: undefined })
  expect(page.text()).not.toContain('仅供核对')
  await page.click('检查连续性')
  expect(page.text()).toContain('仅供核对')
  expect(page.text()).toContain('方向：左 → 右')
  expect(page.text()).toContain('视线：左 → 右')
  expect(page.text()).toContain('林遥向左走，看向左侧灯塔。')
  expect(page.text()).toContain('林遥向右走，望向右边渡轮。')
})
