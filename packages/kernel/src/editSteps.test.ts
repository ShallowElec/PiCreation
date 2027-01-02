import { mkdtempSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Cost, EditStepContribution, Made, StepCall, StepMade } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { Backends, ModelMissing, Starting, type BackendCalls, type RunProgress } from './backend'
import { nothing } from './backendCatalog'
import { codec, writePicture } from './codec'
import { Contributions } from './contributions'
import {
  EditSteps,
  type ContributedStep,
  type EditStepsDeps,
  type NotedMade,
  type StepHooks,
  type StepInput,
  type StepInvoke,
} from './editSteps'
import { runFailure } from './gpu/fixes'
import { requestKey } from './paid'
import type { StepRunScope } from './plugin-host/protocol'
import { PluginError, type InvokeOptions } from './pluginHost'
import { RequestFolders } from './requestFolders'
import { PluginGone, RunFailure, Unwatched, type Aside, type RunOrigin } from './runs'
import type { LedgerEntry } from './ledger'
import { STRUCK_REASON, type GpuState } from './shared/api'
import type { AskAnswer, AskRequest } from './shared/ask'
import { defaultRecipe } from './shared/image'
import { offerSchema, placesShown, type Offer } from './shared/places'
import { UNKNOWN } from './shared/reason'
import { NOTHING, SpendGate, type Estimate, type Spending } from './spend'
import type { StepCause, Unpriced } from './shared/steps'

const PLUGIN = 'acme.steps'
/** The project's assets: the picture edited, a mask, one that marks nothing and another picture, 8×6 each. */
const ROOT = mkdtempSync(join(tmpdir(), 'picreation-steps-test-'))
const MASK = `${'a'.repeat(64)}.png`
const BLACK = `${'b'.repeat(64)}.png`
const picture = { width: 8, height: 6, data: new Uint8Array(8 * 6 * 4).fill(255) }

let requests: RequestFolders

beforeAll(async () => {
  await Promise.all(['base.png', MASK, 'other.png'].map((name) => writePicture(picture, join(ROOT, name))))
  await writePicture({ ...picture, data: picture.data.map((_, i) => (i % 4 < 3 ? 0 : 255)) }, join(ROOT, BLACK))
  requests = await RequestFolders.create()
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(() => Promise.all([rm(ROOT, { recursive: true, force: true }), requests.close()]))
const recipe = defaultRecipe(
  { model: 'm', tier: 'high', width: 1024, height: 768, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  '灯塔',
)

/** A step of version 2 with a required mask, whose strength migrated from a percentage at version 1. */
const CUT: EditStepContribution = {
  id: 'cut',
  name: '抠图',
  hue: 10,
  version: 2,
  media: ['image'],
  needs: [],
  settings: {
    mask: { type: 'mask', title: '区域', required: '尚未选择区域' },
    strength: { type: 'number', title: '强度', min: 0, max: 1 },
  },
  defaults: { mask: null, strength: 0.5 },
}
/** A step that edits videos only, at the same version as CUT so the steps of `step` can name it. */
const CLIP: EditStepContribution = {
  id: 'clip',
  name: '剪切',
  hue: 30,
  version: 2,
  media: ['video'],
  needs: [],
  settings: {},
  defaults: {},
}

/** A step that redraws what its words say with a model it may choose. */
const REDO: EditStepContribution = {
  id: 'redo',
  name: '重画',
  hue: 50,
  version: 2,
  media: ['image'],
  needs: [],
  settings: {
    mask: { type: 'mask', title: '区域' },
    text: { type: 'text', title: '提示词', required: '还没有提示词' },
    count: { type: 'count', title: '数量', max: 4 },
    model: { type: 'model', title: '模型', task: 'inpaint' },
  },
  defaults: { mask: null, text: '', count: 1, model: '' },
}

/** One that may draw with the picture's words, but on a model that takes no mask needs its own. */
const PAINT: EditStepContribution = {
  ...REDO,
  id: 'paint',
  settings: { ...REDO.settings, text: { type: 'text', title: '提示词', unmasked: { placeholder: '画什么', required: '写下要画什么' } } },
}
/** How such a model is shown what to redraw. */
const SHOWN = { redraw: { as: 'fill' as const, colour: '#ff00ff', words: 'Paint {prompt}.' } }

/** ComfyUI holds 3 GB of the graphics card's memory. */
const GPU: GpuState = {
  devices: [],
  holders: [{ plugin: 'picreation.backend-comfyui', name: 'ComfyUI', bytes: 3 * 2 ** 30, busy: false }],
  others: [],
  pressure: 'high',
}

type Handler = (args: unknown[], options?: InvokeOptions) => unknown

/**
 * Runner methods by `<step>.<method>`. As with a plugin's process, a cancelled call settles only when the method
 * answers, so a method that never does keeps the call open.
 */
function invoker(handlers: Record<string, Handler>): StepInvoke {
  return async (_, step, method, args, options) => {
    const handler = handlers[`${step}.${method}`]
    if (!handler) throw new Error(`插件没有提供 editStep:${step}`)
    return handler(args, options)
  }
}

/** A budget gate that lets every spend through, as the person's with no budget. */
const NO_BUDGET: EditStepsDeps['spend'] = {
  run: async (request) => {
    if (request.kind === 'spend') await request.spend()
    return {}
  },
}

/**
 * A budget gate with a budget of `budget` USD, whose questions get `answer`, over a project where nothing runs, or the
 * steps of picture a do that would cost `going` now.
 */
function budgeted(budget: number | null, answer: AskAnswer['action'], going?: Estimate) {
  const asked: AskRequest[] = []
  const entries: LedgerEntry[] = []
  const project: Spending = {
    bus: { document: { nodes: {}, edges: {} } },
    runs: {
      states: () => (going ? [{ node: 'a', state: 'running', kind: 'steps', progress: 0 }] : []),
      origin: () => undefined,
      agreed: () => undefined,
    },
    ledger: {
      total: () => entries.flatMap((e) => e.cost),
      spentBy: () => [],
      outsideRuns: () => [],
      add: async (entry) => void entries.push(entry),
    },
    job: () => 'nothing runs',
    estimate: async () => going ?? NOTHING,
    priceable: async () => undefined,
    charged: () => [],
    lostJob: () => undefined,
    othersJobs: () => [],
    openCosts: () => [],
    generate: () => {},
    runSteps: () => {},
    continueRuns: () => {},
  }
  const gate = new SpendGate({
    session: () => project,
    budget: () => (budget === null ? null : { amount: budget, currency: 'USD' }),
    agreed: () => true,
    ask: async (request) => {
      asked.push(request)
      return answer === 'accept' ? { action: answer, values: {} } : { action: answer }
    },
    warn: (message) => expect.fail(message),
  })
  return { gate, asked, entries }
}

/**
 * Plans the step's output at its input's size, with no engine calls, unless `handlers` say otherwise; the engine calls
 * a run makes go through `spend`.
 */
function editSteps(
  handlers: Record<string, Handler>,
  backends: Partial<EditStepsDeps['backends']> = {},
  spend: EditStepsDeps['spend'] = NO_BUDGET,
  enabled = true,
  assetPath: EditStepsDeps['assetPath'] = async (asset) => join(ROOT, asset),
): EditSteps {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const manifest = {
    schemaVersion: 2 as const,
    id: PLUGIN,
    version: '1.0.0',
    name: 'Acme',
    engines: { '@picreation/plugin-api': '^0.7.0' },
    contributes: { editSteps: [CUT, CLIP, REDO, PAINT] },
  }
  contributions.rebuild([{ manifest, builtIn: false, enabled }])
  const plan: Handler = ([call]) => ({
    output: { width: (call as StepCall).input.width, height: (call as StepCall).input.height },
    calls: [],
  })
  return new EditSteps({
    contributions,
    invoke: invoker({ 'cut.plan': plan, ...handlers }),
    backends: {
      checkTask: async () => ({ ok: true }),
      priceable: async () => undefined,
      modelOf: () => undefined,
      producer: () => 'PiCreation',
      ...backends,
    } as EditStepsDeps['backends'],
    codec,
    assetPath,
    requests,
    spend,
    failure: (error) => runFailure(error, { settings: [], gpu: GPU }),
  })
}

const onFal: Offer = { to: 'fal', cost: { amount: 0.04, currency: 'USD' }, places: {} }

const step = (id: string, settings: Record<string, unknown> = {}, kind = `${PLUGIN}:cut`): ContributedStep => ({
  id,
  on: true,
  kind,
  version: 2,
  settings: { mask: MASK, strength: 0.5, ...settings },
})
/** The person at the page, who starts a run of edit steps there. */
const PERSON: RunOrigin = { actor: 'user' }
const pay: StepHooks['pay'] = () => () => Promise.reject(new Error('no request here goes to a platform'))
const input: StepInput = { asset: 'base.png', kind: 'image', width: 1024, height: 768 }
const job = (steps: ContributedStep[]) => ({ node: 'a', input, steps, description: '灯塔', recipe })

/** A run that writes one picture twice its input's width into its folder. */
const doubles: Handler = ([call, scope]) => {
  const { input } = call as StepCall
  const path = join((scope as StepRunScope).dir, 'out.png')
  return { outputs: [{ path, kind: 'image', width: input.width * 2, height: input.height }] }
}
/** Stores each step's output as the asset `<step id>.png`. */
const storing = () =>
  vi.fn(async (s: ContributedStep, made: Pick<StepMade, 'outputs'>, _input: string, _spent: Cost[], _producer?: string) => ({
    asset: `${s.id}.png`,
    kind: 'image' as const,
    width: made.outputs[0]?.width ?? 0,
    height: made.outputs[0]?.height ?? 0,
  }))

describe('EditSteps.settingsProblem', () => {
  it.each<[string, ContributedStep, boolean, string | null]>([
    ['settings that fit', step('s'), true, null],
    ['settings that do not fit', step('s', { strength: 2 }), true, '步骤设置无效：「强度」不能大于 1'],
    ['a required field left empty, which a run asks for', step('s', { mask: null }), true, null],
    ['settings of an older version, which a run migrates', { ...step('s', { strength: 50 }), version: 1 }, true, null],
    ['settings of a step whose plugin is off', step('s', { strength: 2 }), false, null],
    ['settings of a step whose plugin is missing', step('s', { strength: 2 }, 'gone.plugin:cut'), true, null],
  ])('saves %s, or says why not', (_, s, enabled, problem) => {
    expect(editSteps({}, {}, NO_BUDGET, enabled).settingsProblem(s)).toBe(problem)
  })
})

describe('EditSteps.check', () => {
  it.each<[string, ContributedStep, Record<string, Handler>, Partial<EditStepsDeps['backends']>, string]>([
    ['whose plugin is missing, naming it', step('s', {}, 'gone.plugin:cut'), {}, {}, '插件「gone.plugin」未安装'],
    ['whose settings are not valid', step('s', { strength: 2 }), {}, {}, '步骤设置无效：「强度」不能大于 1'],
    ['whose required field is empty', step('s', { mask: null }), {}, {}, '尚未选择区域'],
    ['whose required mask marks nothing', step('s', { mask: BLACK }), {}, {}, '尚未选择区域'],
    ['that edits videos, on a picture', step('s', {}, `${PLUGIN}:clip`), {}, {}, '这一步不能用于图片'],
    ['by its plan', step('s'), { 'cut.plan': () => ({ blocker: '区域太小', output: { width: 1, height: 1 }, calls: [] }) }, {}, '区域太小'],
    [
      'when no backend offers a task its plan needs',
      step('s'),
      { 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] }) },
      { checkTask: async () => ({ ok: false, reason: '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台' }) },
      '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台',
    ],
  ])('a step %s is blocked with the reason', async (_, s, handlers, backends, blocker) => {
    expect(await editSteps(handlers, backends).check(job([s]))).toMatchObject([{ id: 's', blocker }])
  })

  const denied = Object.assign(new Error("EACCES: permission denied, open 'mask.png'"), { code: 'EACCES' })
  const planned: Handler = () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'image-to-image', width: 1024, height: 768 }] })
  it.each<[string, ContributedStep, Handler, Partial<EditStepsDeps['backends']>, StepCause | undefined]>([
    [
      'the engine refuses',
      step('s'),
      planned,
      { checkRedraw: async () => ({ ok: false, reason: '显存不足：2304×1792 超过 4 MP' }) },
      'refused',
    ],
    [
      'an engine here has still to be set up for its task',
      step('s'),
      () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] }),
      { checkTask: async () => ({ ok: false, reason: '没有能抠图的模型', lacks: 'uninstalled' as const }) },
      'uninstalled',
    ],
    ['it would make a picture past the size cap', step('s'), () => ({ output: { width: 20000, height: 768 }, calls: [] }), {}, 'refused'],
    ['it edits videos, on a picture', step('s', {}, `${PLUGIN}:clip`), planned, {}, 'refused'],
    ['its plugin is missing', step('s', {}, 'gone.plugin:cut'), planned, {}, 'fault'],
    [
      'its plugin throws in plan',
      step('s'),
      () => {
        throw new Error('boom')
      },
      {},
      'fault',
    ],
    [
      'the model it draws on is one nothing offers, as the picture lacks it: neither',
      step('s'),
      planned,
      {
        checkRedraw: async () => {
          throw new ModelMissing('还没有能生成的模型')
        },
      },
      'missing',
    ],
    [
      'its plugin is starting again',
      step('s'),
      () => {
        throw new Starting('正在启动「测试」')
      },
      {},
      'starting',
    ],
    [
      'the engine it draws on is starting',
      step('s'),
      planned,
      {
        checkRedraw: async () => {
          throw new Starting()
        },
      },
      'starting',
    ],
    [
      'an engine that may take its task is starting',
      step('s'),
      () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] }),
      { checkTask: async () => ({ ok: false, reason: '正在启动引擎', starting: true }) },
      'starting',
    ],
    ['its plan says what it lacks', step('s'), () => ({ blocker: '区域太小', output: { width: 1, height: 1 }, calls: [] }), {}, undefined],
    ['a setting is not valid', step('s', { strength: 2 }), planned, {}, undefined],
    ['its required mask marks nothing', step('s', { mask: BLACK }), planned, {}, undefined],
  ])(
    'a step is blocked as a refusal, a fault, a missing model, an engine to install or one to wait for only when %s',
    async (_, s, plan, backends, cause) => {
      const [check] = await editSteps({ 'cut.plan': plan }, backends).check(job([s]))
      expect({ blocked: !!check?.blocker, cause: check?.cause }).toEqual({ blocked: true, cause })
    },
  )

  it.each([
    ['its plugin’s plan', '插件出错：没有读写这个文件或文件夹的权限', {}],
    ['the engine’s check', '没有读写这个文件或文件夹的权限', { checkRedraw: () => Promise.reject(denied) }],
  ])('a step the system keeps from %s says so in words, with the system’s own apart', async (_, blocker, backends) => {
    const plan: Handler = 'checkRedraw' in backends ? planned : () => Promise.reject(denied)
    const checks = await editSteps({ 'cut.plan': plan }, backends).check(job([step('s')]))
    expect(checks).toMatchObject([{ blocker, cause: 'fault', detail: denied.message }])
  })

  it('a step whose plugin is off after its crashes is a fault that says how to start it again, and no more', async () => {
    const plan = () => {
      throw new Error(STRUCK_REASON)
    }
    expect(await editSteps({ 'cut.plan': plan }).check(job([step('s')]))).toMatchObject([{ blocker: STRUCK_REASON, cause: 'fault' }])
  })

  it.each([
    ['a setting it lacks', step('one', { mask: null }), { 'cut.plan': planned }, '先设置「抠图」'],
    [
      'a fault of its plugin',
      step('one'),
      {
        'cut.plan': () => {
          throw new Error('boom')
        },
      },
      '先解决「抠图」的问题',
    ],
  ])('the steps after one held up by %s say they wait on it, by name', async (_, first, handlers, blocker) => {
    const checks = await editSteps(handlers).check(job([first, step('two'), step('three')]))
    expect(checks.slice(1).map((c) => [c.id, c.blocker, c.cause])).toEqual([
      ['two', blocker, 'waiting'],
      ['three', blocker, 'waiting'],
    ])
  })

  it.each([
    ['the picture', 'base.png', ['fault', 'fault']],
    ['a file its settings name', MASK, ['fault', 'waiting']],
  ])('a step says why %s cannot be handed to its plugin', async (_, lost, causes) => {
    const assetPath = async (asset: string) => {
      if (asset === lost) throw new Error('磁盘空间不足，腾出空间后重试')
      return join(ROOT, asset)
    }
    const checks = await editSteps({}, {}, NO_BUDGET, true, assetPath).check(job([step('one'), step('two')]))
    expect(checks[0]?.blocker).toBe('磁盘空间不足，腾出空间后重试')
    expect(checks.map((c) => c.cause)).toEqual(causes)
  })

  it('checks each step with the output the step before it plans', async () => {
    const plan = vi.fn(([call]: unknown[]) => {
      const { width, height } = (call as StepCall).input
      return { output: { width: width * 2, height }, calls: [] }
    })
    const checks = await editSteps({ 'cut.plan': plan }).check(job([step('one'), step('two')]))
    expect(plan.mock.calls.map(([[call]]) => (call as StepCall).input)).toMatchObject([
      { path: join(ROOT, 'base.png'), width: 1024 },
      { path: '', width: 2048 },
    ])
    expect(checks.map((c) => c.output)).toEqual([
      { width: 2048, height: 768 },
      { width: 4096, height: 768 },
    ])
  })

  it('checks a step after one that is up to date from what that made, though that one cannot run any more', async () => {
    const plan = vi.fn(([call]: unknown[]) => ({ output: (call as StepCall).input, calls: [] }))
    const made = new Map([['one', { asset: 'made.png', kind: 'image' as const, width: 2048, height: 768 }]])
    const gone = step('one', {}, 'acme.gone:cut')
    const checks = await editSteps({ 'cut.plan': plan }).check({ ...job([gone, step('two')]), made })
    expect(checks.map((c) => c.cause)).toEqual(['fault', undefined])
    expect((plan.mock.calls[0]![0][0] as StepCall).input).toEqual({
      path: join(ROOT, 'made.png'),
      kind: 'image',
      width: 2048,
      height: 768,
    })
  })

  it('gives as costs the backends’ estimates of the plan’s engine calls, each variant counted', async () => {
    const calls = [
      { task: 'segment', width: 1024, height: 768 },
      { task: 'remove-background', width: 1024, height: 768, count: 2 },
    ]
    const checkTask = vi.fn(async (_: { task: string }) => ({
      ok: true,
      cost: { amount: 0.25, currency: 'USD' },
      runs: { model: 'BiRefNet', backend: 'fal' },
    }))
    const [check] = await editSteps({ 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls }) }, { checkTask }).check(
      job([step('s')]),
    )
    expect(check).toMatchObject({ costs: [{ amount: 0.75, currency: 'USD' }], runs: [{ model: 'BiRefNet', backend: 'fal' }] })
    expect(check?.blocker).toBeUndefined()
    expect(checkTask.mock.calls.map(([call]) => call.task)).toEqual(['segment', 'remove-background'])
  })

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('refuses a plan with an invalid picture count of %s', async (inputPictures) => {
    const output = { width: 8, height: 6 }
    const plan = () => ({ output, calls: [{ task: 'mix', ...output, inputPictures }] })
    expect(await editSteps({ 'cut.plan': plan }).check(job([step('s')]))).toMatchObject([{ cause: 'fault' }])
  })

  const PRICE = { cost: { amount: 0.25, currency: 'USD' }, seconds: 20, runs: { model: 'SDXL', backend: 'fal' } }
  const TOLD = { costs: [{ amount: 0.5, currency: 'USD' }], seconds: 40, runs: [PRICE.runs] }
  /** What `redo` set to `settings` is checked as, its plan `plan` and its model answering `answer`, and with what. */
  async function lacking(settings: object, answer: object, plan: Handler = () => expect.fail('planned without its words')) {
    const checkRedraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkRedraw']>) => ({ ok: true, ...answer }))
    const redo = { ...step('s', {}, `${PLUGIN}:redo`), settings: { mask: null, text: '', count: 2, model: 'x', ...settings } }
    const [check] = await editSteps({ 'redo.plan': plan }, { checkRedraw }).check(job([redo]))
    const [, , size, mask, , on] = checkRedraw.mock.calls[0] ?? []
    return { check, asked: [on?.model, size?.width, mask && 'data' in mask ? mask.width : null] }
  }

  it.each([
    ['on all of the picture', {}, null],
    ['through the mask it has', { mask: MASK }, 1024],
  ])('tells of a step that only lacks its words who would run it and for what, %s', async (_, settings, masked) => {
    const { check, asked } = await lacking(settings, PRICE)
    expect(check).toEqual({ id: 's', blocker: '还没有提示词', ...TOLD })
    expect(asked).toEqual(['x', 1024, masked])
  })

  it('tells the same of a step whose plan says what it lacks', async () => {
    const calls = [{ task: 'inpaint', width: 1024, height: 768, count: 2 }]
    const plan = () => ({ blocker: '原图没有描述', output: { width: 1024, height: 768 }, calls })
    const { check } = await lacking({ text: '雪山' }, PRICE, plan)
    expect(check).toMatchObject({ blocker: '原图没有描述', ...TOLD })
  })

  it('says of a step that lacks its words only that, though its model refuses it as it is', async () => {
    const { check } = await lacking({}, { ok: false, reason: '图片太大', runs: PRICE.runs })
    expect(check).toEqual({ id: 's', blocker: '还没有提示词', costs: [] })
  })

  it.each<[string, () => Promise<object>, StepCause]>([
    ['its picture’s model is one nothing offers', () => Promise.reject(new ModelMissing('还没有能生成的模型')), 'missing'],
    ['its engine has still to be installed', async () => ({ ok: false, reason: '没有能重绘的模型', lacks: 'uninstalled' }), 'uninstalled'],
    ['its model cannot do it', async () => ({ ok: false, reason: '当前模型不能局部重绘' }), 'refused'],
    ['the machine it runs on is out of reach', () => Promise.reject(new Error('「书房」未连接')), 'fault'],
  ])('says of a step that lacks its words first that %s, which no words mend', async (_, answer, cause) => {
    const redo = { ...step('s', {}, `${PLUGIN}:redo`), settings: { mask: null, text: '', count: 1, model: '' } }
    const checkRedraw = answer as EditStepsDeps['backends']['checkRedraw']
    const [check, next] = await editSteps({}, { checkRedraw }).check(job([redo, step('t')]))
    expect([check?.cause, check?.blocker === '还没有提示词', next?.blocker]).toEqual([cause, false, expect.stringMatching(/^先解决/)])
  })

  const dollars = (amount: number): Cost => ({ amount, currency: 'USD' })
  it.each<[string, Cost, Cost[], string | undefined]>([
    ['comes to what was shown goes on', dollars(0.04), [dollars(0.08)], undefined],
    ['comes to more than was shown is stopped', dollars(0.04), [dollars(0.04)], '重试约 US$0.08。运行前显示的是 US$0.04'],
    ['reads a file a little larger than planned goes on', dollars(0.0408), [dollars(0.08)], undefined],
    ['reads one larger than that is stopped', dollars(0.041), [dollars(0.08)], '重试约 US$0.082。运行前显示的是 US$0.08'],
    ['comes to a sum that reads as the one shown is stopped', dollars(0.0022), [dollars(0.0042)], '重试约 US$0.004。运行前显示的价格更低'],
    ['costs money and was shown no price is stopped', dollars(0.04), [], '重试约 US$0.08。运行前未显示价格'],
  ])('a run’s step of two pictures that %s by its own check', async (_, price, cost, blocker) => {
    const calls = [{ task: 'remove-background', width: 1024, height: 768, count: 2 }]
    const checkTask = async () => ({ ok: true, cost: price })
    const steps = editSteps({ 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls }) }, { checkTask })
    const [check] = await steps.check({ ...job([step('s')]), named: { s: { places: {}, cost } } })
    expect([check?.blocker, check?.retry?.cost]).toEqual([blocker, blocker && dollars(price.amount * 2)])
  })

  it.each([
    ['goes on where a picture is expected to take longer at the same rate', 6, undefined],
    ['is stopped where the rate went up', 9, '重试约 US$0.12。运行前显示的是 US$0.08'],
  ])('a run’s step of two pictures on a server %s', async (_, now, blocker) => {
    const calls = [{ task: 'remove-background', width: 1024, height: 768, count: 2 }]
    let [rate, each] = [6, 0.04]
    const checkTask = async () => {
      const prices = [{ tier: '', per: 'hour' as const, ...dollars(rate) }]
      return { ok: true, cost: dollars(each), hourly: [{ on: 'far', model: 'cut', prices, requests: 1, each: dollars(each) }] }
    }
    const steps = editSteps({ 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls }) }, { checkTask })
    const [shown] = await steps.check(job([step('s')]))
    ;[rate, each] = [now, 0.06]
    const named = { s: { places: {}, cost: shown!.costs, hourly: shown!.hourly } }
    const [check] = await steps.check({ ...job([step('s')]), named })
    expect(check?.blocker).toBe(blocker)
  })

  it('gives as its time the backends’ estimates of the plan’s engine calls, one after another, each variant counted', async () => {
    const calls = [{ task: 'inpaint', masked: true, width: 8, height: 6, count: 3 }]
    const checkRedraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkRedraw']>) => ({ ok: true, seconds: 20 }))
    const [check] = await editSteps({ 'cut.plan': () => ({ output: { width: 8, height: 6 }, calls }) }, { checkRedraw }).check(
      job([step('s')]),
    )
    expect(check?.seconds).toBe(60)
  })

  it.each([
    ['on the recipe’s model, all of the picture', { task: 'image-to-image' }, 'm', null, false],
    ['on the model the call names', { task: 'image-to-image', model: 'x' }, 'x', null, false],
    ['through the mask it names', { task: 'inpaint', mask: join(ROOT, MASK) }, 'm', 8, true],
    ['through a mask not known yet', { task: 'inpaint' }, 'm', null, true],
    ['through the box of a mask not written yet', { task: 'inpaint', region: { x: 2, y: 0, width: 6, height: 6 } }, 'm', 6, true],
  ])('checks a plan’s redraw as a run draws it: %s', async (_, call, model, maskWidth, masked) => {
    const checkRedraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkRedraw']>) => ({ ok: true }))
    const plan = () => ({ output: { width: 8, height: 6 }, calls: [{ ...call, width: 8, height: 6 }] })
    await editSteps({ 'cut.plan': plan }, { checkRedraw }).check(job([step('s')]))
    const [recipeUsed, , size, mask, maskedUsed, going] = checkRedraw.mock.calls[0] ?? []
    expect([going?.model ?? recipeUsed?.model, size?.width, mask?.width ?? null, maskedUsed]).toEqual([model, 8, maskWidth, masked])
  })

  it('checks and makes a redraw of the margins of a picture made wider as one', async () => {
    const checkRedraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkRedraw']>) => ({ ok: true }))
    const redraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['redraw']>) => [{ bitmap: picture, seed: 7 }])
    const steps: EditSteps = editSteps(
      {
        'cut.plan': () => ({ output: { width: 8, height: 6 }, calls: [{ task: 'inpaint', extend: true, width: 8, height: 6 }] }),
        'cut.run': async (args) => {
          const [{ input, assets }, { run }] = args as [StepCall, StepRunScope]
          await steps.redraw(PLUGIN, run, { input: input.path, mask: assets.mask!, prompt: '海', strength: 1, seed: 3, mode: 'extend' })
          return doubles(args)
        },
      },
      { checkRedraw, redraw },
    )
    await steps.check(job([step('s')]))
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    expect([checkRedraw.mock.calls[0]?.[5]?.extend, redraw.mock.calls[0]?.[2].extend]).toEqual([true, true])
  })

  it('keeps what a redraw said of a picture with that one, whether or not the plugin passes it on', async () => {
    const redraw = async () => [{ bitmap: picture }, { bitmap: picture, note: '可能残留标记色' }]
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const [{ input }, { run }] = args as [StepCall, StepRunScope]
          const drawn = await steps.redraw(PLUGIN, run, { input: input.path, prompt: '海', strength: 1, seed: 3, count: 2 })
          return { outputs: drawn.map(({ file, width, height }) => ({ path: file, kind: 'image', width, height })) }
        },
      },
      { redraw },
    )
    const store = storing()
    const { signal } = new AbortController()
    await steps.run(job([step('s')]), { signal, pay, progress: () => {}, store, origin: PERSON, named: {} })
    expect((store.mock.calls[0]![1] as NotedMade).outputs.map((o) => o.note)).toEqual([undefined, '可能残留标记色'])
  })

  it.each([
    ['the file it made, only what was said of that one', (files: string[]) => files[1]!, '甲'],
    ['a file of the plugin’s own, all that was said', (_: string[], dir: string) => join(dir, 'own.png'), '乙；甲'],
  ])('keeps what the engine said in a task for a step: of %s', async (_, chosen, note) => {
    const said = ['乙', '甲']
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const { run, dir } = args[1] as StepRunScope
          const files: string[] = []
          for (let i = 0; i < 2; i++) files.push((await steps.engine(PLUGIN, run, 'remove-background', {})).outputs[0]!.file)
          const path = chosen(files, dir)
          await writeFile(path, '')
          return { outputs: [{ path, kind: 'image', width: 8, height: 6 }] }
        },
      },
      {
        task: async (_call, dir) => ({
          outputs: [{ file: join(dir, 'made.png'), mime: 'image/png', kind: 'image', width: 8, height: 6 }],
          note: said.shift()!,
        }),
      },
    )
    const store = storing()
    const { signal } = new AbortController()
    await steps.run(job([step('s')]), { signal, pay, progress: () => {}, store, origin: PERSON, named: {} })
    expect((store.mock.calls[0]![1] as NotedMade).outputs.map((o) => o.note)).toEqual([note])
  })

  it('checks a plan’s redraw through a mask painted at another size as drawn at the size of the call', async () => {
    const checkRedraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkRedraw']>) => ({ ok: true }))
    const plan = () => ({ output: { width: 16, height: 12 }, calls: [{ task: 'inpaint', mask: join(ROOT, MASK), width: 16, height: 12 }] })
    await editSteps({ 'cut.plan': plan }, { checkRedraw }).check(job([step('s')]))
    const mask = checkRedraw.mock.calls[0]?.[3]
    expect(mask && [mask.width, mask.height]).toEqual([16, 12])
  })

  it('checks a plan’s instruction edit as one at the size its model draws, through its mask, and shows its note', async () => {
    const checkInstruct = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['checkInstruct']>) => ({ ok: true, note: '会缩小' }))
    const calls = [{ task: 'instruct-edit', mask: join(ROOT, MASK), model: 'x', width: 8, height: 6, count: 2 }]
    const [check] = await editSteps({ 'cut.plan': () => ({ output: { width: 8, height: 6 }, calls }) }, { checkInstruct }).check(
      job([step('s')]),
    )
    const [, , model, size, mask] = checkInstruct.mock.calls[0] ?? []
    expect([model, size?.width, mask && 'data' in mask ? mask.width : null]).toEqual(['x', 8, 8])
    expect(check).toMatchObject({ note: '会缩小' })
  })

  it('blocks a plan’s redraw through a file the step may not read', async () => {
    const checkRedraw = vi.fn(async () => ({ ok: true }))
    const plan = () => ({
      output: { width: 8, height: 6 },
      calls: [{ task: 'inpaint', mask: join(ROOT, 'other.png'), width: 8, height: 6 }],
    })
    const [check] = await editSteps({ 'cut.plan': plan }, { checkRedraw }).check(job([step('s')]))
    expect(check?.blocker).toMatch(/^编辑步骤只能使用/)
    expect(checkRedraw).not.toHaveBeenCalled()
  })

  it.each([
    ['', MASK, undefined],
    [', one that lacks something too', null, expect.any(String)],
  ])('checks a step saved at an older version with its settings migrated, and shows those%s', async (_, mask, blocker) => {
    const migrate = vi.fn(([settings]: unknown[]) => ({
      ...(settings as object),
      strength: (settings as { strength: number }).strength / 100,
    }))
    const old = { ...step('s', { mask, strength: 40 }), version: 1 }
    const [check] = await editSteps({ 'cut.migrate': migrate }).check(job([old]))
    expect([check?.settings, check?.blocker]).toEqual([{ mask, strength: 0.4 }, blocker])
    expect(migrate.mock.calls[0]?.[0]).toEqual([{ mask, strength: 40 }, 1])
  })

  it('says the plugin does not answer when its plan takes longer than 3 s', async () => {
    vi.useFakeTimers()
    const plan = vi.fn(() => new Promise(() => {}))
    const checking = editSteps({ 'cut.plan': plan }).check(job([step('s')]))
    await vi.waitFor(() => expect(plan).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await checking).toMatchObject([{ blocker: '插件无响应' }])
  })
})

describe('EditSteps.run', () => {
  it('feeds each step the output of the step before it, and stores the outputs in order', async () => {
    const run = vi.fn(doubles)
    const store = storing()
    await editSteps({ 'cut.run': run }).run(job([step('one'), step('two')]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store,
    })
    expect(run.mock.calls.map(([[call]]) => (call as StepCall).input)).toMatchObject([
      { path: join(ROOT, 'base.png'), width: 1024 },
      { path: join(ROOT, 'one.png'), width: 2048 },
    ])
    expect(store.mock.calls.map(([s, , from]) => [s.id, from])).toEqual([
      ['one', 'base.png'],
      ['two', 'one.png'],
    ])
  })

  it('leaves out a step no longer wanted as its turn comes, and asks before a later one spends its share', async () => {
    const store = storing()
    const { gate, asked } = budgeted(null, 'accept')
    const steps: EditSteps = editSteps(
      {
        'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] }),
        'cut.run': async (args) => {
          const calls = (args[0] as StepCall).input.path.endsWith('one.png') ? 2 : 1
          for (let i = 0; i < calls; i++) await steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {})
          return doubles(args)
        },
      },
      { task: async () => ({ outputs: [], cost: usd(0.5) }), checkTask: async () => ({ ok: true, cost: usd(0.5) }) },
      gate,
    )
    await steps.run(job([step('one'), step('two'), step('three')]), {
      signal: new AbortController().signal,
      pay,
      origin: { actor: 'agent:a' },
      named: {},
      progress: () => {},
      store,
      weighed: { cost: [usd(1.5)], unpriced: [] },
      planned: Object.fromEntries(['one', 'two', 'three'].map((id) => [id, { cost: [usd(0.5)], unpriced: [] }])),
      wanted: ({ id }) => id !== 'two',
    })
    expect(store.mock.calls.map(([s, , from]) => [s.id, from])).toEqual([
      ['one', 'base.png'],
      ['three', 'one.png'],
    ])
    expect(asked).toHaveLength(1)
  })

  it('reports progress as the share of all the steps, which step it is and the phase as the plugin says it, whatever the plugin reports', async () => {
    const reported: unknown[] = []
    const run: Handler = (args, options) => {
      options?.progress?.('progress', null)
      options?.progress?.('progress', { fraction: 0.5, phase: '分析' })
      return doubles(args)
    }
    await editSteps({ 'cut.run': run }).run(job([step('one'), step('two')]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: (p) => reported.push(p),
      store: storing(),
    })
    const second = { id: 'two', index: 1, count: 2 }
    expect(reported.slice(3)).toEqual([
      { fraction: 0.5, step: second },
      { fraction: 0.5, step: second },
      { phase: '分析', fraction: 0.75, step: second },
    ])
  })

  it.each([
    ['its plan says why', {}, { blocker: '原图没有描述', output: { width: 8, height: 6 }, calls: [] }, '原图没有描述'],
    ['it would make a picture past the size cap', {}, { output: { width: 20000, height: 6 }, calls: [] }, '20000×6'],
    ['a required field is empty', { mask: null }, { output: { width: 8, height: 6 }, calls: [] }, '尚未选择区域'],
  ])('does not run a step when %s', async (_, settings, answer, reason) => {
    const run = vi.fn(doubles)
    const running = editSteps({ 'cut.plan': () => answer, 'cut.run': run }).run(job([step('one', settings)]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store: storing(),
    })
    await expect(running).rejects.toThrow(reason)
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    ['the one it names', 'klein', 'sdxl'],
    ['the picture’s own', '', 'klein'],
  ])('neither checks as ready nor runs a redraw without words when %s takes no mask', async (_, model, own) => {
    const run = vi.fn(doubles)
    const paint = { ...step('s', {}, `${PLUGIN}:paint`), settings: { mask: MASK, text: '', count: 1, model } }
    const modelOf = (id: string) => ({ id, name: id, tiers: [], ...(id === 'klein' ? { selection: SHOWN } : {}) })
    const steps = editSteps({ 'paint.run': run }, { modelOf, checkRedraw: async () => ({ ok: true }) })
    const asked = { ...job([paint]), recipe: { ...recipe, model: own } }
    expect(await steps.check(asked)).toEqual([{ id: 's', blocker: '写下要画什么', costs: [] }])
    const running = steps.run(asked, {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store: storing(),
    })
    await expect(running).rejects.toThrow('写下要画什么')
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps the outputs of the steps before one that fails', async () => {
    const store = storing()
    const run: Handler = (args) => ((args[0] as StepCall).input.width > 1024 ? Promise.reject(new Error('显存不足')) : doubles(args))
    const running = editSteps({ 'cut.run': run }).run(job([step('one'), step('two')]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store,
    })
    await expect(running).rejects.toThrow('显存不足')
    expect(store.mock.calls.map(([s]) => s.id)).toEqual(['one'])
  })

  it('waits for a step’s run past the minute a plugin call gets when its caller sets no limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let finish: () => void = () => {}
    // As the plugin host does: a call is given up once its limit passes, 60 s when the caller leaves it out.
    const run = vi.fn<Handler>(
      (args, options) =>
        new Promise((resolve, reject) => {
          if (options?.timeoutMs !== null)
            setTimeout(() => reject(new Error('插件「Acme」没有在 60 秒内回应')), options?.timeoutMs ?? 60_000)
          finish = () => resolve(doubles(args))
        }),
    )
    const store = storing()
    const running = editSteps({ 'cut.run': run }).run(job([step('one')]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store,
    })
    await vi.waitFor(() => expect(run).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    finish()
    await running
    expect(store.mock.calls.map(([s]) => s.id)).toEqual(['one'])
  })

  it('stops the engine calls of a run that is cancelled', async () => {
    let engineSignal: AbortSignal | undefined
    const task = vi.fn(
      (_call: unknown, _dir: string, signal: AbortSignal) =>
        new Promise<Made>((_, reject) => {
          engineSignal = signal
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    const abort = new AbortController()
    const steps: EditSteps = editSteps(
      { 'cut.run': ([, scope]) => steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}) },
      { task },
    )
    const running = steps.run(job([step('s')]), {
      signal: abort.signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    await vi.waitFor(() => expect(task).toHaveBeenCalled())
    abort.abort(new Error('已取消'))
    await expect(running).rejects.toThrow('已取消')
    expect(engineSignal?.aborted).toBe(true)
  })

  it('stops an engine call still running when its run ends', async () => {
    let engineSignal: AbortSignal | undefined
    const task = vi.fn(
      (_call: unknown, _dir: string, signal: AbortSignal) =>
        new Promise<Made>((_, reject) => {
          engineSignal = signal
          signal.addEventListener('abort', () => reject(signal.reason as Error))
        }),
    )
    const steps: EditSteps = editSteps(
      {
        // The plugin starts a call and answers without waiting for it.
        'cut.run': async (args) => {
          steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {}).catch(() => {})
          await vi.waitFor(() => expect(task).toHaveBeenCalled())
          return doubles(args)
        },
      },
      { task },
    )
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    expect(engineSignal?.aborted).toBe(true)
  })

  it.each([
    ['what its one engine call costs elsewhere', 1, { retry: onFal, instead: onFal }, onFal],
    ['no price for one of its several engine calls, whose sum it is not', 2, { retry: { to: 'fal', places: {} } }, undefined],
  ])('offers for a step %s', async (_, calls, offers, waiting) => {
    const said: RunProgress[] = []
    const task = vi.fn((_call: unknown, _dir: string, _signal: AbortSignal, progress: (p: RunProgress) => void) => {
      progress({ fraction: 0, waits: { why: '正在等待引擎启动', instead: onFal } })
      return Promise.reject(new RunFailure('「fal」已涨价', { retry: onFal, instead: onFal }))
    })
    const steps: EditSteps = editSteps(
      {
        'cut.plan': () => ({
          output: { width: 4, height: 4 },
          calls: Array(calls).fill({ task: 'remove-background', width: 4, height: 4 }),
        }),
        'cut.run': ([, scope]) => steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}),
      },
      { task },
    )
    const failed = await steps
      .run(job([step('s')]), {
        signal: new AbortController().signal,
        pay,
        progress: (p) => said.push(p),
        store: storing(),
        origin: PERSON,
        named: {},
      })
      .catch(({ retry, instead }: RunFailure) => ({ ...(retry && { retry }), ...(instead && { instead }) }))
    expect(failed).toEqual(offers)
    expect(said.flatMap((p) => p.waits ?? [])).toEqual([{ why: '正在等待引擎启动', ...(waiting && { instead: waiting }) }])
  })

  it.each<[string, (error: Error) => string, object]>([
    [
      'the engine call’s own failure and what can be done about it, when its plugin passes the words on',
      (error) => error.message,
      { message: '显存不足', fixes: [{ label: '释放「ComfyUI」占用的 3.0 GB 并重试' }] },
    ],
    ['the words of its plugin, when it has its own', (error) => `抠图失败（${error.message}）`, { message: '抠图失败（显存不足）' }],
  ])('fails a run whose engine call ran out of memory with %s', async (_, words, failure) => {
    const full = new PluginError('显存不足', 'picreation.backend-sdcpp', 'out_of_memory', [])
    const steps: EditSteps = editSteps(
      {
        // A plugin's process hears of a call that failed in words alone.
        'cut.run': async ([, scope]) => {
          const call = steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {})
          return call.catch((error: Error) => Promise.reject(new Error(words(error))))
        },
      },
      { task: () => Promise.reject(full) },
    )
    const running = steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    await expect(running).rejects.toMatchObject(failure)
  })

  it('tells of a step’s own failure and not of an engine call it got over, where there are words for neither', async () => {
    const unknown = (detail: string) => new PluginError(UNKNOWN, PLUGIN, 'engine_error', [], detail)
    const steps: EditSteps = editSteps(
      {
        'cut.run': async ([, scope]) => {
          await steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}).catch(() => undefined)
          throw unknown('items.map is not a function')
        },
      },
      { task: () => Promise.reject(unknown('no kernel image is available')) },
    )
    const running = steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    await expect(running).rejects.toMatchObject({ message: UNKNOWN, detail: 'items.map is not a function' })
  })

  it.each([
    ['at a platform, with what became of that', true, '任务可能已经完成并计费'],
    ['on an engine here, without waiting for that to stop', false, '插件已停止'],
  ])('ends a run whose plugin goes during a call %s', async (_, paid, message) => {
    const calling = Promise.withResolvers<void>()
    const task: EditStepsDeps['backends']['task'] = async (_call, _dir, signal, _progress, pay) => {
      if (paid) await pay!({ backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' }, {} as never, async () => undefined)
      calling.resolve()
      await new Promise((stopped) => signal.addEventListener('abort', stopped))
      // The platform's plugin has yet to hear of it, and an engine finishes what it is at.
      await new Promise((ended) => paid && setImmediate(ended))
      throw new RunFailure('任务可能已经完成并计费', { request: 'r1' })
    }
    const steps: EditSteps = editSteps(
      {
        'cut.run': async ([, scope]) => {
          steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}).catch(() => {})
          await calling.promise
          throw new PluginGone('插件已停止')
        },
      },
      { task },
    )
    const hooks = {
      signal: new AbortController().signal,
      pay: () => async () => ({}) as never,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow(message)
  })

  it.each([
    ['orders nothing for a step whose plugin is gone', new PluginGone('插件已停止'), false, 0],
    ['calls off the job of a run the person cancels', new Error('已取消'), true, 1],
  ])('%s while its picture is being written', async (_, why, cancelled, times) => {
    const abort = new AbortController()
    const writing = Promise.withResolvers<void>()
    const written = Promise.withResolvers<void>()
    const task: EditStepsDeps['backends']['task'] = async (_call, _dir, signal, _progress, pay) => {
      writing.resolve()
      await new Promise((stopped) => signal.addEventListener('abort', stopped))
      await pay!({ backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' }, {} as never, async () => undefined).finally(
        written.resolve,
      )
      throw why
    }
    const steps: EditSteps = editSteps(
      {
        'cut.run': async ([, scope]) => {
          steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}).catch(() => {})
          await writing.promise
          if (cancelled) abort.abort(why)
          throw why
        },
      },
      { task },
    )
    const follow = vi.fn(async () => ({}) as never)
    const hooks = { signal: abort.signal, pay: () => follow, progress: () => {}, store: storing(), origin: PERSON, named: {} }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow(why)
    await written.promise
    expect(follow).toHaveBeenCalledTimes(times)
  })

  it('ends a run whose plugin is gone without the answer of its platform, once the person goes on without that', async () => {
    const abort = new AbortController()
    const ordered = Promise.withResolvers<void>()
    const task: EditStepsDeps['backends']['task'] = async (_call, _dir, signal, _progress, pay) => {
      await pay!({ backend: 'cloud', plugin: 'acme.cloud', platform: '云平台' }, {} as never, async () => undefined)
      signal.addEventListener('abort', () => setImmediate(() => abort.abort(new Unwatched(true))))
      ordered.resolve()
      return new Promise<never>(() => {})
    }
    const steps: EditSteps = editSteps(
      {
        'cut.run': async ([, scope]) => {
          steps.engine(PLUGIN, (scope as StepRunScope).run, 'remove-background', {}).catch(() => {})
          await ordered.promise
          throw new PluginGone('插件已停止')
        },
      },
      { task },
    )
    const hooks = {
      signal: abort.signal,
      pay: () => async () => ({}) as never,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow('插件已停止')
  })

  const usd = (amount: number) => ({ amount, currency: 'USD' })
  it.each([
    ['no cost', undefined, 0.25],
    ['less than they cost', usd(0.1), 0.25],
    ['more than they cost', usd(1), 1],
  ])('charges a run at least what its engine calls cost, when its plugin reports %s', async (_, claimed, amount) => {
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [], cost: usd(0.25) }))
    const store = storing()
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          await steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {})
          const made = doubles(args) as StepMade
          return { outputs: made.outputs.map((o) => ({ ...o, ...(claimed ? { cost: claimed } : {}) })) }
        },
      },
      { task },
    )
    await steps.run(job([step('s')]), { signal: new AbortController().signal, pay, progress: () => {}, store, origin: PERSON, named: {} })
    expect(store.mock.calls[0]?.[3]).toEqual([usd(amount)])
  })

  it('says what a run that fails after its engine calls spent on them', async () => {
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          await steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {})
          throw new Error('没有找到主体')
        },
      },
      { task: async () => ({ outputs: [], cost: usd(0.25) }) },
    )
    const failed = vi.fn()
    const hooks = { signal: new AbortController().signal, pay, progress: () => {}, store: storing(), named: {}, failed, origin: PERSON }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow('没有找到主体')
    expect(failed.mock.calls).toEqual([[expect.objectContaining({ id: 's' }), [usd(0.25)]]])
  })

  const refused = '未抠图调用估算之外的模型：没有同意这笔花费'
  it('weighs the pictures a video step declares, then asks before sending an extra one', async () => {
    const { gate, asked } = budgeted(null, 'decline')
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [] }))
    const output = { width: 8, height: 6 }
    const steps: EditSteps = editSteps(
      {
        'clip.plan': () => ({ output, calls: [{ task: 'mix', ...output, inputPictures: 1 }] }),
        'clip.run': async (args) => {
          const [call, { run, dir }] = args as [StepCall, StepRunScope]
          const still = join(dir, 'still')
          await writeFile(still, await codec.encode(picture))
          await steps.engine(PLUGIN, run, 'mix', { media: [call.input.path, still, still] })
          return doubles(args)
        },
      },
      { task, checkTask: async ({ inputPictures = 0 }) => ({ ok: true, cost: usd(0.25 * inputPictures) }) },
      gate,
    )
    await writeFile(join(ROOT, 'clip.mp4'), Buffer.from('\0\0\0\x18ftypisom'))
    const edit = job([{ ...step('s', {}, `${PLUGIN}:clip`), settings: {} }])
    edit.input = { ...input, kind: 'video', asset: 'clip.mp4' }
    const [check] = await steps.check(edit)
    expect(check?.costs).toEqual([usd(0.25)])
    const hooks = { signal: new AbortController().signal, pay, progress: () => {}, store: storing(), named: {} }
    const weighed = { cost: check!.costs, unpriced: [] }
    await expect(steps.run(edit, { ...hooks, weighed, origin: { actor: 'agent:a' } })).rejects.toThrow('没有同意这笔花费')
    expect(asked[0]?.message).toContain('US$0.25')
    expect(task).not.toHaveBeenCalled()
  })

  /** An old call omits its count but sends two pictures. No project budget triggers a second estimate. */
  async function blendStep(counts: (number | undefined)[], replaceVideo = false) {
    const real = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    const check: BackendCalls['check'] = async (_, { inputPictures }) => ({
      ok: true,
      ...(inputPictures === undefined ? {} : { cost: usd(inputPictures * 0.25) }),
    })
    real.attach([{ id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' }], { check } as BackendCalls)
    const model = 'cloud:fal:blend'
    const blend = { id: 'blend', name: 'Mix', tiers: ['standard'], capabilities: ['mix'] }
    real.catalog('fal', { ...nothing(''), ready: true, cloud: true, models: [blend] })
    const output = { width: 8, height: 6 }
    const calls = counts.map((inputPictures) => ({ ...output, task: 'mix', model, inputPictures }))
    const steps: EditSteps = editSteps(
      {
        'cut.plan': () => ({ output, calls }),
        'cut.run': async (args) => {
          const [call, { run, dir }] = args as [StepCall, StepRunScope]
          for (const n of counts) {
            const media = Array<string>(n ?? 2).fill(call.input.path)
            if (replaceVideo && n === 1) {
              const clip = join(dir, 'clip')
              await writeFile(clip, Buffer.from('\0\0\0\x18ftypisom'))
              media.push(clip)
            }
            await steps.engine(PLUGIN, run, 'mix', { model, media })
          }
          return doubles(args)
        },
      },
      {
        checkTask: (call) => real.checkTask(call),
        task: async (call, ...args) => {
          const last = call.media?.at(-1)
          if (last?.endsWith('clip')) await writeFile(last, await codec.encode(picture))
          return real.task(call, ...args)
        },
      },
    )
    const keys: string[] = []
    const pay: StepHooks['pay'] = () => async (_, request) => {
      keys.push(await requestKey(request))
      return { made: { outputs: [] } }
    }
    const edit = job([step('s')])
    const [shown] = await steps.check(edit)
    const run = async (retry?: Offer) => {
      const places = retry?.places ?? placesShown(shown!.shown)
      const cost = retry?.cost ? [retry.cost] : shown!.costs
      const [again] = await steps.check({ ...edit, named: { s: { places, cost } } })
      expect(again?.blocker).toBeUndefined()
      const planned = { s: { cost: again!.costs, unpriced: again!.unpriced ?? [] } }
      const hooks = { signal: new AbortController().signal, pay, progress: () => {}, store: storing(), origin: PERSON }
      await steps.run(edit, { ...hooks, planned, named: { s: places } })
    }
    return { shown, run, keys }
  }

  it.each([false, true])('holds the second request to one picture even when its video changes while waiting (%s)', async (change) => {
    const { run, keys } = await blendStep([2, 1], change)
    const result = await run().then(
      () => null,
      (error: unknown) => error,
    )
    const higherPrice = expect.objectContaining({ message: expect.stringContaining('US$0.50') })
    expect(result).toEqual(change ? higherPrice : null)
    expect(keys).toHaveLength(change ? 1 : 2)
  })

  it.each<[(number | undefined)[], number[]]>([
    [[1, undefined], [0.75]],
    [[undefined, 1], [0.75]],
    [
      [1, undefined, undefined],
      [0.75, 1.25],
    ],
  ])('confirms each missing price without losing the other approvals for %j pictures', async (counts, totals) => {
    const { shown, run, keys } = await blendStep(counts)
    expect(shown?.unpriced).toHaveLength(totals.length)
    let retry: Offer | undefined
    for (const total of totals) {
      const offered = await run(retry).then(
        () => undefined,
        (e: RunFailure) => e.retry,
      )
      expect(offered?.cost).toEqual(usd(total))
      expect(offerSchema.parse(offered)).toEqual(offered)
      retry = offered
    }
    await run(retry)
    // Paid requests are looked up by the same key on the next attempt.
    expect(keys[1] === keys[0]).toBe(counts[0] !== undefined)
    expect(new Set(keys).size).toBe(2)
  })

  it.each([
    ['two calls of a run weighed for one, by the person past the budget, who agrees', 'user', 0.4, 'accept', [usd(0.5)], 2, 1, 'done'],
    ['two calls of a run weighed for one, by the person past the budget, who declines', 'user', 0.4, 'decline', [usd(0.5)], 2, 1, refused],
    ['two calls of a run weighed for one, by the person within the budget, without asking', 'user', 1, 'decline', [usd(0.5)], 2, 0, 'done'],
    [
      'two calls of a run weighed for one, by an agent with nothing allowed, once the person agrees',
      'agent:a',
      null,
      'accept',
      [usd(0.5)],
      2,
      1,
      'done',
    ],
    ['two calls of a run weighed for both, by an agent, without asking', 'agent:a', null, 'decline', [usd(1)], 2, 0, 'done'],
    ['a call on a priced model in a run weighed as free, by the person past the budget', 'user', 0.4, 'decline', [], 1, 1, refused],
  ] as const)('weighs what %s costs past what the run was weighed at', async (_, actor, budget, answer, weighed, calls, asks, outcome) => {
    // Planned as one call on a free model, whatever it makes then.
    const plan: Handler = () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] })
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [], cost: usd(0.3) }))
    const checkTask = async (c: { model?: string }) => ({ ok: true as const, ...(c.model === 'cloud' ? { cost: usd(0.5) } : {}) })
    const { gate, asked } = budgeted(budget, answer)
    const store = storing()
    const steps: EditSteps = editSteps(
      {
        'cut.plan': plan,
        'cut.run': async (args) => {
          const { run } = args[1] as StepRunScope
          for (let i = 0; i < calls; i++) await steps.engine(PLUGIN, run, 'remove-background', { model: 'cloud' })
          return doubles(args)
        },
      },
      { task, checkTask },
      gate,
    )
    const hooks = {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store,
      origin: { actor },
      named: {},
      weighed: { cost: [...weighed], unpriced: [] },
    }
    expect(
      await steps.run(job([step('s')]), hooks).then(
        () => 'done',
        (error: Error) => error.message,
      ),
    ).toBe(outcome)
    const made = outcome === 'done' ? calls : calls - 1
    expect([asked.length, task.mock.calls.length]).toEqual([asks, made])
    // What the run spent is what the session records, the calls past what it was weighed at with the rest.
    expect(store.mock.calls[0]?.[3]).toEqual(outcome === 'done' ? [usd(0.3 * calls)] : undefined)
  })

  it.each([
    ['nothing about as many calls as it was weighed with', 2, 6, 0],
    ['about one past those', 3, 6, 1],
    ['about one once the server’s price has gone up', 2, 9, 1],
  ])('asks %s to a server, where each is expected to cost more than the one before', async (_, calls, rate, asks) => {
    const plan = [{ task: 'remove-background', width: 1024, height: 768, count: 2 }]
    let [price, each] = [6, 0.5]
    const checkTask = async () => {
      const cost = usd((each += 0.1))
      return {
        ok: true,
        cost,
        hourly: [{ on: 'far', model: 'cut', prices: [{ tier: '', per: 'hour' as const, ...usd(price) }], requests: 1, each: cost }],
      }
    }
    const { gate, asked } = budgeted(null, 'decline')
    const steps: EditSteps = editSteps(
      {
        'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls: plan }),
        'cut.run': async (args) => {
          for (let i = 0; i < calls; i++) await steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {})
          return doubles(args)
        },
      },
      { task: async () => ({ outputs: [] }), checkTask },
      gate,
    )
    const [check] = await steps.check(job([step('s')]))
    price = rate
    const weighed = { cost: check!.costs, unpriced: [], hourly: check!.hourly! }
    const hooks = {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: { actor: 'agent:a' as const },
      named: {},
      weighed,
    }
    await steps.run(job([step('s')]), hooks).catch(() => undefined)
    expect(asked).toHaveLength(asks)
  })

  /** What a step's plugin does, by engine calls `cut` and what the kernel gives it, the first call having `begun`. */
  type Doing = (cut: () => Promise<unknown>, options: InvokeOptions, begun: Promise<void>) => Promise<unknown>
  /** A step whose plugin does `run`, for an agent that may spend nothing, whose questions get `answer`; and what happened, in order. */
  function asking(answer: 'accept' | 'decline', run: Doing) {
    const did: string[] = []
    const begun = Promise.withResolvers<void>()
    const { gate } = budgeted(null, answer)
    const task = async () => {
      did.push('call')
      begun.resolve()
      await new Promise((resolve) => setImmediate(resolve))
      did.push('made')
      return { outputs: [] }
    }
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args, options) => {
          await run(() => steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {}), options!, begun.promise)
          return doubles(args)
        },
      },
      { task, checkTask: async () => ({ ok: true, cost: usd(0.5) }) },
      gate,
    )
    const aside: Aside = async (ask) => {
      did.push('aside')
      const answered = await ask()
      did.push('back')
      return answered
    }
    const hooks = {
      signal: new AbortController().signal,
      pay,
      named: {},
      progress: () => {},
      store: (...stored: Parameters<StepHooks['store']>) => {
        did.push('stored')
        return storing()(...stored)
      },
      aside,
      origin: { actor: 'agent:a' as const },
    }
    const done = steps.run(job([step('s')]), { ...hooks, weighed: { cost: [usd(0.5)], unpriced: [] } }).then(
      () => 'done',
      (error: Error) => error.message,
    )
    return done.then((outcome) => ({ outcome, did }))
  }
  const spend = { kind: 'spend' as const, title: '配音', estimate: async () => [usd(1)], spend: async () => [usd(1)] }

  it.each<[string, Doing, string[]]>([
    ['an engine call past what it was weighed at', (cut) => Promise.all([cut(), cut()]), ['call', 'made']],
    ['its plugin’s own spend', (cut, { spend: pay }, begun) => Promise.all([cut(), begun.then(() => pay!(spend))]), []],
    ['its plugin’s question', (cut, { aside }, begun) => Promise.all([cut(), begun.then(() => aside!(async () => 1))]), []],
  ])('stands aside to ask about %s once no engine works for the run', async (_, run, after) => {
    expect(await asking('accept', run)).toEqual({ outcome: 'done', did: ['call', 'made', 'aside', 'back', ...after, 'stored'] })
  })

  it('takes what a step made, and goes on, only once a question its plugin did not wait for is answered', async () => {
    const run: Doing = async (_, { aside }) => void aside!(() => new Promise((resolve) => setImmediate(resolve)))
    expect(await asking('accept', run)).toEqual({ outcome: 'done', did: ['aside', 'back', 'stored'] })
  })

  it('asks about an engine call again when its price went up between the yes and the run having its place back', async () => {
    const { gate, asked } = budgeted(null, 'accept')
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [] }))
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          await steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', {})
          return doubles(args)
        },
      },
      { task, checkTask: async () => ({ ok: true, cost: usd(asked.length ? 0.8 : 0.5) }) },
      gate,
    )
    const hooks = {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      named: {},
      origin: { actor: 'agent:a' as const },
    }
    await steps.run(job([step('s')]), hooks)
    expect([asked.map((a) => a.message), task.mock.calls.length]).toEqual([['预计花费 US$0.50。', '比原来的预计多花 US$0.30。'], 1])
  })

  it('ends a run whose question got a no, though its plugin would go on without', async () => {
    const run = async (cut: () => Promise<unknown>) => {
      for (let i = 0; i < 3; i++) await cut().catch(() => undefined)
    }
    expect(await asking('decline', run)).toEqual({ outcome: refused, did: ['call', 'made', 'aside'] })
  })

  it.each<[string, (steps: EditSteps, run: string) => Promise<unknown>, object]>([
    ['an engine task', (steps, run) => steps.engine(PLUGIN, run, 'remove-background', { model: 'cloud' }), { model: 'cloud' }],
    [
      'a redraw, by the model it draws on',
      (steps, run) => steps.redraw(PLUGIN, run, { input: join(ROOT, 'base.png'), prompt: '', strength: 0.5, seed: null, model: 'cloud' }),
      { recipe: { ...recipe, model: 'cloud' } },
    ],
  ])('weighs %s of an agent’s step only once what it costs can be told', async (_, make, asked) => {
    let told = false
    const priceable = vi.fn(async (_asked: object) => void (told = true))
    const check = async () => (told ? { ok: true, cost: usd(0.5) } : { ok: false, reason: '引擎启动中，稍后重试' })
    const work = vi.fn()
    const { gate, asked: questions } = budgeted(null, 'decline')
    const steps: EditSteps = editSteps(
      { 'cut.run': (args) => make(steps, (args[1] as StepRunScope).run) },
      { priceable, checkTask: check, checkRedraw: check, task: work, redraw: work },
      gate,
    )
    const hooks = {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      named: {},
      origin: { actor: 'agent:a' as const },
    }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow(refused)
    expect(priceable.mock.calls[0]?.[0]).toMatchObject(asked)
    expect([questions.map((q) => q.message), work.mock.calls]).toEqual([['预计花费 US$0.50。'], []])
  })

  it.each([
    ['is refused with its price once that is up', true, '重试约 US$0.60。运行前未显示「fal」的价格'],
    ['is refused when that takes too long', false, 'fal 启动中，请稍后再试'],
  ])('a step pressed with a budget while its platform is starting again %s', async (_, comes, why) => {
    const real = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    const generate = vi.fn(() => Promise.reject(new Error('nothing was to be ordered')))
    const check = async () => ({ ok: true, cost: usd(0.6) })
    real.attach([{ id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' }], { check, generate } as unknown as BackendCalls)
    const cutter = { id: 'cut', name: 'Cut', tiers: ['standard'], capabilities: ['remove-background' as const] }
    const up = () => real.catalog('fal', { ...nothing(''), ready: true, cloud: true, models: [cutter] })
    up()
    real.restarting('fal')
    const { gate, asked } = budgeted(0.5, 'decline')
    const steps: EditSteps = editSteps(
      { 'cut.run': (args) => steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', { model: 'cloud:fal:cut' }) },
      {
        checkTask: (call) => real.checkTask(call),
        priceable: (...asked) => real.priceable(...asked),
        task: (...asked) => real.task(...asked),
      },
      gate,
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { signal } = new AbortController()
    const progress = vi.fn()
    const run = steps.run(job([step('s')]), { signal, pay, progress, store: storing(), named: {}, origin: PERSON }).then(
      () => 'made',
      (error: Error) => error.message,
    )
    // It says what it waits for.
    await vi.waitFor(() => expect(progress).toHaveBeenCalled())
    if (comes) up()
    else await vi.advanceTimersByTimeAsync(30_000)
    expect([await run, asked, generate.mock.calls]).toEqual([why, [], []])
  })

  it('does not make a call whose check refuses it, as what it costs is not known then', async () => {
    const task = vi.fn()
    const steps: EditSteps = editSteps(
      { 'cut.run': (args) => steps.engine(PLUGIN, (args[1] as StepRunScope).run, 'remove-background', { model: 'cloud' }) },
      { task, checkTask: async () => ({ ok: false, reason: '图片太大' }) },
      budgeted(1, 'accept').gate,
    )
    const hooks = { signal: new AbortController().signal, pay, progress: () => {}, store: storing(), named: {}, origin: PERSON }
    await expect(steps.run(job([step('s')]), hooks)).rejects.toThrow('图片太大')
    expect(task).not.toHaveBeenCalled()
  })

  const FAL: Unpriced = { task: 'remove-background', on: 'fal', model: 'cloud', platform: 'fal' }
  it('names each variant of a plan’s engine call at a price nobody knows', async () => {
    const calls = [{ task: 'remove-background', width: 1024, height: 768, count: 2 }]
    const plan = () => ({ output: { width: 1024, height: 768 }, calls })
    const [check] = await editSteps({ 'cut.plan': plan }, { checkTask: async () => ({ ok: true, unpriced: [FAL] }) }).check(
      job([step('s')]),
    )
    expect(check?.unpriced).toEqual([FAL, FAL])
  })

  it('asks about a call at a price nobody knows only past those an agent’s run was weighed with', async () => {
    const { gate, asked } = budgeted(null, 'decline')
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [] }))
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const { run } = args[1] as StepRunScope
          for (let i = 0; i < 2; i++) await steps.engine(PLUGIN, run, 'remove-background', { model: 'cloud' })
          return doubles(args)
        },
      },
      { task, checkTask: async () => ({ ok: true, unpriced: [FAL] }) },
      gate,
    )
    const hooks = {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      named: {},
      origin: { actor: 'agent:a' as const },
    }
    const weighed = { cost: [], unpriced: [FAL] }
    await expect(steps.run(job([step('s')]), { ...hooks, weighed })).rejects.toThrow(refused)
    expect([asked.map((a) => a.message), task.mock.calls.length]).toEqual([['会用到 fal，价格未知。'], 1])
  })

  it.each<[string, { cost?: Cost; unpriced?: Unpriced[] }, number, number]>([
    ['goes on without asking', { unpriced: [FAL] }, 1, 0],
    ['asks about the second, as it had one already', { unpriced: [FAL] }, 2, 1],
    ['goes on at a price that fits, which is counted once', { cost: usd(0.6) }, 1, 0],
  ])('a step the person started before its platform told its price, for its calls there: %s', async (_, told, calls, asks) => {
    const { cost, unpriced = [] } = told
    const { gate, asked } = budgeted(1, 'accept', { cost: cost ? [cost] : [], unpriced })
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const { run } = args[1] as StepRunScope
          for (let i = 0; i < calls; i++) await steps.engine(PLUGIN, run, 'remove-background', { model: 'cloud' })
          return doubles(args)
        },
      },
      { task: async () => ({ outputs: [] }), checkTask: async () => ({ ok: true, ...told }) },
      gate,
    )
    const { signal } = new AbortController()
    await steps.run(job([step('s')]), { signal, pay, progress: () => {}, store: storing(), named: {}, origin: PERSON })
    expect(asked).toHaveLength(asks)
  })

  it.each([
    ['the person past the budget, who declines', 'user', 0.4, 'decline', '未生成配音：没有同意这笔花费', []],
    ['an agent with nothing allowed, once the person agrees', 'agent:a', null, 'accept', 'done', [usd(0.6)]],
  ] as const)('weighs what a step spends on its own platform as the run’s, for %s', async (_, actor, budget, answer, outcome, cost) => {
    const { gate, asked, entries } = budgeted(budget, answer)
    const dub = { kind: 'spend', title: '生成配音', estimate: async () => [usd(0.5)], spend: async () => [usd(0.6)] } as const
    const steps = editSteps(
      {
        'cut.run': async (args, options) => {
          await options?.spend?.(dub)
          return doubles(args)
        },
      },
      {},
      gate,
    )
    const ran = steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: { actor },
      named: {},
    })
    expect(
      await ran.then(
        () => 'done',
        (error: Error) => error.message,
      ),
    ).toBe(outcome)
    expect([asked.length, entries.flatMap((e) => (e.actor === actor ? e.cost : []))]).toEqual([1, cost])
  })

  it('spends nothing on a step whose run is stopped as the step before it is stored', async () => {
    const { gate, entries } = budgeted(null, 'accept')
    const paid = vi.fn(async () => [usd(0.6)])
    const stop = new AbortController()
    const steps = editSteps(
      {
        'cut.run': async (args, options) => {
          await options?.spend?.({ kind: 'spend', title: '生成配音', estimate: async () => [], spend: paid })
          return doubles(args)
        },
      },
      {},
      gate,
    )
    const store = storing()
    const ran = steps.run(job([step('s'), step('t')]), {
      signal: stop.signal,
      pay,
      progress: () => {},
      store: async (...made) => {
        const next = await store(...made)
        stop.abort(new Error('stopped'))
        return next
      },
      origin: { actor: 'agent:a' },
      named: {},
    })
    await expect(ran).rejects.toThrow('stopped')
    expect([paid.mock.calls.length, entries.length]).toEqual([1, 1])
  })

  const ask = { input: join(ROOT, 'base.png'), prompt: '', strength: 0.5, seed: null }
  const dub = { kind: 'spend', title: '生成配音', estimate: async () => [], spend: async () => [] } as const
  it.each<[string, (steps: EditSteps, run: string, options?: InvokeOptions) => unknown, string | undefined]>([
    ['a redraw by the picture’s model', (steps, run) => steps.redraw(PLUGIN, run, ask), 'image-to-image on m'],
    [
      'an instruction followed by whichever model can',
      (steps, run) => steps.redraw(PLUGIN, run, { ...ask, mode: 'instruct' }),
      'instruct-edit on any',
    ],
    [
      'an erase by whichever model can',
      (steps, run) => steps.redraw(PLUGIN, run, { ...ask, mask: join(ROOT, MASK), mode: 'erase' }),
      'erase on any',
    ],
    ['an engine task', (steps, run) => steps.engine(PLUGIN, run, 'upscale', { model: 'x4' }), 'upscale on x4'],
    ['its plugin’s own platform', (_, __, options) => options?.spend?.(dub), PLUGIN],
    ['a cut-out, which makes nothing new', (steps, run) => steps.engine(PLUGIN, run, 'remove-background', {}), undefined],
    ['a selection, which makes nothing new', (steps, run) => steps.engine(PLUGIN, run, 'segment', {}), undefined],
    ['no model', () => undefined, undefined],
  ])('says with a step’s output who made something new in it: %s', async (_, asks, producer) => {
    const store = storing()
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args, options) => {
          await asks(steps, (args[1] as StepRunScope).run, options)
          return doubles(args)
        },
      },
      {
        redraw: async () => [],
        instruct: async () => [],
        erase: async () => ({ bitmap: { width: 1, height: 1, data: new Uint8Array(4) } }),
        task: async () => ({ outputs: [] }),
        producer: ({ task, model }) => `${task} on ${model ?? 'any'}`,
      },
    )
    await steps.run(job([step('s')]), { signal: new AbortController().signal, progress: () => {}, store, origin: PERSON, named: {}, pay })
    expect(store.mock.calls.map((call) => call[4])).toEqual([producer])
  })

  it.each([
    ['its input', () => join(ROOT, 'base.png'), true],
    ['a file its settings name', () => join(ROOT, MASK), true],
    ['a file in its own folder', (dir: string) => join(dir, 'drawn.png'), true],
    ['another asset of the project', () => join(ROOT, 'other.png'), false],
    ['a file elsewhere', () => '/etc/hosts', false],
  ])('a run’s engine calls and pictures take only its own files: %s', async (_, file, allowed) => {
    const redraw = vi.fn(async () => [])
    const task = vi.fn(async (): Promise<Made> => ({ outputs: [] }))
    const outcomes: string[] = []
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const { run, dir } = args[1] as StepRunScope
          const path = file(dir)
          if (path.startsWith(dir)) await writePicture(picture, path)
          const asks = [
            steps.redraw(PLUGIN, run, { input: path, prompt: '', strength: 0.5, seed: null }),
            steps.engine(PLUGIN, run, 'segment', { media: [path] }),
            steps.read(PLUGIN, run, path),
          ]
          for (const ask of asks)
            outcomes.push(
              await ask.then(
                () => 'taken',
                (error: Error) => error.message,
              ),
            )
          return doubles(args)
        },
      },
      { redraw, task },
    )
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    const refused = '编辑步骤只能使用它的输入、它设置里的文件和它自己文件夹里的文件'
    expect(outcomes).toEqual(Array(3).fill(allowed ? 'taken' : refused))
    expect([redraw.mock.calls.length, task.mock.calls.length]).toEqual(allowed ? [1, 1] : [0, 0])
  })

  it('reads the files a redraw names, draws on the model it asks for, and leaves what it draws in the run’s folder', async () => {
    const redraw = vi.fn(async (..._: Parameters<EditStepsDeps['backends']['redraw']>) => [{ bitmap: picture, seed: 7 }])
    let found: { inFolder: boolean; width: number; read: number } | undefined
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const [call, { run, dir }] = args as [StepCall, StepRunScope]
          const request = { input: call.input.path, mask: call.assets.mask ?? '', prompt: '海', strength: 0.5, seed: 3, model: 'x' }
          const [drawn] = await steps.redraw(PLUGIN, run, request)
          if (drawn) found = { inFolder: drawn.file.startsWith(`${dir}/`), width: drawn.width, read: (await codec.read(drawn.file)).width }
          return doubles(args)
        },
      },
      { redraw },
    )
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    const [, , going, spec] = redraw.mock.calls[0] ?? []
    expect([going?.model, spec?.input.width, spec?.mask?.width, spec?.prompt, spec?.seed]).toEqual(['x', 8, 8, '海', 3])
    expect(found).toEqual({ inFolder: true, width: 8, read: 8 })
  })

  it.each<[string, (steps: EditSteps, call: StepCall, run: string) => Promise<unknown>]>([
    ['an engine task', (steps, _, run) => steps.engine(PLUGIN, run, 'remove-background', {})],
    ['a redraw', (steps, call, run) => steps.redraw(PLUGIN, run, { input: call.input.path, prompt: '海', strength: 0.5, seed: 3 })],
    [
      'an instruction edit',
      (steps, call, run) => steps.redraw(PLUGIN, run, { input: call.input.path, prompt: '海', strength: 0.5, seed: 3, mode: 'instruct' }),
    ],
    [
      'an erase',
      (steps, call, run) =>
        steps.redraw(PLUGIN, run, {
          input: call.input.path,
          mask: call.assets['mask']!,
          prompt: '',
          strength: 1,
          seed: null,
          mode: 'erase',
        }),
    ],
  ])('makes %s for the account of the run’s origin', async (_, engineCall) => {
    const accounts: unknown[] = []
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const [call, { run }] = args as [StepCall, StepRunScope]
          await engineCall(steps, call, run)
          return doubles(args)
        },
      },
      {
        task: async (call) => {
          accounts.push(call.account === undefined ? undefined : { id: call.account, name: call.accountName })
          return { outputs: [] }
        },
        redraw: async (...args) => {
          accounts.push(args[1])
          return []
        },
        instruct: async (...args) => {
          accounts.push(args[1])
          return []
        },
        erase: async (...args) => {
          accounts.push(args[1])
          return { bitmap: picture }
        },
      },
    )
    const origin: RunOrigin = { actor: 'user:carol', account: 'carol', accountName: '丙' }
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin,
      named: {},
    })
    expect(accounts).toEqual([{ id: 'carol', name: '丙' }])
  })

  it('makes its engine tasks, redraws and instruction edits where the checks of the run named as it was started', async () => {
    const { output, model, tier, width, height, duration } = recipe
    const card = { output, model, tier, width, height, duration }
    const places = { 'remove-background': { backend: 'local', name: '本机', model: 'l', tier: 'high', card } }
    const went: unknown[] = []
    const steps: EditSteps = editSteps(
      {
        'cut.run': async (args) => {
          const [call, { run }] = args as [StepCall, StepRunScope]
          await steps.engine(PLUGIN, run, 'remove-background', {})
          const ask = { input: call.input.path, prompt: '海', strength: 0.5, seed: 3 }
          for (const more of [{}, { mode: 'instruct' as const }, { model: 'x' }]) await steps.redraw(PLUGIN, run, { ...ask, ...more })
          return doubles(args)
        },
      },
      {
        task: async (call) => (went.push(call.named), { outputs: [] }),
        redraw: async (...args) => (went.push(args[2]), []),
        instruct: async (...args) => (went.push({ model: args[2], named: args[3] }), []),
      },
    )
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: { s: places, other: {} },
    })
    // The last is on a model its step names, which the person chose.
    expect(went).toEqual([places, { named: places }, { named: places }, { model: 'x', named: places }])
  })

  it.each([
    ['its own folder', (dir: string) => join(dir, 'made.webp'), 'written'],
    ['the project', () => join(ROOT, 'base.png'), '编辑步骤只能写进它自己的文件夹'],
  ])('a run writes pictures only into its own folder: %s', async (_, file, outcome) => {
    let said: string | undefined
    const steps: EditSteps = editSteps({
      'cut.run': async (args) => {
        const { run, dir } = args[1] as StepRunScope
        said = await steps.write(PLUGIN, run, picture, file(dir)).then(
          async () => ((await codec.read(file(dir))).width === picture.width ? 'written' : 'other'),
          (error: Error) => error.message,
        )
        return doubles(args)
      },
    })
    await steps.run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      progress: () => {},
      store: storing(),
      origin: PERSON,
      named: {},
    })
    expect(said).toBe(outcome)
  })

  it('refuses an output outside the run’s folder', async () => {
    const store = storing()
    const outside: Handler = () => ({ outputs: [{ path: '/etc/passwd', kind: 'image', width: 1, height: 1 }] })
    const running = editSteps({ 'cut.run': outside }).run(job([step('s')]), {
      signal: new AbortController().signal,
      pay,
      origin: PERSON,
      named: {},
      progress: () => {},
      store,
    })
    await expect(running).rejects.toThrow('插件把结果写到了这一步的文件夹之外')
    expect(store).not.toHaveBeenCalled()
  })

  it('a step that takes video reads the video and its output is stored as a video', async () => {
    const video = { width: 640, height: 360, fps: 24 }
    const cut: Handler = ([, scope]) => {
      const { dir } = scope as StepRunScope
      return { outputs: [{ path: join(dir, 'cut.mp4'), kind: 'video', ...video, duration: 2, poster: join(dir, 'cut.png') }] }
    }
    const run = vi.fn(cut)
    const store = storing()
    const clip = { asset: 'clip.mp4', kind: 'video' as const, ...video, duration: 4 }
    await editSteps({ 'clip.plan': () => ({ output: { ...video, duration: 2 }, calls: [] }), 'clip.run': run }).run(
      { ...job([{ id: 'c', on: true, kind: `${PLUGIN}:clip`, version: 2, settings: {} }]), input: clip },
      { signal: new AbortController().signal, pay, progress: () => {}, store, origin: PERSON, named: {} },
    )
    expect((run.mock.calls[0]?.[0][0] as StepCall).input).toEqual({ path: join(ROOT, 'clip.mp4'), kind: 'video', ...video, duration: 4 })
    expect(store.mock.calls[0]?.[1].outputs).toEqual([
      expect.objectContaining({ kind: 'video', duration: 2, fps: 24, poster: expect.stringMatching(/cut\.png$/) }),
    ])
  })
})
