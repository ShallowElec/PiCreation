import { describe, expect, it } from 'vitest'
import type { BackendInfo, BackendSummary, EnvInfo, KeyCheck } from './api'
import { SERVER_MACHINE } from './calls/machines'
import type { LibraryModel } from './models'
import { localStart, modelStanding, modelUnreached, newPictureRecipe, placeBlocker, unreached } from './standing'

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
  ['a platform that refused its key', { cloud: true, key: { state: 'invalid', reason: '401' } }, [], 'key', false],
  ['a platform the last check did not reach', { cloud: true, key: { state: 'unknown', offline: true } }, [], undefined, true],
])('a model on %s stands as its engine or platform does', (_, backend, envs, state, away) => {
  const info = offeredBy(backend)
  expect({ state: placeBlocker(info, envs, 'm', 'b')?.state, away: !!unreached(info, 'b') }).toEqual({ state, away })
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
