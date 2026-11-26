import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { z } from 'zod'
import type { Capabilities } from '@picreation/plugin-api'
import type { Backends } from './backend'
import type { Components } from './components'
import type { Downloads } from './downloads'
import type { StepRuns } from './editSteps'
import type { ModelLibrary } from './modelLibrary'
import { definePluginApi, pluginApi, type PluginApiError, type PluginApiServices, type PluginCaller } from './pluginApi'
import type { PluginManager } from './pluginManager'
import type { PrefsStore } from './prefs'
import type { ProcessSupervisor } from './processes'

/** A caller from plugin `id`, in /plugins/<id>, that declares `capabilities`. */
const from = (id: string, capabilities: Capabilities = {}): PluginCaller => ({
  id,
  actor: `plugin:${id}`,
  dir: `/plugins/${id}`,
  capabilities,
})
const caller = from('test.a')

/** A service whose every member fails the test if a call reaches it. */
const untouched = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error('a refused call ran')
    },
  },
)

function services(overrides: Partial<PluginApiServices> = {}): PluginApiServices {
  return {
    dataDir: '/data',
    backends: untouched as Backends,
    components: untouched as Components,
    gpu: untouched as PluginApiServices['gpu'],
    library: untouched as ModelLibrary,
    queue: untouched as Downloads,
    steps: untouched as StepRuns,
    processes: untouched as ProcessSupervisor,
    tell: () => {},
    declares: (plugin, backend) => plugin === 'test.a' && backend === 'a',
    execute: () => {
      throw new Error('a refused call ran')
    },
    ...overrides,
  }
}

const CATALOG = { ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

describe('pluginApi', () => {
  it.each([
    ['backends.catalog', ['a', 'ready']],
    ['backends.library', [7, {}]],
    ['components.need', []],
    ['downloads.cancel', [42]],
    ['downloads.enqueue', ['d1', { urls: ['file:///etc/passwd'], file: 'x', into: 'models', name: 'x' }]],
    ['models.classify', [{ kind: 'nonsense' }]],
    ['models.register', [{ path: 'relative/model.safetensors' }]],
    ['document.execute', ['']],
    ['gpu.devices', ['all']],
  ])('refuses %s with arguments %j that do not fit its schema, before it runs', async (method, args) => {
    await expect(pluginApi(services()).call(caller, method, args)).rejects.toMatchObject({ code: 'invalid' })
  })

  it.each(['models.forget', 'constructor'])('refuses the method %s it does not have, naming it', async (method) => {
    await expect(pluginApi(services()).call(caller, method, [])).rejects.toMatchObject({
      code: 'not-found',
      message: `内核没有提供 ${method}`,
    })
  })

  it.each([
    ['test.a', 'taken', [['a', CATALOG]]],
    ['test.b', 'refused', []],
  ])('a catalog for backend a from %s is %s, since a plugin reports only the backends it declares', async (id, outcome, taken) => {
    const catalog = vi.fn()
    const api = pluginApi(services({ backends: { catalog } as unknown as Backends }))
    const settled = await api.call(from(id), 'backends.catalog', ['a', CATALOG]).then(
      () => 'taken',
      (error: PluginApiError) => error.code,
    )
    expect(settled).toBe(outcome)
    expect(catalog.mock.calls).toEqual(taken)
  })

  it.each([
    ['test.a', 'r1', 'drawn'],
    ['test.b', 'r1', 'refused'],
    ['test.a', 'r2', 'refused'],
  ])('a redraw from %s for run %s is %s, since a plugin draws only within a run of its own under way', async (id, run, outcome) => {
    const redraw = vi.fn(async () => [])
    const steps: StepRuns = { running: (plugin, r) => plugin === 'test.a' && r === 'r1', redraw, engine: vi.fn() }
    const request = { input: '/tmp/in.png', prompt: '', strength: 0.5, seed: null }
    const settled = await pluginApi(services({ steps }))
      .call(from(id), 'edit.redraw', [run, request])
      .then(
        () => 'drawn',
        (error: PluginApiError) => error.code,
      )
    expect(settled).toBe(outcome)
    expect(redraw).toHaveBeenCalledTimes(outcome === 'drawn' ? 1 : 0)
  })

  const R = '理由'
  const PROGRAM = { name: 'engine', command: 'engine', args: [] }
  it.each<[string, string, unknown[], Capabilities, string]>([
    ['components.need', 'without process', ['uv'], {}, 'process'],
    ['components.need', 'with process', ['uv'], { process: { reason: R } }, 'ran'],
    ['process.supervise', 'without process', ['h', PROGRAM], {}, 'process'],
    ['process.supervise', 'with process', ['h', PROGRAM], { process: { reason: R } }, 'ran'],
    ['process.run', 'without process', ['h', PROGRAM], {}, 'process'],
    ['process.run', 'with process', ['h', PROGRAM], { process: { reason: R } }, 'ran'],
    ['document.execute', 'without project', ['node.create', {}], {}, 'project.access: write'],
    ['document.execute', 'with project read', ['node.create', {}], { project: { access: 'read', reason: R } }, 'project.access: write'],
    ['document.execute', 'with project write', ['node.create', {}], { project: { access: 'write', reason: R } }, 'ran'],
    ['models.register', 'of a library file without fs', [{ path: '/models/a.safetensors' }], {}, 'fs.read: models'],
    ['models.register', 'of a file of its own folder', [{ path: '/plugins/test.a/a.safetensors' }], {}, 'ran'],
    ['models.register', 'of a file of its data folder', [{ path: '/data/plugins/test.a/a.safetensors' }], {}, 'ran'],
    [
      'models.register',
      'of a file of another plugin’s data folder',
      [{ path: '/data/plugins/test.b/a.safetensors' }],
      {},
      'fs.read: models',
    ],
    ['models.register', 'of a path beside its folder', [{ path: '/plugins/test.a-x/a.safetensors' }], {}, 'fs.read: models'],
    [
      'models.register',
      'of a library file with fs models',
      [{ path: '/models/a.safetensors' }],
      { fs: { read: ['models'], reason: R } },
      'ran',
    ],
  ])('%s %s runs only when the caller declares what it needs', async (method, _, args, capabilities, outcome) => {
    const ran = vi.fn(() => ({ ok: true, result: null }))
    const api = pluginApi(
      services({
        components: { need: ran } as unknown as Components,
        library: { register: ran } as unknown as ModelLibrary,
        execute: ran as unknown as PluginApiServices['execute'],
        processes: {
          get: () => undefined,
          supervise: () => (ran(), { onLine: () => {}, onState: () => {} }),
          run: ran,
        } as unknown as ProcessSupervisor,
      }),
    )
    const settled = await api.call(from('test.a', capabilities), method, args).then(
      () => 'ran',
      (error: PluginApiError) => (error.code === 'capability' ? error.message : `${error.code}: ${error.message}`),
    )
    expect(settled).toBe(outcome === 'ran' ? 'ran' : `插件未声明能力「${outcome}」`)
    expect(ran).toHaveBeenCalledTimes(outcome === 'ran' ? 1 : 0)
  })

  it('answers gpu.devices with what the kernel’s GPU probe sees', async () => {
    const devices = [
      { index: 0, name: 'NVIDIA GeForce RTX 4090 Laptop GPU', vendor: 'nvidia' as const, driver: '580.95.05', totalBytes: 2 ** 34 },
    ]
    expect(await pluginApi(services({ gpu: { devices: async () => devices } })).call(caller, 'gpu.devices', [])).toEqual(devices)
  })
})

describe('definePluginApi', () => {
  it.each([
    [undefined, 'ran'],
    ['project', 'capability: 插件未声明能力「project」'],
  ])('runs a method only when the caller has its capability (missing: %s)', async (missing, outcome) => {
    const api = definePluginApi({ 'document.read': { args: z.tuple([]), capability: () => missing, run: () => 'ran' } })
    const settled = await api.call(caller, 'document.read', []).catch((error: PluginApiError) => `${error.code}: ${error.message}`)
    expect(settled).toBe(outcome)
  })
})

describe('the facade’s contract', () => {
  // A method reaches only the services the facade is built over. None of them saves the user's settings, whose file and
  // folder settings name the programs a plugin runs and the folders it reads, so neither a plugin nor an agent working
  // through one can set them.
  // eslint-disable-next-line vitest/expect-expect -- the assertions are on types, which `pnpm typecheck` checks
  it('no plugin api method writes plugin settings', () => {
    type Service = PluginApiServices[keyof PluginApiServices]
    expectTypeOf<Extract<Service, Pick<PrefsStore, 'update'>>>().toBeNever()
    expectTypeOf<Extract<Service, Pick<PluginManager, 'saveSetting'>>>().toBeNever()
    expectTypeOf<Extract<Service, PluginManager['saveSetting']>>().toBeNever()
  })
})
