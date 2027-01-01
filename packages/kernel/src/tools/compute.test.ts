import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION, type LibraryItem, type ModelEntry } from '@picreation/plugin-api'
import { expect, it, onTestFinished, vi } from 'vitest'
import { replying } from '../fixtures/decided'
import { dispatching, unused } from '../fixtures/dispatching'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import type { BackendInfo, BackendSummary, EnvInfo } from '../shared/api'
import { ROLES, type Principal } from '../shared/auth'
import { SERVER_MACHINE, type MachineInfo } from '../shared/calls/machines'
import { KernelError } from '../shared/rpc'
import { actionRoutes } from './actionRoutes'
import { registerComputeTools, reserveSiteDownload } from './compute'
import { registerGeneral } from './general'
import { registerReadTools } from './read'
import type { CallerContext } from './registry'
import { registerRunTools } from './run'

const owner = agent([...ROLES.owner])
const machine = 'm-abcdefghij'
const worker: MachineInfo = {
  id: machine,
  name: '租用显卡',
  billed: true,
  rate: { amount: 2, currency: 'CNY' },
  engines: [],
  gpus: [{ index: 0, name: 'GPU', totalBytes: 12e9, usedBytes: 1e9 }],
  models: 1,
  state: { state: 'connected' },
  transport: { kind: 'direct', url: 'http://private.example' },
}
const offers = { loras: [], controls: [], schedulers: [], samplers: [], vaes: [] }
const local: BackendSummary = { id: 'draw', plugin: 'test.draw', name: '画图', offers, ready: true }
const remote: BackendSummary = { ...local, id: `draw@${machine}`, machine, billed: true }
const cloud: BackendSummary = { ...local, id: 'online', cloud: true }
const image = { id: 'still', name: '静帧', backend: local.id, capabilities: ['text-to-image'], tiers: ['high'] }
const video = { ...image, id: 'film', name: '短片', backend: remote.id, capabilities: ['image-to-video'] }
const build: LibraryItem = { id: 'engine:cpu', name: 'CPU', kind: 'engine', state: 'available', recommended: true, size: 10e6 }
const weights: LibraryItem = { id: 'weight', name: '照片', kind: 'model', state: 'available', capabilities: ['text-to-image'], size: 20e6 }

async function setup(
  info: BackendInfo,
  options: {
    machines?: MachineInfo[]
    disabled?: boolean
    missing?: boolean
    env?: EnvInfo
    scan?: (engines: string[], signal: AbortSignal) => Promise<void>
    hashing?: () => string[]
    catalogueChanged?: (signal: AbortSignal) => Promise<void>
    entries?: ModelEntry[]
    verifying?: (entry: ModelEntry) => boolean
    onBackend?: (wake: () => void) => () => void
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-compute-'))
  const { dispatcher, registry, session, stop } = await dispatching(dir)
  onTestFinished(async () => {
    if (!session.closed) await session.close()
    await rm(dir, { recursive: true, force: true })
  })
  const index = {
    refreshModels: options.scan ?? unused,
    hashingModels: options.hashing ?? (() => []),
    catalogueChanged: options.catalogueChanged ?? unused,
  }
  const machines = { list: () => options.machines ?? [worker], machine: unused, reachable: () => index }
  const parts = {
    backends: { info: () => info },
    plugins: { running: () => !options.missing, catalog: unused },
    contributions: { list: () => [] },
    sites: { sites: unused, offer: unused },
    machines,
    machinePreferences: () => ({ remoteMachines: !options.disabled }),
    gpuMonitor: { devices: () => [{ index: 0, name: 'RTX', vendor: 'nvidia' as const, totalBytes: 8e9, uuid: 'private-gpu-id' }] },
    envs: { list: () => (options.env ? [options.env] : []), installProblem: async () => undefined },
    library: { dir, list: () => options.entries ?? [], hashing: options.verifying ?? unused, state: unused },
    downloads: unused,
    components: { list: unused },
    gateway: undefined,
  }
  registerComputeTools(registry, parts, options.onBackend ?? unused)
  registerReadTools(registry, {
    views: { of: unused, active: unused },
    backends: parts.backends.info,
    library: { ...parts.library, state: () => ({ models: options.entries ?? [] }) },
    budget: unused,
    spend: { spent: unused },
    thumbnailAt: unused,
  })
  registerRunTools(registry, { spend: { estimate: unused } })
  const starts: unknown[] = []
  registerGeneral(
    registry,
    actionRoutes({
      parts,
      machines,
      admin: unused,
      hint: unused,
      answerPage: async (_, args) => {
        starts.push(args)
      },
    }),
  )
  const call = (name: string, args: object, extra: Partial<CallerContext> = {}, principal: Principal = owner) =>
    dispatcher.call(
      name,
      args,
      { actor: 'agent:a', turn: 't1', signal: stop.signal, progress: unused, ...extra },
      {
        audience: 'builtin',
        tier: 'run',
        admin: principal.scopes.includes('admin'),
        principal,
        mode: 'bypass',
      },
    )
  return { call, starts, session, stop }
}

it('keeps location, capability, billing and readiness separate, even for the same model at several places', async () => {
  const { call } = await setup({
    runsOn: { still: cloud.id },
    backends: [cloud, local, remote],
    models: [
      { ...image, backend: cloud.id },
      image,
      video,
      { ...video, backend: local.id, unfit: '需要更多显存' },
      { ...video, id: 'partial', lacking: ['VAE'] },
      { ...video, id: 'held', approval: 'waiting' },
    ],
  })
  const result = await call('prepare_compute', {}, { compute: 'owned' })
  expect(result.computeReport).toMatchObject({ ready: true })
  expect(JSON.parse(result.text)).toMatchObject({
    ready: [
      { model: 'still', runsOn: local.id, select: { lines: [{ id: 'runOn', args: ['still', local.id] }] } },
      { model: 'film', runsOn: remote.id, fromText: false, mayCost: true },
    ],
    local: { gpus: [{ name: 'RTX', totalBytes: 8e9 }] },
    machines: [{ id: machine, billed: true, gpus: [{ usedBytes: 1e9 }] }],
    use: expect.stringContaining('runsOn directly to create_pictures or edit_recipes'),
  })
  expect(result.text).not.toMatch(/private|online/)
  const localVideo = await call('prepare_compute', { capability: 'video' }, { compute: 'local' })
  expect(localVideo.computeReport).toMatchObject({ ready: false, reason: expect.stringContaining('显存') })
  expect(JSON.parse(localVideo.text)).toMatchObject({ ready: [], missing: ['video'] })
  const member = await call('prepare_compute', {}, { compute: 'owned' }, agent([...ROLES.member]))
  expect(member.text).not.toMatch(/RTX|totalBytes|machines|private/)
})

const sft = { ...image, id: `sha256:${'a'.repeat(64)}`, name: 'moss_image_sft_int8_convrot' }
const base = { ...image, id: 'base', name: 'moss_image_base_int8_convrot' }
const ncnn = { ...local, id: 'upscale', name: 'NCNN', ready: false, problem: '安装 NCNN', library: { items: [build, weights] } }
const named = { machine: 'local', model: 'MOSS-Image SFT', capability: 'image', source: 'text' }

it.each(['MOSS-Image SFT', 'moss_image_sft_int8', 'MOSS-Image SFT INT8 ConvRot.SAFETENSORS', sft.id])(
  'finds the requested local edition by %s and returns its recipe id, not an unrelated engine or paid copy',
  async (model) => {
    const { call } = await setup({
      runsOn: {},
      backends: [ncnn, remote, cloud, local],
      models: [
        { ...sft, id: 'paid', backend: remote.id, name: named.model },
        { ...sft, id: 'online', backend: cloud.id },
        base,
        { ...sft, file: `/private/${sft.name}.safetensors` },
      ],
    })
    const result = await call('prepare_compute', { ...named, model }, { compute: 'local' })
    expect(JSON.parse(result.text)).toMatchObject({ ready: [{ model: sft.id, runsOn: local.id, mayCost: false }], blockers: [] })
    expect(result.text).not.toMatch(/NCNN|private|paid|online/)
  },
)

it('asks for the exact edition instead of picking a precision, and never resolves an explicit id to a different alias', async () => {
  const bf16 = { ...sft, id: 'full', name: 'MOSS Image SFT BF16' }
  const info: BackendInfo = { runsOn: {}, backends: [ncnn, local], models: [base, sft, bf16] }
  const { call } = await setup(info)
  const family = await call('prepare_compute', { ...named, model: 'MOSS-Image' })
  expect(JSON.parse(family.text)).toMatchObject({ ready: [], choices: [{ model: base.id }, { model: sft.id }, { model: 'full' }] })
  const choices = await call('prepare_compute', named)
  expect(JSON.parse(choices.text)).toMatchObject({ ready: [], choices: [{ model: sft.id }, { model: 'full' }] })
  expect(choices.text).not.toMatch(/NCNN|base|"next"/)
  expect(choices.inspection?.model).toBeUndefined()
  info.models.push({ ...sft, id: named.model, name: 'Original', unfit: '显存不足' })
  const blocked = await call('prepare_compute', named)
  expect(blocked.computeReport).toMatchObject({ ready: false, reason: expect.stringContaining('显存不足') })
  expect(blocked.text).not.toMatch(/NCNN|"next"|convrot/)
})

it.each(['MOSS-Image SFT BF16', 'MOSS-Image SFT v2', 'MOSS-Image SFT INT8 ConvRot.gguf'])(
  'does not choose a different edition or suggest an unrelated installation for %s',
  async (model) => {
    const { call } = await setup({
      runsOn: {},
      backends: [ncnn, local],
      models: [base, { ...sft, file: `/private/${sft.name}.safetensors` }],
    })
    const result = await call('prepare_compute', { ...named, model })
    expect(JSON.parse(result.text).ready).toEqual([])
    expect(result.text).not.toMatch(/NCNN|"next"|private/)
  },
)

async function localIndex(verifying = true) {
  const path = `/private/${sft.name}.safetensors`
  const entry: ModelEntry = {
    id: `path:${path}`,
    path,
    copies: [],
    kind: 'model',
    format: 'safetensors',
    size: 1024,
    modified: 0,
    downloaded: false,
    source: {},
    card: { name: sft.name },
  }
  const entries = [entry]
  const info: BackendInfo = {
    runsOn: {},
    backends: [ncnn, { ...local, modelCount: 1, library: { items: [{ ...weights, name: named.model }] } }],
    models: [{ ...sft, id: entry.id, file: path }],
  }
  const subscribed = Promise.withResolvers<void>()
  const listeners = new Set<() => void>()
  const tools = await setup(info, {
    entries,
    verifying: (item) => verifying && item === entry,
    onBackend: (wake) => {
      listeners.add(wake)
      subscribed.resolve()
      return () => listeners.delete(wake)
    },
  })
  return {
    ...tools,
    listeners,
    subscribed: subscribed.promise,
    publish(removed = false) {
      entries.splice(0, 1, { ...entry, id: sft.id, sha256: sft.id.slice(7) })
      info.models = removed ? [{ ...sft, id: 'other' }] : [{ ...sft, file: path }]
      for (const wake of listeners) wake()
    },
  }
}

it('reports a verifying local model without exposing its path, polling or offering setup on a check', async () => {
  const { call, starts, listeners } = await localIndex()
  const found = await call('find_models', { text: named.model, ready: true }, { compute: 'local' })
  expect(found.text).toContain('prepare_compute')
  const checked = await call('prepare_compute', { ...named, waitForHash: false })
  for (const result of [found, checked]) {
    expect(result.computeReport).toMatchObject({ ready: false, reason: expect.stringMatching(/正在.*SHA-256/) })
    expect(result.inspection?.model).toBe(sft.name)
    expect(JSON.stringify(result)).not.toMatch(/path:|private|NCNN|libraryCall|未找到|No runnable/)
  }
  expect(listeners.size).toBe(0)
  expect(starts).toEqual([])
})

it('automatically waits for the local file to be published by hash and releases its subscription', async () => {
  const { call, starts, subscribed, publish, listeners } = await localIndex()
  const progress = vi.fn()
  const answer = call('prepare_compute', named, { compute: 'local', progress })
  await subscribed
  expect(progress).toHaveBeenCalledWith(expect.stringMatching(/本机.*SHA-256/))
  publish()
  const result = await answer
  expect(JSON.parse(result.text)).toMatchObject({ ready: [{ model: sft.id, runsOn: local.id }], blockers: [] })
  expect(JSON.stringify(result)).not.toMatch(/private|path:|NCNN/)
  expect(listeners.size).toBe(0)
  expect(starts).toEqual([])
})

it('cancels a local verification and unsubscribes without selecting a model', async () => {
  const { call, stop, subscribed, listeners } = await localIndex()
  const answer = call('prepare_compute', { ...named, waitForHash: true }, { progress: vi.fn() })
  await subscribed
  stop.abort()
  expect((await answer).isError).toBe(true)
  expect(listeners.size).toBe(0)
})

it.each(['removed', 'timeout'] as const)('does not substitute a model after a local verification ends by %s', async (how) => {
  const { call, subscribed, publish, listeners } = await localIndex()
  if (how === 'timeout') {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
  }
  const answer = call('prepare_compute', { ...named, waitForHash: true }, { progress: vi.fn() })
  await subscribed
  if (how === 'removed') publish(true)
  else await vi.advanceTimersByTimeAsync(60_000)
  const result = await answer
  expect(JSON.parse(result.text).ready).toEqual([])
  expect(result.text).not.toMatch(/other|NCNN|"next"|private/)
  expect(/SHA-256.*超时/.test(result.computeReport?.reason ?? '')).toBe(how === 'timeout')
  expect(listeners.size).toBe(0)
})

it('does not wait, offer a new download or claim verification is active for an unreadable file', async () => {
  const { call, listeners } = await localIndex(false)
  const result = await call('prepare_compute', named)
  expect(result.computeReport).toMatchObject({ ready: false, next: expect.stringContaining('可读') })
  expect(result.text).not.toMatch(/正在|NCNN|private|"next"/)
  expect(listeners.size).toBe(0)
})

it('distinguishes text generation from a wordless workflow, a redraw and a workflow needing references', async () => {
  const flow = { ...image, backend: remote.id, opensInEngine: true as const }
  const { call } = await setup(
    {
      runsOn: {},
      backends: [remote],
      models: [
        { ...flow, id: 'grade', name: '色彩调整蓝图展示', takes: [] },
        { ...flow, id: 'redraw', capabilities: ['image-to-image'] },
        { ...flow, id: 'portrait', capabilities: ['text-to-image', 'references'], imageInputs: { references: 1 } },
      ],
    },
    { scan: async () => undefined },
  )
  const check = (args: object) => call('prepare_compute', { capability: 'image', machine, ...args }, { compute: 'remote' })
  const text = await check({})
  expect(text.computeReport).toMatchObject({ ready: false, reason: expect.stringContaining('文生图') })
  expect(text.inspection?.model).toBeUndefined()
  expect(JSON.parse(text.text)).toMatchObject({ ready: [], missing: ['image'] })
  expect(JSON.parse((await check({ source: 'image' })).text).ready).toMatchObject([{ model: 'redraw', fromText: false }])
  expect(JSON.parse((await check({ model: 'grade' })).text).ready).toMatchObject([{ model: 'grade', fromText: false }])
  expect((await check({ model: 'grade', source: 'text' })).computeReport?.ready).toBe(false)
})

it('reports the missing weight of a compatible model, not the availability of an unrelated workflow', async () => {
  const { call } = await setup(
    {
      runsOn: {},
      backends: [remote],
      models: [
        { ...image, backend: remote.id, id: 'grade', opensInEngine: true, takes: [] },
        { ...image, backend: remote.id, lacking: ['权重 scene'] },
      ],
    },
    { scan: async () => undefined },
  )
  const result = await call('prepare_compute', { capability: 'image', machine })
  expect(result.computeReport).toMatchObject({ ready: false, reason: expect.stringContaining('缺少权重 scene') })
})

it('offers a prompt workflow with optional references ahead of no-input demos and incomplete models', async () => {
  const flow = { ...image, opensInEngine: true as const }
  const { call } = await setup({
    runsOn: {},
    backends: [local],
    models: [
      { ...flow, id: 'demo', takes: ['size'] },
      { ...flow, id: 'edit', capabilities: ['text-to-image', 'image-to-image'], imageInputs: { required: ['init'] } },
      { ...flow, id: 'partial', lacking: ['模型文件 A'] },
      { ...flow, capabilities: ['text-to-image', 'references'], takes: ['prompt'], imageInputs: { maxReferences: 2 } },
    ],
  })
  const result = await call('prepare_compute', { capability: 'image' }, { compute: 'local' })
  expect(result.inspection?.model).toBe(image.name)
  expect(JSON.parse(result.text).ready).toMatchObject([{ model: image.id, fromText: true }])
})

it('refreshes only the requested machine on a miss, even when a ready catalogue has no index warning', async () => {
  const other = { ...worker, id: 'm-klmnopqrst' }
  const otherEngine = { ...remote, id: `draw@${other.id}`, machine: other.id, noModels: true as const, ready: false }
  const selected = { ...remote, library: { items: [] } }
  const info: BackendInfo = {
    runsOn: {},
    backends: [otherEngine, selected],
    models: [{ ...image, backend: remote.id }],
  }
  const scan = vi.fn(async () => {
    info.models.push({ ...image, backend: remote.id, id: 'new' })
  })
  const { call } = await setup(info, { machines: [other, worker], scan })
  const inspect = (model: string) => call('prepare_compute', { machine, model, capability: 'image' }, { compute: 'remote' })
  expect((await inspect(image.id)).computeReport?.ready).toBe(true)
  expect(scan).not.toHaveBeenCalled()
  expect(JSON.parse((await inspect('new')).text).ready).toMatchObject([{ model: 'new', runsOn: remote.id }])
  expect(scan).toHaveBeenCalledExactlyOnceWith([remote.id], expect.any(AbortSignal))
})

it('refreshes a connected worker only once per turn and never treats its unindexed files or incomplete templates as ready', async () => {
  const scan = vi.fn(async () => undefined)
  const template = { ...image, backend: remote.id, id: 'template:scene', opensInEngine: true as const, lacking: ['模型文件 scene'] }
  const { call } = await setup({ runsOn: {}, backends: [{ ...remote, unindexed: 1 }], models: [template] }, { scan })
  const check = (turn: string, principal = owner) =>
    call('prepare_compute', { capability: 'image' }, { compute: 'remote', turn }, principal)
  await check('member', agent([...ROLES.member]))
  await call('prepare_compute', { capability: 'image' }, { compute: 'local' })
  expect(scan).not.toHaveBeenCalled()
  const [result] = await Promise.all([check('first'), check('first')])
  expect(result.computeReport).toEqual({
    ready: false,
    reason: expect.stringMatching(/模板.*未索引.*未报告匹配的 SHA-256 校验任务/),
    next: expect.stringContaining('Worker 的模型库'),
  })
  expect(JSON.parse(result.text)).toMatchObject({ ready: [], missing: ['image'], guidance: result.computeReport?.next })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
  await check('first')
  expect(scan).toHaveBeenCalledTimes(1)
  await check('second')
  expect(scan).toHaveBeenCalledTimes(2)
})

it('does not propose another download on a worker still verifying its model', async () => {
  const { call } = await setup(
    {
      runsOn: {},
      backends: [{ ...remote, unindexed: 1, library: { items: [weights] } }],
      models: [{ ...image, backend: remote.id, opensInEngine: true, takes: [] }],
    },
    { scan: async () => undefined, hashing: () => [remote.id] },
  )
  const result = await call('prepare_compute', { machine, capability: 'image' })
  expect(result.computeReport).toMatchObject({ ready: false, next: expect.stringMatching(/等待.*SHA-256/) })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
})

const wait = { machine, model: 'still', capability: 'image', waitForHash: true }

it.each([{ model: undefined }, { machine: undefined }, { machine: SERVER_MACHINE }, { capability: undefined }])(
  'refuses a hash wait without an exact machine and generation target (%j)',
  async (missing) => {
    const { call } = await setup({ runsOn: {}, backends: [remote], models: [] })
    const result = await call('prepare_compute', { ...wait, ...missing })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('waitForHash') })
  },
)

async function verifying() {
  const info: BackendInfo = { runsOn: {}, models: [], backends: [{ ...remote, unindexed: 1 }] }
  const begun = Promise.withResolvers<void>()
  const changed = Promise.withResolvers<void>()
  const scan = vi.fn(async () => undefined)
  const tools = await setup(info, {
    scan,
    hashing: () => (info.models.length ? [] : [remote.id]),
    catalogueChanged: (signal) =>
      new Promise<void>((resolve) => {
        begun.resolve()
        signal.addEventListener('abort', () => resolve(), { once: true })
        void changed.promise.then(resolve)
      }),
  })
  const limits: { compute: 'remote' | 'local'; downloadLimit: number } = { compute: 'remote', downloadLimit: 100 }
  const answer = tools.call('prepare_compute', wait, { limits, progress: vi.fn() })
  await begun.promise
  return {
    ...tools,
    answer,
    limits,
    scan,
    ready() {
      info.models.push({ ...image, backend: remote.id })
      changed.resolve()
    },
  }
}

it.each(['stop', 'close'] as const)('ends a pending model wait on %s, without another scan or any setup', async (how) => {
  const { stop, session, answer, scan, starts } = await verifying()
  if (how === 'stop') stop.abort()
  else await session.close()
  expect((await answer).isError).toBe(true)
  expect(scan).toHaveBeenCalledTimes(1)
  expect(starts).toEqual([])
})

it('times out a hash wait without suggesting another download or rescan', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const { answer, scan } = await verifying()
  await vi.advanceTimersByTimeAsync(60_000)
  const result = await answer
  expect(result.computeReport).toMatchObject({ ready: false, reason: expect.stringMatching(/SHA-256.*超时/) })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
  expect(scan).toHaveBeenCalledTimes(1)
})

it('does not return a newly verified remote model after a local-only steer', async () => {
  const { answer, limits, ready } = await verifying()
  limits.compute = 'local'
  ready()
  expect(await answer).toMatchObject({ isError: true, text: expect.stringContaining('仅允许在本机') })
})

it('reports the current download allowance after verification', async () => {
  const { answer, limits, ready } = await verifying()
  limits.downloadLimit = 0
  ready()
  expect(JSON.parse((await answer).text)).toMatchObject({ ready: [{ model: 'still', runsOn: remote.id }], downloadLimit: 0 })
})

it('distinguishes an uninstalled remote engine from a running engine offering only incomplete templates', async () => {
  const template = { ...image, backend: remote.id, opensInEngine: true as const, lacking: ['节点包 A'] }
  const { call } = await setup({ runsOn: {}, backends: [remote], models: [template] }, { scan: async () => undefined })
  const inspect = { machine, capability: 'image', model: 'missing' }
  const result = await call('prepare_compute', inspect, { compute: 'remote' })
  expect(result.computeReport).toMatchObject({
    ready: false,
    reason: expect.stringContaining('模板'),
    next: expect.stringContaining('节点'),
  })
  const absent = await setup({ runsOn: {}, backends: [{ ...remote, ready: false, library: { items: [build] } }], models: [] })
  const check = await absent.call('prepare_compute', inspect, { compute: 'remote' })
  expect(check.computeReport).toMatchObject({
    ready: false,
    reason: expect.stringContaining('尚未安装'),
    next: expect.stringContaining('安装'),
  })
  expect(JSON.parse(check.text)).not.toHaveProperty('next')
})

it('reports a connected worker that has not supplied any engine rather than inventing a model or installation', async () => {
  const { call } = await setup({ runsOn: {}, backends: [local], models: [image] })
  const result = await call('prepare_compute', { machine, capability: 'image' }, { compute: 'remote' })
  expect(result.computeReport).toMatchObject({
    ready: false,
    reason: expect.stringContaining('未收到远程生成引擎'),
    next: expect.stringContaining('安装或启用'),
  })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
})

it('does not prepare a missing machine, expose its address or fall back to a cloud platform', async () => {
  const { call } = await setup({ runsOn: {}, backends: [local, remote, cloud], models: [image, video] })
  const result = await call('prepare_compute', { machine: 'm-zzzzzzzzzz' }, { compute: 'remote' })
  expect(result.computeReport).toMatchObject({ ready: false, reason: expect.stringContaining('没有这台') })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
  expect(result.text).not.toMatch(/private|online|RTX/)
})

it('proposes a single consent-gated connection, never a download on a disconnected billed machine', async () => {
  const { call } = await setup(
    { runsOn: {}, backends: [{ ...remote, machineOffline: true }], models: [video] },
    {
      machines: [{ ...worker, state: { state: 'disconnected' } }],
    },
  )
  const result = await call('prepare_compute', { capability: 'video' }, { compute: 'remote' })
  expect(JSON.parse(result.text)).toMatchObject({
    ready: [],
    next: { lines: [{ id: 'machinesConnect', args: [machine], once: expect.any(String) }] },
  })
  expect(result.computeReport?.next).toContain('按时计费')
})

it.each([
  ['unsupported', { unsupported: '不支持这块显卡', items: [build, weights] }, false, '不支持'],
  ['missing plugin', { items: [build, weights] }, true, '插件'],
  ['in progress', { items: [{ ...build, state: 'downloading' as const }, weights] }, false, '正在安装'],
  ['failed', { items: [{ ...build, state: 'failed' as const, problem: '安装包损坏' }, weights] }, false, '安装包损坏'],
] as const)('does not offer a blind retry for an engine that is %s', async (_, library, missing, why) => {
  const { call } = await setup(
    { runsOn: {}, backends: [{ ...local, ready: false, library: { ...library, items: [...library.items] } }], models: [] },
    { missing },
  )
  const result = await call('prepare_compute', { capability: 'image' }, { compute: 'local' })
  expect(result.computeReport?.reason).toContain(why)
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
})

it('offers the declared environment for an existing video model, not a guessed engine library or an estimated download under a cap', async () => {
  const env: EnvInfo = { id: 'torch', plugin: local.plugin, name: '环境', state: 'absent', bytes: 100, previous: false }
  const { call } = await setup({ runsOn: {}, backends: [{ ...local, ready: false }], models: [{ ...video, backend: local.id }] }, { env })
  const args = { capability: 'video' }
  expect(JSON.parse((await call('prepare_compute', args)).text)).toMatchObject({
    next: { lines: [{ id: 'envInstall', args: [local.plugin, env.id] }] },
  })
  const capped = await call('prepare_compute', args, { downloadLimit: 1e9 })
  expect(JSON.parse(capped.text)).not.toHaveProperty('next')
  expect(capped.computeReport?.reason).toContain('无法确认')
})

it('does not install a sibling backend’s Python environment for a model of the same plugin', async () => {
  const env: EnvInfo = { id: 'ocr', backend: 'scan', plugin: local.plugin, name: '文字识别', state: 'absent', previous: false }
  const { call } = await setup({ runsOn: {}, backends: [{ ...local, ready: false }], models: [image] }, { env })
  const result = await call('prepare_compute', { capability: 'image' }, { compute: 'local' })
  expect(JSON.parse(result.text)).not.toHaveProperty('next')
  expect(result.computeReport?.ready).toBe(false)
})

it('fits a remote setup to the entire allowance and verifies only on the requested machine', async () => {
  const items = [
    { ...weights, id: 'other', size: 500e6 },
    { ...weights, id: 'editing', capabilities: ['instruct-edit'] },
    { ...weights, id: 'redraw', capabilities: ['image-to-image'] },
    weights,
  ]
  const { call } = await setup(
    { runsOn: {}, backends: [local, { ...remote, library: { items } }], models: [image] },
    { scan: async () => undefined },
  )
  const result = await call('prepare_compute', { machine, capability: 'image' }, { compute: 'owned', downloadLimit: 20e6 })
  expect(JSON.parse(result.text)).toMatchObject({
    ready: [],
    setup: { bytes: 20e6 },
    next: { lines: [{ id: 'libraryCall', args: ['download', [weights.id], remote.id] }] },
    verify: { tool: 'prepare_compute', args: { machine, capability: 'image' } },
  })
})

it('retains the source when rechecking a proposed image-to-image download', async () => {
  const redraw = { ...weights, id: 'redraw', capabilities: ['image-to-image'] }
  const { call } = await setup({ runsOn: {}, backends: [{ ...local, library: { items: [weights, redraw] } }], models: [] })
  const args = { machine: 'local', capability: 'image', source: 'image' }
  const result = await call('prepare_compute', args)
  expect(JSON.parse(result.text)).toMatchObject({
    next: { lines: [{ id: 'libraryCall', args: ['download', [redraw.id], local.id] }] },
    verify: { tool: 'prepare_compute', args },
  })
})

it('rejects an oversized or unmeasured group before charging any file against the download budget', () => {
  const file = { id: 'f', name: 'weights', ref: {}, path: 'site/file', url: 'https://site.example/file' }
  const offer = {
    id: 'o',
    site: 'site',
    page: 'https://site.example/model',
    card: { name: 'Model' },
    ref: {},
    files: [{ ...file, size: 4e6 }],
    groups: [
      {
        id: 'group',
        name: 'Full',
        files: [
          { ...file, size: 4e6 },
          { ...file, id: 'part', size: 3e6 },
        ],
      },
      { id: 'unmeasured', name: 'Unknown', files: [file] },
    ],
  }
  let reserved = 0
  const parts = { sites: { offer: () => offer }, library: { list: () => [] }, gateway: undefined }
  const limit = {
    downloadLimit: 5e6,
    reserveDownload: (size: number) => {
      reserved += size
    },
  }
  expect(() => reserveSiteDownload(parts, { offer: 'o', group: 'group' }, limit)).toThrow(/超过/)
  expect(() => reserveSiteDownload(parts, { offer: 'o', group: 'unmeasured' }, limit)).toThrow(/无法确认/)
  reserveSiteDownload(parts, { offer: 'o', files: ['f'] }, limit)
  expect(reserved).toBe(4e6)
})

it('reserves the cumulative bytes when a line starts, not during inspection, and refuses stale or invented items', async () => {
  const { call, starts } = await setup({
    runsOn: {},
    backends: [{ ...local, ready: false, library: { items: [build, weights] } }],
    models: [],
  })
  let left = 25e6
  const gate = {
    downloadLimit: left,
    reserveDownload(bytes: number) {
      if (bytes > left) throw new KernelError('refused', '超过限额')
      left -= bytes
    },
  }
  const probe = await call('prepare_compute', { capability: 'image' }, gate)
  expect(probe.computeReport?.reason).toContain('超过')
  expect(JSON.parse(probe.text)).not.toHaveProperty('next')
  const lines = [build.id, weights.id, 'fiction'].map((id) => ({ id: 'libraryCall', args: ['download', [id], local.id] }))
  await call('do_actions', { lines, check: true }, gate)
  expect(left).toBe(25e6)
  const batch = await call('do_actions', { lines }, gate)
  const answers = JSON.parse(batch.text) as { result: { handle: string } }[]
  const waited = await call('wait_for_run', { runs: answers.map((a) => a.result.handle) })
  expect(waited.text).toContain('超过限额')
  expect(waited.text).toContain('没有这项下载')
  expect(starts).toEqual([lines[0]!.args])
  expect(left).toBe(15e6)
})

it('installs and downloads through the real agent routes and rechecks the plugin catalogue', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-compute-engine-'))
  const plugin = join(dir, 'plugins', 'draw')
  await mkdir(plugin, { recursive: true })
  await writeFile(
    join(plugin, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 2,
      id: local.plugin,
      version: '0.1.0',
      name: 'Drawing',
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
      host: 'host.mjs',
      contributes: { backends: [{ id: local.id, name: local.name }] },
    }),
  )
  await writeFile(
    join(plugin, 'host.mjs'),
    `export function activate(context) {
    const items = ${JSON.stringify([build, weights])}
    const listeners = new Set()
    const listen = (f) => { listeners.add(f); return () => listeners.delete(f) }
    context.backends.register({
      id: 'draw', onCatalog: listen,
      catalog: () => ({ ...${JSON.stringify(offers)}, capabilities: ['text-to-image'], ready: items[0].state === 'installed',
        models: items[1].state === 'installed' ? [{ id: 'usable', name: '照片', tiers: ['high'] }] : [] }),
      generate: async () => { throw new Error('unexpected generation') },
      library: {
        state: () => ({ items }), onChange: listen,
        download: (id) => { items.find(i => i.id === id).state = 'installed'; for (const f of listeners) f() },
        cancel: () => {}, remove: async () => {}, refresh: async () => {},
      },
    })
  }`,
  )
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })
  const call = async (name: string, args: object) => {
    const { body } = await modern({ fetch: kernel.mcp }, owner, 'tools/call', { name, arguments: args })
    return (body.result?.['content'] as { text: string }[])[0]!.text
  }
  await vi.waitFor(async () => expect((await kernel.session()).backend.backends.find((b) => b.id === local.id)?.library).toBeDefined(), {
    timeout: 5_000,
  })
  const inspect = async () =>
    JSON.parse(await call('prepare_compute', { capability: 'image' })) as { next?: { lines: object[] }; ready: object[] }
  const first = await inspect()
  expect(first.ready).toEqual([])
  expect(first.next).toBeDefined()
  const preview = await call('do_actions', { ...first.next, check: true })
  expect(JSON.parse(preview)).toMatchObject([{ result: { asks: true } }, { result: { asks: true } }])
  const pending = await call('do_actions', first.next!)
  expect(JSON.parse(pending)).toMatchObject([{ status: 'waiting' }, { status: 'waiting' }])
  expect((await inspect()).ready).toEqual([])
  const [question] = (await kernel.session()).questions
  await kernel.answerQuestion(question!.id, replying(question!.lines, true))
  const answers = JSON.parse(await call('do_actions', first.next!)) as { result: { handle: string } }[]
  const waited = await call('wait_for_run', { runs: answers.map((a) => a.result.handle), timeout_s: 1 })
  for (const { result } of answers) expect(waited).toContain(`${result.handle} libraryCall: done`)
  await vi.waitFor(async () => expect((await inspect()).ready).toMatchObject([{ model: 'usable', runsOn: local.id }]))
  expect((await inspect()).next).toBeUndefined()
})
