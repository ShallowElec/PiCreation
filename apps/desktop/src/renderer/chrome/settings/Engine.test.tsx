import type { ProjectDocument } from '@picreation/core'
import type { BackendSummary, ComponentInfo, CredentialInfo, EnvInfo, PluginInfo, Session } from '@picreation/kernel/shared/api'
import { ROLES } from '@picreation/kernel/shared/auth'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import type { FirstRunInfo, StarterPlan } from '@picreation/kernel/shared/firstRun'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import type { LibraryItem, LibraryState } from '@picreation/plugin-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { StartWays } from '../../firstRun/paths'
import { CANVAS, placeAt } from '../../places/places'
import shellCss from '../../shell.css?raw'
import { Store } from '../../store'
import { toast } from '../../toast'
import { runtimeAt } from './Components'
import {
  ENGINE_LOGS,
  Engines,
  engineInstall,
  engineState,
  monthSpent,
  NodePacks,
  platformState,
  type EngineState,
  type PlatformState,
} from './Engine'
import { bytes } from './primitives'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
// React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

afterEach(() => vi.restoreAllMocks())

const LIBRARY: LibraryState = {
  items: [
    { id: 'comfyui', kind: 'engine', name: 'ComfyUI 0.45.0', state: 'installed', active: true },
    { id: 'node:comfyui-kjnodes', kind: 'node', name: 'comfyui-kjnodes', note: '1.1.0', state: 'installed' },
    { id: 'node:comfyui-videohelpersuite', kind: 'node', name: 'ComfyUI-VideoHelperSuite', note: '工作流「Wan」需要', state: 'available' },
  ],
}

it('groups the node packs under 节点包, to install or remove, without the engines', () => {
  const html = renderToStaticMarkup(<NodePacks library={LIBRARY} backend="comfyui" />)
  expect(html).toContain('<h3>节点包</h3>')
  expect([...html.matchAll(/class="library-name">([^<]+)/g)].map((m) => m[1])).toEqual(['comfyui-kjnodes', 'ComfyUI-VideoHelperSuite'])
  expect([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])).toEqual(['删除', '安装'])
})

const build = (state: LibraryItem['state']): LibraryState => ({ items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state }] })

it.each<
  [
    string,
    Pick<BackendSummary, 'ready' | 'starting' | 'busy' | 'library' | 'modelCount' | 'noModels' | 'problem'>,
    EngineState,
    EnvInfo['state'][]?,
  ]
>([
  ['ready', { ready: true }, 'ready'],
  ['building its Python environment', { ready: false }, 'installing', ['installing']],
  ['lacking its Python environment', { ready: false }, 'absent', ['absent']],
  ['downloading a build, though an older one runs', { ready: true, library: build('downloading') }, 'installing'],
  ['offering builds with none on disk', { ready: false, library: build('available') }, 'absent'],
  ['with its build failed', { ready: false, library: build('failed') }, 'failed'],
  ['with its installed build not running', { ready: false, library: build('installed') }, 'failed'],
  ['with its installed build lacking only a model', { ready: false, library: build('installed'), modelCount: 0, noModels: true }, 'empty'],
  ['with its build failed and lacking a model', { ready: false, library: build('failed'), modelCount: 0, noModels: true }, 'failed'],
  [
    'with its installed build failing to start, so listing no model',
    { ready: false, library: build('installed'), modelCount: 0, problem: 'ComfyUI 启动超时' },
    'failed',
  ],
  ['offering builds it could not list', { ready: false, library: { items: [], problem: '引擎版本没能更新' } }, 'absent'],
  [
    'offering no build for this machine, only models',
    { ready: false, library: { items: [{ id: 'model:m', kind: 'model', name: 'm', state: 'available' }] }, problem: '没有适合本机的引擎' },
    'failed',
  ],
  ['with its Python environment built and not running', { ready: false }, 'failed', ['ready']],
  ['not ready with nothing to install, such as a WebUI the user runs that is not running', { ready: false }, 'unset'],
  ['not reported yet', { ready: false, starting: true }, 'starting'],
  ['with its installed build busy starting', { ready: false, library: build('installed'), busy: '正在启动引擎' }, 'starting'],
])('a local engine %s shows as %s', (_, backend, state, envs = []) => {
  expect(
    engineState(
      backend,
      envs.map((e) => ({ state: e })),
    ),
  ).toBe(state)
})

it.each<[string, Pick<BackendSummary, 'missing' | 'key'>, PlatformState]>([
  ['with no key', { missing: 'API 密钥' }, 'none'],
  ['whose key the platform took', { key: { state: 'valid', balance: { amount: 3, currency: 'USD' } } }, 'valid'],
  ['whose key the platform refused', { key: { state: 'invalid', reason: 'API 密钥无效' } }, 'invalid'],
  ['whose key is saved and not checked', {}, 'unchecked'],
  ['that cannot tell without spending', { key: { state: 'unknown' } }, 'unchecked'],
  ['that answered with an empty account', { key: { state: 'unknown', reason: '账户余额不足，请充值后重试' } }, 'unchecked'],
  ['that could not be reached', { key: { state: 'unknown', reason: '无法连接平台：检查网络或代理后重试', offline: true } }, 'offline'],
])('a platform %s shows as %s', (_, backend, state) => {
  expect(platformState(backend)).toBe(state)
})

it('counts what a platform made this month, not before it or by another backend', () => {
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 512, height: 512, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  )
  const made = (backend: string, at: number, amount: number) => ({
    recipe,
    inputs: [],
    seed: 1,
    at,
    cost: { amount, currency: 'USD' },
    provenance: { app: '1', backend: { id: backend, plugin: 'p', version: '1' }, models: [] },
  })
  const picture = (...results: ReturnType<typeof made>[]) => ({
    type: 'image',
    params: {
      name: '图',
      recipe: null,
      results: results.map((m) => ({ asset: `${'0'.repeat(64)}.png`, width: 1, height: 1, made: m })),
      current: 0,
      size: 1,
      steps: [],
      outputs: {},
    },
  })
  const now = new Date(2026, 10, 20)
  const doc = {
    nodes: {
      a: picture(made('fal', new Date(2026, 10, 2).getTime(), 1.5), made('fal', new Date(2026, 9, 30).getTime(), 4)),
      b: picture(made('fal', new Date(2026, 10, 19).getTime(), 0.5), made('openai', new Date(2026, 10, 19).getTime(), 9)),
    },
    edges: {},
  } as unknown as ProjectDocument
  expect(monthSpent(doc, 'fal', now)).toEqual([{ amount: 2, currency: 'USD' }])
})

/**
 * The page's state for the 引擎与平台 place with one backend `b` of a plugin that asks for `credentials`, opened for that plugin if `wanted`.
 */
function placeStore(b: Partial<BackendSummary>, credentials: Omit<CredentialInfo, 'plugin'>[], wanted = false) {
  const plugin: Partial<PluginInfo> = {
    id: 'acme.engine',
    name: '引擎',
    dir: '/plugins/acme.engine',
    settings: [],
    credentials: credentials.map((c) => ({ plugin: 'acme.engine', ...c })),
  }
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    backend: { models: [], backends: [{ id: 'e', name: '引擎', plugin: 'acme.engine', ready: false, offers: {}, ...b }] },
    plugins: { plugins: [plugin] },
    contributions: { entries: [] },
    components: [],
    envs: [],
    gpu: { devices: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  if (wanted) store.set({ place: placeAt('engine', 'acme.engine') })
  return store
}

const place = (...args: Parameters<typeof placeStore>) => mount(<Engines store={placeStore(...args)} />)

it('performance keeps measured runs, published stages and measurements from other cards distinct', async () => {
  const totalBytes = 16 * 2 ** 30
  const gpu = 'RTX 4080'
  const url = 'https://example.com/report'
  const store = placeStore(
    {
      ready: true,
      local: true,
      variants: [
        {
          model: 'film',
          revision: 'film-v2',
          name: '电影模型',
          precision: 'INT8',
          format: 'GGUF',
          note: '需 8 GB 显存',
          benchmarks: [
            { source: 'upstream', url, gpu, phase: 'step', output: 'video', seconds: 0.2, vramGiB: 16, ramGiB: 32 },
            { source: 'standard', url: 'https://example.com/standard', gpu: 'RTX 4090', phase: 'total', output: 'video', seconds: 7 },
          ],
        },
      ],
      history: [
        {
          at: 12000,
          name: '影片',
          model: 'film',
          build: `旧版 2.7 · ${'a'.repeat(64)}`,
          gpu,
          totalBytes,
          seconds: 13.00977,
          peakBytes: 5 * 2 ** 30,
          work: {
            output: 'video',
            width: 960,
            height: 544,
            frames: 48,
            fps: 24,
            steps: 20,
            inputs: 1,
            mode: 'first',
            tier: 'high',
            settings: '123456',
          },
        },
      ],
    },
    [],
  )
  store.set({ gpu: { devices: [{ name: gpu, totalBytes, index: 0 }], others: [], holders: [], pressure: 'ok' } })
  const shown = mount(<Engines store={store} />)
  expect(shown.text()).toContain('本机实测 1 次')
  expect(shown.text()).not.toContain('影片')
  await shown.click('性能详情')
  for (const fact of [
    '影片',
    '旧版 2.7',
    '总用时13.01 秒',
    '采样峰值显存5.0 GB',
    '设定步数20',
    '目标帧数48',
    '首帧',
    'INT8',
    '需 8 GB 显存',
    '单步用时0.2 秒',
    '内存容量32 GB',
  ])
    expect(shown.text()).toContain(fact)
  expect(shown.text()).not.toContain('a'.repeat(64))
  expect(shown.text()).not.toContain('RTX 4090')
  expect(shown.links()).toContainEqual({ name: '上游测试', href: url })
  await shown.click('其他硬件记录1')
  expect(shown.text()).toContain('RTX 4090')
  expect(shown.links()).toContainEqual({ name: 'PiCreation 标准测试', href: 'https://example.com/standard' })
  await shown.click('收起性能详情')
  expect(shown.text()).not.toContain('RTX 4090')
})

it('an engine’s address and login, which its plugin keeps as credentials, are set on its card', async () => {
  const shown = place({ problem: '无法连接到 WebUI' }, [
    { key: 'url', type: 'text', title: 'WebUI 地址', optional: true, saved: false },
    { key: 'auth', type: 'secret', title: 'API 登录', optional: true, saved: false },
  ])
  await shown.click('版本与设置')
  expect(shown.text()).toContain('WebUI 地址')
  expect(shown.text()).toContain('API 登录')
})

it('engines from one plugin show only their own description, connection action and credentials', async () => {
  const store = placeStore({ library: build('available') }, [
    { key: 'other', type: 'text', title: '其他地址', saved: true },
    { key: 'url', type: 'text', title: '服务地址', saved: false },
    { key: 'token', type: 'secret', title: '服务密钥', saved: false },
  ])
  const backend = store.state.backend
  const service = { ...backend.backends[0]!, id: 'service', name: '服务', library: undefined, problem: '服务不可达' }
  const entry = { plugin: 'acme.engine', version: '1', enabled: true, builtIn: true, kind: 'backends' } as const
  store.set({
    backend: { ...backend, backends: [...backend.backends, service] },
    contributions: {
      entries: [
        { ...entry, id: 'service', data: { name: '服务', description: '使用自建服务', credentialKeys: ['url', 'token'] } },
        { ...entry, id: 'e', data: { name: '引擎', description: '离线运行', credentialKeys: [] } },
      ],
    },
  })
  const shown = mount(<Engines store={store} />)
  expect(shown.text()).toContain('离线运行')
  expect(shown.text()).toContain('使用自建服务')
  expect(shown.text()).not.toContain('服务不可达')
  expect(shown.said().filter((name) => name === '安装' || name === '连接')).toEqual(['安装', '连接'])
  await shown.click('版本与设置')
  expect(shown.headings()).not.toContain('连接')
  await shown.click('连接')
  expect(shown.text()).toContain('服务地址')
  expect(shown.text()).toContain('服务密钥')
  expect(shown.text()).not.toContain('其他地址')
})

it('opened for an engine’s plugin, as from 插件, its card shows its address unfolded', () => {
  const shown = place({}, [{ key: 'url', type: 'text', title: 'ComfyUI 地址', optional: true, saved: false }], true)
  expect(shown.text()).toContain('ComfyUI 地址')
})

it.each<[string, Partial<CredentialInfo>, { name: string; href: string }[]]>([
  [
    'links to the platform’s key page as 获取密钥',
    { getKeyUrl: 'https://acme.example/keys' },
    [{ name: '获取密钥', href: 'https://acme.example/keys' }],
  ],
  ['has no such link when the plugin names no page', {}, []],
])('a platform card waiting for its key %s', (_, patch, links) => {
  const shown = place({ cloud: true, missing: 'API 密钥' }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false, ...patch }])
  expect(shown.links()).toEqual(links)
})

it.each<[string, BackendSummary['key'], number]>([
  ['links to the platform’s key page where the platform refused it', { state: 'invalid', reason: 'API 密钥无效' }, 1],
  ['keeps the link where the last check did not reach the platform', { state: 'unknown', reason: '无法连接「甲」', offline: true }, 1],
  ['has no such link where the platform took it', { state: 'valid' }, 0],
])('a platform card with a saved key %s', (_, key, links) => {
  const getKeyUrl = 'https://acme.example/keys'
  const shown = place({ cloud: true, ready: true, key }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: true, getKeyUrl }])
  expect(shown.links().filter((l) => l.name === '获取密钥' && l.href === getKeyUrl)).toHaveLength(links)
})

it('a pasted key is saved, and the card shows the check the kernel then makes, asking the platform no second time', async () => {
  const saved = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const checked = vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'valid', balance: { amount: 1, currency: 'USD' } })
  const store = placeStore({ cloud: true, missing: 'API 密钥' }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false }])
  const shown = mount(<Engines store={store} />)
  const preventDefault = vi.fn()
  await shown.fire('paste', 'API 密钥', { clipboardData: { getData: () => 'sk-pasted-0123456789' }, preventDefault })
  const { backend } = store.state
  await shown.settle(() =>
    store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, missing: undefined, checking: true })) } }),
  )
  expect(preventDefault).toHaveBeenCalled()
  expect(saved).toHaveBeenCalledWith('acme.engine', 'apiKey', 'sk-pasted-0123456789')
  expect(shown.text()).toContain('检查中')
  expect(checked).not.toHaveBeenCalled()
})

it('安装 shows the recommended build’s size and starts just that download without configuring a service', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const items: LibraryItem[] = [
    { id: 'engine:cpu', kind: 'engine', name: 'CPU', state: 'available', size: 11e6 },
    { id: 'engine:cuda', kind: 'engine', name: 'CUDA', state: 'available', size: 51e6, recommended: true },
  ]
  const shown = place({ library: { items } }, [{ key: 'url', type: 'text', title: '服务地址', optional: true, saved: false }])
  await shown.click('安装51 MB')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['engine:cuda'], 'e')
})

it('a failed install says why even if another build runs, and 重试 downloads the failed build again', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const items: LibraryItem[] = [
    { id: 'engine:cpu', kind: 'engine', name: 'CPU', state: 'installed', active: true },
    { id: 'engine:cuda', kind: 'engine', name: 'CUDA', state: 'failed', problem: '安装包校验失败' },
  ]
  const shown = place({ ready: true, library: { items } }, [])
  expect(shown.text()).toContain('安装包校验失败')
  await shown.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['engine:cuda'], 'e')
})

it('shows all build failures even with a working older version and downloads a failed update rather than activating it', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const items: LibraryItem[] = [
    { id: 'cuda', name: 'CUDA', kind: 'engine', state: 'update', active: true, problem: '新包校验失败', detail: 'SHA-256 mismatch' },
    { id: 'cpu', name: 'CPU', kind: 'engine', state: 'failed', problem: '存储空间不足' },
    { id: 'vulkan', name: 'Vulkan', kind: 'engine', state: 'installed', problem: '请检查显卡驱动' },
  ]
  const shown = place({ ready: true, library: { items } }, [])
  expect(shown.text()).toContain('正在使用旧版')
  expect(shown.text()).not.toContain('SHA-256 mismatch')
  await shown.click('详情')
  expect(shown.text()).toContain('SHA-256 mismatch')
  await shown.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['cuda'], 'e')
  for (const toggle of ['版本与设置', '收起版本与设置']) {
    await shown.click(toggle)
    expect(shown.text().match(/新包校验失败|存储空间不足|请检查显卡驱动/g)).toEqual(['新包校验失败', '存储空间不足', '请检查显卡驱动'])
    expect(shown.said().filter((name) => name === '重试')).toHaveLength(3)
  }
})

it('resumes a paused engine download without stale speed or time estimates and keeps cancellation available', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const library: LibraryState = {
    items: [
      {
        id: 'cpu',
        name: 'CPU',
        kind: 'engine',
        state: 'downloading',
        paused: true,
        progress: { fraction: 0.3, bytesPerSecond: 4e6, etaSeconds: 250 },
      },
    ],
  }
  const shown = place({ library }, [])
  expect(shown.text()).toContain('已暂停')
  expect(shown.text()).not.toMatch(/速度|剩余/)
  await shown.click('继续')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['cpu'], 'e')
  await shown.click('版本与设置')
  expect(shown.said().filter((name) => name === '继续')).toEqual(['继续'])
  await shown.click('取消')
  expect(call).toHaveBeenLastCalledWith('cancel', ['cpu'], 'e')
})

it('an engine being installed says how much of its build has come, and offers no update choice until it is there', () => {
  const library: LibraryState = {
    items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'downloading', size: 44e6, progress: { fraction: 0.5 } }],
  }
  const shown = place({ library }, [])
  expect([shown.text().includes('22 MB / 44 MB'), shown.text().includes('固定版本')]).toEqual([true, false])
})

it.each<[string, Partial<BackendSummary>, Partial<LibraryItem>[]]>([
  [
    'runs with the build before',
    { ready: true },
    [
      { id: 'engine:cuda12', problem: 'CUDA 12 版引擎无法启动' },
      { id: 'engine:vulkan', active: true },
    ],
  ],
  ['does not run', { problem: 'CUDA 12 版引擎无法启动' }, [{ id: 'engine:cuda12', active: true }]],
])('an engine whose new build did not start, and that %s, says why on its card, where 重试 starts it again', async (_, b, items) => {
  const builds = items.map((i) => ({ kind: 'engine', name: 'v1', state: 'installed', ...i }) as LibraryItem)
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const shown = place({ ...b, library: { items: builds } }, [])
  expect([shown.text().includes('可用'), shown.text().includes('CUDA 12 版引擎无法启动')]).toEqual([b.ready === true, true])
  await shown.click('重试')
  expect(call).toHaveBeenCalledWith('use', ['engine:cuda12'], 'e')
})

it('the owner’s page on a server lists the server’s engines under 服务器引擎, as its own', () => {
  const store = placeStore({ id: 'moss@server', name: 'MOSS', machine: 'server', ready: true }, [])
  store.set({ server: { name: '书房', role: 'owner' }, serverState: { online: true, view: null } })
  const text = mount(<Engines store={store} />).text()
  expect(['服务器引擎', 'MOSS', '还没有服务器引擎', '还没有本机引擎'].map((part) => text.includes(part))).toEqual([
    true,
    true,
    false,
    false,
  ])
})

it('names the server’s card as its owner named the server, under the heading 服务器', () => {
  const store = placeStore({ id: 'moss@server', name: 'MOSS', machine: 'server', ready: true }, [])
  store.set({ server: { name: '书房', role: 'member' }, serverState: { online: true, view: null } })
  expect(mount(<Engines store={store} />).text()).toContain('书房')
})

it('a member of a server sees the server’s engines, each with whether it runs, read-only, and the server’s card', () => {
  const store = placeStore({ id: 'sdcpp@server', name: 'sd.cpp（服务器）', ownName: 'sd.cpp', machine: 'server', ready: true }, [])
  store.set({
    principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] },
    server: { name: '书房', role: 'member' },
    serverState: { online: true, view: null },
  })
  const shown = mount(<Engines store={store} />)
  expect({
    engine: shown.headings().includes('sd.cpp'),
    runs: shown.text().includes('可用'),
    server: shown.text().includes('书房'),
    install: shown.said().includes('安装'),
  }).toEqual({ engine: true, runs: true, server: true, install: false })
})

function memberWithEngines() {
  const store = placeStore({}, [])
  const engine = (id: string, ready: boolean) => ({
    id: `${id}@server`,
    name: id,
    ownName: id,
    plugin: id,
    machine: 'server',
    ready,
    offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
  })
  store.set({
    backend: { ...store.state.backend, backends: [engine('diffusers', false), engine('moss', false), engine('sdcpp', true)] },
    principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] },
    server: { name: '书房', role: 'member' },
    serverState: {
      online: true,
      view: {
        gpus: [],
        busy: false,
        queued: 0,
        positions: [],
        disk: { free: 1, size: 2 },
        downloads: [],
        requests: [],
        waiting: 0,
        anyone: false,
        engines: [
          { id: 'diffusers', state: 'absent' },
          { id: 'moss', state: 'failed' },
          { id: 'sdcpp', state: 'ready' },
        ],
      },
    },
  })
  return store
}

it('a member reads each server engine as its owner does, ready ones first, without those the owner has not installed', () => {
  const shown = mount(<Engines store={memberWithEngines()} />)
  expect(shown.headings().filter((h) => ['diffusers', 'moss', 'sdcpp'].includes(h))).toEqual(['sdcpp', 'moss'])
  expect(shown.text()).toContain('未启动')
})

it('a member sees an engine as disconnected while the last server view still says it is ready', async () => {
  const store = memberWithEngines()
  const shown = mount(<Engines store={store} />)
  expect(shown.text()).toContain('sdcpp可用')
  const { serverState, backend } = store.state
  await shown.settle(() =>
    store.set({
      serverState: { ...serverState!, online: false },
      backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, ready: false })) },
    }),
  )
  expect(shown.text()).toContain('sdcpp未连接')
  expect(shown.headings()).not.toContain('diffusers')
})

it('a server’s engine under 服务器引擎 is titled by its own name and lists the runtimes its manifest names', async () => {
  const store = placeStore({ id: 'moss@server', name: 'MOSS（服务器）', ownName: 'MOSS', machine: 'server', ready: true }, [])
  store.set({
    server: { name: '书房', role: 'owner' },
    serverState: { online: true, view: null },
    // The server's kernel runs none of the worker's plugins, so their declarations are there turned off.
    contributions: {
      entries: [
        {
          plugin: 'acme.engine',
          version: '1',
          enabled: false,
          builtIn: true,
          kind: 'backends',
          id: 'moss',
          data: { name: 'MOSS', components: ['shared-lib'] },
        },
      ],
    },
    components: [{ id: 'shared-lib', owner: 'picreation.app', name: '共用库', purpose: '用途', state: 'system' }],
  })
  const shown = mount(<Engines store={store} />)
  expect(shown.headings()).toContain('MOSS')
  expect([shown.text().includes('MOSS（服务器）'), shown.text().includes('其他运行环境')]).toEqual([false, false])
  await shown.click('运行环境')
  expect(shown.text().split('共用库').length - 1).toBe(1)
  // The runtimes are the server's: nothing in them speaks of this machine.
  expect(shown.text()).not.toContain('本机')
})

it('a member’s page shows the cloud platforms only, with a key field for those that are theirs to key', () => {
  const plugin = (id: string, enabled: boolean, title: string): Partial<PluginInfo> => ({
    id,
    name: id,
    dir: `/plugins/${id}`,
    enabled,
    settings: [],
    credentials: [{ plugin: id, key: 'apiKey', type: 'secret', title, saved: false }],
  })
  const backend = (id: string, plugin: string, cloud: boolean) => ({ id, name: id, plugin, cloud, ready: true, offers: {} })
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    backend: {
      models: [],
      backends: [backend('本机甲', 'acme.local', false), backend('平台甲', 'acme.cloud', true), backend('平台乙', 'acme.off', true)],
    },
    plugins: {
      plugins: [plugin('acme.local', true, '本机令牌'), plugin('acme.cloud', true, '甲的密钥'), plugin('acme.off', false, '乙的密钥')],
    },
    contributions: { entries: [] },
    components: [],
    envs: [],
    gpu: { devices: [] },
    preferences: {},
    principal: { scopes: [...ROLES.member] },
  }
  const shown = mount(<Engines store={new Store(session as unknown as Session, { state: 'idle' })} />)
  const text = shown.text()
  expect(['本机甲', '平台甲', '平台乙', '运行环境'].map((part) => text.includes(part))).toEqual([false, true, true, false])
  const fields = shown.tagged('input').map((a) => a['aria-label'])
  const unavailable = shown.tagged('button').filter((a) => a['aria-disabled'] === 'true')
  expect([fields.includes('甲的密钥'), fields.includes('乙的密钥'), unavailable.length]).toEqual([true, false, 1])
})

it('the log leaves out PiCreation’s own notes and shows what an engine says as it says it', async () => {
  const entries = [
    { seq: 1, time: 0, level: 'info' as const, source: 'kernel', message: 'activated plugin acme.engine' },
    { seq: 2, time: 0, level: 'info' as const, source: 'acme.engine', message: 'sd-server: load_backend: loaded CPU backend' },
  ]
  vi.spyOn(api, 'logs').mockResolvedValue({ entries, unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const shown = place({ ready: true }, [])
  await shown.settle()
  expect([shown.text().includes('activated plugin'), shown.text().includes('sd-server: load_backend: loaded CPU backend')]).toEqual([
    false,
    true,
  ])
})

it('an engine the person runs themselves shows 未连接 and says why it cannot connect only once asked to', async () => {
  const shown = place({ problem: '无法连接到 WebUI', modelCount: 0 }, [
    { key: 'url', type: 'text', title: 'WebUI 地址', optional: true, saved: false },
  ])
  expect([shown.text().includes('未连接'), shown.text().includes('可运行'), shown.text().includes('无法连接到 WebUI')]).toEqual([
    true,
    false,
    false,
  ])
  await shown.click('连接')
  expect([shown.text().includes('无法连接到 WebUI'), shown.text().includes('WebUI 地址')]).toEqual([true, true])
})

it('an installed engine with no model says so on hover and leads to the model library', async () => {
  const store = placeStore({ problem: '没有模型', modelCount: 0, noModels: true, library: build('installed') }, [])
  const shown = mount(<Engines store={store} />)
  expect(shown.tagged('span').some((a) => a['data-tip'] === '未安装：还没有模型')).toBe(true)
  await shown.click('打开模型库')
  expect(store.state.place).toEqual({ ...placeAt('models'), from: CANVAS })
})

it('a newly installed engine with no weights opens 获取模型 at its own downloadable model', async () => {
  const items: LibraryItem[] = [
    { id: 'engine:cpu', kind: 'engine', name: 'CPU', state: 'installed', active: true },
    { id: 'qwen:q4_k', kind: 'model', name: 'Qwen · Q4_K', state: 'available' },
  ]
  const store = placeStore({ noModels: true, library: { items } }, [])
  const shown = mount(<Engines store={store} />)
  expect(shown.text()).toContain('缺少模型')
  await shown.click('获取模型')
  expect(store.state.place).toEqual({ ...placeAt('sites'), setting: itemOffered('e', 'qwen:q4_k'), from: CANVAS })
})

it('an installed engine that fails to start shows 未启动 and why, though it lists no model', () => {
  const text = mount(<Engines store={placeStore({ problem: 'ComfyUI 启动超时', modelCount: 0, library: build('installed') }, [])} />).text()
  expect([text.includes('未启动'), text.includes('ComfyUI 启动超时'), text.includes('打开模型库')]).toEqual([true, true, false])
})

it('an installed engine busy starting shows 启动中 and what it is busy with, not 未启动', () => {
  const text = mount(
    <Engines store={placeStore({ busy: '正在下载 CUDA 运行库：进度见「引擎与平台」', library: build('installed') }, [])} />,
  ).text()
  expect([text.includes('启动中'), text.includes('正在下载 CUDA 运行库'), text.includes('未启动')]).toEqual([true, true, false])
})

it.each([
  ['of a known size', { size: 2e6 }, 3e9 + 2e6],
  ['whose plugin does not tell its size', {}, 3e9],
])('安装 tells what a build %s and the environment it builds download together', (_, size, total) => {
  const store = placeStore({ library: { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'available', ...size }] } }, [])
  store.set({ envs: [{ plugin: 'acme.engine', id: 'torch', name: '运行环境', state: 'absent', bytes: 3e9, previous: false }] })
  expect(mount(<Engines store={store} />).text()).toContain(bytes(total))
})

it('installs only the selected backend’s environment even when its sibling has the same id as the backend', () => {
  const install = vi.spyOn(api, 'envInstall').mockResolvedValue(undefined)
  const b = placeStore({}, []).state.backend.backends[0]!
  const cpu: EnvInfo = { plugin: b.plugin, id: 'cpu', backend: b.id, name: '识别环境', state: 'absent', bytes: 51e6, previous: false }
  const envs = [{ ...cpu, id: b.id, backend: 'edit', bytes: 3e9 }, { ...cpu, plugin: 'other' }, cpu]
  const fetch = engineInstall(b, envs)
  expect(fetch?.bytes).toBe(cpu.bytes)
  fetch?.install()
  expect(install.mock.calls).toEqual([[b.plugin, cpu.id]])
})

it('shows each environment and its note only on engines using it, and installs their shared part once', async () => {
  const install = vi.spyOn(api, 'envInstall').mockResolvedValue(undefined)
  const store = placeStore({}, [])
  const b = store.state.backend.backends[0]!
  const shared: EnvInfo = { plugin: b.plugin, id: 'base', name: '共用环境', state: 'absent', bytes: 5e6, previous: false }
  store.set({
    backend: { ...store.state.backend, backends: [b, { ...b, id: 'edit', name: '编辑' }] },
    envs: [
      shared,
      { ...shared, id: 'cpu', backend: b.id, name: '识别环境', note: '轻量识别', bytes: 51e6 },
      { ...shared, id: 'cuda', backend: 'edit', name: '编辑环境', note: '需要显卡', bytes: 3e9 },
    ],
  })
  const page = mount(<Engines store={store} />)
  await page.click('安装56 MB')
  expect(install.mock.calls).toEqual([
    [b.plugin, 'base'],
    [b.plugin, 'cpu'],
  ])
  await page.click('运行环境')
  expect(page.text()).toContain('轻量识别')
  expect(page.text()).not.toContain('需要显卡')
  expect(page.text().split('编辑环境')).toHaveLength(2)
  expect(page.text()).not.toContain('其他运行环境')
})

it.each<[string, EnvInfo['state'], string]>([
  ['the app installed as a Python environment is its own', 'ready', 'PiCreation 安装'],
  ['the person runs is theirs, though the app could install one', 'absent', '自行安装'],
])('a ready engine without builds that %s', (_, state, said) => {
  const store = placeStore({ ready: true, modelCount: 1 }, [])
  store.set({ envs: [{ plugin: 'acme.engine', id: 'env', name: '运行环境', state, previous: false }] })
  expect(mount(<Engines store={store} />).text()).toContain(said)
})

it('the place holds the whole log at its foot, which has no other way to it', async () => {
  vi.spyOn(api, 'logs').mockResolvedValue({ entries: [], unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const shown = place({ ready: true }, [])
  await shown.settle()
  expect(shown.tagged('div').some((a) => a['data-setting'] === ENGINE_LOGS.setting)).toBe(true)
  expect(shown.headings()).toContain('日志')
})

it('the log opened from an error shows the lines of the source it came from, and is lit', async () => {
  const entries = [
    { seq: 1, time: 0, level: 'error' as const, source: 'kernel', message: 'ENOSPC: no space left on device' },
    { seq: 2, time: 0, level: 'error' as const, source: 'page', message: 'Cannot read properties of undefined' },
  ]
  vi.spyOn(api, 'logs').mockResolvedValue({ entries, unseen: 2 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const store = placeStore({ ready: true }, [])
  store.set({ place: { ...ENGINE_LOGS, log: 'page' } })
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  expect({
    lines: ['ENOSPC', 'Cannot read properties'].filter((line) => shown.text().includes(line)),
    lit: shown.tagged('div').some((a) => a['data-setting'] === ENGINE_LOGS.setting && a['data-found'] !== undefined),
  }).toEqual({ lines: ['Cannot read properties'], lit: true })
})

it('an engine whose builds could not be listed says why and offers to list them again, not a way to the place it is in', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const shown = place({ problem: '未安装引擎：请在「设置 › 引擎」中下载推荐版本', library: { items: [], problem: '引擎版本没能更新' } }, [])
  expect(shown.said()).not.toContain('引擎与平台')
  expect(shown.text()).toContain('引擎版本没能更新')
  await shown.click('重新获取引擎版本')
  expect(call).toHaveBeenCalledWith('refresh', [], 'e')
})

it('an engine whose builds could not be listed still says why it does not start', () => {
  const shown = place({ problem: '引擎无法启动：找不到 /opt/moss/moss', library: { items: [], problem: '引擎版本没能更新' } }, [])
  expect(shown.text()).toContain('引擎无法启动：找不到 /opt/moss/moss')
  expect(shown.text()).toContain('重新获取引擎版本')
})

it('a platform with a key comes before one without, whichever its plugin declares first', () => {
  const store = placeStore({}, [])
  const platform = (id: string, patch: Partial<BackendSummary>) => ({
    id,
    name: id,
    plugin: id,
    ready: true,
    cloud: true,
    offers: {},
    ...patch,
  })
  store.set({
    backend: {
      models: [],
      runsOn: {},
      backends: [
        platform('无密钥平台', { missing: 'API 密钥' }),
        platform('未验证平台', {}),
        platform('有效平台', { key: { state: 'valid' } }),
      ],
    } as unknown as Store['state']['backend'],
  })
  const text = mount(<Engines store={store} />).text()
  const at = (name: string) => text.indexOf(name)
  expect([at('有效平台') < at('未验证平台'), at('未验证平台') < at('无密钥平台')]).toEqual([true, true])
})

it('the platform cards keep their places while a key is saved on the second', async () => {
  const store = placeStore({}, [])
  const platform = (id: string) => ({ id, name: id, plugin: id, ready: true, cloud: true, offers: {}, missing: 'API 密钥' })
  const backend = { models: [], runsOn: {}, backends: [platform('甲平台'), platform('乙平台')] } as unknown as Store['state']['backend']
  store.set({ backend })
  const shown = mount(<Engines store={store} />)
  const inOrder = () => shown.text().indexOf('甲平台') < shown.text().indexOf('乙平台')
  expect(inOrder()).toBe(true)
  const saved = backend.backends.map((b) => (b.id === '乙平台' ? { ...b, missing: undefined, key: { state: 'valid' as const } } : b))
  await shown.settle(() => store.set({ backend: { ...backend, backends: saved } }))
  expect(shown.text()).toContain('密钥有效')
  expect(inOrder()).toBe(true)
})

it('a log line that names where to fix it leads there', async () => {
  const message = '未安装运行环境：请在「设置 › 运行环境」中安装「Diffusers 运行环境」'
  vi.spyOn(api, 'logs').mockResolvedValue({ entries: [{ seq: 1, time: 0, level: 'warn', source: 'kernel', message }], unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const store = placeStore({ ready: true }, [])
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  await shown.click('引擎与平台')
  expect(store.state.place).toEqual({ ...placeAt('engine'), from: CANVAS })
})

/**
 * The place with local engines 甲 and 乙, of plugins `acme.a` and `acme.b`, whose manifests name the runtimes in
 * `declared`, and with the runtimes `components` and `acme.a`'s Python environment; opened for runtime `sought`.
 */
function runtimesPlace(
  declared: Record<'甲' | '乙', string[]>,
  components: Partial<ComponentInfo>[],
  env: EnvInfo['state'] = 'ready',
  sought?: string,
) {
  const engines = [
    { id: '甲', plugin: 'acme.a' },
    { id: '乙', plugin: 'acme.b' },
  ] as const
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    llmSpent: [],
    spent: [],
    backend: { models: [], backends: engines.map((e) => ({ ...e, name: e.id, ready: true, offers: {} })) },
    plugins: { plugins: engines.map((e) => ({ id: e.plugin, name: e.id, dir: `/plugins/${e.plugin}`, settings: [], credentials: [] })) },
    contributions: {
      entries: engines.map((e) => ({
        plugin: e.plugin,
        enabled: true,
        kind: 'backends',
        id: e.id,
        data: { name: e.id, components: declared[e.id] },
      })),
    },
    components: components.map((c) => ({ owner: 'picreation.app', purpose: '用途', state: 'installed', ...c })),
    envs: [{ plugin: 'acme.a', id: 'torch', name: '甲的 Python 环境', state: env, previous: false }],
    gpu: { devices: [] },
    preferences: {},
    principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  if (sought) store.set({ place: runtimeAt(store.state, sought) })
  return mount(<Engines store={store} />)
}

it('an engine lists the runtimes its manifest names and its Python environment, and those no engine uses stand once below', async () => {
  const shown = runtimesPlace({ 甲: ['shared-lib'], 乙: [] }, [
    { id: 'shared-lib', name: '共用库' },
    { id: 'spare-lib', name: '备用库' },
  ])
  expect([shown.text().includes('共用库'), shown.text().includes('其他运行环境'), shown.said().includes('修复')]).toEqual([
    false,
    true,
    false,
  ])
  await shown.click('运行环境')
  expect(shown.said()).toContain('修复')
  expect(shown.text().split('共用库').length - 1).toBe(1)
  expect(shown.text().split('备用库').length - 1).toBe(1)
})

it('a runtime two engines use shows under each, and nowhere else', async () => {
  const shown = runtimesPlace({ 甲: ['shared-lib'], 乙: ['shared-lib'] }, [{ id: 'shared-lib', name: '共用库' }])
  await shown.click('运行环境')
  await shown.click('运行环境')
  expect(shown.said().filter((label) => label === '收起运行环境')).toHaveLength(2)
  expect(shown.text().split('共用库').length - 1).toBe(2)
  expect(shown.text()).not.toContain('其他运行环境')
})

it.each([
  ['on the card of an engine that uses it', ['shared-lib'], ['收起运行环境']],
  ['below the cards when no engine does', [], []],
])('a link to a runtime shows it %s', (_, used, unfolded) => {
  const shown = runtimesPlace({ 甲: [], 乙: used }, [{ id: 'shared-lib', name: '共用库' }], 'ready', 'shared-lib')
  expect(shown.said().filter((label) => label === '收起运行环境')).toEqual(unfolded)
  expect(shown.tagged('li').filter((row) => row['data-found'])).toEqual([expect.objectContaining({ 'data-setting': 'shared-lib' })])
})

it('a runtime this machine cannot run says 不支持, with why on hover, and the CUDA major it is for beside its name', async () => {
  const shown = runtimesPlace({ 甲: ['cudnn'], 乙: [] }, [
    { id: 'cudnn', name: 'cuDNN', cuda: 12, state: 'unavailable', problem: '没有 NVIDIA 显卡' },
  ])
  await shown.click('运行环境')
  expect(shown.tagged('span').some((a) => a['data-tip'] === '不支持：没有 NVIDIA 显卡')).toBe(true)
  expect([shown.text().includes('CUDA 12'), shown.text().includes('没有 NVIDIA 显卡')]).toEqual([true, false])
})

it('a runtime that did not install says why, with what the source answered behind 详情', async () => {
  const problem = '下载源上没有这个文件：换源重试'
  const detail = 'HTTP 404 from github.com'
  const shown = runtimesPlace({ 甲: [], 乙: [] }, [{ id: 'spare-lib', name: '备用库', state: 'failed', problem, detail }])
  expect([shown.text().includes(problem), shown.text().includes(detail)]).toEqual([true, false])
  await shown.click('详情')
  expect(shown.text()).toContain(detail)
})

it('a runtime that came with the app says 内置 and its version, and can be neither downloaded, updated nor removed', () => {
  const shown = runtimesPlace({ 甲: [], 乙: [] }, [{ id: 'ffmpeg', name: 'FFmpeg', state: 'bundled', version: '9.0.2' }])
  expect([shown.text().includes('内置'), shown.text().includes('v9.0.2')]).toEqual([true, true])
  expect(shown.said().filter((label) => ['下载', '更新', '删除'].includes(label))).toEqual([])
})

it('a runtime with a newer version says 可更新 as a state pill, whose tip names the version', () => {
  const shown = runtimesPlace({ 甲: [], 乙: [] }, [{ id: 'spare-lib', name: '备用库', state: 'update', latest: '2.0' }])
  const pill = shown.tagged('span').find((a) => a['data-tip'] === '可更新至 2.0')
  expect([pill?.class?.split(' ').includes('ui-status'), shown.text().includes('可更新至')]).toEqual([true, false])
})

it('removing a runtime under one engine names the other engine that uses it before it is removed', async () => {
  const removed = vi.spyOn(api, 'componentRemove').mockResolvedValue(undefined)
  const shown = runtimesPlace({ 甲: ['shared-lib'], 乙: ['shared-lib'] }, [{ id: 'shared-lib', name: '共用库' }], 'absent')
  await shown.click('运行环境')
  await shown.click('删除')
  expect(shown.text()).toContain('「乙」也在用它')
  expect(removed).not.toHaveBeenCalled()
  await shown.click('确认删除')
  expect(removed).toHaveBeenCalledWith('shared-lib')
})

it('a shared runtime’s delete, once asked, can be called off with 取消', async () => {
  const removed = vi.spyOn(api, 'componentRemove').mockResolvedValue(undefined)
  const shown = runtimesPlace({ 甲: ['shared-lib'], 乙: ['shared-lib'] }, [{ id: 'shared-lib', name: '共用库' }], 'absent')
  await shown.click('运行环境')
  await shown.click('删除')
  await shown.click('取消')
  expect([shown.said().includes('删除'), shown.text().includes('也在用它')]).toEqual([true, false])
  expect(removed).not.toHaveBeenCalled()
})

/** The place with one cloud platform whose key is saved. */
const keyedPlatform = () =>
  place({ cloud: true, key: { state: 'valid' } }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: true }])

it.each<[string, (shown: ReturnType<typeof keyedPlatform>) => Promise<void>]>([
  ['Escape in the field', async (shown) => void (await shown.press('API 密钥', 'Escape'))],
  ['取消', (shown) => shown.click('取消')],
])('replacing a saved key, %s keeps the saved key', async (_, leave) => {
  const saved = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const shown = keyedPlatform()
  await shown.click('更换密钥')
  await shown.type('API 密钥', 'sk-half-typed')
  await leave(shown)
  expect([shown.said().includes('更换密钥'), shown.tagged('input').some((a) => a['aria-label'] === 'API 密钥')]).toEqual([true, false])
  expect(saved).not.toHaveBeenCalled()
})

it('a typed key is saved with 保存', async () => {
  const saved = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const shown = place({ cloud: true, missing: 'API 密钥' }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false }])
  expect(shown.said()).not.toContain('保存')
  await shown.type('API 密钥', 'sk-typed-0123456789')
  await shown.click('保存')
  expect(saved).toHaveBeenCalledWith('acme.engine', 'apiKey', 'sk-typed-0123456789')
})

it('清除密钥 clears the key only once confirmed', async () => {
  const saved = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const shown = keyedPlatform()
  await shown.click('清除密钥')
  expect(saved).not.toHaveBeenCalled()
  await shown.click('确认清除')
  expect(saved).toHaveBeenCalledWith('acme.engine', 'apiKey', '')
})

it('an engine not installed offers 安装 as its one primary action, and no way into its plugin’s folder', () => {
  const store = placeStore({ library: { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'available' }] } }, [])
  const shown = mount(<Engines store={store} />)
  // The card's next step, as the empty 云端平台 part below has its own.
  const install = shown.tagged('button').find((a) => a.class?.split(' ').includes('engine-install'))
  expect([install?.class?.split(' ').includes('primary'), shown.said().includes('打开文件夹')]).toEqual([true, false])
})

it.each<[string, LibraryItem['state'], boolean[]]>([
  ['not installed comes first and alone has the primary 安装', 'available', [true, false]],
  ['being installed stays first, and no other 安装 becomes primary', 'downloading', [false]],
])('of the engines not ready, the one with a build recommended for this machine %s', (_, recommended, primary) => {
  const store = placeStore({}, [])
  const engine = (id: string, items: LibraryItem[]) => ({ id, name: id, plugin: id, ready: false, offers: {}, library: { items } })
  store.set({
    backend: {
      models: [],
      runsOn: {},
      backends: [
        // ComfyUI marks its release recommended whatever the machine, as it builds a Python environment.
        engine('ComfyUI', [{ id: 'engine:comfy', kind: 'engine', name: 'v1', state: 'available', recommended: true, size: 3e9 }]),
        engine('sd.cpp', [
          { id: 'engine:cuda', kind: 'engine', name: 'cuda', state: 'available', size: 4e8 },
          { id: 'engine:vulkan', kind: 'engine', name: 'vulkan', state: recommended, recommended: true, size: 51e6 },
        ]),
      ],
    } as unknown as Store['state']['backend'],
    envs: [{ plugin: 'ComfyUI', id: 'torch', name: '运行环境', state: 'absent', previous: false, bytes: 3e9 }],
  })
  const shown = mount(<Engines store={store} />)
  // The empty 云端平台 part below has its own primary action.
  const installs = shown.tagged('button').flatMap((a) => (a.class?.split(' ').includes('engine-install') ? [a.class.split(' ')] : []))
  expect([shown.text().indexOf('sd.cpp') < shown.text().indexOf('ComfyUI'), installs.map((c) => c.includes('primary'))]).toEqual([
    true,
    primary,
  ])
})

/** The starter plan of Diffusers' that the machine's GPU may or may not hold, as the kernel weighs it. */
const SD15_PLAN: StarterPlan = {
  id: 'diffusers/sd15',
  vramGb: 6,
  licence: { id: 'LicenseRef-CreativeML-OpenRAIL-M', name: 'CreativeML OpenRAIL-M', commercial: true },
  engine: { plugin: 'diffusers', backend: 'diffusers', env: 'diffusers', name: 'Diffusers', bytes: 26e8 },
  model: { name: 'Stable Diffusion 1.5', page: 'https://huggingface.co/stable-diffusion-v1-5/stable-diffusion-v1-5' },
}

/**
 * A machine where sd.cpp recommends its CUDA build and keeps its model back, as it does wherever it takes the GPU to
 * hold a starter plan, beside Diffusers, which declares SD15_PLAN; the kernel finds `plans` fit.
 */
function modellessStart(plans: StarterPlan[]): { store: Store; info: FirstRunInfo } {
  const store = placeStore({}, [])
  store.set({
    backend: {
      models: [],
      runsOn: {},
      backends: [
        {
          id: 'sdcpp',
          name: 'sd.cpp',
          plugin: 'sdcpp',
          ready: false,
          offers: {},
          library: {
            items: [
              { id: 'engine:cuda12', kind: 'engine', name: 'cuda12', state: 'available', recommended: true },
              { id: 'sd15', kind: 'model', name: 'SD 1.5', state: 'available' },
            ],
          },
        },
        { id: 'diffusers', name: 'Diffusers', plugin: 'diffusers', ready: false, offers: {} },
      ],
    } as unknown as Store['state']['backend'],
    envs: [{ plugin: 'diffusers', id: 'diffusers', name: '运行环境', state: 'absent', previous: false, bytes: 26e8 }],
    downloads: { downloads: [], net: {} as never, upstreams: [] },
    models: { models: [], found: [], folders: [] } as unknown as Store['state']['models'],
    contributions: {
      entries: [
        {
          plugin: 'diffusers',
          version: '1.0.0',
          enabled: true,
          builtIn: true,
          kind: 'starterPlans',
          id: 'sd15',
          data: {
            ...SD15_PLAN,
            id: 'sd15',
            name: SD15_PLAN.model.name,
            backend: 'diffusers',
            env: 'diffusers',
            page: SD15_PLAN.model.page,
          },
        },
      ],
    } as unknown as Store['state']['contributions'],
  })
  const info: FirstRunInfo = {
    gpu: { name: 'GTX 1060', vramBytes: 6 * 2 ** 30 },
    plans,
    found: [],
    disk: { path: '/data/models', freeBytes: 100e9, totalBytes: 500e9 },
    sampleBoard: false,
  }
  vi.spyOn(api, 'firstRun').mockResolvedValue(info)
  vi.spyOn(api, 'starterSize').mockResolvedValue({ bytes: 2e9 })
  return { store, info }
}

it.each<[string, StarterPlan[], string[], string]>([
  ['a starter plan the kernel finds fits leads with its engine, the one offered there', [SD15_PLAN], ['Diffusers'], 'Diffusers'],
  ['no starter plan fits leads with the start’s engine alone, which would start nothing there', [], [], 'sd.cpp'],
])('where the recommended start has no model, 引擎与平台 and the empty canvas agree: %s', async (_, plans, engines, engine) => {
  const { store } = modellessStart(plans)
  const ways = mount(<StartWays store={store} started={() => undefined} />)
  await ways.settle()
  await ways.click('其他模型')
  const offered = ['Diffusers', 'sd.cpp'].filter((name) => ways.text().includes(name))
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  const installs = shown.tagged('button').flatMap((a) => (a.class?.split(' ').includes('engine-install') ? [a.class.split(' ')] : []))
  // The first card after the part's heading is the one that leads.
  expect({ offered, leads: shown.headings()[1], primary: installs.map((c) => c.includes('primary')) }).toEqual({
    offered: engines,
    leads: engine,
    primary: [true, false],
  })
})

it('no engine leads while the kernel has not said which starter plans fit', async () => {
  const { store } = modellessStart([SD15_PLAN])
  vi.spyOn(api, 'firstRun').mockReturnValue(new Promise(() => {}))
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  const installs = shown.tagged('button').flatMap((a) => (a.class?.split(' ').includes('engine-install') ? [a.class.split(' ')] : []))
  expect(installs.filter((c) => c.includes('primary'))).toEqual([])
})

it('引擎与平台 asks the kernel again which starter plans fit once the GPU changes, and leads with what it then says', async () => {
  const { store, info } = modellessStart([])
  const shown = mount(<Engines store={store} />)
  await shown.settle()
  const before = shown.headings()[1]
  vi.spyOn(api, 'firstRun').mockResolvedValue({ ...info, plans: [SD15_PLAN] })
  await shown.settle(() =>
    store.set({ gpu: { devices: [{ index: 0, name: 'GTX 1060', totalBytes: 6 * 2 ** 30 }], holders: [], others: [], pressure: 'ok' } }),
  )
  await shown.settle()
  expect([before, shown.headings()[1]]).toEqual(['sd.cpp', 'Diffusers'])
})

it('once the recommended start’s engine is installed, no other engine’s 安装 is the next step', () => {
  const store = placeStore({}, [])
  const build = (id: string, state: LibraryItem['state']): LibraryItem => ({ id, kind: 'engine', name: id, state, recommended: true })
  store.set({
    backend: {
      models: [],
      runsOn: {},
      backends: [
        {
          id: 'moss',
          name: 'MOSS',
          plugin: 'moss',
          ready: false,
          noModels: true,
          offers: {},
          library: { items: [build('engine:cu13', 'installed')] },
        },
        {
          id: 'sdcpp',
          name: 'sd.cpp',
          plugin: 'sdcpp',
          ready: false,
          offers: {},
          library: { items: [build('engine:vulkan', 'available')] },
        },
      ],
    } as unknown as Store['state']['backend'],
    envs: [],
  })
  const shown = mount(<Engines store={store} />)
  const installs = shown.tagged('button').flatMap((a) => (a.class?.split(' ').includes('engine-install') ? [a.class.split(' ')] : []))
  expect(installs.filter((c) => c.includes('primary'))).toEqual([])
})

it('opened for an engine whose address the person gave, its 连接 is the next step, not its 安装', () => {
  const shown = place(
    { library: { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'available' }] } },
    [{ key: 'url', type: 'text', title: 'ComfyUI 地址', optional: true, saved: true }],
    true,
  )
  const names = shown.said()
  const steps = shown.tagged('button').flatMap((a, i) => {
    const classes = a.class?.split(' ') ?? []
    return classes.includes('engine-install') ? [{ name: names[i], primary: classes.includes('primary') }] : []
  })
  expect(steps).toEqual([
    { name: '安装', primary: false },
    { name: '连接', primary: true },
  ])
})

it('opened for the engine a ComfyUI workflow needs, its card is lit and its 安装 is the next step, not the recommended start’s', () => {
  const store = placeStore({}, [])
  const engine = (id: string, items: LibraryItem[]) => ({ id, name: id, plugin: id, ready: false, offers: {}, library: { items } })
  store.set({
    backend: {
      models: [],
      runsOn: {},
      backends: [
        engine('ComfyUI', [{ id: 'engine:comfy', kind: 'engine', name: 'v1', state: 'available', size: 3e9 }]),
        engine('sd.cpp', [{ id: 'engine:vulkan', kind: 'engine', name: 'vulkan', state: 'available', recommended: true, size: 51e6 }]),
      ],
    } as unknown as Store['state']['backend'],
    envs: [],
    place: placeAt('engine', 'ComfyUI'),
  })
  const shown = mount(<Engines store={store} />)
  const cards = shown.tagged('div').filter((a) => a['data-plugin'])
  const installs = shown.tagged('button').flatMap((a) => (a.class?.split(' ').includes('engine-install') ? [a.class.split(' ')] : []))
  // sd.cpp, the recommended start, still comes first.
  expect({
    lit: cards.filter((a) => a['data-found'] !== undefined).map((a) => a['data-plugin']),
    primary: installs.map((c) => c.includes('primary')),
  }).toEqual({
    lit: ['ComfyUI'],
    primary: [false, true],
  })
})

it('opened for a platform, as a search for its key leads, only that platform’s card is lit', () => {
  const store = placeStore({}, [])
  const platform = (id: string) => ({ id, name: id, plugin: id, ready: true, cloud: true, offers: {}, missing: 'API 密钥' })
  store.set({
    backend: { models: [], runsOn: {}, backends: [platform('甲平台'), platform('乙平台')] } as unknown as Store['state']['backend'],
    place: placeAt('engine', '乙平台'),
  })
  const cards = mount(<Engines store={store} />)
    .tagged('div')
    .filter((a) => a['data-plugin'])
  expect(cards.filter((a) => a['data-found'] !== undefined).map((a) => a['data-plugin'])).toEqual(['乙平台'])
})

/** The place with one cloud platform that runs two models, its key saved and standing as `b` says. */
const platformWith = (b: Partial<BackendSummary>) =>
  place({ cloud: true, modelCount: 2, ...b }, [{ key: 'apiKey', type: 'secret', title: 'API 密钥', saved: true }])

it.each<[string, Partial<BackendSummary>]>([
  ['the last check could not reach', { key: { state: 'unknown', reason: '无法连接平台', offline: true } }],
  ['the kernel is checking the key of', { checking: true }],
])('a platform %s does not say it can run its models', (_, b) => {
  expect(platformWith(b).text()).not.toContain('可运行')
})

it('a platform whose catalog the kernel refused says why under 不支持, and neither 未验证 nor what it could run', () => {
  const problem = '模型「X」的质量「fast」无法识别：需要更新插件'
  const shown = platformWith({ ready: false, problem, modelCount: 0, key: { state: 'unknown' } })
  const tips = shown.tagged('span').map((a) => a['data-tip'])
  expect({
    said: shown.text().includes(problem),
    tip: tips.includes(`不支持：${problem.replace('：', '，')}`),
    unchecked: shown.text().includes('未验证'),
    runs: shown.text().includes('可运行'),
  }).toEqual({ said: true, tip: true, unchecked: false, runs: false })
})

it('a key check that cannot reach the platform says so, though the card still shows the refusal it had', async () => {
  vi.mocked(toast).mockClear()
  vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown', reason: '无法连接平台', offline: true })
  const shown = platformWith({ name: '甲平台', key: { state: 'invalid', reason: 'API 密钥无效' } })
  await shown.click('检查密钥')
  expect([vi.mocked(toast).mock.calls, shown.text().includes('密钥无效')]).toEqual([[['连不上「甲平台」，没能重新检查密钥']], true])
})

it('a service without any build for this machine explains why 安装 is unavailable and still offers 连接', async () => {
  const shown = place({ library: { items: [], unsupported: '需要 AVX2' } }, [
    { key: 'url', type: 'text', title: '服务地址', optional: true, saved: false },
  ])
  const install = shown.tagged('button').find((a) => a['aria-label'] === '安装')
  expect([install?.['aria-disabled'], install?.['aria-description']]).toEqual(['true', '不支持：需要 AVX2'])
  await shown.click('连接')
  expect(shown.text()).toContain('服务地址')
})

it('an engine no build of which runs on this machine greys 安装 in place with 不支持 and why, and still lists its builds', async () => {
  const items: LibraryItem[] = [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'available', size: 51e6 }]
  const shown = place({ library: { items, unsupported: '需要 NVIDIA 显卡' } }, [])
  const install = shown.tagged('button').find((a) => a.class?.split(' ').includes('engine-install'))
  expect([install?.['aria-disabled'], install?.['data-tip']]).toEqual(['true', '不支持：需要 NVIDIA 显卡'])
  await shown.click('版本与设置')
  // Read out with its count of the builds not shown.
  await shown.click('显示全部1')
  expect(shown.text()).toContain('v1')
})

it.each<[string, Partial<EnvInfo>, Partial<ComponentInfo>, string[]]>([
  ['ready, with what it takes on disk', { state: 'ready' }, { state: 'installed', disk: 2e9 }, ['已就绪', `已就绪：占用 ${bytes(2e9)}`]],
  [
    'not installed, with what installing it downloads',
    { state: 'absent', bytes: 3e9 },
    { state: 'missing', size: 51e6 },
    [`未安装：需下载 ${bytes(3e9)}`, `未安装：需下载 ${bytes(51e6)}`],
  ],
])('an engine’s runtimes say on hover whether they are %s', (_, env, component, tips) => {
  const store = placeStore({ ready: true }, [])
  store.set({
    envs: [{ plugin: 'acme.engine', id: 'torch', name: '运行环境', state: 'ready', previous: false, ...env }],
    components: [{ id: 'lib', owner: 'acme.engine', name: '库', purpose: '用途', state: 'installed', ...component }],
  })
  const shown = mount(<Engines store={store} />)
  const said = shown.tagged('span').map((a) => a['data-tip'])
  for (const tip of tips) expect(said).toContain(tip)
})

it('a platform card that cannot reach its platform is styled by no bare .offline rule, as the connection notice floats over the page', () => {
  // The card carries its state, 'offline', as a class: a rule for that class alone would lift the card out of its grid.
  const selectors = (shellCss.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+(?=\{)/g) ?? []).flatMap((s) => s.split(','))
  const named = selectors.map((s) => s.trim()).filter((s) => /\.offline\b/.test(s))
  expect(named.filter((s) => /(^|[\s>+~])\.offline(?![\w.#[-])/.test(s))).toEqual([])
  // The notice's own line still has its rules.
  expect(named).toContain('p.offline')
})

it('a card’s toggles read out whether what they unfold is open', async () => {
  vi.spyOn(api, 'logs').mockResolvedValue({ entries: [], unseen: 0 })
  vi.spyOn(api, 'markLogsSeen').mockResolvedValue(undefined)
  const shown = place({ ready: true }, [])
  // A card's action is named by the words beside its icon.
  const expanded = (label: string) => shown.tagged('button')[shown.said().indexOf(label)]?.['aria-expanded']
  expect(expanded('日志')).toBe(false)
  await shown.click('日志')
  await shown.settle()
  expect(expanded('收起日志')).toBe(true)
})
