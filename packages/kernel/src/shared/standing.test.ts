import type { LibraryItem } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import type { BackendInfo, BackendSummary, ComponentInfo, EnvInfo, KeyCheck } from './api'
import { SERVER_MACHINE } from './calls/machines'
import type { LibraryModel } from './models'
import { localStart, modelStanding, modelUnreached, newPictureRecipe, placeBlocker, taskSetup, unreached } from './standing'

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

/** Model `m`, offered by backend `b` of plugin `p` alone, which is as `b` says. */
const offeredBy = (b: Partial<BackendSummary>): BackendInfo => ({
  models: [{ id: 'm', name: 'M', backend: 'b', tiers: [], capabilities: ['text-to-image'] }],
  backends: [{ id: 'b', name: '引擎', plugin: 'p', ready: true, offers, ...b }],
  runsOn: {},
})

const env = (state: EnvInfo['state']) => ({ plugin: 'p', state })

it.each<[string, Partial<BackendSummary>, Pick<EnvInfo, 'plugin' | 'state'>[], string | undefined, boolean]>([
  ['an engine whose Python environment is not installed', { ready: false }, [env('absent')], 'uninstalled', false],
  ['an engine installed on its Python environment and not running', { ready: false }, [env('ready')], 'stopped', false],
  [
    'an engine with nothing of its own to install, such as a WebUI of the user’s own, not running',
    { ready: false },
    [],
    'uninstalled',
    false,
  ],
  ['a disconnected service whose model store is unreachable', { ready: false, library: { items: [] } }, [], 'uninstalled', false],
  [
    'an engine with no build for this machine',
    { ready: false, library: { items: [], unsupported: '需要 AVX2' } },
    [],
    'uninstalled',
    false,
  ],
  ['a platform that refused its key', { cloud: true, key: { state: 'invalid', reason: '401' } }, [], 'key', false],
  ['a platform the last check did not reach', { cloud: true, key: { state: 'unknown', offline: true } }, [], undefined, true],
])('a model on %s stands as its engine or platform does', (_, backend, envs, state, away) => {
  const info = offeredBy(backend)
  expect({ state: placeBlocker(info, envs, 'm', 'b')?.state, away: !!unreached(info, 'b') }).toEqual({ state, away })
})

it('keeps the model picker and library on the chosen server engine’s environments', () => {
  const id = `b@${SERVER_MACHINE}`
  const info = offeredBy({ id, machine: SERVER_MACHINE, ready: false })
  const envs = [
    { ...env('ready'), backend: 'b' },
    { ...env('installing'), backend: 'other' },
  ]
  expect(placeBlocker(info, envs, 'm', id)?.state).toBe('stopped')
  expect(modelStanding(remoteModel([id]), info, envs).state).toBe('stopped')
  expect(placeBlocker(info, [...envs, env('absent')], 'm', id)?.why).toBe('需要「引擎」')
})

/** A library that lists one build of its backend's engine, in `state`. */
const builds = (state: 'installed' | 'available' | 'downloading') => ({ items: [{ id: 'v1', kind: 'engine' as const, name: 'v1', state }] })

const remoteModel = (runsOn: string[] = ['b']): LibraryModel => ({
  id: 'm',
  name: 'M',
  kind: 'model',
  state: 'ready',
  source: 'imported',
  locations: [],
  machines: [{ machine: 'gpu-box', present: true }],
  size: 10,
  runsOn,
  capabilities: [],
  favourite: false,
})

it.each<[string, Partial<BackendSummary>, string, Pick<EnvInfo, 'plugin' | 'state'>[]?]>([
  ['busy starting it', { library: builds('installed'), busy: '正在启动引擎' }, '「引擎（机房）」正在启动'],
  ['downloading a build of it', { library: builds('downloading') }, '「引擎（机房）」正在安装'],
  // The page's environment of the same plugin is no install of the engine on a remote machine.
  [
    'busy starting it while this machine builds its plugin’s environment',
    { library: builds('installed'), busy: '正在启动引擎' },
    '「引擎（机房）」正在启动',
    [env('installing')],
  ],
  // One on a remote machine was set up there, whatever builds its library lists: never 未安装.
  ['not running, listing no build of it as installed', { library: builds('available') }, '「引擎（机房）」没有运行'],
])('a model on a remote machine’s engine %s stands the same in the model picker and the 模型库', (_, how, why, envs = []) => {
  const info = offeredBy({ name: '引擎（机房）', machine: 'gpu-box', ready: false, ...how })
  const model: LibraryModel = {
    id: 'm',
    name: 'M',
    kind: 'model',
    state: 'ready',
    source: 'imported',
    locations: [],
    machines: [{ machine: 'gpu-box', present: true }],
    size: 10,
    runsOn: ['b'],
    capabilities: [],
    favourite: false,
  }
  expect([placeBlocker(info, envs, 'm', 'b')?.why, modelStanding(model, info, envs).why]).toEqual([why, why])
})

it('a model whose remote machine is disconnected names that machine in the picker and the 模型库', () => {
  const info = offeredBy({
    name: '引擎（机房）',
    machine: 'gpu-box',
    machineOffline: true,
    ready: false,
    problem: '连接已断开，正在重连',
  })
  const model = remoteModel()
  const blocker = placeBlocker(info, [], 'm', 'b')
  const standing = modelStanding(model, info, [])
  expect({ blocker, standing: { state: standing.state, why: standing.why, at: standing.at?.machine } }).toEqual({
    blocker: { state: 'disconnected', why: '「引擎（机房）」：连接已断开，正在重连', plugin: 'p', machine: 'gpu-box' },
    standing: { state: 'disconnected', why: '「引擎（机房）」：连接已断开，正在重连', at: 'gpu-box' },
  })
})

it('a model none of its backends can run stands as not supported, with why, whether its engine runs or not', () => {
  const unfit = '该模型需要 8 GB 显存'
  for (const ready of [true, false]) {
    const info = offeredBy({ ready })
    Object.assign(info.models[0]!, { unfit, capabilities: [] })
    const model: LibraryModel = { ...remoteModel(), machines: [], unfit, missing: [{ kind: 'vae', offers: [] }] }
    expect([placeBlocker(info, [], 'm', 'b'), modelStanding(model, info, [])]).toEqual([
      { state: 'unsupported', why: unfit },
      { state: 'unsupported', why: unfit, runs: [] },
    ])
  }
})

it('a new picture starts with no model that does not fit this machine, though its engine runs', () => {
  const info = offeredBy({})
  Object.assign(info.models[0]!, { unfit: '该模型需要 8 GB 显存', capabilities: [] })
  expect(newPictureRecipe({ model: 'm', tier: '', width: 1024, height: 1024, count: 1 }, info).model).toBe('')
})

it('keeps another ready place usable while a remote machine is disconnected', () => {
  const info = offeredBy({ machine: 'gpu-box', machineOffline: true, ready: false, problem: '连接已断开' })
  info.backends.push({ id: 'local', name: '本机引擎', plugin: 'local', ready: true, offers })
  info.models.push({ id: 'm', name: 'M', backend: 'local', tiers: [], capabilities: ['text-to-image'] })
  const model = remoteModel(['b', 'local'])
  expect({ blocker: placeBlocker(info, [], 'm', 'local'), standing: modelStanding(model, info, []).state }).toEqual({
    blocker: null,
    standing: 'ready',
  })
})

it.each<[string, ReturnType<typeof builds>, string, string]>([
  ['does not turn an uninstalled local engine into a stopped one', builds('available'), 'disconnected', '「引擎」：连接已断开'],
  ['names a connected stopped engine before an offline one', builds('installed'), 'stopped', '「本机引擎」没有运行'],
])('a disconnected remote machine %s', (_, library, state, why) => {
  const info = offeredBy({ machine: 'gpu-box', machineOffline: true, ready: false, problem: '连接已断开' })
  info.backends.push({ id: 'local', name: '本机引擎', plugin: 'local', ready: false, library, offers })
  info.models.push({ id: 'm', name: 'M', backend: 'local', tiers: [], capabilities: ['text-to-image'] })
  const model = remoteModel(['b', 'local'])
  expect(modelStanding(model, info, [])).toMatchObject({ state, why })
})

// Its owner installs a server's engines and their environments as this computer's, and its owner's page hears them.
it.each<[string, Partial<BackendSummary>, Pick<EnvInfo, 'plugin' | 'state'>[]]>([
  ['whose Python environment is being built', { library: builds('installed') }, [env('installing')]],
  ['not installed', { library: builds('available') }, []],
])('a model on a server’s engine %s stands in the model picker and the 模型库 as on this computer’s: 未安装', (_, how, envs) => {
  const model: LibraryModel = {
    id: 'm',
    name: 'M',
    kind: 'model',
    state: 'ready',
    source: 'imported',
    locations: [],
    machines: [{ machine: SERVER_MACHINE, present: true }],
    size: 10,
    runsOn: ['b'],
    capabilities: [],
    favourite: false,
  }
  const stands = (machine?: string) => {
    const info = offeredBy({ ready: false, ...how, ...(machine === undefined ? {} : { machine }) })
    const blocker = placeBlocker(info, envs, 'm', 'b')
    const standing = modelStanding(model, info, envs)
    return { picker: [blocker?.state, blocker?.why], library: [standing.state, standing.why] }
  }
  const server = stands(SERVER_MACHINE)
  expect({ ...server, states: [server.picker[0], server.library[0]] }).toEqual({ ...stands(), states: ['uninstalled', 'uninstalled'] })
})

it.each<[string, KeyCheck, string | undefined]>([
  ['offline', { state: 'unknown', offline: true }, '上次检查连不上「BFL」'],
  ['ready', { state: 'valid' }, undefined],
])('a model on a platform that refused its key and on one %s stands as the other does', (_, bfl, why) => {
  const platform = (id: string, key: KeyCheck) => ({ id, name: id.toUpperCase(), plugin: id, ready: true, cloud: true, offers, key })
  const info: BackendInfo = {
    models: ['fal', 'bfl'].map((backend) => ({ id: 'kontext', name: 'Kontext', backend, tiers: [], capabilities: ['text-to-image'] })),
    backends: [platform('fal', { state: 'invalid', reason: '401' }), platform('bfl', bfl)],
    runsOn: {},
  }
  expect(modelUnreached(info, 'kontext')).toBe(why)
})

it('a file no installed engine runs is not installed for the engine with a build recommended for this machine, which it names', () => {
  const engine = (id: string, name: string, recommended: boolean): BackendSummary => ({
    id,
    name,
    plugin: id,
    ready: false,
    offers,
    library: { items: [{ id: `${id}-build`, kind: 'engine', name, state: 'available', ...(recommended ? { recommended } : {}) }] },
  })
  const lora: LibraryModel = {
    id: 'sha256:aa',
    name: 'tiny-lora',
    kind: 'lora',
    state: 'ready',
    source: 'imported',
    locations: ['/models/tiny-lora.safetensors'],
    machines: [{ machine: null, present: true }],
    size: 10,
    runsOn: ['diffusers', 'sdcpp'],
    capabilities: [],
    favourite: false,
  }
  // Diffusers builds a Python environment, which no build of its own is recommended over.
  const info = { backends: [engine('diffusers', 'Diffusers 本地引擎', false), engine('sdcpp', 'stable-diffusion.cpp', true)] }
  const { state, why, at } = modelStanding(lora, info, [{ plugin: 'diffusers', state: 'absent' }])
  expect({ state, why, at: at?.id }).toEqual({
    state: 'uninstalled',
    why: 'stable-diffusion.cpp',
    at: 'sdcpp',
  })
})

describe('localStart', () => {
  /** An engine of `machine` whose library offers a build and a model, each recommended or not. */
  const engine = (id: string, build: boolean, model: boolean, machine?: string): BackendSummary => ({
    id,
    name: id,
    plugin: id,
    ready: false,
    offers,
    ...(machine ? { machine } : {}),
    library: {
      items: [
        { id: `${id}-build`, kind: 'engine', name: id, state: 'available', ...(build ? { recommended: true } : {}) },
        { id: `${id}-vae`, kind: 'vae', name: 'VAE', state: 'available', recommended: true },
        { id: `${id}-model`, kind: 'model', name: 'model', state: 'available', ...(model ? { recommended: true } : {}) },
      ],
    },
  })
  // Diffusers builds a Python environment, so its release is recommended whatever the machine.
  const envs = [{ plugin: 'diffusers', state: 'absent' as const }]

  it.each([
    [
      'an NVIDIA GPU MOSS runs on',
      [engine('diffusers', true, true), engine('moss', true, true), engine('sdcpp', true, false)],
      undefined,
      'moss',
      'moss-model',
    ],
    [
      'no GPU',
      [engine('diffusers', true, true), engine('moss', false, true), engine('sdcpp', true, true)],
      undefined,
      'sdcpp',
      'sdcpp-model',
    ],
    // As a GTX 1060 6 GB: sd.cpp recommends its CUDA build and keeps its model back for the starter plan that fits.
    [
      'an NVIDIA GPU MOSS does not run on',
      [engine('diffusers', true, true), engine('moss', false, true), engine('sdcpp', true, false)],
      undefined,
      'sdcpp',
      undefined,
    ],
    [
      'an engine recommending a build alone before one recommending a model too',
      [engine('sdcpp', true, false), engine('moss', true, true)],
      undefined,
      'moss',
      'moss-model',
    ],
    [
      'a remote machine, of its own engines',
      [engine('sdcpp', true, true), engine('moss', true, true, 'gpu-box')],
      'gpu-box',
      'moss',
      'moss-model',
    ],
    [
      'this machine beside a remote one',
      [engine('moss', true, true, 'gpu-box'), engine('sdcpp', true, true)],
      undefined,
      'sdcpp',
      'sdcpp-model',
    ],
  ])('on a machine with %s is one engine and its model', (_, backends, machine, engineId, modelId) => {
    const start = localStart(backends, envs, machine)
    expect({ backend: start?.backend.id, engine: start?.engine.id, model: start?.model?.id }).toEqual({
      backend: engineId,
      engine: `${engineId}-build`,
      model: modelId,
    })
  })

  it('is none where no engine of the machine recommends a build, nor a platform', () => {
    const platform = { ...engine('fal', true, true), cloud: true as const }
    expect(localStart([engine('diffusers', true, true), engine('moss', false, true), platform], envs)).toBeUndefined()
  })
})

describe('newPictureRecipe', () => {
  const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: [], capabilities: ['text-to-image' as const] })
  const backend = (id: string, ready: boolean, missing?: string, key?: KeyCheck) => ({
    id,
    name: id,
    plugin: id,
    ready,
    ...(missing ? { missing } : {}),
    ...(key ? { key } : {}),
  })
  /** `local` runs, `cloud` lacks its key and `starting` is not ready, each with two models but `local`. */
  const info = (...backends: ReturnType<typeof backend>[]) =>
    ({
      id: 'local',
      capabilities: [],
      ...offers,
      models: [model('sketch', 'local'), model('cloud-a', 'cloud'), model('slow-a', 'starting'), model('paint', 'local')],
      runsOn: {},
      backends: backends.map((b) => ({ ...b, offers })),
    }) as unknown as BackendInfo
  /** Before the active backend has reported: it offers nothing yet. */
  const starting = { ...info(backend('local', false)), models: [], starting: true } as BackendInfo
  const all = info(backend('local', true), backend('cloud', true, 'API 密钥'), backend('starting', false))
  const settings = (model: string) => ({ model, tier: '', width: 1024, height: 768, count: 1 })

  it.each([
    ['the user’s default when it can run', all, 'paint', 'paint'],
    ['the first that can run when the default’s platform has no key', all, 'cloud-a', 'sketch'],
    ['the first that can run when the default’s backend is not ready', all, 'slow-a', 'sketch'],
    [
      'the first that can run when the default’s platform refused its key',
      info(backend('local', true), backend('cloud', true, undefined, { state: 'invalid', reason: 'API 密钥无效' })),
      'cloud-a',
      'sketch',
    ],
    ['the first that can run when the default is offered by none', all, 'gone', 'sketch'],
    [
      'the first that can run when its backend lists the default as lacking a node pack',
      { ...all, models: all.models.map((m) => (m.id === 'paint' ? { ...m, lacking: ['节点包 ComfyUI-KJNodes'] } : m)) },
      'paint',
      'sketch',
    ],
    [
      'none when no model can run, rather than the default',
      info(backend('cloud', true, 'API 密钥'), backend('starting', false)),
      'slow-a',
      '',
    ],
    ['the user’s default while the backends are starting, as the run waits for them', starting, 'paint', 'paint'],
    [
      'one that runs here before the first, whose platform the last check did not reach',
      {
        ...info(backend('local', true), backend('cloud', true, undefined, { state: 'unknown', offline: true })),
        models: [model('cloud-a', 'cloud'), model('sketch', 'local')],
      },
      '',
      'sketch',
    ],
  ])('starts on %s', (_, offered, chosen, picked) => {
    expect(newPictureRecipe(settings(chosen), offered).model).toBe(picked)
  })

  it('starts an unpicked picture on a prompt model, without borrowing inputs from a different backend', () => {
    const grade = { ...model('grade', 'local'), takes: [] }
    const other = { ...model('grade', 'other'), takes: ['prompt' as const] }
    const offered = {
      ...info(backend('local', true), backend('other', true)),
      runsOn: { grade: 'local' },
      models: [grade, other, model('sketch', 'local')],
    }
    expect(newPictureRecipe(settings(''), offered).model).toBe('sketch')
    expect(newPictureRecipe(settings('grade'), offered).model).toBe('grade')
    expect(newPictureRecipe(settings(''), { ...offered, models: [grade, other] }).model).toBe('')
  })

  it('starts a default 1024×768 on a model of five sizes at its size of the nearest shape, 1184×864', () => {
    const sizes = [
      { width: 1024, height: 1024 },
      { width: 1344, height: 768 },
      { width: 768, height: 1344 },
      { width: 1184, height: 864 },
      { width: 864, height: 1184 },
    ]
    const offered = { ...all, models: [{ ...model('gemini', 'local'), limits: { sizes } }] }
    expect(newPictureRecipe(settings('gemini'), offered)).toMatchObject({ model: 'gemini', width: 1184, height: 864 })
  })
})

describe('taskSetup', () => {
  const MB = 1e6
  const item = (task: string, size: number, how: Partial<LibraryItem> = {}) =>
    ({ id: task, kind: 'model', name: task, size: size * MB, state: 'available', capabilities: [task], ...how }) as LibraryItem
  const selects = (how?: Partial<LibraryItem>) => item('segment', 184, how)
  const cuts = (how?: Partial<LibraryItem>) => item('remove-background', 181, how)
  const python = (state: EnvInfo['state'], how: Partial<EnvInfo> = {}): EnvInfo => ({
    plugin: 'p',
    id: 'onnx',
    name: 'ONNX Runtime',
    bytes: 51 * MB,
    python: '3.12',
    state,
    previous: false,
    ...how,
  })
  const uv = (how: Partial<ComponentInfo> = {}): ComponentInfo => ({
    id: 'uv',
    owner: 'app',
    name: 'uv',
    purpose: '',
    state: 'missing',
    ...how,
  })
  const python3 = (version: string) => uv({ id: 'python', name: 'Python', state: 'system', path: '/usr/bin/python3', version })
  const half = { progress: { fraction: 0.5, phase: '正在下载' } }
  /** An engine not ready that offers to download `items`, standing as `how` says. */
  const engine = (items: LibraryItem[], how: Partial<BackendSummary> = {}): Omit<BackendInfo, 'runsOn'> => ({
    models: [],
    backends: [{ id: 'onnx', name: 'ONNX Runtime', plugin: 'p', ready: false, offers, library: { items }, ...how }],
  })

  it.each<[string, LibraryItem[], EnvInfo[], ComponentInfo[], object]>([
    [
      'the environment and the model, before anything is there',
      [selects(), cuts()],
      [python('absent')],
      [uv({ path: '/usr/bin/uv' })],
      { state: 'missing', update: false, ask: 235 * MB, whole: 235 * MB, left: 235 * MB },
    ],
    ['uv too, once its size is known', [selects()], [python('absent')], [uv({ size: 20 * MB })], { state: 'missing', ask: 255 * MB }],
    ['uv without a size, until then', [selects()], [python('absent')], [uv()], { state: 'missing', ask: 235 * MB }],
    ['a Python too, where there is none', [selects()], [python('absent')], [uv({ id: 'python' })], { ask: 265 * MB }],
    ['a Python too, where there is only one of another version', [selects()], [python('absent')], [python3('3.13.1')], { ask: 265 * MB }],
    ['no Python, where there is one of its version', [selects()], [python('absent')], [python3('3.12.9')], { ask: 235 * MB }],
    ['its own model alone, once another tool is fetching the environment', [selects()], [python('installing')], [uv()], { ask: 184 * MB }],
    ['its own model alone, once the environment is there', [selects()], [python('ready')], [uv()], { state: 'missing', ask: 184 * MB }],
    [
      'nothing more while all of it is on its way, and how much of it is still to come',
      [selects({ state: 'downloading', ...half })],
      [python('installing', half)],
      [],
      { state: 'coming', ask: 0, whole: 235 * MB, left: 117.5 * MB },
    ],
    [
      'nothing more once all of it is there, until the engine takes it up',
      [selects({ state: 'installed' })],
      [python('ready')],
      [],
      { state: 'coming', whole: 0, left: 0 },
    ],
    [
      'why part of it stopped, while another part still comes',
      [selects({ state: 'failed', problem: '连接中断' })],
      [python('installing', half)],
      [],
      { state: 'failed', moving: true, problem: '连接中断', ask: 184 * MB },
    ],
    [
      'what is left of a download the person paused, while the environment still comes',
      [selects({ state: 'downloading', paused: true, ...half })],
      [python('installing', half)],
      [],
      { state: 'paused', moving: true, ask: 92 * MB, left: 117.5 * MB },
    ],
    [
      'the environment too, where a download is paused and the environment is not on its way',
      [selects({ state: 'downloading', paused: true, ...half })],
      [python('absent')],
      [],
      { state: 'missing', moving: false, ask: 143 * MB },
    ],
    [
      'an update, where all it lacks is a newer environment',
      [selects({ state: 'installed' })],
      [python('outdated')],
      [],
      { state: 'missing', update: true, ask: 51 * MB },
    ],
  ])('a tool nothing ready can do names %s', (_, items, envs, components, setup) => {
    expect(taskSetup(['segment'], engine(items), envs, components)).toMatchObject(setup)
  })

  it('counts a shared environment once and only reports a failure on the engine that needs it', () => {
    const info = { models: [], backends: [...engine([selects()]).backends, ...engine([cuts()], { id: 'cut' }).backends] }
    const shared = python('absent', { id: 'shared', bytes: 5 * MB })
    const cpu = python('absent', { id: 'cpu', backend: 'onnx' })
    const gpu = python('failed', { id: 'cuda', backend: 'cut', bytes: 3000 * MB, problem: '显存不足', detail: 'CUDA' })
    const envs = [gpu, shared, cpu]
    const one = taskSetup(['segment'], info, envs, [])
    expect(one).toMatchObject({ state: 'missing', ask: 240 * MB, whole: 240 * MB, left: 240 * MB, envs: [shared, cpu] })
    expect(one?.problem).toBeUndefined()
    expect(one?.detail).toBeUndefined()
    expect(taskSetup(['segment', 'remove-background'], info, envs, [])).toMatchObject({
      state: 'failed',
      ask: 3421 * MB,
      envs,
      problem: '显存不足',
      detail: 'CUDA',
    })
  })

  const ready = engine([selects({ state: 'installed' })], { ready: true })
  const offered = { id: 'm', name: 'M', backend: 'onnx', tiers: [], capabilities: ['segment'] } as BackendInfo['models'][number]
  /** An engine that offers `items`, beside another backend, ready, standing as `how` says, that lists a model for `task`. */
  const beside = (
    how: Partial<BackendSummary> & Pick<BackendInfo['models'][number], 'prices'>,
    items: LibraryItem[],
    task = 'segment',
  ): Omit<BackendInfo, 'runsOn'> => ({
    models: [{ ...offered, backend: 'other', capabilities: [task], ...(how.prices ? { prices: how.prices } : {}) }],
    backends: [{ id: 'other', name: 'other', plugin: 'o', ready: true, offers, ...how }, ...engine(items).backends],
  })

  it.each<[string, Parameters<typeof beside>[0]]>([
    ['a platform with its key, as that charges', { cloud: true }],
    ['another engine of the server, as its owner set a price', { prices: [{ tier: '', per: 'hour', amount: 6, currency: 'CNY' }] }],
    ['a machine paid for by the time, which runs only what is sent there', { machine: 'gpu-box', billed: true }],
  ])('a small tool still offers the setup of the engine here beside %s', (_, how) => {
    expect(taskSetup(['segment'], beside(how, [selects()]), [python('absent')], [uv()])).toMatchObject({ state: 'missing' })
  })

  it.each<[string, readonly string[], Omit<BackendInfo, 'runsOn'>]>([
    ['the engine does it', ['segment'], { ...ready, models: [offered] }],
    ['a platform does it that no engine here offers', ['segment'], beside({ cloud: true }, [])],
    ['a platform does it, for a task that is no small tool', ['upscale'], beside({ cloud: true }, [item('upscale', 9)], 'upscale')],
    ['the backends are still starting', ['segment'], { ...engine([selects()]), starting: true }],
    ['the engine does not run on this machine', ['segment'], engine([], { library: { items: [selects()], unsupported: '需要 macOS' } })],
    ['the engine is on a remote machine, which is set up from its own card', ['segment'], engine([selects()], { machine: 'gpu-box' })],
    ['a second task it needs can be neither done nor set up', ['segment', 'interpolate'], engine([selects()])],
  ])('a tool offers no setup where %s', (_, tasks, info) => {
    expect(taskSetup(tasks, info, [python('absent')], [uv()])).toBeUndefined()
  })
})
