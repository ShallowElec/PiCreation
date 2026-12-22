import type { DownloadGroup, FoundFolder } from '@picreation/kernel/shared/models'
import type { BackendSummary, EnvInfo, Session } from '@picreation/kernel/shared/api'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { bytes } from '../chrome/settings/primitives'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { FirstRun } from './FirstRun'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
/** The folder the user picks in the folder chooser, and the folders they pick where several may be. */
const picked = vi.hoisted(() => ({ path: null as string | null, paths: [] as string[] }))
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  pickPath: () => Promise.resolve(picked.path),
  pickPaths: () => Promise.resolve(picked.paths),
}))

const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: [], capabilities: ['text-to-image'] })

const FOUND: FoundFolder[] = [
  { path: '/comfy/models', tool: 'ComfyUI' },
  { path: '/hf/hub', tool: 'Hugging Face 缓存' },
]

const INFO: FirstRunInfo = {
  gpu: { name: 'RTX 4070', vramBytes: 12 * 2 ** 30 },
  plans: [
    {
      id: 'diffusers/sdxl-turbo',
      vramGb: 8,
      licence: { id: 'LicenseRef-NC', name: 'NC', commercial: false },
      engine: { plugin: 'diffusers', backend: 'diffusers', env: 'diffusers', name: 'Diffusers', bytes: 2e9 },
      model: { name: 'SDXL Turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo' },
    },
  ],
  found: FOUND.map((f) => ({ ...f, count: 3 })),
  disk: { path: '/data/models', freeBytes: 100e9, totalBytes: 500e9 },
  projectsDisk: { freeBytes: 40e9, totalBytes: 250e9 },
  sampleBoard: true,
}

interface Machine {
  /** The models the local backend runs. */
  local?: string[]
  downloads?: Partial<DownloadGroup>[]
  /** What the platform's backend says of itself; it lacks its key unless this says otherwise. */
  platform?: Partial<BackendSummary>
  /** Platforms after it, of the same plugin, each lacking its key unless it says otherwise. */
  platforms?: Partial<BackendSummary>[]
  /** The finds the library has not shared yet. */
  left?: FoundFolder[]
  /** What the model site answers for the plan's size: its bytes, why its files cannot be read, or nothing yet. */
  site?: number | Error | 'silent'
  /** Bytes free on the models' disk, of 500 GB. */
  free?: number
  /** The plan's model site gives its files only to a person signed in there. */
  signIn?: boolean
  /** Plans offered after the recommended one, with the bytes their model sites answer. */
  alternatives?: { name: string; vramGb: number; bytes: number }[]
  /** The app came with a sample board. */
  sampleBoard?: boolean
  /** The platform's page for a key, as its plugin's credential names it. */
  getKeyUrl?: string
  /** The page is a server's, and the person on it is its owner or a member. */
  role?: 'owner' | 'member'
  /** The machine has no NVIDIA GPU, so no plan fits it. */
  noGpu?: boolean
  /** Engines of this machine's that offer builds, such as one that runs on the CPU, in the order their plugins declare them. */
  engines?: Partial<BackendSummary>[]
  /** The plugins that build a Python environment. */
  envPlugins?: string[]
  /** What the person on the page may do; by default view, own and admin. */
  scopes?: string[]
}

/**
 * A first run on a machine whose local backend runs `local`, beside a platform and a backend that has not started,
 * with `downloads` under way, the other tools' folders of FOUND, of which `left` are not shared yet, and the plan's
 * model site answering `site`.
 */
function firstRun({
  local = [],
  downloads = [],
  platform = {},
  platforms = [],
  left = FOUND,
  site = 7e9,
  free,
  alternatives = [],
  sampleBoard = true,
  getKeyUrl,
  role,
  noGpu = false,
  engines = [],
  envPlugins = [],
  scopes = ['view', 'own', 'admin'],
  signIn = false,
}: Machine = {}) {
  const [recommended] = INFO.plans
  const others = alternatives.map(({ name, vramGb }) => ({ ...recommended!, id: `diffusers/${name}`, vramGb, model: { name, page: '' } }))
  const { gpu: _gpu, ...noNvidia } = INFO
  vi.spyOn(api, 'firstRun').mockResolvedValue({
    ...(noGpu ? noNvidia : INFO),
    plans: noGpu ? [] : [{ ...recommended!, ...(signIn && { signIn: true as const }) }, ...others],
    disk: { ...INFO.disk, ...(free === undefined ? {} : { freeBytes: free }) },
    sampleBoard,
  })
  vi.spyOn(api, 'starterSize').mockImplementation((id) => {
    const other = alternatives.find((a) => `diffusers/${a.name}` === id)
    if (other) return Promise.resolve({ bytes: other.bytes })
    return site === 'silent' ? new Promise(() => {}) : site instanceof Error ? Promise.reject(site) : Promise.resolve({ bytes: site })
  })
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: {
      id: 'local',
      ready: local.length > 0,
      models: [...local.map((id) => model(id, 'local')), model('cloud-a', 'cloud'), model('slow-a', 'starting')],
      backends: [
        { id: 'local', ready: local.length > 0 },
        { id: 'cloud', ready: true, cloud: true, missing: 'API 密钥', name: '云', plugin: 'cloud', ...platform },
        ...platforms.map((p, i) => ({ id: `cloud-${i}`, ready: true, cloud: true, missing: 'API 密钥', plugin: 'cloud', ...p })),
        { id: 'starting', ready: false },
        ...engines.map((e, i) => ({ id: `engine-${i}`, name: '小引擎', plugin: `engine-${i}`, ready: false, ...e })),
      ],
    },
    app: { projects: '/data/projects' },
    gpu: { devices: [] },
    envs: envPlugins.map((plugin) => ({ plugin, id: 'torch', name: '运行环境', state: 'absent', previous: false })),
    downloads: { downloads, upstreams: [] },
    plugins: {
      plugins: [
        {
          id: 'cloud',
          credentials: [
            { plugin: 'cloud', key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false, ...(getKeyUrl && { getKeyUrl }) },
          ],
        },
      ],
    },
    components: [],
    models: { models: [], found: left, folders: [] },
    contributions: { entries: [] },
    principal: { scopes },
    ...(role && { server: { name: '机房', role } }),
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

const none = () => undefined

it('leads an empty project with creation paths that do not require a model', async () => {
  const store = firstRun()
  const imported = vi.fn()
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} onImport={imported} />)
  await page.settle()

  expect(page.text()).toContain('剧本、分镜、素材和剪辑不需要模型。')
  expect(['写剧本', '从分镜开始', '导入图片或视频', '开始剪辑', '配置图片生成'].every((label) => page.said().includes(label))).toBe(true)
  await page.click('从分镜开始')
  expect(store.state.workspace).toBe('board')
  await page.click('导入图片或视频')
  expect(imported).toHaveBeenCalledOnce()
})

it.each([
  ['the models that can run', ['sketch', 'paint'], '2 个模型可用'],
  ['the plan to download when only models without an engine or a key are offered', [], '开始下载'],
])('the local way shows %s', async (_, local, said) => {
  const page = mount(<FirstRun store={firstRun({ local })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain(said)
})

it('a fresh profile’s map says what a picture takes each way: a platform its price, this machine its time as an estimate', async () => {
  const store = firstRun()
  // The platform's one model prices a picture by the run at 高, the tier a new picture takes, and lower at 标准.
  const prices = [
    { tier: 'standard', per: 'run' as const, amount: 0.1, currency: 'CNY' },
    { tier: 'high', per: 'run' as const, amount: 0.2, currency: 'CNY' },
  ]
  const models = store.state.backend.models.map((m) => (m.id === 'cloud-a' ? { ...m, prices } : m))
  store.set({ backend: { ...store.state.backend, models } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  // The machine's 12 GB GPU, which no model's declared time speaks for, gives about 15 seconds.
  expect(['每张¥0.20', '预计约 15 秒一张'].map((said) => page.text().includes(said))).toEqual([true, true])
})

it('the local way names the models that can run, so its card holds what is ready', async () => {
  const page = mount(<FirstRun store={firstRun({ local: ['sketch', 'paint'] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(['sketch', 'paint'].map((name) => page.text().includes(name))).toEqual([true, true])
})

it.each<[string, string, EnvInfo['state']]>([
  ['a build, as a server’s own engine', 'engine', 'absent'],
  ['a Python environment', 'model', 'ready'],
])('the found way lists no engine the app installed as a tool found, where that is %s', async (_, kind, state) => {
  const library = { items: [{ id: 'e', kind, name: 'E', state: 'installed' }] }
  const store = firstRun({ engines: [{ ready: true, modelCount: 1, library } as never], envPlugins: ['engine-0'] })
  store.set({ envs: store.state.envs.map((e) => ({ ...e, state })) })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).not.toContain('已连接')
})

it('the found way with nothing found or connected says what it does, not that it found these', async () => {
  const store = firstRun({ left: [] })
  vi.spyOn(api, 'firstRun').mockResolvedValue({ ...INFO, found: [] })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const text = page.text()
  expect({ said: text.includes('原地使用已有的模型文件夹或引擎，不复制文件。'), found: text.includes('找到了这些') }).toEqual({
    said: true,
    found: false,
  })
})

it('选择文件夹… shares the folder the person picks where it is, which then shows as used with its models counted', async () => {
  picked.paths = ['/data/sd-models']
  const shared = vi.spyOn(api, 'importModels').mockResolvedValue(undefined as never)
  const store = firstRun()
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('选择文件夹…')
  // The kernel lists the folder once it has read it.
  const folders = [{ path: '/data/sd-models', own: false, count: 11 }]
  await page.settle(() => store.set({ models: { ...store.state.models, folders } as never }))
  const row = page.text().slice(page.text().indexOf('已使用'))
  expect({ sent: shared.mock.calls, row: row.startsWith('已使用/data/sd-models11') }).toEqual({ sent: [[['/data/sd-models']]], row: true })
})

it.each([
  [
    'reached says 已连接 with the engine and its version',
    'while saving',
    { ready: true, engine: { name: 'ComfyUI', version: '0.3.40' } },
    ['已连接', 'ComfyUI 0.3.40'],
  ],
  [
    'not reached says why in one sentence',
    'while saving',
    { problem: '无法连接到 http://127.0.0.1:8189 上的 ComfyUI：请确认它在运行' },
    ['无法连接到 http://127.0.0.1:8189 上的 ComfyUI：请确认它在运行'],
  ],
  [
    'still not reached says so again, though nothing it says changed',
    'before',
    { problem: '无法连接到 http://127.0.0.1:8189 上的 ComfyUI：请确认它在运行' },
    ['无法连接到 http://127.0.0.1:8189 上的 ComfyUI：请确认它在运行'],
  ],
])('连接 on the map saves the address typed, shows 检查中 until the save is answered, then an engine %s', async (_, told, state, said) => {
  let answer = () => {}
  const save = vi
    .spyOn(api, 'saveCredential')
    .mockImplementation(() => new Promise<never>((resolve) => (answer = () => resolve(undefined as never))))
  const store = firstRun({ engines: [told === 'before' ? state : {}] })
  const address = { plugin: 'engine-0', key: 'url', type: 'text', title: '地址', saved: false }
  store.set({
    plugins: { ...store.state.plugins, plugins: [...store.state.plugins.plugins, { id: 'engine-0', credentials: [address] }] as never },
  })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('连接 小引擎…')
  await page.type('小引擎的地址', 'http://127.0.0.1:8189')
  await page.click('测试连接')
  const backend = store.state.backend
  // The plugin reports what the engine at the address said before it has taken the address up.
  if (told === 'while saving')
    await page.settle(() =>
      store.set({ backend: { ...backend, backends: backend.backends.map((b) => (b.id === 'engine-0' ? { ...b, ...state } : b)) } }),
    )
  const checking = page.text().includes('检查中')
  await page.settle(answer)
  expect({
    sent: save.mock.calls,
    checking,
    unsaid: said.filter((part) => !page.text().includes(part)),
    after: page.text().includes('检查中'),
  }).toEqual({ sent: [['engine-0', 'url', 'http://127.0.0.1:8189']], checking: true, unsaid: [], after: false })
})

it('the found folders and the disk show while the model site has not answered, whose size reads 读取中', async () => {
  const page = mount(<FirstRun store={firstRun({ site: 'silent' })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('读取中')
  expect(page.said()).toContain('使用选中的')
  expect(page.text()).toContain('模型位置')
})

it('a plan whose files cannot be read says why and does not start', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const page = mount(<FirstRun store={firstRun({ site: new Error('没有读到「SDXL Turbo」的文件') })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('没有读到「SDXL Turbo」的文件')
  await page.click('开始下载')
  expect(start).not.toHaveBeenCalled()
})

it('a plan larger than the free space says what it needs and does not start', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const page = mount(<FirstRun store={firstRun({ free: 5.9e9 })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  // The engine's 2 GB and the model's 7 GB.
  expect(page.text()).toContain('需要 9.0 GB，磁盘只剩 5.9 GB')
  await page.click('开始下载')
  expect(start).not.toHaveBeenCalled()
})

it('of the other plans only those that fit the free space can be picked', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const alternatives = [
    { name: 'FLUX.1 schnell', vramGb: 24, bytes: 33.7e9 },
    { name: 'SD 1.5', vramGb: 6, bytes: 2e9 },
  ]
  const page = mount(<FirstRun store={firstRun({ free: 5.9e9, alternatives })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('换一个方案')
  expect(page.text()).toContain('需要 35.7 GB，磁盘只剩 5.9 GB')
  for (const name of ['FLUX.1 schnell', 'SD 1.5']) await page.click(page.said().find((s) => s.startsWith(name))!)
  await page.click('开始下载')
  expect(start.mock.calls).toEqual([['diffusers/SD 1.5']])
})

it('preselects the first plan that fits the free space when the recommended one does not', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const alternatives = [
    { name: 'FLUX.1 schnell', vramGb: 24, bytes: 33.7e9 },
    { name: 'SD 1.5', vramGb: 6, bytes: 2e9 },
  ]
  const page = mount(<FirstRun store={firstRun({ free: 5.9e9, alternatives })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('开始下载')
  expect(start.mock.calls).toEqual([['diffusers/SD 1.5']])
})

it('weighs the plan against the space left where the models are moved to', async () => {
  picked.path = '/small/models'
  const move = vi.spyOn(api, 'setDownloadFolder').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 5.9e9, total: 64e9 })
  const page = mount(<FirstRun store={firstRun()} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).not.toContain('磁盘只剩')
  await page.click('改模型的位置')
  expect(move).toHaveBeenCalledWith('/small/models')
  expect(page.text()).toContain('/small/models')
  expect(page.text()).toContain('需要 9.0 GB，磁盘只剩 5.9 GB')
})

it('a plan that did not fit starts once space is made and checked again', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 50e9, total: 500e9 })
  const page = mount(<FirstRun store={firstRun({ free: 5.9e9 })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('重新检查')
  expect(page.text()).not.toContain('磁盘只剩')
  await page.click('开始下载')
  expect(start).toHaveBeenCalledWith('diffusers/sdxl-turbo')
})

it.each([
  ['while one runs', 'running', true],
  ['not while none runs', 'done', false],
] as const)('the map says downloads go on in the background only %s', async (_, state, said) => {
  const page = mount(<FirstRun store={firstRun({ downloads: [{ id: 'a', state }] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text().includes('下载在后台进行')).toBe(said)
})

it.each<[string, Partial<DownloadGroup>, boolean]>([
  [
    'reads 下载中 while the kernel’s download for it runs, whatever page the site read',
    { starter: 'diffusers/sdxl-turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo/tree/main' },
    true,
  ],
  [
    'still offers 开始下载 while a download from its page that it did not start runs',
    { page: 'https://huggingface.co/stabilityai/sdxl-turbo' },
    false,
  ],
  ['still offers 开始下载 while another plan’s download runs', { starter: 'diffusers/other' }, false],
])('the plan %s', async (_, download, own) => {
  const map = mount(
    <FirstRun store={firstRun({ downloads: [{ id: 'a', state: 'running', ...download }] })} onFirstPicture={none} onDone={none} />,
  )
  await map.settle()
  expect([map.text().includes('下载中'), map.said().includes('开始下载')]).toEqual([own, !own])
})

it('a pasted key is saved, and the map leaves asking the platform about it to the kernel', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const check = vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown' })
  const store = firstRun()
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.fire('paste', '云的API 密钥', { clipboardData: { getData: () => 'sk-1' }, preventDefault: none })
  const { backend } = store.state
  await page.settle(() => store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, missing: undefined })) } }))
  expect(save).toHaveBeenCalledWith('cloud', 'apiKey', 'sk-1')
  expect(check).not.toHaveBeenCalled()
})

it.each([
  [
    'links to the platform’s key page as 获取密钥',
    'https://cloud.example/keys',
    [{ name: '获取密钥', href: 'https://cloud.example/keys' }],
  ],
  ['has no such link when the plugin names no page', undefined, []],
])('a platform waiting for its key %s', async (_, getKeyUrl, links) => {
  const page = mount(<FirstRun store={firstRun({ ...(getKeyUrl && { getKeyUrl }) })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.links().filter((l) => l.name === '获取密钥')).toEqual(links)
})

it('a key the platform refused says so once, why on hover, and asks for another, and the map waits for a way that works', async () => {
  const platform = { missing: undefined, key: { state: 'invalid' as const, reason: 'API 密钥无效或无权限' } }
  const page = mount(<FirstRun store={firstRun({ platform })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text().match(/密钥无效/g)).toHaveLength(1)
  expect(page.tagged('span').filter((s) => s['data-tip'] === 'API 密钥无效或无权限')).toHaveLength(1)
  expect(page.tagged('input').find((i) => i['aria-label'] === '云的API 密钥')?.placeholder).toBe('粘贴新的密钥')
  expect(page.text()).not.toContain('双击新建图片')
})

it('a key whose check could not reach the platform shows 未连接 with 重试, and the map does not call the cloud ready', async () => {
  const check = vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown', offline: true })
  const reason = '无法连接平台：检查网络或代理后重试'
  const platform = { missing: undefined, key: { state: 'unknown' as const, reason, offline: true as const } }
  const page = mount(<FirstRun store={firstRun({ platform })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('未连接')
  expect(page.text()).toContain(reason)
  // The map lets the person go on, without the word for a platform that took the key.
  expect(page.text()).toContain('双击新建图片')
  expect(page.text()).not.toContain('已就绪')
  await page.click('重试')
  expect(check).toHaveBeenCalledWith('cloud')
})

it('platform rows keep their place while a key is saved on the map', async () => {
  const store = firstRun({ platforms: [{ name: '乙台' }, { name: '丙台' }] })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const inOrder = () => page.text().indexOf('乙台') < page.text().indexOf('丙台')
  expect(inOrder()).toBe(true)
  const { backend } = store.state
  const saved = backend.backends.map((b) => (b.name === '丙台' ? { ...b, missing: undefined, key: { state: 'valid' as const } } : b))
  await page.settle(() => store.set({ backend: { ...backend, backends: saved } }))
  expect(page.text()).toContain('密钥有效')
  expect(inOrder()).toBe(true)
})

it('a key the kernel is asking about shows 检查中, and the map waits for the answer before it calls the cloud ready', async () => {
  const page = mount(
    <FirstRun store={firstRun({ platform: { missing: undefined, checking: true } })} onFirstPicture={none} onDone={none} />,
  )
  await page.settle()
  expect(page.text()).toContain('检查中')
  expect(page.text()).not.toContain('双击新建图片')
})

it('a saved key can be replaced or cleared on the map, and the platform’s key page stays linked', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown' })
  const platform = { missing: undefined, key: { state: 'unknown' as const } }
  const page = mount(
    <FirstRun store={firstRun({ platform, getKeyUrl: 'https://cloud.example/keys' })} onFirstPicture={none} onDone={none} />,
  )
  await page.settle()
  expect(page.links()).toContainEqual({ name: '获取密钥', href: 'https://cloud.example/keys' })
  await page.click('更换密钥')
  await page.type('云的API 密钥', 'sk-2')
  await page.press('云的API 密钥', 'Enter')
  expect(save).toHaveBeenCalledWith('cloud', 'apiKey', 'sk-2')
  await page.click('清除密钥')
  await page.click('确认清除')
  expect(save).toHaveBeenLastCalledWith('cloud', 'apiKey', '')
})

it('a key on the map is cleared only once 确认清除 is pressed, and 取消 keeps it', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const platform = { missing: undefined, key: { state: 'valid' as const } }
  const page = mount(<FirstRun store={firstRun({ platform })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('清除密钥')
  expect(save).not.toHaveBeenCalled()
  await page.click('取消')
  expect(page.said()).toContain('清除密钥')
  expect(save).not.toHaveBeenCalled()
})

/**
 * The names of the fields the page focuses from now on. The fake DOM keeps the focus, but a key sent to a field there
 * goes through React's handling of old browsers' typing, which it lacks, so a test presses keys on a field's handler.
 */
function focusedFields(): string[] {
  const focused: string[] = []
  const { createElement } = document
  vi.stubGlobal('document', {
    ...document,
    createElement: (tag: string) => {
      const element = createElement.call(document, tag) as unknown as { attrs: Record<string, string>; focus(): void }
      const focus = element.focus
      element.focus = () => {
        focused.push(element.attrs['aria-label'] ?? '')
        focus()
      }
      return element
    },
  })
  return focused
}

it('更换密钥 puts the keys in the new key’s field, and Escape in the row keeps the saved key', async () => {
  const platform = { missing: undefined, key: { state: 'valid' as const } }
  const page = mount(<FirstRun store={firstRun({ platform })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const focused = focusedFields()
  await page.click('更换密钥')
  expect(focused).toEqual(['云的API 密钥'])
  // On the field's 取消: a key sent to a field goes through React's handling of old browsers' typing, which the fake DOM
  // lacks, and the row hears Escape from either.
  await page.fire('keydown', '取消', { key: 'Escape' })
  expect(page.said()).toContain('更换密钥')
  expect(page.text()).toContain('密钥有效')
})

/** The map with the platform's saved key, which the platform refuses while the map shows, opening the field by itself. */
async function refusedOnTheMap() {
  const store = firstRun({ platform: { missing: undefined, key: { state: 'unknown' } } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const { backend } = store.state
  const refused = { state: 'invalid' as const, reason: '平台说：密钥不存在' }
  await page.settle(() => store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, key: refused })) } }))
  return page
}

it('a refused key’s field opens by itself without 取消 or 清除密钥, and opened again by 更换密钥 has 取消', async () => {
  const page = await refusedOnTheMap()
  const ends = () => page.said().filter((name) => ['取消', '清除密钥', '更换密钥'].includes(name))
  const selfOpened = ends()
  await page.type('云的API 密钥', 'sk-typo')
  await page.click('取消')
  await page.click('更换密钥')
  expect({ selfOpened, replacing: ends() }).toEqual({ selfOpened: [], replacing: ['取消', '清除密钥'] })
})

it('a refused key’s open field offers 取消 once something is typed, and Escape drops it and leaves the keys in the row', async () => {
  const page = await refusedOnTheMap()
  expect(page.said()).not.toContain('更换密钥')
  await page.type('云的API 密钥', 'sk-typo')
  expect(page.said()).toEqual(expect.arrayContaining(['保存', '取消']))
  // On the field's 取消, as a key sent to a field goes through React's handling of old browsers' typing (`focusedFields`).
  await page.fire('keydown', '取消', { key: 'Escape' })
  expect(page.tagged('input').filter((i) => i['aria-label'] === '云的API 密钥' && i.value)).toEqual([])
  expect(page.said()).not.toContain('保存')
  expect(page.said()).toContain('更换密钥')
  // Focus went back to 更换密钥, so a further key still lands in the row.
  await page.key('Escape')
})

it('a refused key’s field that closes by itself drops what was typed, so 更换密钥 opens it empty', async () => {
  const store = firstRun({ platform: { missing: undefined, key: { state: 'invalid', reason: '平台说：密钥不存在' } } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.type('云的API 密钥', 'sk-typo')
  expect(page.said()).toContain('保存')
  // A new key saved elsewhere, as in 引擎与平台, is taken: the field closes without 取消.
  const { backend } = store.state
  const taken = backend.backends.map((b) => ({ ...b, key: { state: 'valid' as const } }))
  await page.settle(() => store.set({ backend: { ...backend, backends: taken } }))
  await page.click('更换密钥')
  // A typed key offers 保存 beside the field.
  expect([page.said().includes('取消'), page.said().includes('保存')]).toEqual([true, false])
})

it.each([
  ['asks for a key where none is saved', { missing: 'API 密钥' }, '粘贴 API 密钥'],
  [
    'asks for a new key where the saved one was refused',
    { missing: undefined, key: { state: 'invalid' as const, reason: '平台说：密钥不存在' } },
    '粘贴新的密钥',
  ],
])('a platform’s key field %s', async (_, platform, placeholder) => {
  const page = mount(<FirstRun store={firstRun({ platform })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.tagged('input').find((i) => i['aria-label'] === '云的API 密钥')?.placeholder).toBe(placeholder)
})

it('清除密钥 hands the keys to its 取消, so Escape takes back 确认清除', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const page = mount(
    <FirstRun store={firstRun({ platform: { missing: undefined, key: { state: 'valid' } } })} onFirstPicture={none} onDone={none} />,
  )
  await page.settle()
  await page.click('清除密钥')
  await page.key('Escape')
  expect(page.said()).not.toContain('确认清除')
  expect(page.said()).toContain('清除密钥')
  expect(save).not.toHaveBeenCalled()
})

it('while a clear waits to be confirmed, 确认清除 and 取消 are the row’s whole end, and taken back the keys return to 更换密钥', async () => {
  const platform = { missing: undefined, key: { state: 'valid' as const } }
  const page = mount(
    <FirstRun store={firstRun({ platform, getKeyUrl: 'https://cloud.example/keys' })} onFirstPicture={none} onDone={none} />,
  )
  await page.settle()
  await page.click('清除密钥')
  const asking = {
    said: page.said().filter((name) => ['更换密钥', '清除密钥', '确认清除', '取消'].includes(name)),
    links: page.links().filter((l) => l.name === '获取密钥').length,
  }
  const focused = focusedFields()
  await page.click('取消')
  expect({ asking, focused }).toEqual({ asking: { said: ['确认清除', '取消'], links: 0 }, focused: ['更换密钥'] })
})

it('says under a platform’s key field where to get a key, in the line its reasons take, which stays as they come and go', async () => {
  const description = '在云的控制台创建。'
  const store = firstRun({ platform: { missing: undefined, key: { state: 'invalid', reason: '平台说：密钥不存在' } } })
  const credentials = store.state.plugins.plugins[0]!.credentials.map((c) => ({ ...c, description }))
  store.set({ plugins: { ...store.state.plugins, plugins: [{ ...store.state.plugins.plugins[0]!, credentials }] } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const lines = () => page.tagged('p').filter((p) => p.class?.includes('first-run-reason')).length
  expect([page.text().includes(description), lines()]).toEqual([true, 1])
  // The field opened by itself offers 取消 once something is typed in it.
  await page.type('云的API 密钥', 'sk-typo')
  await page.click('取消')
  await page.click('更换密钥')
  expect([page.text().includes(description), lines()]).toEqual([true, 1])
  expect(page.tagged('input').some((i) => i['data-tip'])).toBe(false)
})

it.each([
  ['this machine where a plan fits it', {}, '在本机运行推荐'],
  ['the cloud on a machine without an NVIDIA GPU', { noGpu: true }, '用云端推荐'],
])('recommends %s', async (_, machine, said) => {
  const page = mount(<FirstRun store={firstRun(machine)} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain(said)
  expect(page.text().match(/推荐/g)).toHaveLength(1)
})

/** An engine whose library has one build, which its backend recommends. */
const engineOf = (id: string, note: string) => ({
  library: { items: [{ id, kind: 'engine' as const, name: id, note, size: 31e6, state: 'available' as const, recommended: true }] },
})

/** An engine whose library recommends one build and one model for this machine, as MOSS's does beside an NVIDIA GPU. */
const startOf = (commercial: boolean) => ({
  name: 'MOSS',
  library: {
    items: [
      {
        id: 'cu13',
        kind: 'engine' as const,
        name: 'MOSS 引擎',
        note: 'CUDA 13',
        size: 4e8,
        state: 'available' as const,
        recommended: true,
      },
      {
        id: 'moss-int8',
        kind: 'model' as const,
        name: 'MOSS-Image INT8',
        size: 9e9,
        state: 'available' as const,
        recommended: true,
        licence: { name: 'Some Licence', commercial },
      },
    ],
  },
})

it('leads with the engine recommended for this machine and its model, with its licence, and downloads both', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const plan = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const page = mount(<FirstRun store={firstRun({ engines: [startOf(false)] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(['MOSS-Image INT8', '非商用', 'Some Licence', '9.4 GB', 'SDXL Turbo'].map((said) => page.text().includes(said))).toEqual([
    true,
    true,
    true,
    true,
    false,
  ])
  await page.click('开始下载')
  expect(call.mock.calls).toEqual([
    ['download', ['cu13'], 'engine-0'],
    ['download', ['moss-int8'], 'engine-0'],
  ])
  expect(plan).not.toHaveBeenCalled()
})

it('offers the plans beside the recommended start under 换一个方案, and one picked there starts', async () => {
  const plan = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const page = mount(<FirstRun store={firstRun({ engines: [startOf(true)] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('换一个方案')
  await page.click(page.said().find((s) => s.startsWith('SDXL Turbo'))!)
  await page.click('开始下载')
  expect(plan.mock.calls).toEqual([['diffusers/sdxl-turbo']])
})

it('each way under 换一个方案 names its engine and says whether its model may be used commercially', async () => {
  const page = mount(<FirstRun store={firstRun({ engines: [startOf(true)] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('换一个方案')
  const ways = ['MOSS-Image INT8', 'SDXL Turbo'].map((name) => page.said().find((s) => s.startsWith(name)))
  expect(ways).toEqual([expect.stringMatching(/MOSS.*可商用/), expect.stringMatching(/Diffusers.*非商用/)])
})

it('without an NVIDIA GPU offers to install an engine that runs here all the same', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const engines = [engineOf('cpu', '只用 CPU，很慢')]
  const page = mount(<FirstRun store={firstRun({ noGpu: true, engines })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('没有找到 NVIDIA 显卡。可以用云端，或者装下面的引擎')
  expect(page.text()).toContain('只用 CPU，很慢')
  await page.click('安装引擎')
  expect(call).toHaveBeenCalledWith('download', ['cpu'], 'engine-0')
})

it('without an NVIDIA GPU the recommended cloud stands out, and the engine offered beside it has no bright action', async () => {
  const page = mount(
    <FirstRun store={firstRun({ noGpu: true, engines: [engineOf('cpu', '只用 CPU，很慢')] })} onFirstPicture={none} onDone={none} />,
  )
  await page.settle()
  const recommended = page.tagged('section').filter((s) => s.class?.split(' ').includes('recommended'))
  expect(recommended.map((s) => s['aria-label'])).toEqual(['用云端'])
  expect(page.tagged('button').filter((b) => b.class?.split(' ').includes('primary'))).toEqual([])
})

it('a plan whose site needs a sign-in links its model page beside the warning', async () => {
  const page = mount(<FirstRun store={firstRun({ signIn: true })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('需要先在 模型网站 登录')
  expect(page.links()).toContainEqual({ name: '打开模型页', href: 'https://huggingface.co/stabilityai/sdxl-turbo' })
})

it('without an NVIDIA GPU does not offer an engine that needs a PyTorch environment, even one declared first', async () => {
  const engines = [engineOf('comfy', '由应用安装并运行'), engineOf('cpu', '只用 CPU，很慢')]
  const page = mount(<FirstRun store={firstRun({ noGpu: true, engines, envPlugins: ['engine-0'] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('只用 CPU，很慢')
  expect(page.text()).not.toContain('由应用安装并运行')
})

it('使用选中的 shares only the finds left checked', async () => {
  const share = vi.spyOn(api, 'importModels').mockResolvedValue(1)
  const page = mount(<FirstRun store={firstRun()} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.fire('click', '使用 /comfy/models')
  await page.click('使用选中的')
  expect(share).toHaveBeenCalledWith(['/hf/hub'])
})

it('使用选中的 leaves out an empty folder, which starts unchecked, unless it is checked', async () => {
  const share = vi.spyOn(api, 'importModels').mockClear().mockResolvedValue(1)
  const store = firstRun()
  const found = [
    { ...FOUND[0]!, count: 0 },
    { ...FOUND[1]!, count: 19 },
  ]
  vi.spyOn(api, 'firstRun').mockResolvedValue({ ...INFO, found })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('使用选中的')
  await page.fire('click', '使用 /comfy/models')
  await page.click('使用选中的')
  expect(share.mock.calls).toEqual([[['/hf/hub']], [['/comfy/models', '/hf/hub']]])
})

it('a find already shared stays on the map as used', async () => {
  const page = mount(<FirstRun store={firstRun({ left: [] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('已使用')
  expect(page.said()).not.toContain('使用选中的')
})

it.each([
  ['the app came with one and the person may own projects', true, ['view', 'own'], true],
  ['the app came without one', false, ['view', 'own'], false],
  ['the person is an editor, who may not own a project', true, ['view', 'edit', 'run'], false],
])('offers the sample board only when it can open: %s', async (_, sampleBoard, scopes, offered) => {
  const page = mount(<FirstRun store={firstRun({ sampleBoard, scopes })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.said().includes('打开示例项目')).toBe(offered)
})

it('打开示例项目 opens one copy of the board however often it is pressed while it opens', async () => {
  const open = vi.spyOn(api, 'openSampleBoard').mockReturnValue(new Promise(() => {}))
  const page = mount(<FirstRun store={firstRun()} onFirstPicture={none} onDone={none} />)
  await page.settle()
  await page.click('打开示例项目')
  await page.click('打开示例项目')
  expect(open).toHaveBeenCalledTimes(1)
})

it('shows the space left on the disks of both folders, and reads the projects’ again once they move', async () => {
  const page = mount(<FirstRun store={firstRun()} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain(bytes(100e9))
  expect(page.text()).toContain(bytes(40e9))
  picked.path = '/other/projects'
  vi.spyOn(api, 'moveProjects').mockResolvedValue('/other/projects')
  vi.spyOn(api, 'firstRun').mockResolvedValue({ ...INFO, projectsDisk: { freeBytes: 3e9, totalBytes: 250e9 } })
  await page.click('改图片和项目的位置')
  await page.settle()
  expect(page.text()).toContain('/other/projects')
  expect(page.text()).toContain(bytes(3e9))
  picked.path = null
})

it.each([
  ['plenty', 400e9, 20, 'accent'],
  ['under a tenth', 40e9, 92, 'warn'],
  ['under a twentieth', 10e9, 98, 'danger'],
])('the models’ disk bar fills with what is used, and with %s left says so in its colour', async (_, free, used, tone) => {
  const page = mount(<FirstRun store={firstRun({ free })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const meter = page.tagged('span').filter((s) => s.role === 'meter' && s['aria-label'] === '磁盘')
  const fills = page.tagged('span').filter((s) => s.class?.split(' ').includes('ui-meter-fill'))
  expect(meter.at(-1)?.['aria-valuenow']).toBe(used)
  expect(fills.at(-1)?.class).toBe(`ui-meter-fill ui-${tone}`)
  expect(page.text()).toContain(`剩余 ${bytes(free)}`)
})

it('a member of a server sees the server first, its GPU, its owner’s rate and why it runs nothing, and is asked only about the cloud', async () => {
  const store = firstRun({ role: 'member' })
  store.set({ serverState: { online: true, view: { gpus: ['RTX 4090'] } as never, rate: { amount: 2, currency: 'CNY' } } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const text = page.text()
  expect(['机房', 'RTX 4090', '¥2.00/显卡小时', '所有者还没安装引擎', '用云端'].filter((part) => !text.includes(part))).toEqual([])
  expect(text.indexOf('机房')).toBeLessThan(text.indexOf('用云端'))
  for (const question of ['在本机运行', '开始下载', '用已有的', '项目位置']) expect(text).not.toContain(question)
})

/** An engine the app installed, as its library lists the build. */
const built = { library: { items: [{ id: 'cu13', kind: 'engine' as const, name: 'MOSS 引擎', size: 4e8, state: 'installed' as const }] } }

it.each<[string, Partial<BackendSummary>, string]>([
  ['the engine its owner installed is starting', { ...built, busy: '引擎启动中', machine: 'server' }, '服务器上的引擎正在启动'],
  ['the engine its owner installed started with no model', { ...built, noModels: true, machine: 'server' }, '所有者还没准备模型'],
  ['only an engine not on the server is starting', { ...built, busy: '引擎启动中' }, '所有者还没安装引擎'],
  ['only an engine not on the server is installed', { ...built, noModels: true }, '所有者还没安装引擎'],
])('a member of a server is told why it runs nothing when %s', async (_, engine, said) => {
  const page = mount(<FirstRun store={firstRun({ role: 'member', engines: [engine] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  const why = ['服务器上的引擎正在启动', '所有者还没准备模型', '所有者还没安装引擎']
  expect(why.filter((part) => page.text().includes(part))).toEqual([said])
})

it('a member of a server whose owner made a model ready there sees that model on the map that says the server is ready', async () => {
  const page = mount(<FirstRun store={firstRun({ role: 'member', local: ['qa-tiny-sd15'] })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(['服务器已就绪', '在服务器上运行', 'qa-tiny-sd15'].map((part) => page.text().includes(part))).toEqual([true, true, true])
  expect(page.said()).not.toContain('开始下载')
})

it('the owner of a server is asked about the server, never about this computer or the folders kept per account', async () => {
  const store = firstRun({ role: 'owner', noGpu: true })
  store.set({ app: { ...store.state.app, projects: '/srv/picreation/people/3f9a0c2e5b7d1846/projects' } })
  const page = mount(<FirstRun store={store} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.text()).toContain('在服务器上运行')
  expect(page.text()).toContain('服务器上没有找到 NVIDIA 显卡')
  expect(page.text()).not.toContain('这台电脑')
  expect(page.text()).not.toContain('people/')
})

it.each<[string, Partial<BackendSummary>, boolean]>([
  ['its recommended start', startOf(false), false],
  ['an engine that runs without the GPU the plans need', engineOf('cpu', '只用 CPU，很慢'), true],
])('the server’s map names %s by the engine’s own name, as 服务器引擎 does', async (_, engine, noGpu) => {
  const engines = [{ ...engine, name: 'MOSS（服务器）', ownName: 'MOSS', machine: 'server' }]
  const page = mount(<FirstRun store={firstRun({ role: 'owner', noGpu, engines })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect([page.text().includes('MOSS'), page.text().includes('（服务器）')]).toEqual([true, false])
})

it('on a server the owner is offered an engine of the server’s that runs without the GPU the plans need', async () => {
  const engines = [{ ...engineOf('cpu', '只用 CPU，很慢'), machine: 'server' }]
  const page = mount(<FirstRun store={firstRun({ role: 'owner', noGpu: true, engines })} onFirstPicture={none} onDone={none} />)
  await page.settle()
  expect(page.said()).toContain('安装引擎')
})
