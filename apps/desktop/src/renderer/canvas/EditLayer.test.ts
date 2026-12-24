import type { BackendInfo, Contribution, PluginInfo } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import { callOf, chain, type Size, type Step } from '@picreation/kernel/shared/steps'
import { expect, it, vi } from 'vitest'
import type { State } from '../store'
import {
  availability,
  editable,
  editFrame,
  editShown,
  heldName,
  insertStep,
  mediaOf,
  pullInside,
  taskBlocker,
  type StepKinds,
} from './EditLayer'
import { stepBadge, stepChecksKey } from './stepState'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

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
  [
    'the engine that can is busy starting, which passes by itself',
    {
      models: [{ id: 'm', backend: 'moss', capabilities: ['remove-background'] }],
      backends: [{ id: 'moss', name: 'MOSS', ready: false, busy: '正在启动引擎' }],
    },
    undefined,
  ],
])('a task is blocked when %s', (_, backend, reason) =>
  expect(taskBlocker('remove-background', backend as unknown as BackendInfo, true)).toBe(reason),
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
  const rect = { x: 10, y: 20, w: 200, h: 150 }
  expect(editShown(p, { step: 's', held: true, inHand: true }, kinds, new Map(), rect)).toEqual({
    frame: expect.objectContaining({ asset: file(2) }),
    rect,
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
const offering = (
  task: string,
  fal: Partial<BackendInfo['backends'][number]> = {},
  starting = false,
): Pick<BackendInfo, 'starting' | 'models' | 'backends'> =>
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
  [
    'its platform refused the key',
    offering('remove-background', { cloud: true, key: { state: 'invalid', reason: '401' } }),
    '「fal」能抠图：先在「引擎与平台」中更换「fal」的密钥',
  ],
  [
    'only a machine paid for by the time offers it, which runs what is sent there alone',
    offering('remove-background', { machine: 'm-a', billed: true }),
    '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台',
  ],
])('a step whose task no ready backend offers is marked unavailable with the kernel’s reason: %s', (_, backends, reason) => {
  expect(availability([removal], backends, true).get('test.bg:remove')).toBe(reason)
})

it('a step that reads depth, which no platform does, is not sent to one', () => {
  const reads = { ...removal, data: { ...removal.data, needs: ['depth'] } }
  expect([...availability([reads], offering('segment'), true).values()]).toEqual(['没有能生成深度图的模型：在「引擎与平台」中安装引擎'])
})

it('no step is marked unavailable while a backend is still starting', () => {
  expect(availability([removal], offering('segment', {}, true), true).size).toBe(0)
})

/** An engine of this computer, not installed, that offers to download a model for `task`. */
const uninstalled = (task: string) => ({
  id: 'onnx',
  name: 'ONNX Runtime',
  plugin: 'test.onnx',
  ready: false,
  library: { items: [{ id: 'cut', kind: 'model', name: 'BiRefNet', size: 181e6, state: 'available', capabilities: [task] }] },
})

it.each([
  ['is not greyed on a page that may install it', true, undefined],
  ['sends a server’s member to the owner', false, '「ONNX Runtime」能抠图：联系所有者安装'],
])('a step whose task an engine here can be set up for %s, whatever platform lacks its key', (_, mayInstall, reason) => {
  const info = offering('remove-background', { missing: 'API 密钥', cloud: true })
  const backends = [...info.backends, uninstalled('remove-background')] as BackendInfo['backends']
  expect(availability([removal], { ...info, backends }, mayInstall).get('test.bg:remove')).toBe(reason)
})

it('a step whose tasks a ready backend offers, or that needs none, is available', () => {
  const free = { ...removal, id: 'crop', data: { name: '裁剪', needs: [] } } as unknown as Contribution<'editSteps'>
  expect(availability([removal, free], offering('remove-background'), true).size).toBe(0)
})

it.each([
  ['image', 'png', true],
  ['video', 'mp4', true],
  ['audio', 'mp3', false],
] as const)('a card with an %s has a page of its own: .%s, %s', (kind, extension, can) => {
  const result = { kind, asset: `${'1'.repeat(64)}.${extension}`, width: 400, height: 300 }
  const params = { name: 'p', recipe: null, results: [result], current: 0, size: 260, steps: [] }
  expect(editable(readImage({ id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params })!)).toBe(can)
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

it.each([
  ['the step before it, by name', ['inpaint', 'adjust'], true, 's1', false, '上一步：inpaint'],
  ['the step before it, without a name both have', ['inpaint', 'inpaint'], true, 's1', false, '上一步'],
  ['原图, for the first step', ['inpaint', 'adjust'], true, 's0', false, '上一步：原图'],
  ['原图, past a step that is off', ['inpaint', 'adjust'], false, 's1', false, '上一步：原图'],
  ['the step itself, whose tool in hand shows what it works on', ['inpaint', 'adjust'], true, 's1', true, 'adjust'],
])('held up to compare, a step shows %s', (_, of, on, step, inHand, name) => {
  const p = withSteps(...of)
  const steps = p.steps.map((s) => (s.id === 's0' ? { ...s, on } : s))
  const named = (held: boolean) => heldName({ ...p, steps }, { step, held, inHand }, kinds)
  expect([named(true), named(false)]).toEqual([name, null])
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

/** The one backend, with only what a step's check reads of it and its downloads, and where the step's plugin stands. */
const backend = (
  change: {
    ready?: boolean
    starting?: boolean
    missing?: string
    downloading?: number
    runsOn?: Record<string, string>
    plugin?: PluginInfo['state']
    price?: number
  } = {},
) => {
  const { ready = true, starting, missing, downloading = 0, runsOn = {}, plugin = 'active', price = 1 } = change
  const library = { items: [{ id: 'engine', progress: downloading }] }
  const info = {
    models: ready ? [{ id: 'm', backend: 'moss', prices: [{ amount: price, currency: 'CNY', per: 'hour' }] }] : [],
    backends: [
      { id: 'moss', name: 'Moss', plugin: 'moss', ready, offers: {}, library, ...(starting && { starting }), ...(missing && { missing }) },
    ],
    runsOn,
  }
  return { backend: info, plugins: { plugins: [{ id: 'test.steps', state: plugin }] } } as unknown as Pick<State, 'backend' | 'plugins'>
}

const stepped = picture([{ id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }])
const made = { input: asset('a'), step: callOf(stepped.steps[0]!) }
const hasRun = picture(stepped.steps, { s: { asset: asset('b'), width: 5, height: 5, made } })

it.each<[string | undefined, string, number]>([
  [undefined, '1.png', 1],
  ['已改动', '1.png', 2],
  ['待更新', '2.png', 1],
])('a step reads %s on picture %s with its setting at %i, after it ran on 1.png with 1', (word, base, n) => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: { n } }
  const output = { asset: '9.png', width: 4, height: 4, made: { input: '1.png', step: { ...callOf(step), settings: { n: 1 } } } }
  expect(stepBadge(chain(base, [step], { s: output })[0]!, undefined)?.text).toBe(word)
})

it('a step says the run for another result of it failed, though the one it has is current', () => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }
  const output = { asset: '9.png', width: 4, height: 4, made: { input: '1.png', step: callOf(step) } }
  const [link] = chain('1.png', [step], { s: output })
  expect([stepBadge(link!, undefined), stepBadge(link!, undefined, undefined, { message: '显存不足' })?.tip]).toEqual([
    null,
    '失败：显存不足',
  ])
})

it.each([
  ['does not run on this system reads 不支持', 'unsupported', '不支持：「小工具」能抠图，需要 macOS 14'],
  ['crashed reads 未启动', 'stopped', '未启动：「小工具」能抠图，需要 macOS 14'],
] as const)('a step whose engine %s, not as an error', (_, cause, tip) => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }
  const [link] = chain('1.png', [step], {})
  expect(stepBadge(link!, { blocker: '「小工具」能抠图：需要 macOS 14', cause })).toMatchObject({ tone: 'neutral', tip })
})

it('a step a run failed on says so while its engine starts again', () => {
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }
  const check = { blocker: '正在启动引擎', cause: 'starting' as const }
  const [link] = chain('1.png', [step], {})
  expect([stepBadge(link!, check)?.text, stepBadge(link!, check, undefined, { message: '引擎意外退出' })?.tip]).toEqual([
    '未启动',
    '失败：引擎意外退出',
  ])
})

it.each([
  ['the backend becomes ready', [generated('m'), backend({ ready: false })], [generated('m'), backend()]],
  [
    'the backend gives up starting',
    [generated('m'), backend({ ready: false, starting: true })],
    [generated('m'), backend({ ready: false })],
  ],
  ['the plugin of one of them is back after a crash', [stepped, backend({ plugin: 'crashed' })], [stepped, backend()]],
  ['a credential the backend needs is filled in', [generated('m'), backend({ missing: 'API 密钥' })], [generated('m'), backend()]],
  ['the picture’s model changes', [generated('m'), backend()], [generated('x'), backend()]],
  [
    'another backend is chosen to run a model',
    [generated('m'), backend({ runsOn: { m: 'moss' } })],
    [generated('m'), backend({ runsOn: { m: 'other' } })],
  ],
  ['the owner of its server raises the price of its GPU', [generated('m'), backend()], [generated('m'), backend({ price: 2 })]],
  ['one of them has run, whose file the next one reads', [stepped, backend()], [hasRun, backend()]],
  ['the last engine still starting has started', [generated('m'), backend({ starting: true })], [generated('m'), backend()]],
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
