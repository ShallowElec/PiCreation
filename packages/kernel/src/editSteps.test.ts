import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EditStepContribution, Made, StepCall } from '@picreation/plugin-api'
import { APP_MANIFEST } from './appManifest'
import { codec } from './codec'
import { Contributions } from './contributions'
import { EditSteps, type ContributedStep, type EditStepsDeps, type StepInput, type StepInvoke } from './editSteps'
import type { StepRunScope } from './plugin-host/protocol'
import type { InvokeOptions } from './pluginHost'
import { defaultRecipe } from './shared/image'

afterEach(() => {
  vi.useRealTimers()
})

const PLUGIN = 'acme.steps'
const ROOT = '/project/assets'
const MASK = `${'a'.repeat(64)}.png`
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

/** Plans the step's output at its input's size, with no engine calls, unless `handlers` say otherwise. */
function editSteps(handlers: Record<string, Handler>, backends: Partial<EditStepsDeps['backends']> = {}): EditSteps {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const manifest = {
    schemaVersion: 2 as const,
    id: PLUGIN,
    version: '1.0.0',
    name: 'Acme',
    engines: { '@picreation/plugin-api': '^0.5.0' },
    contributes: { editSteps: [CUT] },
  }
  contributions.rebuild([{ manifest, builtIn: false, enabled: true }])
  const plan: Handler = ([call]) => ({
    output: { width: (call as StepCall).input.width, height: (call as StepCall).input.height },
    calls: [],
  })
  return new EditSteps({
    contributions,
    invoke: invoker({ 'cut.plan': plan, ...handlers }),
    backends: { checkTask: async () => ({ ok: true }), ...backends } as EditStepsDeps['backends'],
    codec,
    assetPath: (asset) => join(ROOT, asset),
  })
}

const step = (id: string, settings: Record<string, unknown> = {}, kind = `${PLUGIN}:cut`): ContributedStep => ({
  id,
  on: true,
  kind,
  version: 2,
  settings: { mask: MASK, strength: 0.5, ...settings },
})
const input: StepInput = { asset: 'base.png', kind: 'image', width: 1024, height: 768 }
const job = (steps: ContributedStep[]) => ({ input, steps, description: '灯塔', recipe })

/** A run that writes one picture twice its input's width into its folder. */
const doubles: Handler = ([call, scope]) => {
  const { input } = call as StepCall
  const path = join((scope as StepRunScope).dir, 'out.png')
  return { outputs: [{ path, kind: 'image', width: input.width * 2, height: input.height }] }
}
/** Stores each step's output as the asset `<step id>.png`. */
const storing = () =>
  vi.fn(async (s: ContributedStep, made: { outputs: { width: number; height: number }[] }, _input: string) => ({
    asset: `${s.id}.png`,
    kind: 'image' as const,
    width: made.outputs[0]?.width ?? 0,
    height: made.outputs[0]?.height ?? 0,
  }))

describe('EditSteps.check', () => {
  it.each<[string, ContributedStep, Record<string, Handler>, Partial<EditStepsDeps['backends']>, string]>([
    ['whose plugin is missing, naming it', step('s', {}, 'gone.plugin:cut'), {}, {}, '缺少插件 gone.plugin'],
    ['whose settings are not valid', step('s', { strength: 2 }), {}, {}, '步骤设置不对：strength Too big: expected number to be <=1'],
    ['whose required field is empty', step('s', { mask: null }), {}, {}, '尚未选择区域'],
    ['by its plan', step('s'), { 'cut.plan': () => ({ blocker: '区域太小', output: { width: 1, height: 1 }, calls: [] }) }, {}, '区域太小'],
    [
      'when no backend offers a task its plan needs',
      step('s'),
      { 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls: [{ task: 'remove-background', width: 1024, height: 768 }] }) },
      { checkTask: async () => ({ ok: false, reason: '没有可用的后端能「去背景」' }) },
      '没有可用的后端能「去背景」',
    ],
  ])('a step %s is blocked with the reason', async (_, s, handlers, backends, blocker) => {
    expect(await editSteps(handlers, backends).check(job([s]))).toMatchObject([{ id: 's', blocker }])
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

  it('gives as costs the backends’ estimates of the plan’s engine calls, each variant counted', async () => {
    const calls = [
      { task: 'segment', width: 1024, height: 768 },
      { task: 'remove-background', width: 1024, height: 768, count: 2 },
    ]
    const checkTask = vi.fn(async (_: { task: string }) => ({ ok: true, cost: { amount: 0.25, currency: 'USD' }, runs: 'fal · BiRefNet' }))
    const [check] = await editSteps({ 'cut.plan': () => ({ output: { width: 1024, height: 768 }, calls }) }, { checkTask }).check(
      job([step('s')]),
    )
    expect(check).toMatchObject({ costs: [{ amount: 0.75, currency: 'USD' }], runs: 'fal · BiRefNet' })
    expect(check?.blocker).toBeUndefined()
    expect(checkTask.mock.calls.map(([call]) => call.task)).toEqual(['segment', 'remove-background'])
  })

  it('checks a step saved at an older version with its settings migrated, and shows those', async () => {
    const migrate = vi.fn(([settings]: unknown[]) => ({
      ...(settings as object),
      strength: (settings as { strength: number }).strength / 100,
    }))
    const old = { ...step('s', { strength: 40 }), version: 1 }
    const [check] = await editSteps({ 'cut.migrate': migrate }).check(job([old]))
    expect(check).toMatchObject({ settings: { mask: MASK, strength: 0.4 } })
    expect(check?.blocker).toBeUndefined()
    expect(migrate.mock.calls[0]?.[0]).toEqual([{ mask: MASK, strength: 40 }, 1])
  })

  it('says the plugin does not answer when its plan takes longer than 3 s', async () => {
    vi.useFakeTimers()
    const checking = editSteps({ 'cut.plan': () => new Promise(() => {}) }).check(job([step('s')]))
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

  it('reports progress as the share of all the steps, named by the step, whatever the plugin reports', async () => {
    const reported: unknown[] = []
    const run: Handler = (args, options) => {
      options?.progress?.('progress', null)
      options?.progress?.('progress', { fraction: 0.5, phase: '分析' })
      return doubles(args)
    }
    await editSteps({ 'cut.run': run }).run(job([step('one'), step('two')]), {
      signal: new AbortController().signal,
      progress: (p) => reported.push(p),
      store: storing(),
    })
    expect(reported.slice(3)).toEqual([
      { phase: '抠图 · 2/2', fraction: 0.5 },
      { phase: '抠图 · 2/2', fraction: 0.5 },
      { phase: '抠图 · 2/2 · 分析', fraction: 0.75 },
    ])
  })

  it('keeps the outputs of the steps before one that fails', async () => {
    const store = storing()
    const run: Handler = (args) => ((args[0] as StepCall).input.width > 1024 ? Promise.reject(new Error('显存不足')) : doubles(args))
    const running = editSteps({ 'cut.run': run }).run(job([step('one'), step('two')]), {
      signal: new AbortController().signal,
      progress: () => {},
      store,
    })
    await expect(running).rejects.toThrow('显存不足')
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
    const running = steps.run(job([step('s')]), { signal: abort.signal, progress: () => {}, store: storing() })
    await vi.waitFor(() => expect(task).toHaveBeenCalled())
    abort.abort(new Error('已取消'))
    await expect(running).rejects.toThrow('已取消')
    expect(engineSignal?.aborted).toBe(true)
  })

  it('refuses an output outside the run’s folder', async () => {
    const store = storing()
    const outside: Handler = () => ({ outputs: [{ path: '/etc/passwd', kind: 'image', width: 1, height: 1 }] })
    const running = editSteps({ 'cut.run': outside }).run(job([step('s')]), {
      signal: new AbortController().signal,
      progress: () => {},
      store,
    })
    await expect(running).rejects.toThrow('插件把结果写到了这一步的文件夹之外')
    expect(store).not.toHaveBeenCalled()
  })
})
