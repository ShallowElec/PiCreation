import type { BackendInfo, Contribution, PluginInfo, RunState, Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { defaultRecipe, IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import type { NamedPlace, Offer } from '@picreation/kernel/shared/places'
import { callOf, type Size, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store, type State } from '../store'
import * as toasts from '../toast'
import {
  applyStep,
  availability,
  cardShift,
  dropOrder,
  EditBar,
  editable,
  editFrame,
  editShown,
  insertStep,
  letGo,
  mediaOf,
  pullInside,
  railBlocker,
  stepForTool,
  type Drag,
  type StepKinds,
} from './EditLayer'
import { noteStepChecks, offerOf, stepChecksKey } from './stepState'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const picture = (model: string): ImageParams => {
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
  } = {},
) => {
  const { ready = true, starting, missing, downloading = 0, runsOn = {}, plugin = 'active' } = change
  const library = { items: [{ id: 'engine', progress: downloading }] }
  const info = {
    models: ready ? [{ id: 'm', backend: 'moss' }] : [],
    backends: [
      { id: 'moss', name: 'Moss', plugin: 'moss', ready, offers: {}, library, ...(starting && { starting }), ...(missing && { missing }) },
    ],
    runsOn,
  }
  return { backend: info, plugins: { plugins: [{ id: 'test.steps', state: plugin }] } } as unknown as Pick<State, 'backend' | 'plugins'>
}

const stepped: ImageParams = { ...picture('m'), steps: [{ id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }] }

it.each([
  ['the backend becomes ready', [picture('m'), backend({ ready: false })], [picture('m'), backend()]],
  ['the backend gives up starting', [picture('m'), backend({ ready: false, starting: true })], [picture('m'), backend({ ready: false })]],
  ['the plugin of one of them is back after a crash', [stepped, backend({ plugin: 'crashed' })], [stepped, backend()]],
  ['a credential the backend needs is filled in', [picture('m'), backend({ missing: 'API 密钥' })], [picture('m'), backend()]],
  ['the picture’s model changes', [picture('m'), backend()], [picture('x'), backend()]],
  [
    'another backend is chosen to run a model',
    [picture('m'), backend({ runsOn: { m: 'moss' } })],
    [picture('m'), backend({ runsOn: { m: 'other' } })],
  ],
  ['the last engine still starting has started', [picture('m'), backend({ starting: true })], [picture('m'), backend()]],
] as const)('checks a picture’s steps again when %s', (_, before, after) => {
  expect(stepChecksKey(...before)).not.toBe(stepChecksKey(...after))
})

it('does not check a picture’s steps again as the backend’s downloads progress', () => {
  expect(stepChecksKey(picture('m'), backend({ downloading: 0.2 }))).toBe(stepChecksKey(picture('m'), backend({ downloading: 0.6 })))
})

it.each([
  ['before the first', 2, -10, [2, 0, 1]],
  ['between the first and the second', 2, 50, [0, 2, 1]],
  ['between the second and the third', 0, 150, [1, 0, 2]],
  ['after the last', 0, 250, [1, 2, 0]],
  ['back in its own place', 1, 110, [0, 1, 2]],
])('dropping a card %s puts it there', (_, from, x, order) => {
  expect(dropOrder([0, 100, 200], from, x)).toEqual(order)
})

/** Card `from` of three, 100 px apart, dragged by `dx` to before or after the others as `order` has it. */
const dragged = (from: number, dx: number, order: number[]): Drag => ({ ids: '', from, dx, order, middles: [0, 100, 200], dropped: false })

it.each([
  ['let go without changing the order', dragged(1, 30, [0, 1, 2]), true],
  ['cancelled', dragged(2, -160, [0, 2, 1]), false],
])('a drag %s glides every card back to its place and sends nothing', (_, drag, drop) => {
  const { drag: settling, order } = letGo(drag, drop)
  expect(order).toBeNull()
  expect([0, 1, 2].map((i) => cardShift(settling, i))).toEqual([0, 0, 0])
})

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
  ...picture('m'),
  results: [{ asset: `${'1'.repeat(64)}.png`, width: 4, height: 3 }],
  steps: kinds.map((kind, i) => ({ id: `s${i}`, on: true, kind: `test.steps:${kind}`, version: 1, settings: {} })),
})
const kinds = toolKinds([
  { id: 'inpaint', tool: 'mask' },
  { id: 'instruct', tool: 'mask' },
  { id: 'adjust', tool: 'crop' },
])

/** Masking kinds whose first needs a task no backend of `offering('text-to-image')` offers, and whose second can run. */
const firstCannotRun = toolKinds([
  { id: 'instruct', tool: 'mask', needs: ['instruct-edit'] },
  { id: 'inpaint', tool: 'mask', needs: ['inpaint'] },
])

it.each([
  ['the chosen step, when its tool is the one', withSteps('inpaint', 'instruct'), 's0', kinds, undefined, { choose: 's0' }],
  [
    'the picture’s last step with that tool, when the chosen one has another',
    withSteps('inpaint', 'instruct', 'adjust'),
    's2',
    kinds,
    undefined,
    { choose: 's1' },
  ],
  [
    'no step yet: the kinds with that tool offered to choose from, when several can run',
    withSteps('adjust'),
    's0',
    kinds,
    undefined,
    { offer: [kinds.get('test.steps:inpaint'), kinds.get('test.steps:instruct')] },
  ],
  [
    'a new step of the kind chosen from those offered',
    withSteps('adjust'),
    's0',
    kinds,
    'test.steps:instruct',
    { add: kinds.get('test.steps:instruct') },
  ],
  [
    'a new step of the one kind with that tool that a backend can run, when the other cannot run',
    withSteps(),
    null,
    firstCannotRun,
    undefined,
    { add: firstCannotRun.get('test.steps:inpaint') },
  ],
])('a rail tool works on %s', (_, p, chosen, offered, kind, to) => {
  expect(stepForTool(p, chosen, 'brush', offered, offering('text-to-image'), true, kind)).toEqual(to)
})

it.each([
  ['no step kind turned on works with it', withSteps(), toolKinds([{ id: 'adjust', tool: 'crop' }]), '没有已启用的编辑步骤提供这个工具'],
  [
    'no backend can run the steps that would',
    withSteps(),
    toolKinds([{ id: 'instruct', tool: 'mask', needs: ['instruct-edit'] }]),
    '没有能指令编辑的模型：在「引擎与平台」中安装引擎或启用平台',
  ],
  [
    'the picture has a step with it already',
    withSteps('instruct'),
    toolKinds([{ id: 'instruct', tool: 'mask', needs: ['instruct-edit'] }]),
    undefined,
  ],
])('a rail tool is shown unavailable, with why, when %s', (_, p, offered, reason) => {
  expect(railBlocker(p, 'brush', offered, offering('text-to-image'), true)).toBe(reason)
})

/** Step `id` of the kind the timeline's tests name 指令编辑. */
const xStep = (id: string): Step => ({ id, on: true, kind: 'test.steps:x', version: 1, settings: {} })

/**
 * The edit timeline of a picture with a step out of date for each of `checks`, which say what its check does, of a kind
 * with no tool and with fields `fields`, and with the picture's run `runs`; with step `chosen` chosen.
 */
/**
 * Picture `p`'s timeline, a step for each of `checks`; with `made`, its first step has made its output from the picture;
 * `over` replaces the picture's params it names.
 */
async function timeline(
  checks: StepCheck[],
  runs: RunState[],
  chosen: string | null = null,
  fields: Record<string, unknown> = {},
  made = false,
  over: Partial<ImageParams> = {},
) {
  vi.useFakeTimers()
  const steps = checks.map((c) => xStep(c.id))
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }]
  const first = checks[0]?.id
  const outputs =
    made && first
      ? {
          [first]: {
            asset: `${'b'.repeat(64)}.png`,
            width: 4,
            height: 4,
            made: { input: results[0]!.asset, step: { kind: 'test.steps:x', version: 1, settings: {} } },
          },
        }
      : {}
  const params = { name: 'p', recipe: null, results, current: 0, size: 260, steps, outputs, ...over }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const principal = { scopes: ['view', 'edit', 'run'] }
  const backend = { models: [], backends: [], runsOn: {} }
  const session = { document, rev: 0, runs, backend, plugins: { plugins: [] }, principal }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  // A kind of step for what the picture is, as a video's steps are for videos.
  const media = [mediaOf(params as ImageParams)]
  const data = { name: '指令编辑', hue: 0, version: 1, media, needs: [], defaults: {}, settings: fields }
  const kind = { kind: 'editSteps', plugin: 'test.steps', id: 'x', enabled: true, data }
  store.set({ contributions: { entries: [kind as unknown as Contribution] } })
  vi.spyOn(api, 'checkSteps').mockResolvedValue(checks)
  const none = () => undefined
  const page = mount(
    createElement(EditBar, {
      store,
      id: 'p',
      step: chosen,
      held: false,
      settings: true,
      back: '聚焦',
      onStep: none,
      onHold: none,
      onExit: none,
    }),
  )
  await page.settle(() => vi.advanceTimersByTime(1000))
  vi.useRealTimers()
  return Object.assign(page, { store })
}

/** A call on a platform that tells no price, as a step's check names it. */
const FAL = { task: 'remove-background', on: 'fal', model: 'birefnet', platform: 'fal' }

/** Picture `p` with a crop step `c` it has not run yet, whose check is `check`, as the kernel answers it. */
function cropping(check: Partial<StepCheck>) {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 'c', costs: [], ...check }])
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const said = vi.spyOn(toasts, 'toast')
  const params = { ...withSteps('adjust'), steps: [{ id: 'c', on: true, kind: 'test.steps:adjust', version: 1, settings: {} }] }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const session = {
    document,
    rev: 0,
    runs: [],
    principal: { scopes: ['view', 'edit', 'run'] },
    contributions: { entries: [] },
    ...backend(),
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  return { store, run, said }
}

it.each([
  ['runs the crop chosen', {}, [['p', 'c']], []],
  ['says why, rather than run, a crop that cannot', { blocker: '先设置「裁剪」' }, [], ['待设置：先设置「裁剪」']],
])('Enter in the edit view %s', async (_, check, runs, said) => {
  const page = cropping(check)
  await applyStep(page.store, 'p', 'c')
  expect({ runs: page.run.mock.calls, said: page.said.mock.calls.map(([text]) => text) }).toEqual({ runs, said })
})

it('Enter in the edit view does not run a step for a device that may edit but not run', async () => {
  const page = cropping({})
  page.store.set({ principal: { ...page.store.state.principal, scopes: ['view', 'edit'] } })
  await applyStep(page.store, 'p', 'c')
  expect(page.run).not.toHaveBeenCalled()
})

const FREE: StepCheck = { id: 'a', costs: [], output: { width: 4, height: 4 } }
const ENGINE: StepCheck = { id: 'a', costs: [], output: { width: 4, height: 4 }, runs: [{ model: 'm', backend: 'b' }] }
/** Waiting for an engine to start, in place of which the person may press fal. */
const fal: NamedPlace = {
  backend: 'fal',
  name: 'fal',
  model: 'm',
  tier: 'high',
  card: { output: 'image', model: 'm', tier: '', width: 512, height: 512, duration: 5 },
  paid: { cost: { amount: 0.04, currency: 'USD' } },
}
const WAITS: StepCheck = {
  ...FREE,
  waits: {
    why: '正在等待 stable-diffusion.cpp 启动',
    instead: { to: 'fal', cost: { amount: 0.04, currency: 'USD' }, places: { 'instruct-edit': fal } },
  },
  shown: { 'instruct-edit': null },
}

/** A video's clip as picture `p`'s result. */
const CLIP = { results: [{ asset: `${'a'.repeat(64)}.mp4`, width: 4, height: 4, kind: 'video' as const, duration: 5 }] }

/**
 * The runs picture `p`'s step `a` starts by itself, chosen as checked `before`, then set anew and checked `after`, or
 * not set anew without it; a step with a crop frame whose tool is in hand while `held`; with the picture's params
 * `over`, a video's clip say; on a page that holds `scopes`.
 */
async function liveRuns(
  before: StepCheck,
  after: StepCheck | null,
  held: boolean,
  over: Partial<ImageParams> = {},
  scopes: Scope[] = ['view', 'edit', 'run'],
) {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const page = await timeline([before], [], 'a', held ? { crop: { type: 'crop', title: '裁剪' } } : {}, false, over)
  page.store.set({ principal: { ...page.store.state.principal, scopes } })
  if (held) await page.settle(() => page.store.set({ tool: 'edit' }))
  if (after) {
    vi.useFakeTimers()
    vi.spyOn(api, 'checkSteps').mockResolvedValue([after])
    const p = page.store.state.doc.nodes.p!
    const params = p.params as ImageParams
    const steps = params.steps.map((x) => ({ ...x, settings: { n: 1 } }))
    await page.settle(() => page.store.set({ doc: { ...page.store.state.doc, nodes: { p: { ...p, params: { ...params, steps } } } } }))
    await page.settle(() => vi.advanceTimersByTime(1000))
    vi.useRealTimers()
  }
  return run.mock.calls
}

it.each<[string, StepCheck, StepCheck | null, boolean, unknown[][], boolean?]>([
  [
    'runs by itself once set anew, as a run the kernel holds to spending nothing, as it costs nothing and needs no engine',
    FREE,
    FREE,
    false,
    [['p', 'a', { free: true }]],
  ],
  ['runs not as it is chosen, as a step just added changes nothing yet', FREE, null, false, []],
  ['waits for its run button when it needs an engine', ENGINE, ENGINE, false, []],
  ['waits for its run button when it needs an engine still starting', FREE, WAITS, false, []],
  ['set so it needs an engine runs not on the check of how it was set before', FREE, ENGINE, false, []],
  ['set anew with its tool in hand waits for Enter, as a crop does', FREE, FREE, true, []],
  ['on a video waits for its run button, though it costs nothing, as a clip takes long to cut', FREE, FREE, false, [], true],
])('a step not yet run %s', async (_, before, after, held, runs, video) => {
  expect(await liveRuns(before, after, held, video ? CLIP : {})).toEqual(runs)
})

it.each([
  ['of at most 16 MP from a smaller picture runs by itself', 4, 4096, [['p', 'a', { free: true }]]],
  ['past 16 MP from a smaller picture waits for its run button, as a resize to 64 MP takes long', 4, 8192, []],
  [
    'past 16 MP from a larger picture runs by itself, as a crop of a large picture takes a moment',
    8192,
    6000,
    [['p', 'a', { free: true }]],
  ],
])('a step not yet run set to make a picture %s', async (_, from, side, runs) => {
  const picture = { results: [{ asset: `${'a'.repeat(64)}.png`, width: from, height: from }] }
  expect(await liveRuns(FREE, { ...FREE, output: { width: side, height: side } }, false, picture)).toEqual(runs)
})

it('a step not yet run starts nothing by itself, and says nothing, on a page that may edit but not run', async () => {
  const said = vi.spyOn(toasts, 'toast')
  expect(await liveRuns(FREE, FREE, false, {}, ['view', 'edit'])).toEqual([])
  expect(said).not.toHaveBeenCalled()
})

/** The state each step's card on the timeline says, and whether in the error colour. */
const stepStates = (page: Awaited<ReturnType<typeof timeline>>) =>
  page.tagged('span').flatMap((t) => (t.class?.startsWith('step-state') ? [t.class] : []))

it.each([
  ['a step current on the picture as made says nothing', 'b', false],
  ['a step on a picture whose recipe changed since reads 待更新, as the next run makes it anew', 'a', true],
])('%s', async (_, made, behind) => {
  const recipe = (prompt: string) =>
    defaultRecipe(
      { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
      { models: [], samplers: [], schedulers: [], controls: [] } as never,
      prompt,
    )
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 4, made: { recipe: recipe(made), inputs: [] } }]
  const page = await timeline([{ id: 's', costs: [] }], [], null, {}, true, { recipe: recipe('b'), results })
  expect({ states: stepStates(page).length, said: page.text().includes('待更新') }).toEqual({ states: behind ? 1 : 0, said: behind })
})

it('a step after one that cannot run waits on it, not in the error colour, and says so', async () => {
  const page = await timeline(
    [
      { id: 'a', costs: [], blocker: '插件出错：boom', cause: 'fault' },
      { id: 'b', costs: [], blocker: '先解决「指令编辑」的问题', cause: 'waiting' },
    ],
    [],
  )
  expect({ waits: page.text().includes('等待上一步'), states: stepStates(page) }).toEqual({
    waits: true,
    states: ['step-state bad', 'step-state'],
  })
})

it.each([
  ['right after the step chosen, so it works on what is in sight', 'a', ['a', 'n', 'b']],
  ['first while the picture as made is chosen', null, ['n', 'a', 'b']],
  ['last when the step chosen is gone', 'x', ['a', 'b', 'n']],
])('a step added goes %s', (_, after, order) => {
  const s = (id: string): Step => ({ id, on: true, kind: 'test.steps:x', version: 1, settings: {} })
  expect(insertStep([s('a'), s('b')], after, s('n')).map((x) => x.id)).toEqual(order)
})

it('the edit view’s 生成 card leads back to the parameter panel, which holds its settings', async () => {
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
    { models: [], samplers: [], schedulers: [], controls: [] } as never,
    '灯塔',
  )
  const params = {
    name: 'p',
    recipe,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const principal = { scopes: ['view', 'edit', 'run'] }
  const session = { document, rev: 0, runs: [], backend: { models: [], backends: [] }, plugins: { plugins: [] }, principal }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ inspectorFolded: true, contributions: { entries: [] } })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const exit = vi.fn()
  const none = () => undefined
  const page = mount(
    createElement(EditBar, {
      store,
      id: 'p',
      step: null,
      held: false,
      settings: true,
      back: '聚焦',
      onStep: none,
      onHold: none,
      onExit: exit,
    }),
  )
  await page.click('在参数面板中编辑')
  expect({ folded: store.state.inspectorFolded, exits: exit.mock.calls.length }).toEqual({ folded: false, exits: 1 })
})

it('a step’s tools keep their places at either end of the timeline, a move that cannot act greyed in its place', async () => {
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 'b', costs: [] },
    ],
    [],
  )
  const tools = page.tagged('button').filter((b) => ['前移', '后移', '停用此步骤', '删除此步骤'].includes(b['aria-label'] ?? ''))
  expect(tools.map((b) => `${b['aria-label']}${'disabled' in b ? '（灰）' : ''}`)).toEqual([
    '前移（灰）',
    '停用此步骤',
    '后移',
    '删除此步骤',
    '前移',
    '停用此步骤',
    '后移（灰）',
    '删除此步骤',
  ])
})

it('a step that cannot run yet greys the run button, which says what the step lacks', async () => {
  const page = await timeline([{ id: 's', blocker: '还没有填写指令', costs: [] }], [])
  expect(page.said().filter((name) => name.startsWith('运行') || name.startsWith('待设置'))).toEqual(['待设置：还没有填写指令'])
})

const failedOnSteps: RunState = { node: 'p', state: 'failed', kind: 'steps', message: '还没有填写指令' }
it.each<[string, Partial<StepCheck>, RunState[], string, string]>([
  ['lacks a setting reads 待设置, not as an error', { blocker: '还没有填写指令' }, [], 'step-state', '待设置：还没有填写指令'],
  [
    'lacks a setting a run stopped on reads 待设置 in red',
    { blocker: '还没有填写指令' },
    [failedOnSteps],
    'step-state bad',
    '待设置：还没有填写指令',
  ],
  [
    'its model refuses reads 不支持 in red',
    { blocker: '显存不足：2304×1792 超过 4 MP', cause: 'refused' },
    [],
    'step-state bad',
    '不支持：显存不足，2304×1792 超过 4 MP',
  ],
  [
    'waits for an engine that does not run on this system reads 不支持, not as an error',
    { blocker: '「小工具」能抠图：需要 macOS 14', cause: 'unsupported' },
    [],
    'step-state',
    '不支持：「小工具」能抠图，需要 macOS 14',
  ],
  [
    'waits for an engine that crashed reads 未启动, not as an error',
    { blocker: '「小工具」能抠图：插件启动失败', cause: 'stopped' },
    [],
    'step-state',
    '未启动：「小工具」能抠图，插件启动失败',
  ],
  [
    'waits for its engine to start reads 未启动, not as an error',
    { blocker: '正在启动引擎', cause: 'starting' },
    [],
    'step-state',
    '未启动：正在启动引擎',
  ],
  ['whose plugin failed reads 异常 in red', { blocker: '插件出错：boom', cause: 'fault' }, [], 'step-state bad', '异常：插件出错，boom'],
])('a step that %s on its card, and names why on its card’s face and the run button', async (_, check, runs, badge, tip) => {
  const page = await timeline([{ id: 's', costs: [], ...check }], runs)
  const state = page.tagged('span').find((a) => a.class?.startsWith('step-state'))
  const face = page.tagged('button').find((b) => b.class === 'step-face')
  expect({ badge: state?.class, tip: face?.['data-tip'], run: page.said().includes(tip) }).toEqual({ badge, tip, run: true })
})

it('what runs a step on a platform that tells no price says 价格未知, and so does the step', async () => {
  const page = await timeline([{ id: 's', costs: [], unpriced: [FAL] }], [], 's')
  const upTo = page.tagged('button').find((b) => b['aria-label'] === '运行到这一步')
  expect({
    all: page.said().includes('运行 1 个步骤；价格未知'),
    upTo: upTo?.['data-tip'],
    step: page.text().includes('花费价格未知'),
  }).toEqual({
    all: true,
    upTo: '价格未知',
    step: true,
  })
})

it('the run button of steps that stop at one not ready names that step and why', async () => {
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 'b', blocker: '还没有填写指令', costs: [] },
    ],
    [],
  )
  expect(page.said()).toContain('运行 1 个步骤；「指令编辑」待设置：还没有填写指令')
})

it.each([
  ['the run counts it', 2, ['排队中', '排队中']],
  ['the run stops before it', 1, ['未运行', '未运行']],
])('a step after the one a run is on reads 排队中 on its card and in its panel only while %s', async (_, count, words) => {
  const run: RunState = { node: 'p', state: 'running', kind: 'steps', progress: 0.4, step: { index: 0, count } }
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 'b', costs: [] },
    ],
    [run],
    'b',
  )
  expect(page.text().match(/排队中|未运行/g)).toEqual(words)
})

it('a step the run comes to after making the picture reads 排队中 on its card and in its panel while it makes it', async () => {
  const run: RunState = { node: 'p', state: 'running', kind: 'generate', progress: 0.4 }
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 'b', costs: [] },
    ],
    [run],
    'b',
  )
  expect(page.text().match(/排队中|未运行/g)).toEqual(['排队中', '排队中', '排队中'])
})

it('a step current on the picture reads no 排队中 while a run with a fixed seed makes that same picture again', async () => {
  const recipe = { ...picture('m').recipe!, seed: 314 }
  const asset = `${'a'.repeat(64)}.png`
  const results = [{ asset, width: 4, height: 4, made: { recipe, inputs: [], seed: 314 } }]
  const outputs = { a: { asset: `${'b'.repeat(64)}.png`, width: 4, height: 4, made: { input: asset, step: callOf(xStep('a')) } } }
  const run: RunState = { node: 'p', state: 'running', kind: 'generate', progress: 0.4 }
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 'b', costs: [] },
    ],
    [run],
    'b',
    {},
    false,
    { recipe, results, outputs } as unknown as Partial<ImageParams>,
  )
  // Step b's card and its panel; a, current, says nothing.
  expect(page.text().match(/排队中/g)).toEqual(['排队中', '排队中'])
})

it.each([
  ['after a step that has not run says to run those first, and runs them up to it in place', 's', true, [['p', 'pad']]],
  ['that reads the picture as made does not', 'pad', false, []],
])('a step with a tool on the picture %s in its panel', async (_, chosen, hint, ran) => {
  const checks = [
    { id: 'pad', costs: [], runs: [{ model: 'm', backend: 'b' }] },
    { id: 's', costs: [] },
  ]
  const page = await timeline(checks, [], chosen, { crop: { type: 'crop', title: '裁剪' } })
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  await page.click('运行前面的步骤')
  expect({ hint: page.text().includes('先运行前面的步骤，才能裁剪'), ran: run.mock.calls }).toEqual({ hint, ran })
})

it.each<[string, StepCheck, RunState[], { look?: string; tip?: string; disabled: boolean }, string[][]]>([
  [
    'says what the steps before cost in its tip, and runs them',
    { id: 'pad', costs: [{ amount: 0.04, currency: 'USD' }] },
    [],
    { look: 'chip', tip: '预计花费 US$0.04', disabled: false },
    [['p', 'pad']],
  ],
  [
    'says 价格未知 beside it for a step before on a platform that tells no price',
    { id: 'pad', costs: [{ amount: 0.04, currency: 'USD' }], unpriced: [FAL] },
    [],
    { look: 'chip', tip: '预计花费 US$0.04 + 价格未知', disabled: false },
    [['p', 'pad']],
  ],
  [
    'is greyed, saying why, while a step before cannot run, and runs nothing',
    { id: 'pad', costs: [], blocker: '先设置「裁剪」' },
    [],
    { look: 'chip unavailable', tip: '待设置：先设置「裁剪」', disabled: false },
    [],
  ],
  [
    'is greyed while a run is under way',
    { id: 'pad', costs: [] },
    [{ node: 'p', state: 'running', kind: 'steps', progress: 0.2 }],
    { look: 'chip', disabled: true },
    [],
  ],
])('运行前面的步骤 in the panel of a step whose picture is not made yet %s', async (_, before, runs, chip, ran) => {
  const page = await timeline([before, { id: 's', costs: [] }], runs, 's', { crop: { type: 'crop', title: '裁剪' } })
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const button = page.tagged('button').find((b) => b['aria-label'] === '运行前面的步骤')
  await page.click('运行前面的步骤')
  await page.settle()
  expect({ look: button?.class, tip: button?.['data-tip'], disabled: !!button && 'disabled' in button, ran: run.mock.calls }).toEqual({
    ...chip,
    ran,
  })
})

/** The output of step s0, out of date, which it made from picture `input`. */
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

it('a mask step after a step out of date that changes the picture’s shape says in its panel to run the steps before it first', async () => {
  const page = await timeline(
    [
      { id: 'c', costs: [] },
      { id: 's', costs: [] },
    ],
    [],
    's',
    { mask: { type: 'mask', title: '遮罩' } },
    false,
    { steps: [{ id: 'c', on: true, kind: 'test.steps:crop', version: 1, settings: {} }, xStep('s')] },
  )
  const data = { name: '裁剪', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: { crop: { type: 'crop' } } }
  const crop = { kind: 'editSteps', plugin: 'test.steps', id: 'crop', enabled: true, data } as unknown as Contribution
  await page.settle(() => page.store.set({ contributions: { entries: [...page.store.state.contributions.entries, crop] } }))
  expect({ hint: page.text().includes('先运行前面的步骤，才能在图上选区'), run: page.said().includes('运行前面的步骤') }).toEqual({
    hint: true,
    run: true,
  })
})

it('a mask step after an engine step out of date checked to make a picture of another shape says in its panel to run the steps before it first', async () => {
  const page = await timeline(
    [
      { id: 'e', costs: [], output: { width: 8, height: 4 }, runs: [{ model: 'm', backend: 'b' }] },
      { id: 's', costs: [] },
    ],
    [],
    's',
    { mask: { type: 'mask', title: '遮罩' } },
    false,
    { steps: [{ id: 'e', on: true, kind: 'test.steps:engine', version: 1, settings: {} }, xStep('s')] },
  )
  const data = { name: '扩图', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: {} }
  const engine = { kind: 'editSteps', plugin: 'test.steps', id: 'engine', enabled: true, data } as unknown as Contribution
  await page.settle(() => page.store.set({ contributions: { entries: [...page.store.state.contributions.entries, engine] } }))
  expect(page.text().includes('先运行前面的步骤，才能在图上选区')).toBe(true)
})

it('a crop step that reads a picture not made yet has nothing to work on until it is', () => {
  const p = withSteps('inpaint', 'adjust')
  expect(editFrame(p, { step: 's1', held: false, inHand: true }, kinds, new Map())).toBeUndefined()
})

it.each<[string, Partial<StepCheck>, string]>([
  ['a new step that lacks a setting, not in the error colour', { blocker: '还没有填写指令' }, 'bar-status'],
  ['a step whose plugin failed, in the error colour', { blocker: '插件出错：boom', cause: 'fault' }, 'bar-status bad'],
])('says why %s in its panel’s foot', async (_, check, status) => {
  const page = await timeline([{ id: 's', costs: [], ...check }], [], 's')
  expect(page.tagged('span').find((a) => a.class?.startsWith('bar-status'))?.class).toBe(status)
})

it('a step whose model nothing offers, with nothing that can generate, says 未安装 on its card and panel, not in the error colour, and leads to 引擎与平台', async () => {
  const page = await timeline([{ id: 's', costs: [], blocker: '还没有能生成的模型', cause: 'missing' }], [], 's')
  const status = page.tagged('span').find((a) => a.class?.startsWith('bar-status'))
  expect({
    card: page.tagged('span').find((a) => a.class?.startsWith('step-state'))?.class,
    words: page.text().match(/未安装|异常/g),
    status: status?.class,
    tip: page.text().includes('未安装：还没有能生成的模型'),
    ways: page.said().filter((n) => n === '去引擎与平台' || n.startsWith('换成默认模型')),
  }).toEqual({
    card: 'step-state',
    // The card, the panel's status, 换成默认模型's badge and the greyed 运行到这一步's badge.
    words: ['未安装', '未安装', '未安装', '未安装'],
    status: 'bar-status',
    tip: true,
    // Greyed with its 未安装 badge, as nothing could take the model's place, beside the way to set one up.
    ways: ['换成默认模型未安装', '去引擎与平台'],
  })
})

it.each<[string, Scope[], string, object]>([
  [
    'the panel offers to download it, and its foot does not say why once more',
    ['view', 'edit', 'run', 'admin'],
    '',
    { offered: true, said: 0 },
  ],
  ['a server’s member, who may not, reads why there, as no error', ['view', 'edit', 'run'], '', { offered: false, owner: true, said: 0 }],
  ['one kept on a platform’s model offers no download', ['view', 'edit', 'run', 'admin'], 'cloud:fal:c', { offered: false, said: 1 }],
])('a step whose engine is still to install: %s', async (_, scopes, model, shown) => {
  const field = { model: { type: 'model', title: '模型', task: 'remove-background' } }
  const page = await timeline([{ id: 's', costs: [], blocker: '没有能抠图的模型', cause: 'uninstalled' }], [], 's', field, false, {
    steps: [{ ...xStep('s'), settings: { model } }],
  })
  const [kind] = page.store.state.contributions.entries as Contribution<'editSteps'>[]
  const fal = { id: 'fal', name: 'fal', plugin: 'f', ready: true, cloud: true }
  const models = [{ id: 'cloud:fal:c', name: 'C', backend: 'fal', tiers: [], capabilities: ['remove-background'] }]
  await page.settle(() =>
    page.store.set({
      principal: { ...page.store.state.principal, scopes },
      contributions: { entries: [{ ...kind!, data: { ...kind!.data, needs: ['remove-background'] } }] },
      backend: { models, backends: [uninstalled('remove-background'), fal], runsOn: {} } as unknown as BackendInfo,
      preferences: { taskModels: {} } as unknown as Session['preferences'],
      envs: [],
      components: [],
    }),
  )
  const status = page.tagged('span').find((a) => a.class?.startsWith('bar-status'))
  expect({
    offered: page.text().includes('首次使用需下载约 180 MB'),
    owner: page.text().includes('「ONNX Runtime」：联系所有者安装用 fal'),
    said: page.text().split('没有能抠图的模型').length - 1,
    colour: status?.class,
  }).toEqual({ owner: false, ...shown, colour: 'bar-status' })
})

it('a step and 选择对象 in hand ask for what both lack in one card, which goes back to the step’s once it is put down', async () => {
  const page = await timeline([{ id: 's', costs: [] }], [], 's', { mask: { type: 'mask', title: '选区' } })
  const [kind] = page.store.state.contributions.entries as Contribution<'editSteps'>[]
  const items = ['erase', 'segment'].map((task) => ({ ...uninstalled(task).library.items[0]!, id: task }))
  await page.settle(() =>
    page.store.set({
      principal: { ...page.store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] },
      contributions: { entries: [{ ...kind!, data: { ...kind!.data, needs: ['erase'] } }] },
      backend: { models: [], backends: [{ ...uninstalled('erase'), library: { items } }], runsOn: {} } as unknown as BackendInfo,
      preferences: { taskModels: {} } as unknown as Session['preferences'],
      envs: [],
      components: [],
    }),
  )
  const cards = () => page.text().match(/首次使用需下载约 \d+ MB/g)
  await page.click('选择对象')
  const both = cards()
  await page.click('画笔')
  expect({ both, step: cards() }).toEqual({ both: ['首次使用需下载约 360 MB'], step: ['首次使用需下载约 180 MB'] })
})

it('a platform named in a step’s card is the model of that step and of the next one added, until then of none', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 0, result: null })
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const field = { model: { type: 'model', title: '模型', task: 'remove-background' } }
  const page = await timeline([{ id: 's', costs: [] }], [], 's', field)
  const [kind] = page.store.state.contributions.entries as Contribution<'editSteps'>[]
  const models = [{ id: 'cloud:fal:c', name: 'C', backend: 'fal', tiers: [], capabilities: ['remove-background'] }]
  const backends = [{ id: 'fal', name: 'fal', plugin: 'f', ready: true, cloud: true }]
  const data = { ...kind!.data, needs: ['remove-background'], defaults: { model: '' } }
  const another = { ...kind!, id: 'y', data: { ...data, name: '抠图' } }
  await page.settle(() =>
    page.store.set({
      preferences: { taskModels: {} } as unknown as Session['preferences'],
      contributions: { entries: [{ ...kind!, data }, another] },
      backend: { models, backends, runsOn: {} } as unknown as BackendInfo,
    }),
  )
  /** The models of the picture's steps, as the last change sent them. */
  const sent = () => (execute.mock.calls.at(-1)?.[0].args as { steps: Step[] }).steps.map((s) => s.settings.model)
  const add = async () => {
    await page.click('＋')
    await page.click('抠图')
    return sent()
  }
  const before = await add()
  await page.click('用 fal价格未知')
  const named = sent()
  expect({ before, named, next: await add() }).toEqual({
    before: [undefined, ''],
    named: ['cloud:fal:c'],
    next: [undefined, 'cloud:fal:c'],
  })
})

it('says 已是最新 in a step’s panel in the quiet colour, not the warning one', async () => {
  const page = await timeline([{ id: 's', costs: [] }], [], 's', {}, true)
  const status = page.tagged('span').find((a) => a.class?.startsWith('bar-status'))
  expect({ text: page.text().includes('已是最新'), class: status?.class }).toEqual({ text: true, class: 'bar-status settled' })
})

it.each<[string, Partial<StepCheck>, boolean]>([
  ['shows the size it makes', {}, true],
  [
    'refused as it is set, leaves out the size it would make, so the reason’s size is the only one',
    { blocker: '显存不足：2192×1904 超过 4 MP', cause: 'refused' },
    false,
  ],
])('a step’s panel %s', async (_, check, shown) => {
  const page = await timeline([{ id: 's', costs: [], output: { width: 2944, height: 2552 }, ...check }], [], 's')
  expect(page.text().includes('2944×2552')).toBe(shown)
})

it('a step’s panel keeps the last words of a reason that wraps with the word before them, never 「4 MP」 alone', async () => {
  const page = await timeline([{ id: 's', costs: [], blocker: '显存不足：重绘区域 2400×1728 超过 4 MP', cause: 'refused' }], [], 's')
  expect(page.text()).toContain('显存不足：重绘区域 2400×1728 超过\u00a04\u00a0MP')
})

it('a crop ratio chosen before the step before it has run is cut from the size that step plans', async () => {
  // At revision 0, which every store has reached, so no later test waits for this one's write to come back.
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 0, result: null })
  const checks = [
    { id: 'pad', output: { width: 2016, height: 1152 }, costs: [] },
    { id: 's', costs: [] },
  ]
  const page = await timeline(checks, [], 's', { crop: { type: 'crop', title: '裁剪' } })
  await page.click('1:1')
  const [request] = execute.mock.calls.at(-1) ?? []
  const crop = (request?.args as { steps: Step[] } | undefined)?.steps[1]?.settings.crop as { x: number; w: number; h: number }
  expect([Math.round(crop.x * 2016), Math.round(crop.w * 2016), crop.h]).toEqual([432, 1152, 1])
})

it.each([
  ['a steps run that failed shows the failure on the step it stopped at', 'steps', '失败：显存不足'],
  ['a generation that failed leaves the step cards without a failure', 'generate', undefined],
] as const)('%s', async (_, kind, tip) => {
  const page = await timeline([{ id: 's', costs: [] }], [{ node: 'p', state: 'failed', kind, message: '显存不足' }])
  expect(page.tagged('button').find((b) => b.class === 'step-face')?.['data-tip']).toBe(tip)
})

it('运行到这一步 in a chosen step’s settings runs the steps only up to that step', async () => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const page = await timeline([{ id: 's', costs: [] }], [], 's')
  await page.click('运行到这一步')
  expect(runSteps).toHaveBeenCalledWith('p', 's')
})

it('a step whose engine is starting says so on its card and in its panel', async () => {
  const page = await timeline([WAITS], [], 'a')
  const status = page.tagged('span').find((s) => s.class?.startsWith('bar-status'))
  const card = page.tagged('button').find((b) => b.class === 'step-face')
  expect({
    card: page.text().includes('等待引擎'),
    tip: card?.['data-tip'],
    panel: page.text().replaceAll('\u00a0', ' ').includes(WAITS.waits!.why),
    status,
  }).toEqual({
    card: true,
    tip: WAITS.waits!.why,
    panel: true,
    status: { class: 'bar-status' },
  })
})

it.each([
  ['运行到这一步', 'waits, as the page showed, and goes nowhere that costs', { places: { 'instruct-edit': null }, cost: [] }],
  [
    '改用 fal · US$0.04',
    'goes there, for the price it says',
    { places: { 'instruct-edit': fal }, cost: [{ amount: 0.04, currency: 'USD' }] },
  ],
])('a run started by %s on a step whose engine is starting %s', async (button, _, shown) => {
  const page = await timeline([WAITS], [], 'a')
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  await page.click(button)
  await page.settle()
  expect(runSteps.mock.calls).toEqual([['p', 'a', { shown: { a: shown } }]])
})

const usd = (amount: number) => ({ amount, currency: 'USD' })
/** `WAITS` for step `id`, its paid place asking `cost`, or a price not known. */
const waits = (id: string, cost?: ReturnType<typeof usd>): StepCheck => {
  const { cost: _cost, ...instead } = WAITS.waits!.instead!
  return { ...WAITS, id, waits: { why: WAITS.waits!.why, instead: { ...instead, ...(cost && { cost }) } } }
}

it.each<[string, StepCheck[], string | undefined]>([
  ['the sum of the steps out of date up to it that go there too', [waits('a', usd(0.04)), waits('b', usd(0.04))], '改用 fal · US$0.12'],
  ['the sum with a step before it that costs where it is', [{ ...FREE, costs: [usd(0.02)] }], '改用 fal · US$0.06'],
  ['its own beside a step before it that is free', [FREE], '改用 fal · US$0.04'],
  ['that it is not known, where that of a step before it is not', [waits('a')], '改用 fal · 价格未知'],
  [
    'that it is not known, where only a part of what a step before it costs is',
    [{ ...FREE, costs: [usd(0.02)], unpriced: [{ task: 'upscale', on: 'fal', model: 'm', platform: 'fal' }] }],
    '改用 fal · 价格未知',
  ],
  ['nothing, where a step before it cannot run', [{ ...FREE, blocker: '还没有填写指令' }], undefined],
  ['nothing, where a step before it waits and can go nowhere else', [{ ...FREE, waits: { why: '正在等待插件启动' } }], undefined],
  [
    'both sums, where a step before it costs money of another currency',
    [{ ...FREE, costs: [{ amount: 0.2, currency: 'CNY' }] }],
    '改用 fal · ¥0.20 + US$0.04',
  ],
])('the button of the paid place on a step that waits says what its press costs: %s', async (_, before, offered) => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const page = await timeline([...before, waits('c', usd(0.04))], [], 'c')
  expect(page.said().find((b) => b.startsWith('改用'))).toBe(offered)
  if (offered) await page.click(offered)
  await page.settle()
  expect(runSteps.mock.calls.map(([id, until]) => [id, until])).toEqual(offered ? [['p', 'c']] : [])
})

/** What the edit step `a` costs at fal for `count` pictures. */
const atFal = (count: number): StepCheck => ({ id: 'a', costs: [usd(0.04 * count)], shown: { 'instruct-edit': fal } })
const onFal: Offer = { to: 'fal', cost: usd(0.04), places: { 'instruct-edit': fal } }
const stopped = {
  node: 'p',
  state: 'failed',
  kind: 'steps',
  message: '连接中断',
  step: { id: 'a', input: '', call: callOf(xStep('a')) },
} as const

/** Each button that runs the step, by what it calls; one with an offer names its price itself. */
const presses: [string, boolean, (store: Store) => Promise<unknown>][] = [
  ['运行到这一步 or Enter', false, (store) => applyStep(store, 'p', 'a')],
  ['运行 or 继续', false, (store) => act.runSteps(store, 'p')],
  ['重试', false, (store) => act.retrySteps(store, stopped)],
  ['生成 or 全部更新', false, (store) => act.run(store, ['p'])],
  ['重新生成', false, (store) => act.runAnew(store, 'p')],
  ['重试 · US$0.04', true, (store) => act.retrySteps(store, { ...stopped, retry: onFal })],
  ['改用 fal · US$0.04', true, (store) => act.runSteps(store, 'p', 'a', { offer: offerOf(onFal, 'a') })],
]
/** The buttons that make the picture first, whose price is of the steps on the picture to come. */
const makes = ['生成 or 全部更新', '重新生成']
/**
 * What the page showed of the step before the press, for how many pictures: on the picture it has, `before` a change of
 * its settings, and on the one to come at another size, once that was checked. What it costs by the press is not asked
 * again: the kernel holds the run to what is carried.
 */
const moments: [string, { shown: number | null; before?: true; toCome?: number }][] = [
  ['only its own price where nothing was shown', { shown: null }],
  ['the price shown', { shown: 1 }],
  ['the price shown, though 数量 was raised just before the press', { shown: 1, before: true }],
  ['the price its button said, with the picture to come larger', { shown: 1, toCome: 4 }],
]
it.each(
  presses.flatMap(([button, offers, press]) =>
    moments.map(([says, { shown, before, toCome }]) => ({
      button,
      says,
      shown,
      before,
      toCome,
      press,
      carries: offers ? 1 : ((makes.includes(button) ? toCome : undefined) ?? shown),
    })),
  ),
)('$button carries $says', async ({ shown, before, toCome, press, carries }) => {
  const params = { ...picture('m'), results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }], steps: [xStep('a')], outputs: {} }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const session = {
    document,
    rev: 0,
    runs: [],
    principal: { scopes: ['view', 'edit', 'run'] },
    contributions: { entries: [] },
    ...backend(),
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const { entries } = store.state.contributions
  const key = before ? 'as it was' : stepChecksKey(params, store.state)
  if (shown !== null) noteStepChecks(entries, 'p', key, [atFal(shown)])
  if (toCome) noteStepChecks(entries, 'p', key, [atFal(toCome)], true)
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  await press(store)
  const sent = [
    ...run.mock.calls.map(([, options]) => options?.shown?.['p']),
    ...runSteps.mock.calls.map(([, , options]) => options?.shown),
  ]
  expect(sent).toEqual([carries === null ? undefined : { a: { places: { 'instruct-edit': fal }, cost: [usd(0.04 * carries)] } }])
})

it('a run carries which of the price shown a server charges by the hour, as that moves with every run there', async () => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const hourly = [{ on: 'far', model: 'm', prices: [{ tier: '', per: 'hour' as const, ...usd(2) }], requests: 1, each: usd(0.04) }]
  const page = await timeline([{ ...atFal(1), hourly }], [], 'a')
  await page.click('运行到这一步')
  await page.settle()
  expect(runSteps.mock.calls[0]?.[2]?.shown).toEqual({ a: { places: { 'instruct-edit': fal }, cost: [usd(0.04)], hourly } })
})

it('the buttons that run several steps say in their tip what those cost together', async () => {
  const page = await timeline(
    [
      { ...FREE, costs: [usd(0.04)] },
      { ...FREE, id: 'b', costs: [usd(0.04)] },
    ],
    [],
    'b',
  )
  const tip = (name: string) => page.tagged('button').find((b) => b['aria-label']?.startsWith(name))?.['data-tip']
  expect([tip('运行到这一步'), tip('运行 2 个步骤')]).toEqual(['预计花费 US$0.08', '运行 2 个步骤；预计花费 US$0.08'])
})

it('运行到这一步 is greyed, saying what to set, while a step up to it cannot run, though one before it can', async () => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const page = await timeline(
    [
      { id: 'crop', costs: [] },
      { id: 's', blocker: '还没有填写指令', costs: [] },
    ],
    [],
    's',
  )
  await page.click('运行到这一步')
  const button = page.tagged('button').find((b) => b['aria-disabled'] === 'true' && b.class?.startsWith('chip'))
  const badge = page.tagged('span').some((s) => s.class === 'unavailable-word')
  expect({ look: button?.class, badge, tip: button?.['data-tip'], ran: runSteps.mock.calls.length }).toEqual({
    look: 'chip unavailable',
    badge: true,
    tip: '待设置：还没有填写指令',
    ran: 0,
  })
})

it('a greyed 运行到这一步 on a step that waits on an earlier one says what the step’s card says, naming that one', async () => {
  const page = await timeline(
    [
      { id: 'outpaint', blocker: '尚未设置扩展范围', costs: [] },
      { id: 's', blocker: '先设置「扩图」', costs: [] },
    ],
    [],
    's',
  )
  const button = page.tagged('button').find((b) => b['aria-disabled'] === 'true' && b.class?.startsWith('chip'))
  const face = page.tagged('button').filter((b) => b.class === 'step-face')[1]
  expect({ run: button?.['data-tip'], card: face?.['data-tip'] }).toEqual({ run: '待设置：先设置「扩图」', card: '待设置：先设置「扩图」' })
})

it('a click on a greyed 运行到这一步 runs the steps once they are checked again and the change the click sent was what they lacked', async () => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const page = await timeline([{ id: 's', blocker: '还没有填写指令', costs: [] }], [], 's')
  // The click took the focus from the instruction, which reached the kernel before the page checked the steps again.
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [] }])
  await page.click('运行到这一步')
  await page.settle()
  expect(runSteps.mock.calls).toEqual([['p', 's']])
})

it('a step’s panel keeps the room of what its check says before it says it, so its foot does not move as that comes in', async () => {
  const page = await timeline([{ id: 's', costs: [] }], [], 's')
  expect(page.tagged('div').some((d) => d.class === 'step-facts')).toBe(true)
})

it('a step’s panel shows a run on the step in its foot, how far it has got and a button that stops it', async () => {
  const cancel = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const page = await timeline(
    [{ id: 's', costs: [] }],
    [{ node: 'p', state: 'running', kind: 'steps', progress: 0.4, step: { index: 0, count: 1 } }],
    's',
  )
  const bar = page.tagged('span').find((s) => s.role === 'progressbar')
  await page.click('停止生成')
  expect({ done: bar?.['aria-valuenow'], stopped: cancel.mock.calls }).toEqual({ done: 40, stopped: [['p']] })
})

it('an editable device without run access keeps edit controls and omits every run and stop control', async () => {
  const page = await timeline(
    [{ id: 's', costs: [] }],
    [{ node: 'p', state: 'running', kind: 'steps', progress: 0.4, step: { index: 0, count: 1 } }],
    's',
  )
  await page.settle(() => page.store.set({ principal: { ...page.store.state.principal, scopes: ['view', 'edit'] } }))
  expect({
    edit: page.tagged('button').some((button) => button['aria-label'] === '停用此步骤'),
    run: page.tagged('button').some((button) => /运行|停止生成|取消/.test(String(button['aria-label']))),
  }).toEqual({ edit: true, run: false })
})

it.each([
  ['the timeline', null, '取消'],
  ['a step’s panel', 's', '停止生成'],
])('a stop of the steps in %s says 已停止 in the timeline’s run button’s place once they have stopped', async (_, chosen, stop) => {
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const page = await timeline(
    [{ id: 's', costs: [] }],
    [{ node: 'p', state: 'running', kind: 'steps', progress: 0.4, step: { index: 0, count: 1 } }],
    chosen,
  )
  await page.click(stop)
  await page.settle(() => page.store.set({ runs: new Map() }))
  expect({ said: page.text().includes('已停止'), run: page.said().includes('运行 1 个步骤') }).toEqual({ said: true, run: false })
})

it('a step with a model field names 模型 once in its panel, at the field, not again among what its check says', async () => {
  const page = await timeline([{ id: 's', costs: [], runs: [{ model: 'MOSS', backend: '演示引擎' }] }], [], 's', {
    model: { type: 'model', title: '模型', task: 'instruct-edit' },
  })
  expect(page.text().split('模型').length - 1).toBe(1)
})

it('a border’s readout dragged out under the step’s settings moves left of them', () => {
  const panel = { left: 1264, top: 0, right: 1600, bottom: 1000 }
  const readout = { left: 1300, top: 400, right: 1370, bottom: 420 }
  const { x, y } = pullInside(readout, { left: 0, top: 0, right: panel.left, bottom: 850 })
  expect({ right: readout.right + x <= panel.left, y }).toEqual({ right: true, y: 0 })
})

it('a step chosen on the timeline is scrolled into its view, as a long timeline in a small window hides its end', async () => {
  const page = await timeline(
    [
      { id: 'a', costs: [] },
      { id: 's', costs: [] },
    ],
    [],
    's',
  )
  expect(page.scrolled().map((s) => s.attrs.class)).toEqual(['step-card on'])
})

it('a step that never ran says 未运行 in its panel, as on its card', async () => {
  const page = await timeline([{ id: 's', costs: [] }], [], 's')
  expect(page.text().match(/未运行|待更新/g)).toEqual(['未运行', '未运行'])
})
