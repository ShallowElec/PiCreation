import type { Limits, PluginFix } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import type { GenerateHooks, Job, Runner } from '../backend'
import { PluginError } from '../pluginHost'
import { PluginGone, RunFailure } from '../runs'
import type { GpuState, PluginSetting } from '../shared/api'
import type { Recipe } from '../shared/image'
import { fixesFor, gpuRunner, runFailure, type Fix, type GpuRunDeps } from './fixes'

const GiB = 2 ** 30
const DIFFUSERS = 'picreation.backend-diffusers'

const recipe = (over: Partial<Recipe> = {}): Recipe => ({
  output: 'image',
  prompt: '雾中灯塔',
  negative: '',
  model: 'flux',
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: '',
  steps: 20,
  cfg: 3.5,
  shift: 3,
  seed: 7,
  width: 2048,
  height: 2048,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
  ...over,
})

/** The diffusers plugin's `vram` setting, at `value`. */
const vram = (value = 'auto'): PluginSetting => ({
  plugin: DIFFUSERS,
  key: 'vram',
  type: 'choice',
  title: '显存',
  options: ['auto', 'low', 'lowest'].map((v) => ({ value: v, title: v })),
  value,
})

/** ComfyUI holds 3 GiB and MOSS a little; Blender holds 2 GiB, Xorg a little, and a Windows game an unknown amount. */
const GPU: GpuState = {
  devices: [{ index: 0, name: 'RTX 4090 Laptop', totalBytes: 16 * GiB, usedBytes: 14 * GiB }],
  holders: [
    { plugin: 'picreation.backend-comfyui', name: 'ComfyUI', bytes: 3 * GiB, busy: false },
    { plugin: DIFFUSERS, name: 'Diffusers 本地引擎', bytes: 9 * GiB, busy: false },
    { plugin: 'picreation.backend-moss', name: 'MOSS', bytes: 256 * 2 ** 20, busy: false },
  ],
  others: [
    { pid: 10, name: 'blender', bytes: 2 * GiB },
    { pid: 11, name: 'Xorg', bytes: 300 * 2 ** 20 },
    { pid: 12, name: 'game.exe' },
  ],
  pressure: 'high',
}
const QUIET: GpuState = { ...GPU, holders: [], others: [] }

const LOW: PluginFix = { label: '改用省显存模式（较慢）后重试', setting: 'vram', value: 'low' }

const oom = (fixes: PluginFix[] = []) => ({ message: '显存不足', code: 'out_of_memory', plugin: DIFFUSERS, fixes })
const labels = (fixes: Fix[]) => fixes.map((f) => f.label)

describe('fixesFor', () => {
  it.each<[string, Partial<Recipe>, Limits | undefined, string[]]>([
    ['a picture without sizes of its model: about 70 % of the area on the 64 grid', {}, undefined, ['改为 1728×1728 后重试']],
    [
      "a picture with its model's sizes: the next smaller one of the same shape",
      { width: 1280, height: 720 },
      {
        sizes: [1280, 1024, 848, 832]
          .map((width) => ({ width, height: Math.round((width * 9) / 16) }))
          .concat({ width: 720, height: 1280 }),
      },
      ['改为 1024×576 后重试'],
    ],
    ['a picture whose smaller size would have a side under 512', { width: 512, height: 512 }, undefined, []],
    ['a picture whose model has no smaller size of its shape', { width: 848, height: 480 }, { sizes: [{ width: 848, height: 480 }] }, []],
    [
      "a video with its model's lengths: also the next shorter one",
      { output: 'video', width: 1280, height: 720, duration: 5 },
      { sizes: [{ width: 832, height: 480 }], durations: [2, 3, 5] },
      ['改为 832×480 后重试', '缩短到 3 秒后重试'],
    ],
    [
      'a video without lengths of its model: also 60 % of it',
      { output: 'video', duration: 5 },
      undefined,
      ['改为 1728×1728 后重试', '缩短到 3 秒后重试'],
    ],
    ['a one-second video: nothing shorter', { output: 'video', width: 512, height: 512, duration: 1 }, undefined, []],
  ])('offers for %s', (_, over, limits, expected) => {
    const { fixes } = fixesFor(oom(), { recipe: recipe(over), ...(limits ? { limits } : {}), settings: [], gpu: QUIET })
    expect(labels(fixes)).toEqual(expected)
  })

  it('offers freeing the other runtimes worth it, then the plugin’s fixes, then a smaller size, and names other programs', () => {
    const { message, fixes } = fixesFor(oom([LOW]), { recipe: recipe(), settings: [vram()], gpu: GPU })
    expect(labels(fixes)).toEqual(['释放「ComfyUI」占用的 3.0 GB 并重试', LOW.label, '改为 1728×1728 后重试'])
    expect(fixes.slice(0, 2).map((f) => f.action)).toEqual([
      { kind: 'free', plugin: 'picreation.backend-comfyui' },
      { kind: 'setting', plugin: DIFFUSERS, setting: 'vram', value: 'low' },
    ])
    expect(message).toBe('显存不足；其他程序占用 2.0 GB：blender')
  })

  it.each<[string, string, Partial<Recipe> | undefined]>([
    ['a run that did not start for want of free memory, which no smaller picture would', 'memory_taken', {}],
    ['an edit step, which has no size of its own', 'out_of_memory', undefined],
  ])('offers to free memory and names other programs, but no smaller size, for %s', (_, code, over) => {
    const { message, fixes } = fixesFor({ ...oom(), code }, { ...(over ? { recipe: recipe(over) } : {}), settings: [], gpu: GPU })
    expect(labels(fixes)).toEqual(['释放「ComfyUI」占用的 3.0 GB 并重试'])
    expect(message).toBe('显存不足；其他程序占用 2.0 GB：blender')
  })

  it.each<[string, PluginFix, PluginSetting[]]>([
    ['a setting the plugin does not have', { ...LOW, setting: 'cache' }, [vram()]],
    ["another plugin's setting", LOW, [{ ...vram(), plugin: 'picreation.backend-comfyui' }]],
    ['a setting that is not a choice', LOW, [{ ...vram(), type: 'file' }]],
    ['a value the setting does not offer', { ...LOW, value: 'none' }, [vram()]],
    ['the value the setting has already', LOW, [vram('low')]],
    ['a blank label', { ...LOW, label: ' ' }, [vram()]],
  ])('drops a plugin fix naming %s', (_, fix, settings) => {
    const { fixes } = fixesFor(oom([fix]), { recipe: recipe({ width: 512, height: 512 }), settings, gpu: QUIET })
    expect(fixes).toEqual([])
  })

  it('offers only the plugin’s own fixes for a failure that is not running out of memory', () => {
    const failure = { ...oom([LOW]), code: 'model' }
    expect(labels(fixesFor(failure, { recipe: recipe(), settings: [vram()], gpu: GPU }).fixes)).toEqual([LOW.label])
  })
})

describe('gpuRunner', () => {
  const job: Job = { node: 'n', recipe: recipe(), inputs: [] }
  const hooks = (progress: GenerateHooks['progress']): GenerateHooks => ({
    signal: new AbortController().signal,
    progress,
    preview: () => undefined,
    submitted: () => undefined,
    made: async () => undefined,
  })
  const wrap = (runner: Runner, place: { cloud: boolean; machine?: string }) =>
    gpuRunner(runner, { model: () => place, settings: () => [vram()], gpu: () => GPU })

  it.each([
    ['on this machine', { cloud: false }, { usedBytes: 14 * GiB, totalBytes: 16 * GiB }, undefined],
    ['at a provider', { cloud: true }, undefined, undefined],
    ['on a remote machine', { cloud: false, machine: 'm-aaaaaaaaaa' }, undefined, 'm-aaaaaaaaaa'],
  ])('a run %s reports this GPU’s memory only when it uses it, and the machine it is on', async (_, place, vram, machine) => {
    const seen: unknown[] = []
    const runner = wrap({ generate: async (_, h) => h.progress({ fraction: 0.5 }) }, place)
    await runner.generate(
      job,
      hooks((p) => seen.push([p.vram, p.machine])),
    )
    expect(seen).toEqual([[vram, machine]])
  })

  it.each([{ cloud: true }, { cloud: false, machine: 'm-aaaaaaaaaa' }])(
    'keeps a remote memory failure free of local GPU owners and actions at %j',
    async (place) => {
      const error = new PluginError('显存不足', DIFFUSERS, 'out_of_memory', [])
      const runner = wrap({ generate: () => Promise.reject(error) }, place)
      await expect(
        runner.generate(
          job,
          hooks(() => undefined),
        ),
      ).rejects.toMatchObject({
        code: 'out_of_memory',
        message: '显存不足',
        fixes: [{ action: { kind: 'recipe' } }],
      })
    },
  )

  it('offers a run that began while its engine was starting what its model allows by the time it fails', async () => {
    let place: ReturnType<GpuRunDeps['model']>
    const error = new PluginError('显存不足', DIFFUSERS, 'out_of_memory', [])
    const starting: Runner = {
      generate: () => {
        place = { cloud: false, limits: { sizes: [{ width: 768, height: 768 }] } }
        return Promise.reject(error)
      },
    }
    const run = gpuRunner(starting, { model: () => place, settings: () => [], gpu: () => GPU }).generate(
      job,
      hooks(() => undefined),
    )
    const { fixes } = (await run.catch((e: unknown) => e)) as RunFailure
    expect(labels(fixes)).toEqual(['释放「ComfyUI」占用的 3.0 GB 并重试', '改为 768×768 后重试'])
  })

  it.each([
    ['incompatible_tier', 'incompatible_tier'],
    ['unknown plugin diagnostic', 'engine_error'],
  ])('keeps the public category of %s on the run', async (code, expected) => {
    const error = new PluginError('请更改质量', DIFFUSERS, code, [])
    const runner = wrap({ generate: () => Promise.reject(error) }, { cloud: false })
    await expect(
      runner.generate(
        job,
        hooks(() => undefined),
      ),
    ).rejects.toMatchObject({ code: expected, message: error.message })
  })

  it('keeps that a run did not start for want of free memory as its category', () => {
    expect(runFailure(new PluginError('显存不足', DIFFUSERS, 'memory_taken', []), { settings: [], gpu: GPU }).code).toBe('memory_taken')
  })

  it('fails a run whose plugin said why with the fixes for it, and passes any other failure on as it is', async () => {
    const failing = (error: Error) =>
      wrap({ generate: () => Promise.reject(error) }, { cloud: false }).generate(
        job,
        hooks(() => undefined),
      )
    const failure = await failing(new PluginError('显存不足', DIFFUSERS, 'out_of_memory', [LOW], 'CUDA oom')).catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(RunFailure)
    expect(labels((failure as RunFailure).fixes)).toContain(LOW.label)
    expect((failure as RunFailure).detail).toBe('CUDA oom')
    const killed = await failing(new PluginGone('「引擎甲」意外退出，可能是内存不足', 'exited')).catch((e: unknown) => e)
    expect(killed).toEqual(new RunFailure('「引擎甲」意外退出，可能是内存不足', { code: 'exited' }))
    const other = new Error('网络断开')
    await expect(failing(other)).rejects.toBe(other)
  })
})
