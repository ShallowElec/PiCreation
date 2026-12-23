import type { BackendInfo, Contribution, RunState, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { callOf, chain, type Size, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import type { LibraryState } from '@picreation/plugin-api'
import { act, createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { availability, editable, editFrame, editShown, insertStep, mediaOf, pullInside, taskBlocker, type StepKinds } from './EditLayer'
import { EditPanel } from './EditPanel'
import { useEditing } from './hooks/useEditMode'
import { StateRow } from './StateRow'
import { stepBadge, stepChecksKey } from './stepState'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const asset = (n: string) => `${n.repeat(64)}.png`
const picture = (steps: Step[] = [], outputs: ImageParams['outputs'] = {}): ImageParams => {
  const p = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [{ asset: asset('a'), width: 400, height: 300 }], current: 0, size: 260, steps, outputs },
  })
  if (!p) throw new Error('expected picture')
  return p
}
const videoPicture = (steps: Step[] = []): ImageParams => ({
  ...picture(steps),
  results: [{ asset: `${'v'.repeat(64)}.mp4`, width: 400, height: 300, kind: 'video' }],
})

const library = (fraction: number): LibraryState => ({
  items: [{ id: 'engine', kind: 'engine', name: 'Engine', state: 'downloading', progress: { fraction } }],
})
const backendInfo = (fraction: number, runsOn: Record<string, string> = {}): BackendInfo => ({
  models: [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: [] }],
  backends: [
    {
      id: 'one',
      name: '一',
      plugin: 'test',
      ready: true,
      offers: { loras: [], vaes: [], samplers: [], schedulers: [], controls: [] },
      library: library(fraction),
    },
  ],
  runsOn,
})

it.each([
  ['the backend is still starting', { starting: true, models: [], backends: [] }, undefined],
  ['no model offers the task', { models: [], backends: [] }, '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台'],
  [
    'its only ready backend needs a credential',
    {
      models: [{ id: 'm', backend: 'fal', capabilities: ['remove-background'] }],
      backends: [{ id: 'fal', name: 'fal', ready: true, missing: 'API 密钥' }],
    },
    '「fal」能抠图：先在「引擎与平台」中填写「fal」的API 密钥',
  ],
])('a task is blocked when %s', (_, backend, reason) =>
  expect(taskBlocker('remove-background', backend as unknown as BackendInfo)).toBe(reason),
)

const file = (n: number) => `${String(n).repeat(64)}.png`
/**
 * A 400×300 picture with one step, whose one tool-bound field is `tool`, set to `area`, and that step's current result
 * of `size`.
 */
const edited = (tool: 'mask' | 'pad' | 'crop' | 'trim', area: unknown = null, size = { width: 600, height: 300 }) => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { area } } as Step
  const kinds: StepKinds = new Map([
    [step.kind, { data: { settings: { area: { type: tool, title: '' } } } } as unknown as Contribution<'editSteps'>],
  ])
  const params = {
    name: 'p',
    recipe: null,
    results: [{ asset: file(1), width: 400, height: 300 }],
    current: 0,
    size: 260,
    steps: [step],
    outputs: { s: { asset: file(2), ...size, made: { input: file(1), step: callOf(step) } } },
  }
  const p = readImage({ id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params })
  if (!p) throw new Error('not a picture')
  return { p, kinds }
}

it.each([
  ['in hand shows the input it works on', 'mask', true, false, file(1)],
  ['in hand shows the input it works on', 'pad', true, false, file(1)],
  ['in hand shows the input it works on', 'trim', true, false, file(1)],
  ['in hand, held up to compare, shows the result', 'pad', true, true, file(2)],
  ['put down shows the result', 'mask', false, false, file(2)],
  ['put down shows the result', 'crop', false, false, file(2)],
  ['put down, held up to compare, shows the input', 'mask', false, true, file(1)],
] as const)('a current step whose %s tool is %s', (_, tool, inHand, held, shown) => {
  const { p, kinds } = edited(tool)
  expect(editFrame(p, { step: 's', held, inHand }, kinds, new Map())?.asset).toBe(shown)
})

it.each([
  [
    'grown by the border it added',
    'pad',
    { left: 200, top: 100, right: 0, bottom: 0 },
    { width: 600, height: 400 },
    { x: -90, y: -30, w: 300, h: 200 },
  ],
  ['over the part it kept', 'crop', { x: 0.5, y: 0, w: 0.5, h: 1 }, { width: 200, height: 300 }, { x: 110, y: 20, w: 100, h: 150 }],
  [
    'turned about the middle of the part it kept',
    'crop',
    { x: 0.5, y: 0, w: 0.5, h: 1 },
    { width: 300, height: 200 },
    { x: 85, y: 45, w: 150, h: 100 },
  ],
] as const)('the held result of a step that works on its input lies where its pixels are: %s', (_, tool, area, size, box) => {
  const { p, kinds } = edited(tool, area, size)
  const rect = { x: 10, y: 20, w: 200, h: 999 }
  expect(editShown(p, { step: 's', held: true, inHand: true }, kinds, new Map(), rect)).toEqual({
    frame: expect.objectContaining({ asset: file(2) }),
    rect: { ...rect, h: 150 },
    box,
  })
})

/** The step 去背景, which needs a backend that removes backgrounds. */
const removal = {
  plugin: 'test.bg',
  id: 'remove',
  data: { name: '去背景', needs: ['remove-background'] },
} as unknown as Contribution<'editSteps'>

/** Backends `fal` and `local`, with model `m` of `fal` able to do `task`; `starting` while one has not reported yet. */
const offering = (task: string, fal: { missing?: string } = {}, starting = false): Pick<BackendInfo, 'starting' | 'models' | 'backends'> =>
  ({
    ...(starting ? { starting } : {}),
    models: [
      { id: 'm', backend: 'fal', capabilities: [task] },
      { id: 'sd', backend: 'local', capabilities: ['text-to-image', 'inpaint'] },
    ],
    backends: [
      { id: 'fal', name: 'fal', ready: true, ...fal },
      { id: 'local', name: '本机', ready: true },
    ],
  }) as unknown as Pick<BackendInfo, 'starting' | 'models' | 'backends'>

it.each([
  ['no backend offers it', offering('segment'), '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台'],
  [
    'its backend lacks a credential',
    offering('remove-background', { missing: 'API 密钥' }),
    '「fal」能抠图：先在「引擎与平台」中填写「fal」的API 密钥',
  ],
])('a step whose task no ready backend offers is marked unavailable with the kernel’s reason: %s', (_, backends, reason) => {
  expect(availability([removal], backends).get('test.bg:remove')).toBe(reason)
})

it('no step is marked unavailable while a backend is still starting', () => {
  expect(availability([removal], offering('segment', {}, true)).size).toBe(0)
})

it('a step whose tasks a ready backend offers, or that needs none, is available', () => {
  const free = { ...removal, id: 'crop', data: { name: '裁剪', needs: [] } } as unknown as Contribution<'editSteps'>
  expect(availability([removal, free], offering('remove-background')).size).toBe(0)
})

/** A step already on a video. */
const trimmed = { id: 't', on: true, kind: 'test.steps:x', version: 1, settings: {} } as Step

/** Steps of a plugin that edit `media`, turned on or off. */
const editing = (media: 'image' | 'video', enabled = true): StepKinds =>
  new Map([['test.steps:x', { enabled, data: { media: [media] } } as unknown as Contribution<'editSteps'>]])

it.each([
  ['a picture, with no step for it', 'image', editing('video', false), [], true],
  ['a video, with no step for videos', 'video', editing('image'), [], false],
  ['a video, with a step for videos', 'video', editing('video'), [], true],
  ['a video, whose plugin with a step for videos is off', 'video', editing('video', false), [], false],
  ['a video with a step, whose plugin is off', 'video', editing('video', false), [trimmed], true],
  ['a sound, with a step for videos', 'audio', editing('video'), [], false],
] as const)('%s can be edited on its own: %s', (_, kind, kinds, steps, can) => {
  const result = {
    ...(kind === 'image' ? {} : { kind }),
    asset: `${'1'.repeat(64)}.${{ image: 'png', video: 'mp4', audio: 'mp3' }[kind]}`,
    width: 400,
    height: 300,
  }
  const p = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [result], current: 0, size: 260, steps },
  })
  expect(p && editable(p, kinds)).toBe(can)
})

/** Step kinds of plugin `test.steps` for pictures, by id: what tool-bound field each has, and what engine tasks it needs. */
const toolKinds = (kinds: { id: string; tool: string; needs?: string[] }[]): StepKinds =>
  new Map(
    kinds.map(({ id, tool, needs = [] }) => [
      `test.steps:${id}`,
      {
        plugin: 'test.steps',
        id,
        enabled: true,
        data: { name: id, media: ['image'], needs, settings: { area: { type: tool } } },
      } as unknown as Contribution<'editSteps'>,
    ]),
  )
const withSteps = (...kinds: string[]): ImageParams => ({
  ...picture(),
  results: [{ asset: `${'1'.repeat(64)}.png`, width: 4, height: 3 }],
  steps: kinds.map((kind, i) => ({ id: `s${i}`, on: true, kind: `test.steps:${kind}`, version: 1, settings: {} })),
})
const kinds = toolKinds([
  { id: 'inpaint', tool: 'mask' },
  { id: 'instruct', tool: 'mask' },
  { id: 'adjust', tool: 'crop' },
])

const madeFrom = (input: string) => ({
  s0: { asset: file(5), width: 8, height: 6, made: { input, step: { kind: 'x', version: 1, settings: {} } } },
})

it.each<[string, string, object, string | undefined, Size?]>([
  [
    'the latest picture a step before it made, though out of date, made from the picture before that step',
    'instruct',
    madeFrom(file(1)),
    file(5),
  ],
  ['the picture as made, when no step before it made one', 'instruct', {}, file(1)],
  [
    'the picture as made, when the step before it made one from another picture, which may have another shape',
    'instruct',
    madeFrom(file(9)),
    file(1),
  ],
  ['nothing, while a step before it that changes the picture’s shape is out of date', 'adjust', madeFrom(file(1)), undefined],
  [
    'nothing, while an engine step before it, out of date, is checked to make a picture of another shape',
    'engine',
    {},
    undefined,
    { width: 1600, height: 667 },
  ],
  [
    'the picture as made, when an engine step before it, out of date, is checked to make a picture of its shape to a pixel',
    'engine',
    {},
    file(1),
    { width: 1500, height: 1001 },
  ],
])('a mask step that reads a picture not made yet takes its mask on %s', (_, before, outputs, shown, output) => {
  const p = { ...withSteps(before, 'inpaint'), outputs } as unknown as ImageParams
  p.results = [{ asset: file(1), width: 1000, height: 667 }]
  const checks = new Map(output ? [['s0', { id: 's0', costs: [], output }]] : [])
  expect(editFrame(p, { step: 's1', held: false, inHand: true }, kinds, checks)?.asset).toBe(shown)
})

it('a crop step that reads a picture not made yet has nothing to work on until it is', () => {
  const p = withSteps('inpaint', 'adjust')
  expect(editFrame(p, { step: 's1', held: false, inHand: true }, kinds, new Map())).toBeUndefined()
})

it('inserts a new tool state immediately after the state it works from', () => {
  const step = (id: string): Step => ({ id, on: true, kind: 'test.steps:mask', version: 1, settings: {} })
  expect(insertStep([step('a'), step('b')], 'a', step('new')).map(({ id }) => id)).toEqual(['a', 'new', 'b'])
})
it('identifies video media from the current result', () => expect(mediaOf(videoPicture())).toBe('video'))

const generated = (model: string): ImageParams => {
  const recipe = defaultRecipe(
    { model, tier: '', width: 512, height: 512, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  )
  const params = { name: 'p', recipe, results: [], current: 0, size: 260 }
  const p = readImage({ id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params })
  if (!p) throw new Error('not a picture')
  return p
}

/** The one backend, with only what a step's check reads of it and its downloads. */
const backend = (
  change: { ready?: boolean; missing?: string; downloading?: number; runsOn?: Record<string, string> } = {},
): BackendInfo => {
  const { ready = true, missing, downloading = 0, runsOn = {} } = change
  const library = { items: [{ id: 'engine', progress: downloading }] }
  return {
    models: ready ? [{ id: 'm', backend: 'moss' }] : [],
    backends: [{ id: 'moss', name: 'Moss', plugin: 'moss', ready, offers: {}, library, ...(missing ? { missing } : {}) }],
    runsOn,
  } as unknown as BackendInfo
}

it.each<[string | undefined, string, number]>([
  [undefined, '1.png', 1],
  ['已改动', '1.png', 2],
  ['待更新', '2.png', 1],
])('a step reads %s on picture %s with its setting at %i, after it ran on 1.png with 1', (word, base, n) => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { n } }
  const output = { asset: '9.png', width: 4, height: 4, made: { input: '1.png', step: { ...callOf(step), settings: { n: 1 } } } }
  expect(stepBadge(chain(base, [step], { s: output })[0]!, undefined)?.text).toBe(word)
})

it.each([
  ['the backend becomes ready', [generated('m'), backend({ ready: false })], [generated('m'), backend()]],
  ['a credential the backend needs is filled in', [generated('m'), backend({ missing: 'API 密钥' })], [generated('m'), backend()]],
  ['the picture’s model changes', [generated('m'), backend()], [generated('x'), backend()]],
  [
    'another backend is chosen to run a model',
    [generated('m'), backend({ runsOn: { m: 'moss' } })],
    [generated('m'), backend({ runsOn: { m: 'other' } })],
  ],
] as const)('checks a picture’s steps again when %s', (_, before, after) => {
  expect(stepChecksKey(...before)).not.toBe(stepChecksKey(...after))
})

it('does not check a picture’s steps again as the backend’s downloads progress', () => {
  expect(stepChecksKey(generated('m'), backend({ downloading: 0.2 }))).toBe(stepChecksKey(generated('m'), backend({ downloading: 0.6 })))
})

it.each([
  ['left edge', { left: -8, top: 0, right: 30, bottom: 30 }, { left: 0, top: 0, right: 100, bottom: 100 }, { x: 16, y: 8 }],
  ['bottom edge', { left: 10, top: 92, right: 30, bottom: 110 }, { left: 0, top: 0, right: 100, bottom: 100 }, { x: 0, y: -18 }],
  ['already inside', { left: 10, top: 10, right: 30, bottom: 30 }, { left: 0, top: 0, right: 100, bottom: 100 }, { x: 0, y: 0 }],
] as const)('pulls a floating tool box inside the page at its %s', (_, box, room, offset) => expect(pullInside(box, room)).toEqual(offset))

const panelStep = (id = 's', settings: Step['settings'] = {}): Step => ({ id, on: true, kind: 'test.steps:paint', version: 1, settings })
const panelKinds = (): StepKinds =>
  new Map([
    [
      'test.steps:paint',
      {
        plugin: 'test.steps',
        id: 'paint',
        enabled: true,
        data: {
          name: '局部重绘',
          version: 1,
          media: ['image'],
          needs: ['inpaint'],
          defaults: { text: '' },
          settings: { text: { type: 'text', title: '内容', required: '还没有填写指令' } },
        },
      } as unknown as Contribution<'editSteps'>,
    ],
  ])

async function editPage(checks: readonly StepCheck[], runs: RunState[] = [], outputs: ImageParams['outputs'] = {}) {
  const step = panelStep()
  const node = {
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: 'p',
      recipe: null,
      results: [{ asset: asset('a'), width: 400, height: 300 }],
      current: 0,
      size: 260,
      steps: [step],
      outputs,
    },
  }
  const store = new Store(
    {
      document: { nodes: { p: node }, edges: {} },
      rev: 0,
      runs,
      backend: backendInfo(0),
      contributions: { entries: [...panelKinds().values()] },
      preferences: { keys: {} },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const kinds = panelKinds()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([...checks])
  vi.useFakeTimers()
  let state: ReturnType<typeof useEditing> | null = null
  function Page() {
    state = useEditing(store, kinds)
    return state.page
      ? createElement(
          'div',
          null,
          createElement(EditPanel, { store, page: state.page, kinds }),
          createElement(StateRow, { store, id: 'p', chosen: state.page.at.card, open: state.page.do.look }),
        )
      : null
  }
  const page = mount(createElement(Page))
  await page.settle(() => vi.advanceTimersByTime(200))
  act(() =>
    state!.setEditing({
      node: 'p',
      step: 's',
      hand: null,
      marking: false,
      held: false,
      peek: null,
      focused: false,
      back: { x: 0, y: 0, z: 1 },
      had: new Map(),
    }),
  )
  await page.settle(() => vi.advanceTimersByTime(200))
  return { page, store }
}

it('choosing an older result restores that step’s variant, even when the original has only one result', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const made = { input: asset('a'), step: callOf(panelStep()) }
  const current = { asset: asset('b'), width: 400, height: 300, made }
  const older = { ...current, asset: asset('c') }
  const { page } = await editPage([{ id: 's', costs: [] }], [], { s: { ...current, variants: [current, older] } })
  await page.click('结果 2')
  expect(execute).toHaveBeenCalledWith({ command: 'image.chooseVariant', args: { id: 'p', step: 's', asset: older.asset } })
})

it('puts a blocked step’s reason on the current panel and disables its action', async () => {
  const { page } = await editPage([{ id: 's', costs: [], blocker: '还没有填写指令' }])
  expect(page.text()).toContain('还没有填写指令')
  expect(page.tagged('button').find((button) => button.class === 'edit-panel-action')).toHaveProperty('disabled')
})

it('keeps edit controls while run permission is missing, while omitting the actionable run button', async () => {
  const { page, store } = await editPage([{ id: 's', costs: [] }])
  act(() => store.set({ principal: { id: 'person', name: 'Person', kind: 'person', scopes: ['view', 'edit'] } }))
  await page.settle()
  expect(page.text()).toContain('内容')
  expect(page.tagged('button').find((button) => button.class === 'edit-panel-action')).toHaveProperty('disabled')
})

it('shows the checked estimate in the page footer before the step runs', async () => {
  const { page } = await editPage([{ id: 's', costs: [], seconds: 8, runs: [{ model: 'M', backend: '一' }] }])
  expect(page.text()).toContain('预计用时约 8 秒')
  expect(page.text()).toContain('预计花费免费')
})

it('shows queued work and offers one stop action', async () => {
  const { page } = await editPage([{ id: 's', costs: [] }], [{ node: 'p', state: 'queued', kind: 'steps' }])
  expect(page.text()).toContain('排队中')
  expect(page.said().filter((name) => name === '停止')).toHaveLength(1)
})

it('shows a running step’s percent and remaining time, with one stop action', async () => {
  const run: RunState = {
    node: 'p',
    state: 'running',
    kind: 'steps',
    progress: 0.37,
    etaSeconds: 12,
    step: { id: 's', index: 0, count: 1 },
  }
  const { page } = await editPage([{ id: 's', costs: [] }], [run])
  expect(page.text()).toContain('还需约 12 秒')
  expect(page.text()).toContain('进度37%')
  expect(page.said().filter((name) => name === '停止')).toHaveLength(1)
})

it('puts a steps failure on the matching current step only', async () => {
  const { page } = await editPage([{ id: 's', costs: [] }], [{ node: 'p', state: 'failed', kind: 'steps', message: '模型拒绝了请求' }])
  expect(page.text()).toContain('模型拒绝了请求')
})

it('does not put a generation failure on an edit step', async () => {
  const { page } = await editPage([{ id: 's', costs: [] }], [{ node: 'p', state: 'failed', kind: 'generate', message: '生成失败' }])
  expect(page.text()).not.toContain('生成失败')
})
