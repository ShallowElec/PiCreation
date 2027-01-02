import { builtinCommands, CommandBus } from '@picreation/core'
import type { Contribution, OpenRequest, RunState, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import type { NamedPlace } from '@picreation/kernel/shared/places'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { callOf, type Step, type StepCheck } from '@picreation/kernel/shared/steps'
import { act } from 'react'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import background from '../../../../../plugins/step-background/manifest.json'
import instruct from '../../../../../plugins/step-instruct/manifest.json'
import basic from '../../../../../plugins/steps-basic/manifest.json'
import { setSteps, undo } from '../actions'
import { pointsOf } from '../agent/pointing'
import { api } from '../bridge'
import { openDelivery } from '../chrome/ExportCard'
import { commandsOf, mount } from '../fakeDom'
import { stepCommands } from '../fakeProject'
import { SaveProblem } from '../film/SaveProblem'
import { Store, useStore } from '../store'
import { storyOf } from '../storyboard/fakeStory'
import { toast } from '../toast'
import { endsInEdit, left, saveAll } from '../unsaved'
import { EditHead, HeldName } from './EditHead'
import { EditTool, frames, type StepKinds } from './EditLayer'
import { EditPanel } from './EditPanel'
import { useEditing } from './hooks/useEditMode'
import { usePositionGlide } from './hooks/usePositionGlide'
import { NOTHING, useScene } from './hooks/useScene'
import { useKeepEdited } from './hooks/useShowNode'
import { MarkStrip } from './MarkStrip'
import { chooseMaskMode, invertMask, workAtOnce } from './MaskTool'
import { markedPart, tilePart } from './PictureResults'
import { StateRow } from './StateRow'
import { keyHandlers } from './useCanvasKeys'
import { View } from './view'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))
// Starlight draws on a canvas of its own over the window, which the fake DOM has no body for.
vi.mock(import('../chrome/ExportCard'), async (original) => ({ ...(await original()), openDelivery: vi.fn() }))
vi.mock(import('../sparkle'), async (original) => ({ ...(await original()), sparkleTrail: () => undefined }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
vi.mock(import('./MaskTool'), async (original) => ({ ...(await original()), invertMask: vi.fn() }))

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', (draw: (now: number) => void) => setTimeout(() => draw(performance.now()), 16))
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => clearTimeout(frame))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const asset = (n: string) => `${n.repeat(64)}.png`
const KIND = 'test.steps:paint'
const OTHER = 'test.steps:other'
const recipe = defaultRecipe(
  { model: 'm', tier: 'high', width: 400, height: 300, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  '灯塔',
)
const paint = (settings: Step['settings'] = {}, id = 's'): Step => ({ id, on: true, kind: KIND, version: 1, settings })

interface Setup {
  steps?: Step[]
  /** What the plugin says of its step, over a step with words it needs. */
  data?: object
  outputs?: ImageParams['outputs']
  /** What the kernel answers, or that it has not yet. */
  checks?: StepCheck[] | Error | 'asked'
  run?: RunState
  /** The jobs at their platforms that were lost. */
  requests?: OpenRequest[]
  scopes?: string[]
  state?: string | null
  hand?: boolean
  made?: boolean
  /** The picture's words have changed since it was made. */
  changed?: boolean
  models?: object[]
  /** What the plugin says of a second tool it has, `test.steps:other`. */
  other?: object
  /** The step's plugin is not there any more. */
  gone?: boolean
  /** With 0 a change the test makes stays answered but not shown yet, as `executed` answers it. */
  rev?: 0
}

const ran = (step: Step, name = 'b') => ({ asset: asset(name), width: 400, height: 300, made: { input: asset('a'), step: callOf(step) } })

/** The panel of picture `p`, on its state `state`, beside its row of states; `state` null for the picture as made. */
async function open({ steps = [paint({ text: '金色' })], data = {}, outputs = {}, checks = [], ...more }: Setup = {}) {
  const contribution = {
    kind: 'editSteps',
    plugin: 'test.steps',
    id: 'paint',
    enabled: true,
    data: {
      name: '局部重绘',
      verb: '重绘',
      version: 1,
      media: ['image'],
      needs: [],
      defaults: { text: '' },
      settings: { text: { type: 'text', title: '提示词', required: '还没有提示词' } },
      ...data,
    },
  } as unknown as Contribution<'editSteps'>
  const kinds: StepKinds = new Map(more.gone ? [] : [[KIND, contribution]])
  const other = { ...contribution, id: 'other', data: { ...contribution.data, ...more.other } }
  if (more.other) (kinds as Map<string, typeof contribution>).set(OTHER, other)
  const made = more.changed && { made: { recipe, inputs: [], seed: 7 } }
  const results = [{ asset: asset('a'), width: 400, height: 300, ...made }]
  const node = {
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: 'p',
      recipe: more.changed ? { ...recipe, prompt: '雪山' } : more.made ? recipe : null,
      results,
      current: 0,
      size: 260,
      steps,
      outputs,
    },
  }
  const store = new Store(
    {
      document: { nodes: { p: node }, edges: {} },
      project: { dir: '/projects/sea' },
      // The changes are in that this test and those before it sent (`executed`), which a run waits for.
      rev: more.rev ?? 1,
      runs: more.run ? [more.run] : [],
      openRequests: more.requests ?? [],
      backend: {
        models: more.models ?? [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: ['text-to-image'] }],
        backends: [
          {
            id: 'one',
            name: '本机',
            plugin: 'test',
            ready: true,
            offers: { loras: [], vaes: [], samplers: [], schedulers: [], controls: [] },
          },
        ],
        runsOn: { m: 'one' },
      },
      models: { models: [] },
      plugins: { plugins: [{ id: 'test', name: 'T', state: 'active', enabled: true }], problems: [] },
      contributions: { entries: more.gone ? [] : [contribution] },
      envs: [],
      components: [],
      preferences: { keys: {}, taskModels: {} },
      principal: { scopes: more.scopes ?? ['view', 'edit', 'run', 'own', 'admin'] },
      settings: { model: 'm' },
    } as unknown as Session,
    { state: 'idle' },
  )
  const asked = vi.spyOn(api, 'checkSteps')
  if (checks instanceof Error) asked.mockRejectedValue(checks)
  else if (checks === 'asked') asked.mockReturnValue(new Promise(() => undefined))
  else asked.mockResolvedValue(checks)
  vi.useFakeTimers()
  const view = new View()
  let state: ReturnType<typeof useEditing> | null = null
  const [gesture, world] = [{ current: null }, { current: null }]
  /** The pictures as the canvas laid them out, one map for each time it did. */
  const layouts = new Set<unknown>()
  function Page() {
    state = useEditing(store, kinds)
    const { page } = state
    const doc = useStore(store, (s) => s.doc)
    const added = useStore(store, (s) => s.added)
    // As the canvas does, which renders again for whatever starts to glide.
    const scene = useScene(doc, page, NOTHING, view, kinds, added)
    usePositionGlide(view, gesture, scene, world)
    useKeepEdited(store, page?.node ?? null, page?.at.card ?? null, scene.byId)
    layouts.add(scene.byId)
    return (
      page && (
        <div>
          <EditHead store={store} page={page} to="画布" exit={() => undefined} depth={undefined}>
            {null}
          </EditHead>
          {page.held !== null && <HeldName view={view} at={() => null} name={page.held} />}
          <MarkStrip store={store} page={page} />
          <EditPanel store={store} page={page} kinds={kinds} />
          <StateRow store={store} id="p" page={page} />
        </div>
      )
    )
  }
  const page = mount(<Page />)
  const step = more.state === undefined ? 's' : more.state
  act(() =>
    state!.setEditing({
      node: 'p',
      step,
      hand: more.hand ? { kind: KIND, id: 's', start: {}, fix: true } : null,
      marking: false,
      held: false,
      peek: null,
      focused: false,
      back: { x: 0, y: 0, z: 1 },
      had: new Map(),
    }),
  )
  const later = () => page.settle(() => void vi.advanceTimersByTime(400))
  await later()
  /** The bright button. */
  const button = () => page.tagged('button').find((b) => b['data-edit-action'] !== undefined)
  return { page, store, later, button, at: () => state?.page, laidOut: () => layouts.size }
}

const executed = () => vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
const check = (more: Partial<StepCheck> = {}): StepCheck => ({ id: 's', costs: [], ...more })
const failed = (more: object = {}): RunState => ({ node: 'p', state: 'failed', kind: 'steps', message: '显存不足', ...more })

it.each([
  ['a step that is off', { steps: [{ ...paint({ text: '金色' }), on: false }] }, '已停用', '启用'],
  ['a check that failed', { checks: new Error('磁盘已满') }, '无法检查这一步：磁盘已满', '重试'],
  ['a plugin that cannot answer', { checks: [check({ blocker: '插件没有响应', cause: 'fault' as const })] }, '插件没有响应', '重试'],
  ['an engine that is not there', { data: { needs: ['inpaint'] } }, '没有能局部重绘的模型', '引擎与平台'],
  [
    'a model of its own that is gone',
    {
      steps: [paint({ text: '金色', model: 'gone' })],
      data: { settings: { text: { type: 'text', title: '提示词' }, model: { type: 'model', title: '模型', task: 'inpaint' } } },
      checks: [check({ blocker: '没有能运行「gone」的引擎或平台', cause: 'missing' as const })],
    },
    '没有能运行「gone」的引擎或平台',
    '改用自动',
  ],
  [
    'a model of the picture that is gone',
    { made: true, checks: [check({ blocker: '没有能运行「m」的引擎或平台', cause: 'missing' as const })] },
    '没有能运行「m」的引擎或平台',
    '换成默认模型',
  ],
  [
    'a model of the picture that cannot do it',
    { made: true, checks: [check({ blocker: '当前模型不能放大', cause: 'refused' as const })] },
    '不支持：当前模型不能放大',
    '更换模型',
  ],
  [
    'a step before it that cannot run',
    {
      steps: [paint({ text: '一' }, 'first'), paint({ text: '二' })],
      checks: [
        { id: 'first', costs: [], blocker: '插件没有响应', cause: 'fault' as const },
        check({ blocker: '先解决「局部重绘」的问题', cause: 'waiting' as const }),
      ],
    },
    '「局部重绘」异常：插件没有响应',
    '查看',
  ],
  ['a run that failed on it', { checks: [check()], run: failed({ fixes: [{ label: '降低质量' }] }) }, '显存不足', '降低质量'],
  [
    'making the picture that failed',
    { state: null, made: true, run: failed({ kind: 'generate', fixes: [{ label: '降低质量' }] }) },
    '显存不足',
    '降低质量',
  ],
] satisfies [string, Setup, string, string][])('says why over the button, with one thing to press, for %s', async (_, setup, why, way) => {
  const { page } = await open(setup)
  expect(page.text()).toContain(why)
  expect(page.said()).toContain(way)
})

const detail = "EACCES: permission denied, open 'mask.png'"
const fault = { blocker: '插件没有响应', cause: 'fault' as const, detail }
it.each([
  ['a check that failed', { checks: new KernelError('unavailable', '项目没有响应', { detail }) }],
  ['what keeps the step from running', { checks: [check(fault)] }],
  [
    'what keeps a step before it from running',
    { steps: [paint({ text: '一' }, 'first'), paint({ text: '二' })], checks: [{ id: 'first', costs: [], ...fault }, check()] },
  ],
  ['a run that failed on it', { checks: [check()], run: failed({ detail }) }],
  [
    'a run that failed on a step before it',
    {
      steps: [paint({ text: '一' }, 'first'), paint({ text: '二' })],
      checks: [{ id: 'first', costs: [] }, check()],
      run: failed({ detail, step: { id: 'first', input: asset('a'), call: callOf(paint({ text: '一' }, 'first')) } }),
    },
  ],
] satisfies [string, Setup][])('keeps behind 详情 what the system said of %s', async (_, setup) => {
  const { page } = await open(setup)
  expect(page.text()).not.toContain(detail)
  await page.click('详情')
  expect(page.text()).toContain(detail)
})

it('keeps behind 详情 what the system said of a stroke that is lost', async () => {
  const { page, end } = await stroking()
  await end(new KernelError('unavailable', '无法保存选区', { detail }))
  expect(page.text()).toContain('没有保存：无法保存选区')
  expect(page.text()).not.toContain(detail)
  await page.click('详情')
  expect(page.text()).toContain(detail)
})

it('keeps behind 详情 what the system said of an object that could not be found', async () => {
  vi.spyOn(api, 'selectObject').mockRejectedValue(new KernelError('unavailable', '无法选择对象', { detail }))
  const models = [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: ['segment'] }]
  const { page, store, at } = await open({ steps: [paint({ mask: null })], data: MARKED, hand: true, models })
  await page.click('选择对象')
  const tool = mount(<EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />)
  await tool.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.settle()
  expect(page.text()).toContain('无法选择对象')
  expect(page.text()).not.toContain(detail)
  await page.click('详情')
  expect(page.text()).toContain(detail)
  // The way to mark outlives the page.
  await page.click('画笔')
})

it.each([
  ['the words it needs are missing', { steps: [paint({ text: '' })] }, '还没有提示词'],
  [
    'its model takes no mask and it has no words of its own',
    {
      steps: [paint({ text: '' })],
      made: true,
      models: [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: ['inpaint'], selection: { redraw: { words: '{prompt}' } } }],
      data: { settings: { text: { type: 'text', title: '提示词', unmasked: { placeholder: '画什么', required: '写下要画什么' } } } },
    },
    '写下要画什么',
  ],
  ['its engine is starting', { checks: [check({ blocker: '正在启动引擎', cause: 'starting' as const })] }, '正在启动引擎…'],
  ['nothing has changed since it ran', { outputs: { s: ran(paint({ text: '金色' })) } }, '设置没变，结果会一样'],
  [
    'nothing has changed since it ran, though it is still being checked',
    { outputs: { s: ran(paint({ text: '金色' })) }, checks: 'asked' },
    '设置没变，结果会一样',
  ],
  [
    'its seed is fixed and nothing has changed',
    {
      steps: [paint({ text: '金色', seed: 7 })],
      data: { settings: { text: { type: 'text', title: '提示词' }, seed: { type: 'seed' } } },
      outputs: { s: ran(paint({ text: '金色', seed: 7 })) },
    },
    '种子已固定，结果会一样',
  ],
] satisfies [string, Setup, string][])(
  'greys the button while %s, and says so in the line over it and first in its tip',
  async (_, setup, why) => {
    const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
    const { page, button } = await open({ checks: [check()], ...setup })
    const said = expect.stringMatching(new RegExp(`^${why}(\n预计免费)?$`))
    expect(button()).toMatchObject({ 'aria-disabled': true, 'aria-description': said, 'data-tip': said })
    expect(page.text().split(why)).toHaveLength(2)
    await page.click('重绘')
    expect(run).not.toHaveBeenCalled()
  },
)

const MARKED = {
  defaults: { mask: null, seed: null },
  settings: { mask: { type: 'mask', required: '在图上涂出要重绘的部分' }, seed: { type: 'seed' } },
}
it('takes a press right after a stroke, and runs once the stroke is stored', async () => {
  const checks = [check({ blocker: '在图上涂出要重绘的部分' })]
  const { page, store, at } = await open({ steps: [paint({ mask: null })], data: MARKED, hand: true, checks })
  const { run } = kernelOf(store)
  const stored = Promise.withResolvers<void>()
  await page.settle(() => at()!.set.once(stored.promise, () => stored.promise))
  expect(page.text()).not.toContain('在图上涂出')
  await page.click('重绘')
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => {
    at()!.set.now({ mask: asset('d') })
    stored.resolve()
  })
  expect(run.mock.calls.map(([node, step]) => [node, step])).toEqual([['p', 's']])
})

/** A press of the button of step `s`, marked in hand, while a stroke of it is still being stored; `end` stores it. */
async function pressedOnStroke() {
  vi.mocked(toast).mockClear()
  const opened = await open({ steps: [paint({ mask: null })], data: MARKED, hand: true })
  const { page, store, at } = opened
  const stroke = Promise.withResolvers<void>()
  const kernel = kernelOf(store)
  const { set } = at()!
  const press = async () => {
    await page.settle(() => set.once(stroke.promise, () => stroke.promise))
    await page.click('重绘')
  }
  const end = () =>
    page.settle(() => {
      set.now({ mask: asset('d') }, { mask: null })
      stroke.resolve()
    })
  return { ...opened, kernel, press, end }
}
const told = () => vi.mocked(toast).mock.calls.map(([text]) => text)

it.each([
  ['pressed without a connection', true],
  ['whose connection is lost while it waits', false],
])('starts nothing of a button %s, though it is back before the stroke is stored, and says so at once', async (_, isBefore) => {
  const { page, store, kernel, press, end } = await pressedOnStroke()
  const cut = () => page.settle(() => store.set({ online: false }))
  if (isBefore) await cut()
  await press()
  if (!isBefore) await cut()
  await page.settle()
  expect(told()).toEqual(['未连接，未运行'])
  await page.settle(() => store.set({ online: true }))
  await end()
  expect([kernel.step().settings['mask'], kernel.run.mock.calls, told().length]).toEqual([asset('d'), [], 1])
})

it('distinguishes another pass of the same tool from editing its existing step', async () => {
  const { page, at } = await open({ hand: true })
  expect(page.text()).toContain('第 1 步')
  expect(page.text()).not.toContain('草稿')
  await page.settle(() => at()!.do.take(KIND))
  expect(page.text()).toContain('基于 01 · 局部重绘')
  expect(page.text()).toContain('局部重绘草稿')
  await page.settle(() => at()!.do.look(null))
  expect(page.text()).not.toContain('草稿')
})

it.each([
  [[], '基于原图'],
  [[paint({ text: '金色' }, 'first')], '基于 01 · 局部重绘'],
] as const)('skips a disabled step when naming the source of a draft after %j', async (before, source) => {
  const { page, at } = await open({ steps: [...before, { ...paint(), on: false }] })
  await page.settle(() => at()!.do.take(KIND))
  expect(page.text()).toContain(source)
})

it('makes no step of a tool whose button is pressed without a connection, and says so', async () => {
  vi.mocked(toast).mockClear()
  const { page, store, at } = await open({ steps: [], state: null, data: SEEDED })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色' }))
  await page.settle(() => store.set({ online: false }))
  await page.click('重绘')
  expect([told(), kernel.execute.mock.calls.length, kernel.run.mock.calls]).toEqual([['未连接，未运行'], 1, []])
})

it.each<[string, (kernel: ReturnType<typeof kernelOf>) => void, string]>([
  ['sets its words', (kernel) => kernel.change(paint({ mask: null, text: '夜' })), '参数刚有变化，未运行'],
  ['deletes it', (kernel) => kernel.change(null), '步骤已删除，未保存的改动已丢弃'],
])('does not run a step as someone else %s while the press waits for a stroke, and says so once', async (_, change, says) => {
  const { page, store, kernel, press, end } = await pressedOnStroke()
  await press()
  await page.settle(() => {
    store.set({ rev: 2 })
    change(kernel)
  })
  await end()
  await page.settle()
  expect([told(), kernel.run.mock.calls]).toEqual([[says], []])
})

it.each(['stale', 'failed'] as const)(
  'makes a tool a step only of the picture as the page has it: %s, it says so and runs nothing',
  async (code) => {
    vi.mocked(toast).mockClear()
    const { page, store, at } = await open({ steps: [], state: null, data: SEEDED, rev: 0 })
    const { execute, run } = kernelOf(store)
    await page.settle(() => at()!.do.take(KIND))
    await page.settle(() => at()!.set.now({ text: '金色' }))
    execute.mockImplementation(() => {
      store.set({ rev: 1 })
      return Promise.resolve({ ok: false, code, rev: 1, message: 'this picture has no step r' })
    })
    await page.click('重绘')
    expect(execute.mock.lastCall![0]).toMatchObject({ command: 'image.putStep', baseRev: 0 })
    expect([told(), run.mock.calls]).toEqual([['参数刚有变化，未运行'], []])
  },
)

/** The tool that marks a part in hand, its mask `d` set, and a stroke still being stored: `end` stores mask `e`, or fails. */
async function stroking() {
  const opened = await open({ steps: [], data: MARKED, other: MARKED, state: null })
  const { page, store, at } = opened
  kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  const { set } = at()!
  await page.settle(() => set.now({ mask: asset('d') }))
  const stroke = Promise.withResolvers<void>()
  const stored = async () => set.now({ mask: asset('e') })
  await page.settle(() => set.once(stroke.promise.then(stored), stored))
  const end = (failed?: Error) => page.settle(() => (failed ? stroke.reject(failed) : stroke.resolve()))
  return { ...opened, end }
}

it.each([
  ['重试', (page: Awaited<ReturnType<typeof stroking>>['page']) => page.click('重试'), 0],
  ['the button', (page: Awaited<ReturnType<typeof stroking>>['page']) => page.click('重绘'), 1],
])('says that a stroke could not be stored and why, holds 反选 meanwhile, and stores it again with %s', async (_, press, runs) => {
  vi.mocked(invertMask).mockReset()
  const { page, at, end } = await stroking()
  await end(new Error("ENOSPC: no space left on device, open 'x'"))
  await page.click('反选')
  expect([page.text().includes('没有保存：磁盘空间不足'), left()]).toEqual([true, ['「p」的局部重绘：磁盘空间不足，腾出空间后重试']])
  expect(invertMask).not.toHaveBeenCalled()
  await press(page)
  expect([page.text().includes('没有保存'), left(), at()!.link?.step.settings['mask']]).toEqual([false, [], asset('e')])
  expect(vi.mocked(api.runSteps)).toHaveBeenCalledTimes(runs)
})

it('says of a first stroke that cannot be stored that alone, once, also when a press stores it again', async () => {
  vi.mocked(toast).mockClear()
  const checks = [check({ blocker: '在图上涂出要重绘的部分' })]
  const { page, store, at } = await open({ steps: [paint({ mask: null })], data: MARKED, hand: true, checks })
  const { run } = kernelOf(store)
  const keep = vi.fn((): Promise<void> => Promise.reject(new Error('磁盘已满')))
  const says = () => [page.text().includes('没有保存：磁盘已满'), page.text().includes('在图上涂出'), told()]
  await page.settle(() => at()!.set.once(keep(), keep))
  expect(says()).toEqual([true, false, []])
  await page.click('重绘')
  await page.settle()
  expect([keep.mock.calls.length, ...says(), run.mock.calls]).toEqual([2, true, false, [], []])

  keep.mockImplementation(async () => at()!.set.now({ mask: asset('e') }))
  await page.click('重试')
  expect([page.text().includes('没有保存'), left()]).toEqual([false, []])
})

/** A picture the page loads, which is there at once. */
class LoadedImage {
  onload = () => undefined
  decode = () => Promise.resolve()
  set src(_: string) {
    queueMicrotask(() => this.onload())
  }
}

it('keeps every stroke painted while the project’s answers to the strokes before it are late', async () => {
  vi.stubGlobal('Image', LoadedImage)
  const { page, store, at } = await open({ steps: [], state: null, data: MARKED })
  const { execute, step } = kernelOf(store)
  const put = execute.getMockImplementation()!
  const answers: (() => void)[] = []
  execute.mockImplementation((sent) => new Promise((resolve) => answers.push(() => resolve(put(sent)))))
  const files: ((asset: string) => void)[] = []
  vi.spyOn(api, 'storePicture').mockImplementation(() => new Promise((resolve) => files.push(resolve)))
  await page.settle(() => at()!.do.take(KIND))
  const drawn = () => <EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />
  const tool = mount(drawn())
  const stroke = async () => {
    const sent = files.length
    for (const type of ['pointerdown', 'pointerup']) await tool.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
    await act(() => vi.waitFor(() => expect(files).toHaveLength(sent + 1)))
  }
  /** What the kernel answers comes to the page, which draws the tool as it is by then. */
  const comes = async (what: () => void) => {
    await page.settle(what)
    await tool.settle(() => tool.show(drawn()))
  }
  await stroke()
  await comes(() => files[0]!(asset('d')))
  await stroke()
  await comes(() => files[1]!(asset('e')))
  await stroke()
  await comes(() => answers[0]!())
  await comes(() => files[2]!(asset('f')))
  await comes(() => answers[1]!())
  await comes(() => answers[2]?.())
  expect(step().settings['mask']).toBe(asset('f'))
})

/**
 * The tool that marks a part, new or of the step `of`, drawn on the picture; `stroke` paints one and `files` stores the
 * masks of them, in order.
 */
async function painting(of?: Step, more: Setup = {}) {
  vi.stubGlobal('Image', LoadedImage)
  const models = [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: ['segment'] }]
  const opened = await open({ ...(of ? { steps: [of], hand: true } : { steps: [], state: null }), data: MARKED, models, ...more })
  const { page, store, at } = opened
  const files: PromiseWithResolvers<string>[] = []
  vi.spyOn(api, 'storePicture').mockImplementation((_, over) => {
    const file = Promise.withResolvers<string>()
    over.addEventListener('abort', () => file.reject(over.reason as Error))
    files.push(file)
    return file.promise
  })
  const kernel = kernelOf(store)
  if (!of) await page.settle(() => at()!.do.take(KIND))
  const drawn = () => <EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />
  const tool = mount(drawn())
  await tool.settle()
  /** Draws the tool as the page is by now. */
  const redraw = () => tool.settle(() => tool.show(drawn()))
  const stroke = async () => {
    const sent = files.length
    for (const type of ['pointerdown', 'pointerup']) await tool.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
    await act(() => vi.waitFor(() => expect(files).toHaveLength(sent + 1)))
  }
  return { ...opened, kernel, tool, redraw, files, stroke }
}

it.each([
  ['我的', 'd'],
  ['对方的', 'e'],
])('keeps a stroke still being stored as someone else’s mask comes, and asks whose stays: %s', async (whose, mask) => {
  const { page, store, kernel, redraw, files, stroke } = await painting(paint({ mask: null }))
  await stroke()
  await page.settle(() => kernel.change(paint({ mask: asset('e') })))
  await redraw()
  await page.settle(() => files[0]!.resolve(asset('d')))
  const notice = mount(<SaveProblem store={store} />)
  expect([kernel.execute.mock.calls, notice.said()]).toEqual([[], ['我的已修改', '对方的已修改']])
  await notice.click(`${whose}已修改`)
  await page.settle()
  expect([kernel.step().settings['mask'], notice.said()]).toEqual([asset(mask), []])
})

it('has nothing left of a stroke still being stored once 清除 is pressed', async () => {
  const { page, kernel, redraw, files, stroke } = await painting(paint({ mask: asset('c') }))
  await stroke()
  await page.click('清除')
  await redraw()
  await page.settle(() => files[0]!.resolve(asset('d')))
  expect([kernel.step().settings['mask'], left()]).toEqual([null, []])
})

it('waits for a mask whose upload is never answered only until the next stroke, whose mask the step runs with', async () => {
  const { page, kernel, files, stroke } = await painting()
  await stroke()
  await page.click('重绘')
  expect(kernel.run).not.toHaveBeenCalled()
  await stroke()
  await page.settle(() => files[1]!.resolve(asset('e')))
  await page.settle()
  expect([kernel.step().settings['mask'], kernel.run.mock.calls.length]).toEqual([asset('e'), 1])
})

/** The tool marking a part, whose mask is `c`, with an object clicked that the engine has not found yet: `found` finds it. */
async function finding(of = paint({ mask: asset('c') }), more: Setup = {}) {
  const opened = await painting(of, more)
  const { page, tool } = opened
  const looking = Promise.withResolvers<string>()
  vi.spyOn(api, 'selectObject').mockReturnValue(looking.promise)
  vi.stubGlobal('ImageData', class {})
  onTestFinished(() => chooseMaskMode('brush'))
  await page.click('选择对象')
  await tool.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.settle()
  const found = () => page.settle(() => looking.resolve(asset('b')))
  return { ...opened, found, lost: () => page.settle(() => looking.reject(new Error('无法选择对象'))) }
}

it.each<[string, string | null, (opened: Awaited<ReturnType<typeof finding>>) => Promise<unknown>]>([
  [
    '反选',
    'f',
    async ({ page, found }) => {
      const turned = Promise.withResolvers<string>()
      vi.mocked(invertMask).mockReset().mockReturnValue(turned.promise)
      await page.click('反选')
      await found()
      await page.settle(() => turned.resolve(asset('f')))
    },
  ],
  ['清除', null, ({ page }) => page.click('清除')],
  [
    'an undo',
    'd',
    ({ page, store, kernel }) => {
      vi.spyOn(api, 'undo').mockImplementation(() => {
        kernel.change(paint({ mask: asset('d') }))
        return Promise.resolve({ ok: true, rev: 1, result: { label: '涂抹', kept: 0, nodes: [] } })
      })
      return page.settle(() => void undo(store))
    },
  ],
])('ends the search for an object with %s, whose mask stands, and asks nothing', async (_, mask, press) => {
  const opened = await finding()
  const { page, store, kernel, redraw, files, found } = opened
  const during = [page.text().includes('正在分析图片…'), left()]
  await press(opened)
  await redraw()
  await found()
  const notice = mount(<SaveProblem store={store} />)
  expect({ during, after: page.text().includes('正在分析图片…') }).toEqual({ during: [true, []], after: false })
  expect([kernel.step().settings['mask'], files.length, notice.said(), left()]).toEqual([mask && asset(mask), 0, [], []])
})

it('turns the mask round with a stroke painted after an object was given up that is still being looked for', async () => {
  vi.mocked(invertMask).mockReset().mockResolvedValue(asset('f'))
  const { page, kernel, redraw, files, stroke } = await finding()
  await page.click('画笔')
  await redraw()
  await stroke()
  await page.click('反选')
  await page.settle(() => files[0]!.resolve(asset('d')))
  await redraw()
  expect([vi.mocked(invertMask).mock.calls.map(([mask]) => mask), kernel.step().settings['mask'], left()]).toEqual([
    [asset('d')],
    asset('f'),
    [],
  ])
})

it('turns the mask round with the object found first, still being stored, while a second is looked for', async () => {
  vi.mocked(invertMask).mockReset().mockResolvedValue(asset('f'))
  const { page, tool, files, found } = await finding()
  await found()
  await act(() => vi.waitFor(() => expect(files).toHaveLength(1)))
  vi.mocked(api.selectObject).mockReturnValue(new Promise(() => undefined))
  await tool.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.click('反选')
  expect(invertMask).not.toHaveBeenCalled()
  await page.settle(() => files[0]!.resolve(asset('d')))
  expect(vi.mocked(invertMask).mock.calls.map(([mask]) => mask)).toEqual([asset('d')])
})

const DONE = paint({ mask: asset('c'), seed: 7 })
it.each<[string, Step, Setup]>([
  ['has no mask yet', paint({ mask: null }), { checks: [check({ blocker: '在图上涂出要重绘的部分' })] }],
  ['would come out the same', DONE, { checks: [check()], outputs: { s: ran(DONE) } }],
])('leaves the button of a step that %s on while its object is being looked for', async (_, step, more) => {
  const { button } = await finding(step, more)
  expect(button()!['aria-disabled']).toBeUndefined()
})

it('offers to load a mask again that did not load', async () => {
  const { page, kernel, redraw } = await painting(paint({ mask: null }))
  let lost = true
  vi.stubGlobal(
    'Image',
    class extends LoadedImage {
      onerror = () => undefined
      override set src(_: string) {
        queueMicrotask(() => (lost ? this.onerror() : this.onload()))
      }
    },
  )
  await page.settle(() => kernel.change(paint({ mask: asset('e') })))
  await redraw()
  expect(page.text()).toContain('选区加载失败')
  lost = false
  await page.click('重试')
  expect(page.text()).not.toContain('选区加载失败')
})

it.each([[['重绘']], [['全部更新']], [['重绘', '全部更新']], [['全部更新', '重绘']]])(
  'runs once for %j pressed while an object is being looked for, with it, once that is found and stored',
  async (names) => {
    const { page, kernel, files, found } = await finding()
    for (const name of names) await page.click(name)
    expect(kernel.run).not.toHaveBeenCalled()
    await found()
    await act(() => vi.waitFor(() => expect(files).toHaveLength(1)))
    await page.settle(() => files[0]!.resolve(asset('d')))
    await page.settle()
    expect([kernel.step().settings['mask'], kernel.run.mock.calls.length]).toEqual([asset('d'), 1])
  },
)

const GIVEN_UP = ['is given up', ({ page }: Awaited<ReturnType<typeof finding>>) => page.click('画笔'), ['选择对象已取消，未运行']] as const
const NOT_FOUND = ['is not found', ({ lost }: Awaited<ReturnType<typeof finding>>) => lost(), ['没有选中对象，未运行']] as const
it.each([
  ['重绘', ...NOT_FOUND],
  ['全部更新', ...NOT_FOUND],
  ['重绘', ...GIVEN_UP],
  ['全部更新', ...GIVEN_UP],
])('%s runs nothing where the object it waits for %s', async (name, _, ends, said) => {
  vi.mocked(toast).mockClear()
  const opened = await finding()
  await opened.page.click(name)
  await ends(opened)
  await opened.page.settle()
  expect([opened.kernel.run.mock.calls, told()]).toEqual([[], said])
})

type Finding = Awaited<ReturnType<typeof finding>>
const WAYS_BACK: [string, (opened: Finding) => Promise<unknown>][] = [
  ['清除', ({ page }) => page.click('清除')],
  [
    '撤销',
    ({ page, store, kernel }) => {
      vi.spyOn(api, 'undo').mockImplementation(() => {
        kernel.change(paint({ mask: asset('c') }))
        return Promise.resolve({ ok: true, rev: 1, result: { label: '涂抹', kept: 0, nodes: [] } })
      })
      return page.settle(() => void undo(store))
    },
  ],
]
it.each(['重绘', '全部更新'].flatMap((name) => WAYS_BACK.map((back) => [name, ...back] as const)))(
  '%s runs nothing once the found object it waits for is taken back with %s, and says so',
  async (name, _, back) => {
    vi.mocked(toast).mockClear()
    const opened = await finding()
    const { page, kernel, files, found, redraw } = opened
    await found()
    await act(() => vi.waitFor(() => expect(files).toHaveLength(1)))
    await page.click(name)
    await back(opened)
    await redraw()
    await page.settle(() => files[0]!.resolve(asset('d')))
    await page.settle()
    expect([told(), kernel.run.mock.calls]).toEqual([['参数刚有变化，未运行'], []])
  },
)

it.each(['重绘', '全部更新'])('%s runs nothing while what looks for the object clicked is still to be fetched', async (name) => {
  vi.mocked(toast).mockClear()
  const { page, store, kernel, tool, redraw } = await painting(paint({ mask: asset('c') }), { models: [] })
  await page.settle(() => store.set(lackingFor(store, 'segment')))
  onTestFinished(() => chooseMaskMode('brush'))
  await page.click('选择对象')
  await redraw()
  await tool.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  await page.click(name)
  const during = [kernel.run.mock.calls.length, told()]
  await page.click('画笔')
  await page.click(name)
  await page.settle()
  expect([during, kernel.run.mock.calls.length]).toEqual([[0, ['没有选中对象，未运行']], 1])
})

it.each([
  ['alone', 0],
  ['with the one painted then', 1],
])('keeps a stroke still being stored as its picture gets another size, %s', async (_, more) => {
  const { page, at, store, kernel, tool, files, stroke } = await painting(paint({ mask: null }))
  await stroke()
  /** The pictures drawn on the canvases made from here on. */
  const drawn: unknown[] = []
  const make = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const node = make(tag) as HTMLCanvasElement
    if (tag !== 'canvas') return node
    const context = node.getContext('2d') as unknown as Record<string, unknown>
    const draws = { drawImage: (picture: unknown) => drawn.push(picture) } as Record<string, unknown>
    return Object.assign(node, { getContext: () => new Proxy(draws, { get: (own, name: string) => own[name] ?? context[name] }) })
  })
  const frame = { ...at()!.link!.in!, width: 800, height: 600 }
  tool.show(<EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={frame} />)
  expect(drawn).toEqual([expect.objectContaining({ nodeName: 'CANVAS' })])
  for (let i = 0; i < more; i++) await stroke()
  await page.settle(() => files[more]!.resolve(asset('d')))
  expect([kernel.step().settings['mask'], mount(<SaveProblem store={store} />).said()]).toEqual([asset('d'), []])
})

it('stores a stroke again that could not be stored before its tool was left', async () => {
  const { page, at, kernel, tool, files, stroke } = await painting()
  vi.mocked(toast).mockClear()
  await stroke()
  await page.settle(() => at()!.do.look(null))
  tool.show(null)
  await page.settle(() => files[0]!.reject(new Error('磁盘已满')))
  // The header says so for as long as it lasts: a toast would only name no picture.
  expect([left(), told()]).toEqual([['「p」的局部重绘：磁盘已满'], []])
  const saving = saveAll()
  await vi.waitFor(() => expect(files).toHaveLength(2))
  await page.settle(() => files[1]!.resolve(asset('e')))
  expect([await saving, kernel.step().settings['mask']]).toEqual([[], asset('e')])
})

it('turns the mask round with the stroke that is still being stored', async () => {
  vi.mocked(invertMask).mockReset().mockResolvedValue(asset('f'))
  const { page, at, end } = await stroking()
  await page.click('反选')
  expect(invertMask).not.toHaveBeenCalled()
  await end()
  expect(vi.mocked(invertMask).mock.calls.map(([mask]) => mask)).toEqual([asset('e')])
  expect(at()!.link?.step.settings['mask']).toBe(asset('f'))
})

it.each<[string, Error | undefined, [string, string]]>([
  ['with the stroke that is still being stored, once it is', undefined, [OTHER, 'e']],
  ['not at all once that stroke is lost, which would leave with its tool', new Error('磁盘已满'), [KIND, 'd']],
])('the next tool takes the mask along %s', async (_, failed, [kind, mask]) => {
  const { page, at, end } = await stroking()
  await page.settle(() => at()!.do.take(OTHER))
  expect(at()!.hand?.kind).toBe(KIND)
  await end(failed)
  expect([at()!.hand?.kind, at()!.link?.step.settings['mask']]).toEqual([kind, asset(mask)])
})

it('makes no step when the object pressed for was not found, and says again what is missing', async () => {
  const execute = executed()
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page, at } = await open({ steps: [], data: MARKED, state: null })
  await page.settle(() => at()!.do.take(KIND))
  const looking = Promise.withResolvers<void>()
  await page.settle(() => at()!.set.once(looking.promise, () => looking.promise))
  await page.click('重绘')
  await page.settle(() => looking.resolve())
  expect([execute.mock.calls.length, run.mock.calls.length]).toEqual([0, 0])
  expect(page.text()).toContain('在图上涂出要重绘的部分')
})

it('words typed right before their step was left wait with the window’s other edits until the project has them', async () => {
  const { page, store, at, later } = await open({ checks: [check()] })
  const { execute, step } = kernelOf(store)
  const put = execute.getMockImplementation()!
  execute.mockRejectedValue(new Error('network error'))
  await page.settle(() => at()!.set.typed({ text: '银色' }))
  await page.settle(() => at()!.do.look(null))
  await later()
  const lost = left()
  execute.mockImplementation(put)
  const saving = saveAll()
  await page.settle()
  expect([lost, await saving, left(), step().settings]).toEqual([['「p」：未连接'], [], [], { text: '银色' }])
})

it.each<[string, Setup, string]>([
  ['that has run', { outputs: { s: ran(paint({ text: '金色' })) } }, '缺少插件'],
  ['that never ran', {}, '异常 缺少插件'],
])('a step %s whose plugin is gone stands in the row under the name 缺少插件, and can be removed there', async (_, setup, name) => {
  const execute = executed()
  const { page } = await open({ gone: true, checks: [check({ blocker: '插件「test.steps」未安装', cause: 'fault' })], ...setup })
  expect(
    page
      .tagged('button')
      .filter((b) => b.class === 'state-open')
      .map((b) => b['aria-label']),
  ).toEqual(['原图', name])
  await page.click('更多')
  await page.click('移除')
  expect(commandsOf(execute)).toEqual([{ command: 'image.setSteps', args: { id: 'p', steps: [] } }])
})

it('says what is wrong with the result of the step it is on', async () => {
  const note = '选区里可能残留标记色，可重试或换一个模型'
  const result = ran(paint({ text: '金色' }))
  const { page } = await open({ outputs: { s: { ...result, made: { ...result.made, note } } } })
  expect(page.text()).toContain(note)
})

it('can run again unchanged where its model draws by a seed there is no field for', async () => {
  const result = ran(paint({ text: '金色' }))
  const { button } = await open({ checks: [check()], outputs: { s: { ...result, made: { ...result.made, seed: 5 } } } })
  expect(button()?.['aria-disabled']).toBeUndefined()
})

it('says under a failed run that its engine is starting again', async () => {
  const checks = [check({ blocker: '正在启动引擎', cause: 'starting' as const })]
  const { page } = await open({ checks, run: failed({ message: '引擎意外退出' }) })
  expect(page.text()).toMatch(/引擎意外退出.*正在启动引擎…/)
})

it('says that the picture’s words changed on 原图 alone, as its steps stand as they did', async () => {
  const { page } = await open({ changed: true, outputs: { s: ran(paint({ text: '金色' })) }, checks: [check()] })
  const cards = page.tagged('button').filter((b) => b.class === 'state-open')
  expect(cards.map((b) => [b['aria-label'], b['data-tip']])).toEqual([
    ['已改动 原图', '已改动：提示词已更改'],
    ['局部重绘：金色', '局部重绘：金色'],
  ])
})

it('Ctrl+Enter on 原图 opens the full chooser and a held key cannot accept the price after a place is picked', async () => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.12) })
  const { page, store, later, at } = await open({ made: true, state: null, steps: [] })
  const local = store.state.backend.backends[0]!
  const model = store.state.backend.models[0]!
  const backend = {
    runsOn: {},
    backends: [
      { ...local, ready: false },
      { ...local, id: 'web', name: '画室', cloud: true },
    ],
    models: [model, { ...model, backend: 'web', prices: [{ tier: 'high', per: 'run' as const, ...usd(0.12) }] }],
  }
  const runOn = vi.spyOn(api, 'runOn').mockImplementation(async (id, where) => {
    store.set({ backend: { ...backend, runsOn: { [id]: where } } })
  })
  await page.settle(() => store.set({ backend, gpu: { devices: [], holders: [], others: [], pressure: 'ok' } }))
  expect(page.said()).toContain('选用云端「画室」，US$0.12/次')
  // The fake DOM does not search ancestors. Forward a press to the actual rendered primary button.
  const press = async (repeat: boolean) => {
    let clicked = false
    const editButton = () => ({
      closest: (selector: string) => page.tagged('span').find((span) => Object.keys(span).some((name) => selector === `[${name}]`)),
      click: () => {
        clicked = true
      },
    })
    const { handlers } = keyHandlers({ store, scene: {}, page: at(), editButton } as unknown as Parameters<typeof keyHandlers>[0])
    await page.settle(() => handlers.run({ key: 'Enter', ctrlKey: true, repeat } as KeyboardEvent))
    if (clicked) await page.fire('click', 'card2d-run')
    await later()
  }
  await press(false)
  expect(page.text()).toContain('「M」在哪里运行')
  expect(page.said()).toEqual(expect.arrayContaining(['本机', '画室']))
  expect(runOn).not.toHaveBeenCalled()
  await page.click('画室')
  await later()
  expect(runOn.mock.calls).toEqual([['m', 'web']])
  expect(page.text()).toContain('US$0.12')
  await press(true)
  expect(run).not.toHaveBeenCalled()
  await press(false)
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['p']])
})

it('shows on 原图 the words of the shot its card is of, and makes it again with those, still the shot’s', async () => {
  const execute = executed()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const { page, store, later } = await open({ made: true, state: null, steps: [] })
  const p = store.state.doc.nodes.p!
  const params = { ...p.params, shotId: 's1', recipe: { ...recipe, prompt: '' } }
  await page.settle(() => store.set({ doc: { nodes: { ...storyOf('s1', '船靠岸'), p: { ...p, params } }, edges: {} }, rev: 1 }))
  await later()
  const shown = page.valueOf('描述你想要的画面，回车生成')
  await page.click('重新生成')
  await later()
  expect([shown, execute.mock.calls, run.mock.calls.map(([ids]) => ids)]).toEqual(['船靠岸', [], [['p']]])
})

const choice = (...options: [number | string, string][]) => ({
  type: 'choice',
  options: options.map(([value, title]) => ({ value, title })),
})
const CROPS = { crop: { type: 'crop' }, rotate: choice([0, '不旋转'], [90, '顺时针 90°']), flip: { type: 'boolean' } }
// The picture is 400×300.
it.each<[string, object, Step['settings'], string]>([
  ['the ratio it widened the picture to', { pad: { type: 'pad' } }, { pad: { left: 67, right: 67, top: 0, bottom: 0 } }, '局部重绘 16:9'],
  ['the ratio it cut the picture to', CROPS, { crop: { x: 0, y: 0, w: 0.75, h: 1 }, rotate: 0, flip: false }, '局部重绘 1:1'],
  ['an upright ratio', CROPS, { crop: { x: 0, y: 0.125, w: 1, h: 0.75 }, rotate: 90, flip: false }, '局部重绘 9:16'],
  ['how many times as large it made it', { factor: choice([2, '2×'], [4, '4×']) }, { factor: 4 }, '局部重绘 4×'],
  ['nothing of a turn alone', CROPS, { crop: null, rotate: 90, flip: false }, '局部重绘'],
  [
    'nothing of what else was picked',
    { ground: choice(['none', '透明']), text: { type: 'text' } },
    { ground: 'none', text: ' ' },
    '局部重绘',
  ],
])('a card of the row without words says its tool, and with it %s', async (_, fields, settings, says) => {
  const { page } = await open({ steps: [paint(settings)], data: { settings: fields }, checks: [check()] })
  const card = page.tagged('button').filter((b) => b.class === 'state-open')[1]
  expect([card?.['aria-label'], page.text().includes(`未运行${says}`)]).toEqual([`未运行 ${says}`, true])
})

it('a card of the row says its words, and whole, after its tool, to who points at it or has it read out', async () => {
  const settings = { size: choice([2, '2×']), text: { type: 'text' } }
  const { page } = await open({ steps: [paint({ size: 2, text: '一只小船\n在海上' })], data: { settings }, checks: [check()] })
  const card = page.tagged('button').filter((b) => b.class === 'state-open')[1]
  const whole = '局部重绘：一只小船\n在海上'
  expect([card?.['aria-label'], card?.['data-tip']]).toEqual([`未运行 ${whole}`, whole])
  expect(page.text()).toContain('未运行一只小船\n在海上')
})

it('keeps 全部更新 in its place through a run, off and as it read, and brings none for a run of a new step alone', async () => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const checks = [check({ seconds: 8, costs: [{ amount: 0.5, currency: 'USD' }] })]
  const { page, store, later } = await open({ outputs: { s: ran(paint({ text: '银色' })) }, checks })
  const update = () => page.tagged('button').filter((b) => b.class === 'states-update')
  const read = page.said().find((name) => name.startsWith('全部更新'))
  expect([read, update()[0]?.['aria-disabled']]).toEqual(['全部更新约 8 秒US$0.50', undefined])
  // Where the row has no room the button leaves the time or 免费 out, and the tip still says them.
  expect([update()[0]?.['data-tip'], update()[0]?.['aria-description']]).toEqual(Array(2).fill('预计约 8 秒，US$0.50'))
  await page.settle(() => store.set({ runs: new Map([['p', onStep]]) }))
  await page.click(read!)
  expect([page.said().includes(read!), update()[0]?.['aria-disabled'], run.mock.calls.length]).toEqual([true, true, 0])
  // The step is made, then a new one is added and run at once.
  const steps = (params: object) => {
    const { doc } = store.state
    const node = doc.nodes['p']!
    store.set({ doc: { ...doc, nodes: { p: { ...node, params: { ...node.params, ...params } } } } })
  }
  const outputs = { s: ran(paint({ text: '金色' })) }
  await page.settle(() => {
    steps({ outputs })
    store.set({ runs: new Map() })
  })
  await later()
  expect(update()).toEqual([])
  await page.settle(() => steps({ outputs, steps: [paint({ text: '金色' }), paint({ text: '小船' }, 't')] }))
  await page.settle(() => store.set({ runs: new Map([['p', { ...onStep, step: { id: 't', index: 0, count: 1 } } as RunState]]) }))
  await later()
  expect(update()).toEqual([])
})

/** Event `type`, sent at `timeStamp`, which an event made here does not take. */
const sent = (type: string, timeStamp: number, more = {}) =>
  Object.defineProperty(Object.assign(new Event(type), more), 'timeStamp', { value: timeStamp })

it.each<[string, string, (page: Awaited<ReturnType<typeof open>>, at: number) => Promise<void>, object]>([
  ['the button', 'pointerup', ({ page }, at) => page.fire('pointerdown', 'edit-compare', { button: 0, timeStamp: at }), {}],
  [
    'its key',
    'keyup',
    ({ page, store, at }, time) =>
      page.settle(() => {
        const { handlers } = keyHandlers({ store, scene: {}, page: at() } as unknown as Parameters<typeof keyHandlers>[0])
        handlers.compareStep(sent('keydown', time, { code: 'Backslash' }) as KeyboardEvent)
      }),
    { code: 'Backslash' },
  ],
])('compares with the state before, by name, while %s is held, and after a click until the next', async (_, up, press, more) => {
  const opened = await open({ outputs: { s: ran(paint({ text: '金色' })) }, checks: [check()] })
  const { page, at } = opened
  const shown = () => [at()!.held, page.styleOf('edit-held') !== undefined]
  const release = (time: number) => page.settle(() => window.dispatchEvent(sent(up, time, more)))
  await press(opened, 1000)
  expect(shown()).toEqual(['上一步：原图', true])
  await release(1400)
  expect(shown()).toEqual([null, false])
  await press(opened, 2000)
  await release(2100)
  expect(shown()).toEqual(['上一步：原图', true])
  await press(opened, 3000)
  await release(3100)
  expect(shown()).toEqual([null, false])
})

it.each([true, false])('has one switch for the 3D view, which tells whether it is on (%s) and turns it', async (on) => {
  const { store, at } = await open()
  const toggle = vi.fn()
  const head = mount(
    <EditHead store={store} page={at()!} to="画布" exit={() => undefined} depth={{ on, toggle }}>
      {null}
    </EditHead>,
  )
  const switches = head.tagged('button').filter((b) => /3D|平面/.test(b['aria-label'] ?? ''))
  expect(switches.map((b) => [b['aria-label'], b['aria-pressed']])).toEqual([['3D 视图', on]])
  await head.click('3D 视图')
  expect(toggle).toHaveBeenCalledOnce()
})

it.each<[string, boolean, string]>([
  ['the input while its tool is in hand', true, 'a'],
  ['the result with its tool put down', false, 'b'],
])('小派 is sent of a step that has run %s, and the other side while that is held up to compare', async (_, hand, shown) => {
  const step = paint({ crop: null })
  const data = { defaults: { crop: null }, settings: { crop: { type: 'crop', title: '裁剪范围' } } }
  const { page, store, at } = await open({ steps: [step], data, hand, outputs: { s: ran(step) }, checks: [check()] })
  const sent = () => pointsOf(store, undefined).flatMap(({ pictures }) => pictures)
  expect(sent()).toEqual([asset(shown)])
  await page.settle(() => void at()!.do.compare(0))
  expect(sent()).toEqual([asset(shown === 'a' ? 'b' : 'a')])
})

it('小派 is sent 原图 itself while it is looked at, not what the steps after it made', async () => {
  const step = paint({ text: '金色' })
  const { store } = await open({ state: null, steps: [step], outputs: { s: ran(step) }, checks: [check()] })
  expect(pointsOf(store, undefined).flatMap(({ pictures }) => pictures)).toEqual([asset('a')])
})

it('tells the size a crop keeps, as its frame is dragged and once it is let go', async () => {
  executed()
  const data = { defaults: { crop: null }, settings: { crop: { type: 'crop', title: '裁剪范围' } } }
  const checks = [check({ output: { width: 400, height: 300 } })]
  const { page, store, at } = await open({ steps: [paint({ crop: null })], data, hand: true, checks, rev: 0 })
  expect(page.text()).toContain('尺寸400 × 300')
  const tool = mount(<EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />)
  const box = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }) }
  await tool.fire('pointerover', 'crop-frame', {}, box)
  /** An event of the pointer that drags the frame's top left handle, `clientX` px in from the picture's corner. */
  const pointer = (type: string, clientX: number) => tool.fire(type, 'crop-handle', { button: 0, pointerId: 1, clientX, clientY: 0 })
  await pointer('pointerdown', 0)
  await pointer('pointermove', 100)
  expect(page.text()).toContain('尺寸300 × 300')
  await pointer('pointermove', 200)
  await pointer('pointerup', 200)
  expect(page.text()).toContain('尺寸200 × 300')
})

it.each([
  ['crop', { type: 'crop', title: '裁剪范围' }, null, 'crop-handle', '200×300'],
  ['border', { type: 'pad', title: '扩展' }, { left: 0, top: 0, right: 0, bottom: 0 }, 'pad-handle', '+200 px'],
])('keeps a %s under the pointer while the picture still grows into its place', async (_, field, value, handle, says) => {
  executed()
  const data = { defaults: { area: value }, settings: { area: field } }
  const { store, at } = await open({ steps: [paint({ area: value })], data, hand: true })
  const tool = mount(<EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />)
  let zoom = 1
  await tool.fire(
    'pointerover',
    'edit-tool',
    {},
    { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400 * zoom, height: 300 * zoom }) },
  )
  const pointer = (type: string, clientX: number) => tool.fire(type, handle, { button: 0, pointerId: 1, clientX, clientY: 0 })
  await pointer('pointerdown', 0)
  zoom = 2
  // Half the picture's width from its left edge, for the crop inwards and for the border outwards.
  await pointer('pointermove', handle === 'crop-handle' ? 400 : -400)
  expect(tool.text()).toBe(says)
})

/** A cut-out step, whose engine here has its model (181 MB) still to fetch, with fal's own for a price. */
const CUTTING = {
  steps: [paint({ model: '' })],
  data: {
    name: '抠图',
    needs: ['remove-background'],
    defaults: { model: '' },
    settings: { model: { type: 'model', title: '模型', task: 'remove-background' } },
  },
  checks: [check({ blocker: '没有能抠图的模型', cause: 'uninstalled' as const })],
}
/** What the kernel says of a step that draws with the picture's model, where nothing here or at a platform makes any. */
const NO_MODEL = check({ blocker: '还没有能生成的模型', cause: 'missing' })
const TO_FETCH = {
  models: [{ id: 'cloud:fal:c', name: 'C', backend: 'fal', tiers: [], capabilities: ['remove-background'] }],
  backends: [
    {
      id: 'onnx',
      name: 'ONNX Runtime',
      plugin: 'o',
      ready: false,
      library: {
        items: [{ id: 'cut', kind: 'model', name: 'BiRefNet', size: 181e6, state: 'available', capabilities: ['remove-background'] }],
      },
    },
    { id: 'fal', name: 'fal', plugin: 'f', ready: true, cloud: true },
  ],
  runsOn: {},
} as unknown as Session['backend']

it.each<[string, Setup, object]>([
  ['the panel offers to download it, and its foot does not say why once more', {}, { offered: true, said: 0 }],
  ['a server’s member, who may not, reads why there', { scopes: ['view', 'edit', 'run'] }, { owner: true, said: 0 }],
  ['one kept on a platform’s model offers no download', { steps: [paint({ model: 'cloud:fal:c' })] }, { said: 1 }],
])('a step whose engine is still to install: %s', async (_, more, shown) => {
  const { page, store, later } = await open({ ...CUTTING, ...more })
  await page.settle(() => store.set({ backend: TO_FETCH }))
  await later()
  expect({
    offered: page.text().includes('首次使用需下载约 180 MB'),
    owner: page.text().includes('「ONNX Runtime」：联系所有者安装'),
    said: page.text().split('没有能抠图的模型').length - 1,
  }).toEqual({ offered: false, owner: false, ...shown })
})

it('a step whose engine is still to install unfolds the panel, where that is offered, and it may be folded again', async () => {
  const { page, store } = await open({ ...CUTTING, state: null })
  await page.settle(() => store.set({ backend: TO_FETCH, pageFolded: true, edited: { node: 'p', step: null } }))
  const before = store.state.pageFolded
  await page.click('未安装 抠图')
  const chosen = store.state.pageFolded
  await page.settle(() => store.set({ pageFolded: true }))
  expect({ before, chosen, folded: store.state.pageFolded }).toEqual({ before: true, chosen: false, folded: true })
})

/** An engine here with a model of 181 MB still to fetch for each of `tasks`, beside the one that is ready. */
const lackingFor = (store: Store, ...tasks: string[]) => {
  const items = tasks.map((task) => ({ id: task, kind: 'model', name: task, size: 181e6, state: 'available', capabilities: [task] }))
  const engine = { id: 'onnx', name: 'ONNX Runtime', plugin: 'o', ready: false, library: { items } }
  const { backend } = store.state
  return { backend: { ...backend, backends: [...backend.backends, engine] } as unknown as Session['backend'] }
}
const ERASING = { steps: [paint({ mask: null })], data: { ...MARKED, name: '擦除', needs: ['erase'] }, hand: true }

it.each([
  ['offers what 擦除 was made for, beside a model that erases only when chosen', '', true],
  ['offers nothing more once that one was chosen', 'klein', false],
])('%s', async (_, model, offered) => {
  const selection = { erase: { as: 'fill', colour: '#ff00ff', words: 'Fill it.' } }
  const klein = { id: 'klein', name: 'klein', backend: 'one', tiers: [], capabilities: ['instruct-edit', 'erase'], selection }
  const settings = { ...MARKED.settings, model: { type: 'model', title: '模型', task: 'erase' } }
  const data = { ...ERASING.data, settings }
  const { page, store } = await open({ ...ERASING, steps: [paint({ mask: null, model })], data, models: [klein] })
  await page.settle(() => store.set({ ...lackingFor(store, 'erase') }))
  expect(page.text().includes('首次使用需下载')).toBe(offered)
})

it.each([
  ['the model chosen, which may change more', 'klein', undefined, ['选区只作提示，周围也可能改动']],
  ['the model the check says, which may change more', '', 'klein', ['选区只作提示，周围也可能改动']],
  ['a model whose result is held to it', 'qwen', undefined, ['只改动选区内']],
  ['no model yet, which says nothing', '', undefined, null],
])('an edit from words says at its mask what may change, by %s', async (_, model, takes, says) => {
  const selection = { redraw: { as: 'fill', colour: '#ff00ff', words: '{prompt}' } }
  const able = { backend: 'one', tiers: [], capabilities: ['instruct-edit'] }
  const models = [{ id: 'klein', name: 'klein', ...able, selection }, { id: 'qwen', name: 'Qwen', ...able }] // prettier-ignore
  const settings = { ...MARKED.settings, model: { type: 'model', title: '模型', task: 'instruct-edit' } }
  const shown = takes && ({ 'instruct-edit': { model: takes } } as unknown as StepCheck['shown'])
  const steps = [paint({ text: '蓝色', mask: asset('f'), model })]
  const { page } = await open({ steps, data: { ...MARKED, settings }, models, checks: [check(shown ? { shown } : {})] })
  expect(page.text().match(/选区只作提示，周围也可能改动|只改动选区内/g)).toEqual(says)
})

it('a step and 选择对象 in hand ask for what both lack in one card, which goes back to the step’s once it is put down', async () => {
  const { page, store } = await open(ERASING)
  await page.settle(() => store.set({ ...lackingFor(store, 'erase', 'segment') }))
  const cards = () => page.text().match(/首次使用需下载约 \d+ MB/g)
  await page.click('选择对象')
  const both = cards()
  await page.click('画笔')
  expect({ both, step: cards() }).toEqual({ both: ['首次使用需下载约 360 MB'], step: ['首次使用需下载约 180 MB'] })
})

it('a folded panel opens for 选择对象 once its card asks for that too', async () => {
  const { page, store } = await open(ERASING)
  await page.settle(() => store.set({ ...lackingFor(store, 'erase', 'segment') }))
  await page.settle(() => store.set({ pageFolded: true, edited: { node: 'p', step: null } }))
  await page.click('选择对象')
  expect(store.state.pageFolded).toBe(false)
  await page.click('画笔')
})

it.each<[string, Setup, string[], string]>([
  ['下载, while the step lacks something', ERASING, ['erase', 'segment'], '下载'],
  ['the step’s, while 选择对象 alone does', { steps: [paint({ mask: asset('f') })], data: MARKED, hand: true }, ['segment'], '重绘'],
])('lights one button of the page, the panel’s: %s', async (_, setup, lacks, label) => {
  const { page, store, button } = await open({ ...setup, checks: [check()] })
  await page.settle(() => store.set({ ...lackingFor(store, ...lacks) }))
  await page.click('选择对象')
  const lit = page.tagged('button').filter((b) => b.class === 'edit-action' && b['aria-disabled'] === undefined)
  expect([page.text().includes('首次使用'), lit]).toEqual([true, [button()]])
  expect(page.said()).toContain(label)
  await page.click('画笔')
})

it.each<[string, Setup, string, string[]]>([
  [
    'that there is no engine for it',
    { ...ERASING, data: { ...MARKED, needs: ['inpaint'] }, models: [] },
    '没有能局部重绘的模型',
    ['引擎与平台'],
  ],
  [
    'that there is no model for the picture',
    { steps: [paint({ mask: null })], data: MARKED, hand: true, made: true, models: [], checks: [NO_MODEL] },
    '未安装：还没有能生成的模型',
    ['去引擎与平台'],
  ],
  [
    'that its check failed',
    { steps: [paint({ mask: null })], data: MARKED, hand: true, checks: new Error('磁盘已满') },
    '无法检查这一步：磁盘已满',
    ['重试'],
  ],
])('says %s before what is still to be marked, with the one way on', async (_, setup, why, ways) => {
  const { page, button } = await open(setup)
  expect(page.text()).toContain(why)
  expect(button()?.['data-tip']).toContain(why)
  expect(page.text()).not.toContain('在图上涂出')
  expect(page.said()).toEqual(expect.arrayContaining(ways))
  expect(page.text()).not.toContain('换成默认模型')
})

it.each<[string, string | null]>([
  ['nothing is marked', null],
  ['the mark was wiped clean, as the check says', asset('f')],
])('asks for a click, not a stroke, with 选择对象 in hand while %s', async (_, mask) => {
  const models = [{ id: 'm', name: 'M', backend: 'one', tiers: [], capabilities: ['segment'] }]
  const checks = [check({ blocker: MARKED.settings.mask.required })]
  const { page } = await open({ steps: [paint({ mask })], data: MARKED, hand: true, models, checks })
  await page.click('选择对象')
  const object = ['点选要重绘的对象', '在图上涂出要重绘的部分'].map((words) => page.text().includes(words))
  await page.click('画笔')
  expect([object, page.text().includes('在图上涂出要重绘的部分')]).toEqual([[true, false], true])
})

it('a platform named in a tool’s 运行于 is the model of that tool and of the next one taken, until then of none', async () => {
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const other = { ...CUTTING.data, name: '换背景' }
  const { page, store, at } = await open({ ...CUTTING, steps: [], state: null, other })
  kernelOf(store)
  await page.settle(() => store.set({ backend: TO_FETCH }))
  const model = async (kind: string) => {
    await page.settle(() => at()!.do.take(kind))
    return at()!.link?.step.settings['model']
  }
  const before = [await model(OTHER), await model(KIND)]
  await page.click('运行于：本机')
  await page.click('fal价格未知')
  expect({ before, named: await model(KIND), next: await model(OTHER) }).toEqual({
    before: ['', ''],
    named: 'cloud:fal:c',
    next: 'cloud:fal:c',
  })
})

/** What the kernel says of a step an engine here can do, for nothing. */
const FREE = check({ runs: [{ backend: 'ONNX Runtime', model: 'BiRefNet' }] })
type Fetching = Awaited<ReturnType<typeof open>>
/** Someone else has another picture, or `name`, take the place of the one the steps work on. */
const another = (store: Store, name = 'f') => {
  const { doc } = store.state
  const node = doc.nodes['p']!
  const params = { ...node.params, results: [{ asset: asset(name), width: 400, height: 300 }] }
  store.set({ doc: { ...doc, nodes: { ...doc.nodes, p: { ...node, params } } } })
}
it.each<[string, StepCheck, (page: Fetching) => unknown, number]>([
  ['then does the step’s work', FREE, () => undefined, 1],
  ['leaves the work to a press where that costs', { ...FREE, costs: [{ amount: 0.1, currency: 'CNY' }] }, () => undefined, 0],
  ['does it though 选好后立即擦除 goes off meanwhile', FREE, () => [true, false].forEach((on) => act(() => workAtOnce(on))), 1],
  ['does no work once it was stopped', FREE, async ({ page, later }) => (await later(), page.click('停止')), 0],
  ['leaves the work to a press once the picture is another', FREE, ({ page, store }) => page.settle(() => another(store)), 0],
  ['does no work once another state is looked at', FREE, ({ page, at }) => page.settle(() => at()!.do.look(null)), 0],
])('one press of 下载并抠图 fetches the model and %s', async (_, checked, meanwhile, runs) => {
  const library = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const opened = await open({ ...CUTTING, data: { ...CUTTING.data, verb: undefined } })
  const { page, store, later } = opened
  const [onnx, fal] = TO_FETCH.backends as [Session['backend']['backends'][number], object]
  const stand = (item: object, ready = false) => {
    const models = ready ? [{ id: 'cut', name: 'BiRefNet', backend: 'onnx', tiers: [], capabilities: ['remove-background'] }] : []
    const engine = { ...onnx, ready, library: { items: [{ ...onnx.library!.items[0]!, ...item }] } }
    return page.settle(() => store.set({ backend: { ...TO_FETCH, models, backends: [engine, fal] } as unknown as Session['backend'] }))
  }
  await stand({})
  await page.click('下载并抠图')
  await stand({ state: 'downloading', progress: { fraction: 0.5, phase: '正在下载' } })
  const during = [page.text().includes('进度50%'), page.said().includes('停止')]
  await later()
  await meanwhile(opened)
  if (library.mock.calls.length > 1) await stand({})
  vi.mocked(api.checkSteps).mockResolvedValue([checked])
  await stand({ state: 'installed' }, true)
  await later()
  expect({ during, fetched: library.mock.calls[0], runs: run.mock.calls.length }).toEqual({
    during: [true, true],
    fetched: ['download', ['cut'], 'onnx'],
    runs,
  })
})

/** 擦除 in hand on the picture, which `checked` says of whatever is marked, with its switch on. */
async function erasing(checked: Partial<StepCheck>, more: Setup = {}) {
  const settings = { mask: { type: 'mask', required: '在图上涂出要擦除的部分' }, model: { type: 'model', title: '模型', task: 'erase' } }
  const opened = await open({
    steps: [],
    state: null,
    data: { name: '擦除', verb: undefined, needs: ['erase'], defaults: { mask: null, model: '' }, settings },
    models: [{ id: 'm', name: 'LaMa', backend: 'one', tiers: [], capabilities: ['erase'] }],
    ...more,
  })
  const { page, store, later, at } = opened
  const kernel = kernelOf(store)
  const says = (more: Partial<StepCheck>) =>
    vi
      .mocked(api.checkSteps)
      .mockImplementation((_, about) =>
        Promise.resolve([{ ...FREE, runs: [{ backend: '本机', model: 'LaMa' }], ...more, id: about?.tool?.step.id ?? kernel.step().id }]),
      )
  says({})
  onTestFinished(() => act(() => workAtOnce(false)))
  await page.settle(() => at()!.do.take(KIND))
  await later()
  await page.click('选好后立即擦除')
  says(checked)
  const marked = async (seen: Step['settings'] = { mask: null }) => {
    await page.settle(() => at()!.set.now({ mask: asset('d') }, seen, at()!.link!.in!.asset))
    await later()
  }
  return { ...opened, kernel, marked }
}
const STRIP = ['添加', '减去', '反选', '清除']

it('with 选好后立即擦除 on, each mark is erased as it is made and the tool is there for the next, until 完成', async () => {
  const { page, store, at, button, kernel, marked } = await erasing({})
  const ready = () => [page.said().filter((name) => STRIP.includes(name)), page.said().includes('完成'), page.text().includes('预计')]
  const before = ready()
  await marked()
  const step = kernel.step()
  const during = [kernel.run.mock.calls.map(([, id]) => id), page.said().includes('停止')]
  await page.settle(() => kernel.made(step))
  expect({ before, during, after: ready() }).toEqual({ before: [[], true, false], during: [[step.id], true], after: [[], true, false] })
  expect([at()!.hand?.kind, at()!.at.card, at()!.link?.step.settings['mask']]).toEqual([KIND, step.id, null])
  const { instant } = keyHandlers({ store, scene: {}, page: at() } as unknown as Parameters<typeof keyHandlers>[0])
  await page.click('完成')
  expect([instant, at()!.hand, button()?.['data-tip']]).toEqual([true, null, expect.stringContaining('设置没变')])
})

it('with 选好后立即擦除 on, says what is wrong with what it just erased, though the tool is there for the next', async () => {
  const { page, kernel, marked } = await erasing({})
  await marked()
  const note = '选区里可能残留标记色，可重试或换一个模型'
  await page.settle(() => kernel.made(kernel.step(), note))
  expect(page.text()).toContain(note)
})

/** The project of `store` with a kernel that joins, undoes and redoes what the page sends as the app's does. */
function busOf(store: Store) {
  act(() => store.set({ principal: { ...store.state.principal, kind: 'owner' } }))
  const onListenerError = (error: unknown) => {
    throw error
  }
  const bus = new CommandBus([...builtinCommands, ...stepCommands], { newId: () => '', document: store.state.doc, onListenerError })
  bus.subscribe((broadcast) => store.update({ broadcast, history: {} }))
  const execute = vi.spyOn(api, 'execute')
  execute.mockImplementation(({ command, args, visit }) =>
    Promise.resolve(bus.execute({ command, args, actor: 'user', ...(visit !== undefined && { turn: visit }) })),
  )
  /** The run under way ends, having made picture `name`. */
  const end = (name: string) => {
    const p = readImage(store.state.doc.nodes['p'])!
    const link = frames(p).links.find((l) => l.step.id === vi.mocked(api.runSteps).mock.lastCall![1])!
    const made = { ...ran(link.step, name), made: { input: link.in!.asset, step: callOf(link.step) } }
    bus.execute({
      command: 'node.setParams',
      args: { id: 'p', params: { outputs: { ...p.outputs, [link.step.id]: made } } },
      actor: 'system',
    })
    store.set({ runs: new Map() })
  }
  const sent = () => execute.mock.calls.map(([{ visit, args }]) => [visit !== undefined, (args as { set?: string }).set])
  return { undo: () => bus.undo({ actor: 'user' }), redo: () => bus.redo({ actor: 'user' }), end, sent }
}

it('with 选好后立即擦除 on, an erase undoes and redoes with its mark as one step, on the picture before it, 擦除 ready there', async () => {
  const later = paint({ mask: asset('9') }, 'later')
  const { page, store, at, kernel, marked } = await erasing({}, { steps: [later], outputs: { later: ran(later, '8') }, rev: 0 })
  const { undo, redo, end, sent } = busOf(store)
  const erase = async (name: string) => {
    await marked()
    await page.settle(() => end(name))
  }
  for (const name of ['b', 'c', 'e']) await erase(name)
  const seen: unknown[] = []
  for (const travel of [undo, undo, undo, redo, redo, redo, undo]) {
    await page.settle(() => void travel())
    seen.push([at()!.link!.in!.asset[0], at()!.link!.step.settings['mask'], page.said().includes('完成')])
  }
  expect(seen).toEqual(['c', 'b', 'a', 'b', 'c', 'e', 'c'].map((name) => [name, null, true]))
  await erase('f')
  expect([kernel.run.mock.calls.length, at()!.link!.in!.asset, mount(<SaveProblem store={store} />).said()]).toEqual([4, asset('f'), []])
  expect(new Set(sent().map(String))).toEqual(new Set(['true,']))
})

it('with 选好后立即擦除 off, a mark and the erase pressed for undo one after the other', async () => {
  const { page, store, at } = await erasing({}, { rev: 0 })
  const { undo, end } = busOf(store)
  await page.click('选好后立即擦除')
  await page.settle(() => at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')))
  await page.click('擦除')
  await page.settle(() => end('b'))
  await page.settle(() => at()!.do.take(KIND))
  const masks: unknown[] = []
  for (const _ of [1, 2]) {
    await page.settle(() => void undo())
    masks.push(at()!.link!.step.settings['mask'])
  }
  expect(masks).toEqual([asset('d'), null])
})

/**
 * A mark, 清除 and then a mark that is being erased, with 选好后立即擦除 on for that or, with `off`, by a press. `steps` are
 * the tool as each undo brings it back.
 */
async function erased(off = false) {
  const opened = await erasing({})
  const { page, at, kernel, marked } = opened
  const set = async (mask: string | null) => {
    await page.settle(() => at()!.set.now({ mask }))
    return kernel.step()
  }
  await page.click('选好后立即擦除')
  const steps = [await set(asset('c')), await set(null)]
  if (off) {
    steps.push(await set(asset('d')))
    await page.click('擦除')
  } else {
    await page.click('选好后立即擦除')
    await marked()
  }
  const step = kernel.step()
  const now = () => ({
    held: at()!.hand?.id,
    mask: at()!.link?.step.settings['mask'],
    done: page.said().includes('完成'),
  })
  const to = async (step: Step) => {
    await page.settle(() => kernel.change(step))
    await opened.later()
    return now()
  }
  return { ...opened, step, steps, now, to }
}
const waiting = (held: string, mask: string) => ({ held, mask: asset(mask), done: false })
const ready = (held: string) => ({ held, mask: null, done: true })

it.each([
  ['', false],
  [' by a press, the tool taken again since,', true],
])('an undo past a mark erased%s holds the step it brings back, whose next change nobody is asked about', async (_, off) => {
  const { page, store, at, kernel, step, steps, to } = await erased(off)
  await page.settle(() => kernel.made(step))
  if (off) await page.settle(() => at()!.do.take(KIND))
  const { id } = step
  const seen: unknown[] = []
  for (const back of steps.toReversed()) seen.push(await to(back))
  const before = off ? [waiting(id, 'd'), { ...ready(id), done: false }] : [ready(id)]
  expect(seen).toEqual([...before, waiting(id, 'c')])
  await page.settle(() => at()!.set.now({ model: 'm' }))
  const { settings } = kernel.step()
  expect([mount(<SaveProblem store={store} />).said(), settings]).toEqual([[], { mask: asset('c'), model: 'm' }])
  expect(kernel.run).toHaveBeenCalledOnce()
})

it.each([
  ['has 擦除 ready on the result again', false],
  ['looks at the result again, with the switch off,', true],
])('a redo back over them %s', async (_, off) => {
  const { page, at, kernel, step, steps, now, to } = await erased(off)
  await page.settle(() => kernel.made(step))
  if (off) await page.settle(() => at()!.do.take(KIND))
  for (const back of [...steps.toReversed(), ...steps.slice(1), step]) await to(back)
  expect([at()!.at.card, now().done, now().held === step.id, kernel.run.mock.calls.length]).toEqual([step.id, !off, false, 1])
})

it('an undo while a mark is erased has 擦除 ready again once that ends', async () => {
  const { page, kernel, step, steps, now, to } = await erased()
  await to(steps[1]!)
  await page.settle(() => kernel.made(steps[1]!))
  expect([now(), kernel.run.mock.calls.length]).toEqual([ready(step.id), 1])
})

it('an undo while a mark is erased by a press keeps that mark, whose press brings back what was made for nothing', async () => {
  const { page, at, kernel, step, steps, now, to } = await erased(true)
  await to(steps[2]!)
  await page.settle(() => kernel.made(steps[2]!))
  await to(steps[2]!)
  expect([now(), kernel.run.mock.calls.length]).toEqual([waiting(step.id, 'd'), 1])
  await page.click('擦除')
  expect([at()!.hand, at()!.step, kernel.run.mock.calls.length]).toEqual([null, step.id, 1])
})

it.each([
  ['since it was drawn', ['d', 'f']],
  ['while it was drawn', ['f', 'd']],
  ['and back since it was drawn', ['d', 'f', 'a']],
])('with 选好后立即擦除 on, a mark whose picture someone changed %s waits for a press of 擦除', async (_, order) => {
  const { page, store, at, kernel, later } = await erasing({})
  for (const name of order)
    await page.settle(() => (name === 'd' ? at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')) : another(store, name)))
  await later()
  expect([kernel.run.mock.calls, at()!.link?.step.settings['mask'], page.said().includes('擦除')]).toEqual([[], asset('d'), true])
})

it('says that a mark’s erase is being started once the kernel takes longer than a moment to answer', async () => {
  const { page, at, kernel } = await erasing({})
  const answer = Promise.withResolvers<void>()
  kernel.run.mockReturnValue(answer.promise)
  const wait = (ms: number) => page.settle(() => void vi.advanceTimersByTime(ms))
  const foot = () => [page.said().includes('完成'), page.text().includes('准备中'), page.said().includes('停止')]
  await page.settle(() => at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')))
  while (!kernel.run.mock.calls.length) await wait(20)
  await wait(250)
  const soon = foot()
  await wait(100)
  const late = [...foot(), page.tagged('button').find((b) => b.class?.includes('quiet'))?.disabled !== undefined]
  await page.settle(() => answer.resolve())
  expect({ soon, late, after: foot() }).toEqual({
    soon: [true, false, false],
    late: [false, true, true, true],
    after: [false, false, false],
  })
})

/** The tool on the picture, with 套索 in hand, whose pointer `fire` moves. */
async function lasso({ page, store, at }: Pick<Fetching, 'page' | 'store' | 'at'>) {
  vi.stubGlobal('Image', LoadedImage)
  await page.settle(() => chooseMaskMode('lasso'))
  onTestFinished(() => act(() => chooseMaskMode('brush')))
  const drawn = () => <EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />
  const tool = mount(drawn())
  const fire = (type: string) => tool.fire(type, 'mask-tool', { button: 0, buttons: 1, pointerId: 1 })
  /** Whether there is something to draw with, as the page is by now. */
  const draws = async () => {
    await tool.settle(() => tool.show(drawn()))
    return tool.tagged('div').some((d) => d.class?.includes('mask-tool'))
  }
  return { fire, draws }
}

it('erases a mark only once what was begun after it is drawn, and lets nothing be begun from then on until a refusal', async () => {
  const opened = await erasing({})
  const { page, at, kernel, later } = opened
  const { fire, draws } = await lasso(opened)
  await page.settle(() => at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')))
  await fire('pointerdown')
  await later()
  const before = [kernel.run.mock.calls.length, await draws()]
  const answer = Promise.withResolvers<void>()
  kernel.run.mockReturnValue(answer.promise)
  await fire('pointerup')
  await later()
  expect([before, kernel.run.mock.calls.length, await draws()]).toEqual([[0, true], 1, false])
  await page.settle(() => answer.reject(new Error('refused')))
  await later()
  expect([await draws(), kernel.run.mock.calls.length]).toEqual([true, 1])
})

it('has what is being drawn as someone else starts a run drawn to its end', async () => {
  const opened = await erasing({})
  const { page, store } = opened
  const { fire, draws } = await lasso(opened)
  await fire('pointerdown')
  await page.settle(() => store.set({ runs: new Map([['p', { ...onStep, kind: 'generate' } as RunState]]) }))
  const during = await draws()
  await fire('pointerup')
  expect([during, await draws()]).toEqual([true, false])
})

it('with 选好后立即擦除 on, a step marked again while it runs stays in hand and runs again', async () => {
  const { page, store, at, kernel, later, marked } = await erasing({})
  await marked()
  const step = kernel.step()
  await page.settle(() => at()!.set.now({ mask: asset('e') }, { mask: asset('d') }, asset('a')))
  await page.settle(() => {
    kernel.change(kernel.step(), { outputs: { [step.id]: ran(step) } })
    store.set({ runs: new Map() })
  })
  await later()
  expect([at()!.hand?.id, kernel.run.mock.calls.map(([, id]) => id)]).toEqual([step.id, [step.id, step.id]])
})

it('选好后立即擦除 turned off right after a mark leaves that to a press of 擦除', async () => {
  const { page, at, kernel, later } = await erasing({})
  await page.settle(() => at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')))
  await page.click('选好后立即擦除')
  await later()
  expect([kernel.run.mock.calls, at()!.link?.step.settings['mask'], page.said().includes('擦除')]).toEqual([[], asset('d'), true])
})

it('an undo that takes back a step made before this visit holds it in place of another tool, with nothing asked', async () => {
  const step = paint({ text: '金色' })
  const { page, store, at } = await open({ steps: [step], data: SEEDED, other: SEEDED })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(OTHER))
  await page.settle(() => kernel.change({ ...step, on: false, draft: 'owner' }))
  expect(at()!.hand).toMatchObject({ kind: KIND, id: 's' })
  await page.settle(() => at()!.set.now({ text: '银色' }))
  expect([mount(<SaveProblem store={store} />).said(), kernel.step()]).toMatchObject([[], { kind: KIND, settings: { text: '银色' } }])
})

it('has where 擦除 runs in sight as it is taken again on what it made', async () => {
  const { page, step, kernel, now } = await erased()
  vi.mocked(api.checkSteps).mockReturnValue(new Promise(() => undefined))
  await page.settle(() => kernel.made(step))
  expect([now().done, page.text().includes('运行于本机')]).toEqual([true, true])
})

it('with 选好后立即擦除 on, a run that failed is looked at, with its mark and 擦除', async () => {
  const { page, store, at, kernel, marked } = await erasing({})
  await marked()
  const { id } = kernel.step()
  await page.settle(() => store.set({ runs: new Map([['p', failed({ step: { id, input: asset('a'), call: callOf(kernel.step()) } })]]) }))
  expect([at()!.hand, at()!.at.card, page.said().includes('擦除')]).toEqual([null, id, true])
})

it.each<[string, Partial<StepCheck>, Step['settings'] | undefined]>([
  ['whose work costs by then', { costs: [{ amount: 0.1, currency: 'CNY' }] }, { mask: null }],
  ['whose work has a price nobody knows', { unpriced: [{ on: 'fal', model: 'cloud:fal:c', task: 'erase' }] as never }, { mask: null }],
  ['that is not one just made, as one an undo brings back', {}, undefined],
])('with 选好后立即擦除 on, a mark %s waits for a press of 擦除', async (_, checked, seen) => {
  const { page, kernel, at, later } = await erasing(checked)
  await page.settle(() => at()!.set.now({ mask: asset('d') }, seen, seen && asset('a')))
  await later()
  expect([kernel.run.mock.calls, page.said().filter((name) => STRIP.includes(name)), page.said().includes('擦除')]).toEqual([
    [],
    STRIP,
    true,
  ])
})

it('with 选好后立即擦除 on, Alt held takes nothing away, as there is no mark to take from', async () => {
  const { page, store, at } = await erasing({})
  const less = async () => {
    const tool = mount(<EditTool store={store} page={at()!} rect={{ x: 0, y: 0, w: 400, h: 300 }} frame={at()!.link!.in!} />)
    await tool.fire('pointermove', 'mask-tool', { buttons: 0, altKey: true, clientX: 9, clientY: 9 })
    return tool.styleOf('less') !== undefined
  }
  const on = await less()
  await page.click('选好后立即擦除')
  expect([on, await less()]).toEqual([false, true])
})

it('greys 选好后立即擦除 where the work costs, and says why', async () => {
  const { page, later, marked } = await erasing({ costs: [{ amount: 0.1, currency: 'CNY' }] })
  await marked()
  await later()
  const [toggle] = page.tagged('button').filter((b) => b['aria-label'] === '选好后立即擦除')
  expect(toggle).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '不支持：付费的运行需要手动开始' })
})

it('keeps the model of a tool and where it runs in sight as its press makes it a step, which nothing has checked yet', async () => {
  const model = { type: 'model', title: '模型', task: 'inpaint' }
  const { page, store, at, later } = await open({ steps: [], state: null, data: { ...SEEDED, settings: { ...SEEDED.settings, model } } })
  kernelOf(store)
  const checks = vi.mocked(api.checkSteps)
  checks.mockImplementation((_, about) => Promise.resolve([{ ...FREE, id: about!.tool!.step.id }]))
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色' }))
  await later()
  const named = () => ['BiRefNet', 'ONNX Runtime'].map((name) => page.text().includes(name))
  const before = named()
  checks.mockReturnValue(new Promise(() => undefined))
  await page.click('重绘')
  expect([at()!.own, before, named()]).toEqual([true, [true, true], [true, true]])
})

it('a tool taken again after a step on a platform’s model starts on none that costs, as the person named none for the next', async () => {
  const { page, store, at } = await open({ ...CUTTING, steps: [paint({ model: 'cloud:fal:c' })], state: null })
  await page.settle(() => store.set({ backend: TO_FETCH }))
  await page.settle(() => at()!.do.take(KIND))
  expect(at()!.link?.step.settings['model']).toBe('')
})

it('leaves who may only look the picture’s states, results and words, without a button, a menu or a field to change', async () => {
  const step = paint({ text: '金色' })
  const [now, before] = [ran(step), ran(step, 'c')]
  const execute = executed()
  const { page } = await open({ scopes: ['view'], outputs: { s: { ...now, variants: [now, before] } }, checks: [check()] })
  expect(page.valueOf('提示词')).toBe('金色')
  expect(page.tagged('fieldset')[0]).toHaveProperty('disabled')
  await page.click('结果 2')
  expect(execute).not.toHaveBeenCalled()
  expect(page.said().filter((name) => ['重绘', '更多'].includes(name))).toEqual([])
})

it('names no run button for who may edit but not run', async () => {
  const { page } = await open({ scopes: ['view', 'edit'], checks: [check()] })
  expect(page.said()).not.toContain('重绘')
  expect(page.tagged('fieldset')[0]).not.toHaveProperty('disabled')
})

it('keeps 完成 as the button of a tool that works at once while its own change runs', async () => {
  const run: RunState = { node: 'p', state: 'running', kind: 'steps', progress: 0.4, step: { id: 's', index: 0, count: 1 } }
  const { page, store } = await open({ hand: true, checks: [check()] })
  expect(page.said()).toContain('完成')
  await page.settle(() => store.set({ runs: new Map([['p', run]]) }))
  expect(page.said()).toContain('完成')
  expect(page.said()).not.toContain('停止')
})

it.each([
  ['puts the settings back but not the words', 0.4, [{ text: '金色', strength: 1 }]],
  ['is not offered while every setting is as it starts', 1, []],
])('还原设置 %s', async (_, strength, put) => {
  const execute = executed()
  const data = {
    defaults: { text: '', strength: 1 },
    settings: { text: { type: 'text', title: '提示词' }, strength: { type: 'number', title: '重绘幅度', min: 0, max: 1 } },
  }
  const { page } = await open({ steps: [paint({ text: '金色', strength })], data, checks: [check()] })
  await page.click('更多')
  expect(page.said().includes('还原设置')).toBe(put.length > 0)
  if (put.length) await page.click('还原设置')
  expect(execute.mock.calls.map(([sent]) => (sent.args as { steps: Step[] }).steps[0]?.settings)).toEqual(put)
})

it('choosing an older result restores that step’s variant, even when the original has only one result', async () => {
  const execute = executed()
  const step = paint({ text: '金色' })
  const [now, before] = [ran(step), ran(step, 'c')]
  const { page } = await open({ data: SEEDED, outputs: { s: { ...now, variants: [now, before] } }, checks: [check()] })
  await page.click('结果 2')
  expect(execute).toHaveBeenCalledWith({ command: 'image.chooseVariant', args: { id: 'p', step: 's', asset: before.asset } })
})

it('of two results that are the same file, lights the one in use and chooses the other by when it was made', async () => {
  const execute = executed()
  const made = (text: string, at: number) => {
    const result = ran(paint({ text }))
    return { ...result, made: { ...result.made, at } }
  }
  const [now, before] = [made('金色', 2), made('银色', 1)]
  const { page } = await open({ data: SEEDED, outputs: { s: { ...now, variants: [now, before] } }, checks: [check()] })
  const lit = page.tagged('button').filter((b) => String(b['aria-checked']) === 'true')
  expect(lit.flatMap((b) => b['aria-label'] ?? [])).toEqual(['结果 1'])
  await page.click('结果 2')
  expect(execute).toHaveBeenCalledWith({ command: 'image.chooseVariant', args: { id: 'p', step: 's', asset: before.asset, at: 1 } })
})

it('shows the checked estimate in the page footer before the step runs', async () => {
  const { page } = await open({ checks: [check({ seconds: 8, runs: [{ model: 'M', backend: '本机' }] })] })
  expect(page.text()).toContain('预计用时约 8 秒')
  expect(page.text()).toContain('预计花费免费')
})

const PRICED = { seconds: 8, costs: [{ amount: 0.5, currency: 'USD' }] }
const LACKING = check({ ...PRICED, blocker: '还没有提示词', runs: [{ model: 'M', backend: '本机' }] })
it.each<[string, Setup, string | null]>([
  ['a step it has weighed', { checks: [check(PRICED)] }, '预计约 8 秒，US$0.50'],
  ['a step that only lacks its words', { steps: [paint({ text: '' })], checks: [LACKING] }, '预计约 8 秒，US$0.50'],
  ['nothing for a step that cannot run yet', { checks: [check({ blocker: '还没有提示词' })] }, null],
  ['nothing before a step it has not weighed yet', { checks: 'asked' }, null],
])('says a price of %s, and no 免费 of what was not weighed', async (_, setup, price) => {
  const { page, button } = await open(setup)
  expect([page.text().includes('预计花费'), page.text().includes('免费')]).toEqual([price !== null, false])
  expect(String(button()!['data-tip']).split('\n')[1] ?? null).toBe(price)
})

it('says in the tip of a folded panel’s button what stands round it unfolded, why it is off before its price', async () => {
  const step = paint({ text: '金色', seed: 7 })
  const { page, store, button } = await open({ steps: [step], data: SEEDED, outputs: { s: ran(step) }, checks: [check(PRICED)] })
  await page.settle(() => store.set({ pageFolded: true }))
  const said = '种子已固定，结果会一样\n预计约 8 秒，US$0.50'
  expect([button()!['aria-disabled'], button()!['data-tip'], button()!['aria-description']]).toEqual([true, said, said])
})

const lost = (more: Partial<OpenRequest> = {}): OpenRequest => ({
  ...{ id: 'r1', title: '局部重绘', node: 'p', kind: 'steps', step: 's', platform: '云平台', at: 1, status: 'lost', reconnects: true },
  ...more,
})
const LATER = [paint({ text: '金色' }), paint({ text: '银色' }, 't')]
const BEHIND = [paint({ text: '金色' }, 'r'), paint({ text: '银色' })]
/** The step a run stopped on, as it was then. */
const STOPPED = { id: 's', input: asset('a'), call: callOf(paint({ text: '金色' })) }
const onStep: RunState = { node: 'p', state: 'running', kind: 'steps', progress: 0.5, preview: 2, step: { id: 's', index: 0, count: 1 } }
it.each<[string, string, Setup]>([
  ['a step whose job was lost', '重新连接', { requests: [lost()] }],
  ['a step whose job is done and paid for', '取回结果', { requests: [lost({ unfetched: true })] }],
  ['a step after the one whose job was lost', '重新连接', { steps: LATER, state: 't', requests: [lost()] }],
])('the button of %s waits for that with %s, and orders and prices nothing', async (_, word, setup) => {
  const wait = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page, store, later, button } = await open({ checks: [check(PRICED), { ...check(PRICED), id: 't' }], ...setup })
  expect([page.text().includes('预计花费'), JSON.stringify(button() ?? '').includes('US$')]).toEqual([false, false])
  await page.click(word)
  await later()
  expect(wait).toHaveBeenCalledWith('r1')
  expect(run).not.toHaveBeenCalled()
  expect(button()!['data-tip']).toMatch(/不会再次计费/)
  // Once it is let go of, the button orders again.
  await page.settle(() => store.set({ openRequests: [] }))
  expect(page.text()).not.toContain(word)
})

it.each<[string, string, number[]]>([
  ['waits for the lost job of a step before it', 's', [1, 0]],
  ['orders its own anew, whose lost job was of other words', 't', [0, 1]],
])('the button pressed right after a key %s', async (_, step, calls) => {
  executed().mockResolvedValue({ ok: true, rev: 0, result: null })
  const wait = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page, later } = await open({ steps: LATER, state: 't', requests: [lost({ step })], checks: [check(), check({ id: 't' })] })
  await page.type('提示词', '雪山')
  await page.fire('click', 'edit-action')
  await later()
  expect([wait.mock.calls.length, run.mock.calls.length]).toEqual(calls)
})

it('says that a step before it failed over the button that waits for its lost job', async () => {
  const run = failed({ step: STOPPED, message: '连接中断' })
  const { page } = await open({ steps: LATER, state: 't', requests: [lost()], run, checks: [check(), check({ id: 't' })] })
  expect(page.text()).toContain('「局部重绘」失败：连接中断')
  expect(page.said()).toEqual(expect.arrayContaining(['查看', '重新连接']))
})

it('says quietly that a step before it was interrupted, on its card of the row too, and of no failure', async () => {
  const run = failed({ step: STOPPED, message: '已中断：应用关闭时还在生成', interrupted: true })
  const { page } = await open({ steps: LATER, state: 't', run, checks: [check(), check({ id: 't' })] })
  expect(page.text()).toContain('「局部重绘」已中断：应用关闭时还在生成')
  expect([page.text().includes('失败'), page.said().includes('已中断 局部重绘：金色'), page.styleOf('edit-reason bad')]).toEqual([
    false,
    true,
    undefined,
  ])
})

it('says why a lost job cannot be waited for while its platform’s plugin is off', async () => {
  const { button } = await open({ checks: [check()], requests: [lost({ away: true })] })
  expect(button()).toMatchObject({ 'aria-disabled': true, 'data-tip': '已停用：「云平台」插件没有在运行' })
})

it('names the button of 原图 by what it does for a job that was lost, at no price', async () => {
  const { step: _step, ...making } = lost({ kind: 'generate' })
  const { page } = await open({ state: null, made: true, requests: [making] })
  expect([page.text().includes('重新连接'), page.text().includes('重新生成'), page.text().includes('预计花费')]).toEqual([
    true,
    false,
    false,
  ])
})

it.each<[string, object, OpenRequest[], boolean]>([
  ['has nothing left of', { code: 'expired' }, [], true],
  ['may have charged for', { request: 'r1' }, [{ id: 'r1', title: '局部重绘', node: 'p', kind: 'steps', at: 1, status: 'unknown' }], true],
  ['charged for, once that was taken off the list', { request: 'r1' }, [], true],
  ['made nothing of', { request: 'r1' }, [{ id: 'r1', title: '局部重绘', node: 'p', kind: 'steps', at: 1, status: 'failed' }], false],
  ['never had', {}, [], false],
])('says that a press pays again for what the platform %s, on the button and 全部更新', async (_, how, requests, again) => {
  const { page, button } = await open({ checks: [check(PRICED)], run: failed({ step: STOPPED, ...how }), requests })
  const update = page.tagged('button').find((b) => b.class === 'states-update')
  expect([button(), update].map((b) => String(b!['data-tip']).includes('提交新的任务，会再次计费'))).toEqual([again, again])
})

const usd = (amount: number) => ({ amount, currency: 'USD' })
const fal: NamedPlace = {
  backend: 'fal',
  name: 'fal',
  model: 'm',
  tier: 'high',
  card: { output: 'image', model: 'm', tier: '', width: 512, height: 512, duration: 5 },
  paid: { cost: usd(0.04) },
}
/** A call on it at a price nobody knows, as a step's check names it. */
const FAL = { task: 'instruct-edit', on: 'fal', model: 'm', platform: 'fal' }
const onFal = { to: 'fal', cost: usd(0.04), places: { 'instruct-edit': fal } }
const WHY = '正在等待 stable-diffusion.cpp 启动'
/** Step `id` waiting for an engine to start, in place of which the person may press fal, for `cost` or a price not known. */
const waits = (id: string, cost?: ReturnType<typeof usd>): StepCheck => ({
  ...check({ id, shown: { 'instruct-edit': null } }),
  waits: { why: WHY, instead: { to: 'fal', ...(cost && { cost }), places: { 'instruct-edit': fal } } },
})
const atFal = (cost: ReturnType<typeof usd>[]) => ({ places: { 'instruct-edit': fal }, cost })
const HOURLY = [{ on: 'far', model: 'm', prices: [{ tier: '', per: 'hour' as const, ...usd(2) }], requests: 1, each: usd(0.04) }]

it('a step whose engine is starting says so on its card and over the button', async () => {
  const { page } = await open({ checks: [waits('s', usd(0.04))] })
  const card = page.tagged('button').find((b) => b.class === 'state-open' && b['data-tip']?.includes(WHY))
  expect([card?.['aria-label'], page.text().replaceAll('\u00a0', ' ').includes(WHY)]).toEqual(['等待引擎 局部重绘：金色', true])
})

it.each([
  ['重绘', 'waits, as the page showed, and goes nowhere that costs', { places: { 'instruct-edit': null }, cost: [] }],
  ['改用 fal · US$0.04', 'goes there, for the price it says', atFal([usd(0.04)])],
])('a run started by %s on a step whose engine is starting %s', async (button, _, shown) => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page } = await open({ checks: [waits('s', usd(0.04))] })
  await page.click(button)
  await page.settle()
  expect(run.mock.calls).toEqual([['p', 's', { shown: { s: shown } }]])
})

it('makes a step of the tool in hand to run it at the paid place pressed in place of the wait', async () => {
  const { page, store, at, later } = await open({ steps: [], state: null, data: SEEDED })
  const { execute, run } = kernelOf(store)
  vi.mocked(api.checkSteps).mockImplementation((_, options) => Promise.resolve([waits(options!.tool!.step.id, usd(0.04))]))
  await page.settle(() => at()!.do.take(KIND))
  await later()
  await page.click('改用 fal · US$0.04')
  const id = at()!.link!.step.id
  expect([execute.mock.calls.length, run.mock.calls]).toEqual([1, [['p', id, { shown: { [id]: atFal([usd(0.04)]) } }]]])
})

it.each<[string, StepCheck[], string | undefined]>([
  ['the sum of the steps out of date up to it that go there too', [waits('a', usd(0.04)), waits('b', usd(0.04))], '改用 fal · US$0.12'],
  ['the sum with a step before it that costs where it is', [check({ id: 'a', costs: [usd(0.02)] })], '改用 fal · US$0.06'],
  ['its own beside a step before it that is free', [check({ id: 'a' })], '改用 fal · US$0.04'],
  ['that it is not known, where that of a step before it is not', [waits('a')], '改用 fal · 价格未知'],
  ['that it is not known, where only a part of that is', [check({ id: 'a', costs: [usd(0.02)], unpriced: [FAL] })], '改用 fal · 价格未知'],
  ['nothing, where a step before it cannot run', [check({ id: 'a', blocker: '还没有填写指令' })], undefined],
  ['nothing, where a step before it waits and can go nowhere else', [check({ id: 'a', waits: { why: '正在等待插件启动' } })], undefined],
  [
    'both sums, where a step before it costs money of another currency',
    [check({ id: 'a', costs: [{ amount: 0.2, currency: 'CNY' }] })],
    '改用 fal · ¥0.20 + US$0.04',
  ],
])('the button of the paid place on a step that waits says what its press costs: %s', async (_, before, offered) => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const checks = [...before, waits('s', usd(0.04))]
  const { page } = await open({ steps: checks.map(({ id }) => paint({ text: '金色' }, id)), data: SEEDED, checks })
  expect(page.said().find((b) => b.startsWith('改用'))).toBe(offered)
  if (offered) await page.click(offered)
  await page.settle()
  expect(run.mock.calls.map(([id, until]) => [id, until])).toEqual(offered ? [['p', 's']] : [])
})

it.each<[string, Partial<StepCheck>, string]>([
  ['what those cost together', { costs: [usd(0.04)] }, 'US$0.08'],
  ['beside it that a platform tells no price for one of them', { unpriced: [FAL] }, 'US$0.04 + 价格未知'],
])('the buttons that run several steps say %s', async (_, last, price) => {
  const { page, button } = await open({ steps: BEHIND, checks: [check({ id: 'r', costs: [usd(0.04)] }), check(last)] })
  const update = page.said().find((name) => name.startsWith('全部更新'))
  expect([page.text().includes(`预计花费${price}`), button()!['data-tip'], update]).toEqual([
    true,
    expect.stringContaining(`预计${price}`),
    `全部更新${price}`,
  ])
})

it.each<[string, StepCheck[] | 'asked', string | undefined, object | undefined]>([
  ['nothing where no price was shown', 'asked', undefined, undefined],
  ['the price shown', [check({ shown: { 'instruct-edit': fal }, costs: [usd(0.04)] })], undefined, { s: atFal([usd(0.04)]) }],
  [
    'which of the price shown a server charges by the hour, as that moves with every run there',
    [check({ shown: { 'instruct-edit': fal }, costs: [usd(0.04)], hourly: HOURLY })],
    undefined,
    { s: { ...atFal([usd(0.04)]), hourly: HOURLY } },
  ],
  [
    'the price shown, though its words were changed just before the press',
    [check({ shown: { 'instruct-edit': fal }, costs: [usd(0.04)] })],
    '银色',
    { s: atFal([usd(0.04)]) },
  ],
])('the button carries %s', async (_, checks, text, shown) => {
  executed().mockResolvedValue({ ok: true, rev: 0, result: null })
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page, at } = await open({ checks })
  await page.settle(() => void (text !== undefined && at()!.set.now({ text })))
  await page.click('重绘')
  await page.settle()
  expect(run.mock.calls.map(([, , options]) => options?.shown)).toEqual([shown])
})

it.each<[string, Setup]>([
  ['全部更新US$0.04', {}],
  ['重新生成', { state: null, made: true }],
])('%s carries the price it was pressed at, not a dearer one that comes while a mask is still being stored', async (name, setup) => {
  const costing = (amount: number) => [check({ shown: { 'instruct-edit': fal }, costs: [usd(amount)] })]
  const steps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const made = vi.spyOn(api, 'run').mockResolvedValue({})
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.6) })
  const { page, store, later } = await open({ ...setup, checks: costing(0.04) })
  const stored = Promise.withResolvers<void>()
  void endsInEdit({ name: '抠图', card: 'p', place: 'x', store: () => stored.promise })
  const changed = [paint({ text: '四只小船' })]
  await page.click(name)
  vi.mocked(api.checkSteps).mockResolvedValue(costing(0.16))
  const { doc } = store.state
  const node = doc.nodes['p']!
  await page.settle(() => store.set({ doc: { ...doc, nodes: { p: { ...node, params: { ...node.params, steps: changed } } } } }))
  await later()
  expect([page.said().includes('全部更新US$0.16'), steps.mock.calls, made.mock.calls]).toEqual([true, [], []])
  await page.settle(() => stored.resolve())
  await page.settle()
  const carried = [...steps.mock.calls.map(([, , how]) => how?.shown), ...made.mock.calls.map(([, how]) => how?.shown?.['p'])]
  expect(carried).toEqual([{ s: atFal([usd(0.04)]) }])
})

it('重新生成 on 原图 names no price while its edit steps are still checked, and carries none then, so that they stop at theirs', async () => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.6) })
  const { page } = await open({ state: null, made: true, checks: 'asked' })
  const said = page.text().includes('US$')
  await page.click('重新生成')
  await page.settle()
  expect({ said, run: run.mock.calls }).toEqual({ said: false, run: [[['p'], undefined]] })
})

/** Steps `q`, `r`, `s` and `t`, each paid at fal, and what the check of `blocked` says keeps it from running. */
const paidSteps = (blocked?: string) => {
  const ids = ['q', 'r', 's', 't']
  const checks = ids.map((id) => check({ id, shown: { 'instruct-edit': fal }, costs: [usd(0.04)] }))
  const steps = ids.map((id) => paint({ text: '金色' }, id))
  return { steps, checks: checks.map((c) => (c.id === blocked ? { ...c, blocker: '显存不足', cause: 'refused' as const } : c)) }
}
it.each<[string, string, string | undefined, string | undefined, string[]]>([
  ['全部更新US$0.04', 'only the step before the one that cannot run, as its price does', 'r', undefined, ['q']],
  ['全部更新US$0.16', 'every step', undefined, undefined, ['q', 'r', 's', 't']],
  ['重绘', 'the steps up to its own', undefined, undefined, ['q', 'r', 's']],
  ['重绘', 'no price once its words were changed, while a step before it kept it from saying one', 'r', '银色', []],
])('%s carries %s', async (button, _, blocked, text, carried) => {
  executed().mockResolvedValue({ ok: true, rev: 0, result: null })
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page, at } = await open(paidSteps(blocked))
  await page.settle(() => void (text !== undefined && at()!.set.now({ text })))
  await page.click(button)
  await page.settle()
  expect(run.mock.calls.map(([, , how]) => Object.keys(how?.shown ?? {}))).toEqual([carried])
})

it('更新前面的步骤 carries the price it says, of the steps before the one the page is on alone', async () => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const paid = paidSteps()
  const steps = paid.steps.map((s) => (s.id === 's' ? paint({ mask: null }) : s))
  // They change its shape, so that the part to paint cannot be marked before they have run.
  const checks = paid.checks.map((c) => ({ ...c, output: { width: 800, height: 300 } }))
  const { page } = await open({ steps, checks, data: MARKED, hand: true })
  const said = page.text().includes('更新前面的步骤US$0.08')
  await page.click('更新前面的步骤')
  await page.settle()
  expect([said, run.mock.calls.map(([, until, how]) => [until, Object.keys(how?.shown ?? {})])]).toEqual([true, [['r', ['q', 'r']]]])
})

it.each<[string, Partial<StepCheck>, string]>([
  ['more than was shown', { costs: [usd(0.04)] }, '运行前显示的是 US$0.04'],
  ['what nobody knew', { unpriced: [FAL] }, '运行前未显示价格'],
])('a step stopped as it costs %s asks that price of the next press, which pays it', async (_, shown, why) => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const message = `重试将改用「fal」，约 US$0.08。${why}`
  const retry = { to: 'fal', cost: usd(0.08), places: { 'instruct-edit': fal } }
  const { page, button } = await open({
    checks: [check({ shown: { 'instruct-edit': fal }, ...shown })],
    run: failed({ step: STOPPED, message, retry }),
  })
  expect([page.text().includes(message), page.text().includes('预计花费US$0.08'), button()!['data-tip']]).toEqual([
    true,
    true,
    expect.stringMatching(/改用 fal · US\$0\.08\n预计US\$0\.08$/),
  ])
  await page.click('重绘')
  await page.settle()
  expect(run.mock.calls).toEqual([['p', 's', { shown: { s: atFal([usd(0.08)]) } }]])
})

it.each<[string, Setup]>([
  [
    'once its engine did not start',
    { run: failed({ step: STOPPED, message: '「stable-diffusion.cpp」仍在启动：稍后重试', instead: onFal }) },
  ],
  ['while it waits', { run: { ...onStep, waits: { why: WHY, instead: onFal } } as RunState }],
  [
    'while more results of it wait',
    { run: { ...onStep, waits: { why: WHY, instead: onFal } } as RunState, outputs: { s: ran(paint({ text: '金色' })) } },
  ],
])('a run offers the paid place for the step it is on, %s', async (_, setup) => {
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  const { page } = await open({ checks: [check()], ...setup })
  await page.click('改用 fal · US$0.04')
  await page.settle()
  const again = setup.outputs ? { again: true } : {}
  expect(run.mock.calls).toEqual([['p', 's', { ...again, shown: { s: atFal([usd(0.04)]) } }]])
})

it('has the row of states wait for a lost job in place of 全部更新', async () => {
  const wait = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  const { page } = await open({ steps: LATER, state: null, checks: [check(PRICED)], requests: [lost()] })
  expect(page.text()).not.toContain('全部更新')
  await page.click('重新连接')
  expect(wait).toHaveBeenCalledWith('r1')
})

it('says what updating the steps before costs beside it', async () => {
  const { page } = await open({
    steps: [paint({ text: '金色' }, 'r'), paint({ mask: null })],
    data: MARKED,
    hand: true,
    checks: [{ ...check({ ...PRICED, output: { width: 800, height: 300 } }), id: 'r' }, check()],
  })
  expect(page.text()).toContain('更新前面的步骤US$0.50')
})

it.each<[string, Setup, boolean]>([
  ['with it in hand', { steps: BEHIND, hand: true }, true],
  ['with it looked at', { steps: BEHIND }, true],
  ['not where the picture it is on is there', { steps: [paint({ text: '银色' })] }, false],
  ['not of one that is run by its button', { steps: BEHIND, data: { settings: { seed: { type: 'seed' } } } }, false],
])('says why a change of a step that works at once does not show yet, and what helps: %s', async (_, setup, said) => {
  const { page } = await open({ ...setup, checks: [{ ...check(PRICED), id: 'r' }, check()] })
  expect(page.text().includes('先运行前面的步骤，才能预览更新前面的步骤US$0.50')).toBe(said)
  expect(page.text().includes('才能预览')).toBe(said)
})

it('shows queued work and offers one stop action', async () => {
  const { page } = await open({ checks: [check()], run: { node: 'p', state: 'queued', kind: 'steps' } })
  expect(page.text()).toContain('排队中')
  expect(page.said().filter((name) => name === '取消排队')).toHaveLength(1)
})

it('offers to restart an engine that does not answer the stop', async () => {
  const restarted = vi.spyOn(api, 'restartEngine').mockResolvedValue(undefined)
  const run = { node: 'p', state: 'running', kind: 'steps', progress: 0.5, stopping: true, unanswered: true } as const
  const { page } = await open({ checks: [check()], run })
  expect(page.text()).toContain('引擎还没有停止')
  await page.click('重新启动引擎')
  expect(restarted).toHaveBeenCalledOnce()
})

it('stops no run by the end of the double click that started it', async () => {
  const stop = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const { page, store, later } = await open({ checks: [check()] })
  await page.settle(() => store.set({ runs: new Map([['p', onStep]]) }))
  await page.click('停止')
  await later()
  await later()
  expect(stop).not.toHaveBeenCalled()
  // One click of several in a row, which count up for the browser.
  await page.fire('click', 'quiet', { detail: 2 })
  expect(stop).toHaveBeenCalledOnce()
})

it('lists no results of a tool that works at once, whose strip would push the sliders down', async () => {
  const step = paint({ text: '金色' })
  const results = { ...ran(step), variants: [ran(step), ran(step, 'c')] }
  const shown = async (data: object) => {
    const { page } = await open({ steps: [step], data, outputs: { s: results }, checks: [check()] })
    return page.said().includes('结果 2')
  }
  expect([await shown({}), await shown({ settings: { text: { type: 'text' }, seed: { type: 'seed' } } })]).toEqual([false, true])
})

it('lets a run held after a restart go on, or leave the queue', async () => {
  const go = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const cost = { amount: 0.04, currency: 'USD' }
  const steps = { s: { places: {}, cost: [cost] } }
  const { page } = await open({
    checks: [check()],
    run: { node: 'p', state: 'queued', kind: 'steps', paused: true, cost, asks: { steps } },
  })
  expect(page.said()).toContain('取消')
  await page.click('继续 · US$0.04')
  expect(go).toHaveBeenCalledWith(['p'], { shown: { p: steps } })
})

it('updates a running step’s progress without laying out the canvas again', async () => {
  const { page, store, laidOut } = await open({ checks: [check()], run: onStep })
  const before = laidOut()
  const next: RunState = { ...onStep, progress: 0.73, preview: 3, step: { id: 's', index: 0, count: 1 } }
  await page.settle(() => store.set({ runs: new Map([['p', next]]) }))
  expect(page.text()).toContain('进度73%')
  expect(laidOut()).toBe(before)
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
  const { page } = await open({ checks: [check()], run })
  expect(page.text()).toContain('还需约 12 秒')
  expect(page.text()).toContain('进度37%')
  expect(page.said().filter((name) => name === '停止')).toHaveLength(1)
})

const onPicture: RunState = { node: 'p', state: 'running', kind: 'generate', progress: 0.5, preview: 2 }
it.each<[string, string | null, RunState, string, boolean]>([
  ['a step while 原图 is looked at', null, onStep, '50% 局部重绘：金色', false],
  ['the step looked at', 's', onStep, '50% 局部重绘：金色', true],
  ['原图 while a step is looked at', 's', onPicture, '50% 原图', false],
  ['原图, looked at', null, onPicture, '50% 原图', true],
])('shows what is being made in its own card, and over the picture only when it is looked at: %s', async (_, state, run, card, over) => {
  const { page, at } = await open({ state, run, made: true, outputs: { s: ran(paint({ text: '金色' })) }, checks: [check()] })
  const faces = page.tagged('img').filter((i) => i.src?.includes('previews/'))
  expect(page.said()).toContain(card)
  expect(faces).toHaveLength(1)
  expect(at()!.making !== undefined).toBe(over)
})

const SEEDED = {
  defaults: { text: '', strength: 1, seed: null },
  settings: {
    text: { type: 'text', title: '提示词' },
    strength: { type: 'number', title: '重绘幅度', min: 0, max: 1 },
    seed: { type: 'seed' },
  },
}

/** The kernel's part for picture `p` of `store`: what is set of a tool is a draft of the person's until it is run. */
function kernelOf(store: Store) {
  const change = (step: Step | null, more: object = {}) => {
    const { doc } = store.state
    const node = doc.nodes['p']!
    const params = { ...node.params, steps: step ? [step] : [], ...more }
    store.set({ doc: { ...doc, nodes: { ...doc.nodes, p: { ...node, params } } } })
  }
  const execute = vi.spyOn(api, 'execute').mockImplementation((sent) => {
    const { step, steps: [only] = [step] } = sent.args as { step: Step; steps?: Step[] }
    change(only ?? null)
    return Promise.resolve({ ok: true, rev: 0, result: null })
  })
  const run = vi.spyOn(api, 'runSteps').mockImplementation((_, step) => {
    store.set({ runs: new Map([['p', { ...onStep, step: { id: step!, index: 0, count: 1 } } as RunState]]) })
    return Promise.resolve()
  })
  /** The run under way ends, having made a picture of `step`, with a `note` on it. */
  const made = (step: Step, note?: string) => {
    const result = ran(step)
    change(step, { outputs: { [step.id]: { ...result, made: { ...result.made, ...(note && { note }) } } } })
    store.set({ runs: new Map() })
  }
  return { change, made, execute, run, step: () => readImage(store.state.doc.nodes['p'])!.steps[0]! }
}

const TOOLS = [...basic.contributes.editSteps, ...background.contributes.editSteps, ...instruct.contributes.editSteps]
const crop = TOOLS.find((tool) => tool.id === 'crop')!
const recolor = TOOLS.find((tool) => tool.id === 'recolor')!
const colored = paint({ mask: asset('d'), color: '#d64c46' })

it('只改颜色 runs the first stored stroke without a model and shows the result under the brush, with the input behind 对比', async () => {
  const { page, store, at, later, kernel, stroke, files } = await painting(undefined, { data: recolor, models: [], rev: 0 })
  const history = busOf(store)
  const missing = '在图上涂出要改色的部分'
  vi.mocked(api.checkSteps).mockImplementation((_, about) => {
    const step = about?.tool?.step ?? readImage(store.state.doc.nodes['p'])?.steps[0]
    return Promise.resolve(step ? [check({ id: step.id, ...(!step.settings['mask'] && { blocker: missing }) })] : [])
  })
  await later()
  expect(page.text()).toContain(missing)
  expect(page.valueOf('目标颜色')).toBe('#d64c46')
  await stroke()
  expect(kernel.run).not.toHaveBeenCalled()
  await page.settle(() => files[0]!.resolve(asset('d')))
  await later()
  await later()
  const step = kernel.step()
  expect([step.on, step.settings, kernel.run.mock.calls]).toEqual([true, colored.settings, [['p', step.id, { free: true }]]])
  await page.settle(() => history.end('b'))
  expect([store.state.edited?.asset, at()!.hand?.id, page.said().includes('完成')]).toEqual([asset('b'), step.id, true])
  await page.type('目标颜色', '#1166cc')
  await later()
  expect([kernel.step().settings, kernel.run.mock.calls.slice(1)]).toEqual([
    { mask: asset('d'), color: '#1166CC' },
    [['p', step.id, { free: true }]],
  ])
  await page.settle(() => history.end('c'))
  expect(store.state.edited?.asset).toBe(asset('c'))
  await page.settle(() => void at()!.do.compare(0))
  expect([store.state.edited?.asset, at()!.held]).toEqual([asset('a'), '上一步：原图'])
})

it('a colour pick previews its last colour, reopens and undoes without losing the mask', async () => {
  const { page, store, at, later } = await open({
    data: recolor,
    steps: [colored],
    outputs: { s: ran(colored) },
    checks: [check()],
    run: onStep,
    rev: 0,
  })
  const { run } = kernelOf(store)
  const history = busOf(store)
  await page.type('目标颜色', '#1188aa')
  await later()
  await page.type('目标颜色', '#22bb44')
  await later()
  expect(run).not.toHaveBeenCalled()
  await page.settle(() => store.set({ runs: new Map() }))
  expect([run.mock.calls, at()!.link?.step.settings]).toEqual([[['p', 's', { free: true }]], { mask: asset('d'), color: '#22BB44' }])
  await page.settle(() => history.end('c'))
  await page.click('原图')
  await page.click('只改颜色')
  await page.click('修改')
  expect([page.valueOf('目标颜色'), store.state.edited?.asset, at()!.at.marks]).toEqual(['#22BB44', asset('c'), 'ways'])
  await page.settle(() => void history.undo())
  expect(at()!.link?.step.settings).toEqual(colored.settings)
})

it('清除 drops the old preview and runs nothing until undo restores the colour whose check it interrupted', async () => {
  const { page, store, later } = await open({ data: recolor, steps: [colored], outputs: { s: ran(colored) }, hand: true, rev: 0 })
  const kernel = kernelOf(store)
  const history = busOf(store)
  const answer = Promise.withResolvers<StepCheck[]>()
  vi.mocked(api.checkSteps).mockReturnValue(answer.promise)
  await page.type('目标颜色', '#224488')
  await later()
  await page.click('清除')
  await page.settle(() => answer.resolve([check()]))
  await later()
  expect([kernel.step().settings, store.state.edited?.asset, kernel.run.mock.calls]).toEqual([
    { mask: null, color: '#224488' },
    asset('a'),
    [],
  ])
  expect(page.text()).toContain('在图上涂出要改色的部分')
  await page.settle(() => void history.undo())
  expect([page.valueOf('目标颜色'), store.state.edited?.asset]).toEqual(['#224488', asset('a')])
  await later()
  expect(kernel.run.mock.calls).toEqual([['p', 's', { free: true }]])
  await page.settle(() => history.end('c'))
  await later()
  expect([store.state.edited?.asset, kernel.run.mock.calls.length]).toEqual([asset('c'), 1])
})

it('a first stroke checked as empty stays a draft and leaves the picture free for another step', async () => {
  const { page, later, kernel, stroke, files } = await painting(undefined, { data: recolor })
  vi.mocked(api.checkSteps).mockImplementation((_, about) =>
    Promise.resolve(about?.tool ? [check({ id: about.tool.step.id, blocker: '在图上涂出要改色的部分' })] : []),
  )
  await stroke()
  await page.settle(() => files[0]!.resolve(asset('d')))
  await later()
  expect(page.text()).toContain('在图上涂出要改色的部分')
  expect([kernel.step().on, page.saidIn('states-cards'), kernel.run.mock.calls]).toEqual([false, ['原图'], []])
  await page.click('原图')
  expect(page.text()).not.toContain('全部更新')
})

it('a masked draft waits for the paid step before it and then previews on the new input for free', async () => {
  const before = { ...paint({ text: '灯塔' }, 'r'), kind: OTHER }
  const { page, at, store, later } = await open({ state: 'r', steps: [before], data: recolor, other: SEEDED, rev: 0 })
  const { run } = kernelOf(store)
  const history = busOf(store)
  vi.mocked(api.checkSteps).mockImplementation((_, about) => {
    const next = about?.tool?.step ?? readImage(store.state.doc.nodes['p'])?.steps[1]
    return Promise.resolve([check({ ...PRICED, id: 'r' }), ...(next ? [check({ id: next.id })] : [])])
  })
  await page.settle(() => at()!.do.take(KIND))
  const step = at()!.hand!.id
  await page.settle(() => at()!.set.now({ mask: asset('d') }, { mask: null }, asset('a')))
  await page.type('目标颜色', '#224488')
  await later()
  expect([at()!.own, run.mock.calls]).toEqual([false, []])
  expect(page.text()).toContain('更新前面的步骤US$0.50')
  await page.click('更新前面的步骤')
  expect(run.mock.calls[0]?.slice(0, 2)).toEqual(['p', 'r'])
  await page.settle(() => history.end('b'))
  await later()
  await later()
  expect(run.mock.calls.slice(1)).toEqual([['p', step, { free: true }]])
  await page.settle(() => history.end('c'))
  expect([at()!.link?.in?.asset, store.state.edited?.asset, page.valueOf('目标颜色')]).toEqual([asset('b'), asset('c'), '#224488'])
})

it('turning a later step off during a colour check leaves the requested preview on the picture', async () => {
  const tail = { ...paint({ text: '灯塔' }, 'tail'), kind: OTHER }
  const { page, store, at, later } = await open({
    steps: [colored, tail],
    data: recolor,
    other: SEEDED,
    outputs: { s: ran(colored) },
    rev: 0,
  })
  const { run } = kernelOf(store)
  const history = busOf(store)
  const answer = Promise.withResolvers<StepCheck[]>()
  vi.mocked(api.checkSteps).mockReturnValueOnce(answer.promise).mockResolvedValue([check()])
  await page.type('目标颜色', '#224488')
  await later()
  expect(store.state.edited?.asset).toBe(asset('a'))
  await page.settle(() => setSteps(store, 'p', [at()!.link!.step, { ...tail, on: false }]))
  await page.settle(() => answer.resolve([check(), check({ id: 'tail' })]))
  await later()
  expect(run.mock.calls).toEqual([['p', 's', { free: true }]])
  await page.settle(() => history.end('c'))
  expect([store.state.edited?.asset, page.valueOf('目标颜色')]).toEqual([asset('c'), '#224488'])
})

it.each([
  ['leaving the tool and reopening its draft', false],
  ['opening another project with the same card', true],
] as const)('%s while a mask is being checked does not activate it', async (_, switchProject) => {
  const { page, store, at, later } = await open({ steps: [], state: null, data: recolor, rev: 0 })
  const { run } = kernelOf(store)
  busOf(store)
  vi.mocked(api.checkSteps).mockImplementation((_, about) => Promise.resolve(about?.tool ? [check({ id: about.tool.step.id })] : []))
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now(colored.settings))
  if (switchProject) await page.settle(() => store.set({ documentId: 'other' }))
  else {
    await page.click('原图')
    await page.settle(() => at()!.do.take(KIND))
  }
  await later()
  await later()
  expect([at()!.own, run.mock.calls, page.said().includes('改色')]).toEqual([false, [], true])
})

it.each<[string, Partial<StepCheck>]>([
  ['the selection was rubbed out', { blocker: '在图上涂出要改色的部分' }],
  ['it needs a model after all', { runs: [{ model: '重绘', backend: '本机' }] }],
  ['it would cost money', PRICED],
])('a colour pick waits for the new stroke and runs nothing if its check says %s', async (_, checked) => {
  const { page, kernel, stroke, files, later } = await painting(colored, { data: recolor, checks: [check()] })
  await stroke()
  await page.type('目标颜色', '#224488')
  await later()
  vi.mocked(api.checkSteps).mockResolvedValue([check(checked)])
  await page.settle(() => files[0]!.resolve(asset('e')))
  await later()
  expect([kernel.step().settings, kernel.run.mock.calls]).toEqual([{ mask: asset('e'), color: '#224488' }, []])
})

it.each<[string, Setup, string]>([
  ['off', { steps: [{ ...colored, on: false }] }, '已停用'],
  [
    'behind a paid step that needs updating',
    { steps: [{ ...paint({ text: '金色' }, 'r'), kind: OTHER }, colored], other: SEEDED, checks: [check({ ...PRICED, id: 'r' }), check()] },
    '更新前面的步骤US$0.50',
  ],
])('a colour can be set but runs nothing on a step %s', async (_, setup, why) => {
  const { page, store, at, later } = await open({ data: recolor, rev: 0, checks: [check()], ...setup })
  const run = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  busOf(store)
  await page.type('目标颜色', '#2480dd')
  await later()
  expect([at()!.link?.step.settings, run.mock.calls]).toEqual([{ mask: asset('d'), color: '#2480DD' }, []])
  expect(page.text()).toContain(why)
})

it('turns a picture with 裁剪, which stays in hand while its step has not been checked', async () => {
  const { page, store, at, later } = await open({ steps: [], state: null, data: crop })
  const kernel = kernelOf(store)
  vi.mocked(api.checkSteps).mockImplementation((_, about) => Promise.resolve([{ ...FREE, id: about!.tool!.step.id }]))
  await page.settle(() => at()!.do.take(KIND))
  await later()
  await page.click('右转 90°')
  expect([kernel.step().settings['rotate'], at()!.own, page.said().includes('完成')]).toEqual([90, true, true])
})

it.each(TOOLS.map((tool) => [tool.name, tool] as const))(
  'lays the canvas out once for a move of another picture, with %s in hand, just made a step, and a result of it looked at or compared',
  async (_, data) => {
    const { page, store, at, laidOut } = await open({ steps: [], state: null, data })
    const kernel = kernelOf(store)
    vi.mocked(api.checkSteps).mockImplementation((_, about) =>
      about?.tool ? Promise.resolve([{ ...FREE, id: about.tool.step.id }]) : new Promise(() => undefined),
    )
    let x = 0
    const times: number[] = []
    /** Does `next` on the page, then moves another picture, which has arrived where it went before and glides again. */
    const then = async (next: () => void) => {
      await page.settle(next)
      await page.settle(() => void vi.advanceTimersByTime(3000))
      const { doc } = store.state
      const other = { ...doc.nodes['p']!, id: 'q', position: { x: (x += 900), y: 0 } }
      const before = laidOut()
      await page.settle(() => store.set({ doc: { ...doc, nodes: { ...doc.nodes, q: other } } }))
      times.push(laidOut() - before)
    }
    await then(() => undefined)
    await then(() => at()!.do.take(KIND))
    const settings = data.defaults as object as Step['settings']
    const step: Step = { id: at()!.hand!.id, on: true, kind: KIND, version: data.version, settings }
    await then(() => kernel.change({ ...step, on: false, draft: 'owner' }))
    await then(() => kernel.change(step))
    const variants = [ran(step), { ...ran(step, 'c'), width: 300, height: 400 }]
    await then(() => kernel.change(step, { outputs: { [step.id]: { ...variants[0]!, variants } } }))
    await then(() => at()!.do.look(step.id))
    await then(() => at()!.do.peek(asset('c')))
    const peeked = at()!.look.peek?.asset
    await then(() => void at()!.do.compare(0))
    expect([peeked, at()!.at.card, at()!.look.held]).toEqual([asset('c'), step.id, true])
    expect(times).toEqual(times.map(() => 1))
  },
)

it('looks at what a tool made once its run ends, and the tool pressed again works on that, with its settings but no words', async () => {
  const words = { text: { type: 'text', title: '提示词', required: '还没有提示词' } }
  const data = { ...SEEDED, settings: { ...SEEDED.settings, ...words } }
  const { page, store, at } = await open({ steps: [], state: null, data })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色', strength: 0.4 }))
  await page.click('重绘')
  const step = kernel.step()
  expect([at()!.hand?.id, at()!.at.card]).toEqual([step.id, step.id])
  await page.settle(() => kernel.made(step))
  expect([at()!.hand, at()!.at.card]).toEqual([null, step.id])
  await page.settle(() => at()!.do.take(KIND))
  expect(page.focused()).toBe('提示词')
  expect([at()!.at.card, at()!.link?.in?.asset, at()!.link?.step.settings]).toEqual([
    step.id,
    asset('b'),
    { text: '', strength: 0.4, seed: null },
  ])
})

it('a press undone while it runs keeps the tool in hand, whose button brings what the run made back for nothing', async () => {
  const { page, store, at, button } = await open({ steps: [], state: null, data: SEEDED })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色' }))
  await page.click('重绘')
  const { id } = kernel.step()
  const draft: Step = { ...kernel.step(), draft: 'owner' }
  await page.settle(() => kernel.change(draft))
  await page.settle(() => kernel.made(draft))
  expect([at()!.hand?.id, page.text().includes('预计花费免费'), button()!['aria-disabled']]).toEqual([id, true, undefined])
  await page.click('重绘')
  expect([kernel.run.mock.calls.length, at()!.hand, at()!.at.card, kernel.step().draft]).toEqual([1, null, id, undefined])
})

it('puts a tool away once another window of the person’s took its draft’s place, says so, and has its words and mask when taken again', async () => {
  const masked = { defaults: { ...SEEDED.defaults, mask: null }, settings: { ...SEEDED.settings, mask: { type: 'mask' } } }
  const { page, store, at } = await open({ steps: [], state: null, data: masked, other: masked })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色', mask: asset('d') }))
  await page.settle(() => kernel.change({ ...paint({ text: '黄昏', mask: null }, 'other'), kind: OTHER, on: false, draft: 'owner' }))
  const note = '已在另一个窗口修改'
  expect([at()!.hand, page.text().includes(note), kernel.step().id]).toEqual([null, true, 'other'])
  await page.settle(() => at()!.do.take(KIND))
  expect(page.text()).not.toContain(note)
  await page.settle(() => at()!.set.now({ strength: 0.4 }))
  expect(kernel.step().settings).toMatchObject({ text: '金色', strength: 0.4, mask: asset('d') })
})

it('leaves what another window of the person’s sets of a tool alone once the words typed here are undone', async () => {
  const { page, store, at, later } = await open({ steps: [], state: null, data: SEEDED, other: SEEDED })
  const kernel = kernelOf(store)
  const theirs: Step = { ...paint({ text: '黄昏' }, 'theirs'), kind: OTHER, on: false, draft: 'owner' }
  await page.settle(() => at()!.do.take(KIND))
  await page.type('提示词', '金色')
  await later()
  expect(kernel.step().settings['text']).toBe('金色')
  await page.settle(() => kernel.change(null))
  await page.settle(() => kernel.change(theirs))
  await later()
  expect(kernel.step()).toEqual(theirs)
})

it('has a tool left and taken again empty once its words are undone', async () => {
  const { page, store, at } = await open({ steps: [], state: null, data: SEEDED })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => at()!.set.now({ text: '金色' }))
  await page.settle(() => at()!.do.look(null))
  await page.settle(() => at()!.do.take(KIND))
  const words = () => at()!.link?.step.settings['text']
  const before = words()
  await page.settle(() => kernel.change(null))
  expect([before, words()]).toEqual(['金色', ''])
})

/** Version 2 of the plugin, whose step has a model that of version 1 lacks, and what it makes of the words of one. */
const NEWER = { ...SEEDED, version: 2 }
const newer = (text: string) => ({ text, strength: 1, seed: null, model: '' })
it('writes words typed on a step of an older version with the rest as the plugin has it now, though the step was left at once', async () => {
  const { page, store, at, later } = await open({ data: NEWER, checks: [check({ settings: newer('金色') })] })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.set.typed({ text: '银色' }))
  await page.settle(() => at()!.do.look(null))
  await later()
  expect(kernel.step()).toEqual({ ...paint(newer('银色')), version: 2 })
})

it('runs a tool left by an older version of its plugin as the plugin has it now', async () => {
  const draft: Step = { ...paint({ text: '金色' }), on: false, draft: 'owner' }
  const checks = [check({ settings: newer('金色') })]
  const { page, store, at } = await open({ steps: [draft], state: null, data: NEWER, checks })
  const kernel = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.click('重绘')
  expect(kernel.step()).toEqual({ ...paint(newer('金色')), version: 2 })
})

it.each([
  ['inpaint', '', '', false],
  ['inpaint', 'local', '', true],
  ['instruct-edit', 'm', '', false],
  ['instruct-edit', '', 'm', false],
  ['instruct-edit', '', 'local', true],
] as const)('a saved seed fixes the result only if %s takes it (chosen: %s, auto: %s)', async (task, chosen, auto, fixed) => {
  const step = paint({ text: '金色', engine: chosen, seed: 7 })
  const result = ran(step)
  const data = { ...SEEDED, settings: { ...SEEDED.settings, engine: { type: 'model', title: '模型', task } } }
  const model = { backend: 'one', tiers: ['high'], capabilities: [task] }
  const models = [
    { ...model, id: 'm', name: 'M', takes: ['prompt', 'size'] },
    { ...model, id: 'local', name: 'Local', takes: ['seed'] },
  ]
  const shown: NonNullable<StepCheck['shown']> = {}
  if (auto) shown[task] = { model: auto, backend: 'one', name: '本机', tier: 'high', card: recipe }
  const outputs = { s: { ...result, made: { ...result.made, seed: 7 } } }
  const { page, store } = await open({ made: true, steps: [step], data, models, outputs, checks: [check({ shown })] })
  const { run } = kernelOf(store)
  expect(page.said().includes('固定')).toBe(fixed)
  expect(page.text().includes('结果会一样')).toBe(fixed)
  await page.click('重绘')
  expect(run).toHaveBeenCalledTimes(fixed ? 0 : 1)
})

it('asks for another result of a step only where chance may make one', async () => {
  const step = paint({ text: '金色', seed: null })
  const { page, store } = await open({ steps: [step], data: SEEDED, outputs: { s: ran(step) }, checks: [check()] })
  const { run } = kernelOf(store)
  await page.click('重绘')
  expect(run.mock.calls).toEqual([['p', 's', { again: true }]])
})

it('makes one step of a button pressed twice before the first press is answered', async () => {
  const { page, store, at } = await open({ steps: [], state: null, data: SEEDED })
  const { execute, run } = kernelOf(store)
  await page.settle(() => at()!.do.take(KIND))
  await page.settle(() => void [at()!.do.run(), at()!.do.run()])
  expect([execute.mock.calls.length, run.mock.calls.length]).toEqual([1, 1])
})

it('keeps what is being made off the state held up to compare', async () => {
  const { page, at } = await open({ run: onStep, outputs: { s: ran(paint({ text: '金色' })) }, checks: [check()] })
  await page.settle(() => void at()!.do.compare(0))
  expect([at()!.held, at()!.making]).toEqual(['上一步：原图', undefined])
})

it('names the state held up in the corner of the picture, though its page begins below the window’s top', () => {
  const page = mount(<HeldName view={new View()} at={() => ({ x: 164, y: 112 })} name="原图" />)
  expect(page.styleOf('edit-held')).toMatchObject({ '--x': '164px', '--y': '64px' })
})

it('brings the card of the state looked at back to the middle of a row that gets another width', async () => {
  const sized: (() => void)[] = []
  const row = { clientWidth: 0, scrollTo: vi.fn() }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(told: () => void) {
        sized.push(told)
      }
      observe(el: { childNodes: object[] }) {
        Object.assign(el, row)
        Object.defineProperty(el, 'clientWidth', { get: () => row.clientWidth })
        Object.assign(el.childNodes.at(-1)!, { offsetLeft: 500, offsetWidth: 84 })
      }
      disconnect = () => undefined
    },
  )
  await open({ checks: [check()] })
  for (const width of [600, 400]) {
    row.clientWidth = width
    for (const told of sized) told()
  }
  expect(row.scrollTo.mock.calls).toEqual([[{ left: 242 }], [{ left: 342 }]])
})

it('does not put a generation failure on an edit step', async () => {
  const { page } = await open({ checks: [check()], run: failed({ kind: 'generate', message: '生成失败' }) })
  expect(page.text()).not.toContain('生成失败')
})

const mask = (x0: number, y0: number, x1: number, y1: number) =>
  Uint8Array.from({ length: 64 * 64 * 4 }, (_, i) => {
    const [x, y] = [(i >> 2) % 64, i >> 8]
    return x >= x0 && x < x1 && y >= y0 && y < y1 ? 255 : 0
  })

it('finds the marked part of a mask, and none in an empty one', () => {
  expect(markedPart(mask(16, 32, 32, 48))).toEqual({ x: 0.25, y: 0.5, w: 0.25, h: 0.25 })
  expect(markedPart(mask(0, 0, 0, 0))).toBeNull()
})

it.each([
  ['in the middle', { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }],
  ['in a corner', { x: 0, y: 0.9, w: 0.1, h: 0.1 }],
  ['over nearly all of it', { x: 0, y: 0.05, w: 1, h: 0.9 }],
])('a result marked %s shows that part in the tile’s shape, within the picture', (_, part) => {
  const size = { width: 1600, height: 900 }
  const { x, y, w, h } = tilePart(part, size)
  expect((w * size.width) / (h * size.height)).toBeCloseTo(74 / 60)
  expect(Math.min(x, y, 1 - x - w, 1 - y - h)).toBeGreaterThanOrEqual(-1e-9)
  // As much of the part as fits: all of it, unless the tile's shape is not the picture's.
  expect(Math.max(0, x - part.x)).toBeLessThanOrEqual(Math.max(0, part.w - w) / 2 + 1e-9)
})

it('has the lines of the picture’s shot to read when a tool that reads aloud is taken', async () => {
  const other = { needs: ['text-to-speech'], defaults: { text: '' }, settings: { text: { type: 'text', title: '朗读文字' } } }
  const { page, store, at } = await open({ state: null, other })
  const { p } = store.state.doc.nodes
  const said = storyOf('s1', '船离岸', { sound: '林夏：还有船吗\n陈伯：（低声）没有了' })
  await page.settle(() => store.set({ doc: { nodes: { p: { ...p!, params: { ...p!.params, shotId: 's1' } }, ...said }, edges: {} } }))
  await page.settle(() => at()!.do.take(OTHER))
  expect(page.valueOf('朗读文字')).toBe('还有船吗\n没有了')
})

it.each<[string, string | null, object]>([
  ['the picture as made', null, { step: null, asset: asset('a') }],
  ['a step before the last', 's', { step: 's', asset: asset('b') }],
  // It shows what it reads.
  ['a step that has not run', 'u', { step: 't', asset: asset('c') }],
])('exports the state its page looks at, whatever is in use: %s', async (_, state, named) => {
  vi.mocked(openDelivery).mockClear()
  const steps = ['s', 't', 'u'].map((id) => paint({ text: id }, id))
  const second = { ...ran(steps[1]!, 'c'), made: { input: asset('b'), step: callOf(steps[1]!) } }
  const { page, store } = await open({ steps, outputs: { s: ran(steps[0]!), t: second }, state })
  await page.click('导出图片')
  const picks = [{ node: 'p', state: named }]
  expect(vi.mocked(openDelivery).mock.calls.map((call) => call.slice(0, 3))).toEqual([[store, 'export', { picks }]])
})
