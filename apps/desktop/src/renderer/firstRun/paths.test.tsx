import type { DownloadGroup, FoundFolder, LibraryEntry } from '@picreation/kernel/shared/models'
import type { BackendSummary, CredentialInfo, Session } from '@picreation/kernel/shared/api'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import type { LibraryItem } from '@picreation/plugin-api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { StartWays, type StartAsk } from './paths'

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
  sampleBoard: true,
}

interface Machine {
  downloads?: Partial<DownloadGroup>[]
  /** What the platform's backend says of itself; it lacks its key unless this says otherwise. */
  platform?: Partial<BackendSummary>
  /** Platforms after it, of the same plugin, each lacking its key unless it says otherwise. */
  platforms?: Partial<BackendSummary>[]
  /** What the platforms' plugin says of the key it asks for. */
  credential?: Partial<CredentialInfo>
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
  /** The page is a server's, and the person on it is its owner or a member. */
  role?: 'owner' | 'member'
  /** The machine has no NVIDIA GPU, so no plan fits it. */
  noGpu?: boolean
  /** The machine has an NVIDIA GPU that no plan fits. */
  noPlan?: boolean
  /** Engines of this machine's that offer builds, in the order their plugins declare them. */
  engines?: Partial<BackendSummary>[]
}

/**
 * A machine where nothing can make a picture yet: its local backend runs nothing, a platform lacks its key, `downloads`
 * are under way, the other tools' folders are FOUND, of which `left` are not shared yet, and the plan's model site
 * answers `site`.
 */
function firstRun({
  downloads = [],
  platform = {},
  platforms = [],
  credential = {},
  left = FOUND,
  site = 7e9,
  free,
  signIn = false,
  alternatives = [],
  role,
  noGpu = false,
  noPlan = noGpu,
  engines = [],
}: Machine = {}) {
  const [recommended] = INFO.plans
  const others = alternatives.map(({ name, vramGb }) => ({ ...recommended!, id: `diffusers/${name}`, vramGb, model: { name, page: '' } }))
  const { gpu: _gpu, ...noNvidia } = INFO
  vi.spyOn(api, 'firstRun').mockResolvedValue({
    ...(noGpu ? noNvidia : INFO),
    plans: noPlan ? [] : [{ ...recommended!, ...(signIn && { signIn: true as const }) }, ...others],
    disk: { ...INFO.disk, ...(free === undefined ? {} : { freeBytes: free }) },
  })
  vi.spyOn(api, 'starterSize').mockImplementation((id) => {
    const other = alternatives.find((a) => `diffusers/${a.name}` === id)
    if (other) return Promise.resolve({ bytes: other.bytes })
    return site === 'silent' ? new Promise(() => {}) : site instanceof Error ? Promise.reject(site) : Promise.resolve({ bytes: site })
  })
  const cloud = { ready: true, cloud: true, missing: 'API 密钥', plugin: 'cloud' }
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: {
      id: 'local',
      ready: false,
      models: [model('cloud-a', 'cloud')],
      backends: [
        { id: 'local', ready: false },
        { id: 'cloud', name: '云', ...cloud, ...platform },
        ...platforms.map((p, i) => ({ id: `cloud-${i}`, ...cloud, ...p })),
        ...engines.map((e, i) => ({ id: `engine-${i}`, name: '小引擎', plugin: `engine-${i}`, ready: false, ...e })),
      ],
    },
    app: { projects: '/data/projects' },
    gpu: { devices: [] },
    envs: [],
    downloads: { downloads: downloads.map((d) => ({ bytes: 0, parts: [], ...d })), upstreams: [] },
    plugins: {
      plugins: [
        {
          id: 'cloud',
          credentials: [{ plugin: 'cloud', key: 'apiKey', type: 'secret', title: 'API 密钥', saved: false, ...credential }],
        },
      ],
    },
    components: [],
    models: { models: [], found: left, folders: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'own', 'admin'] },
    ...(role && { server: { name: '机房', role } }),
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** An engine whose library recommends one build and one model for this machine, as MOSS's does beside an NVIDIA GPU. */
const startOf = (commercial: boolean): Partial<BackendSummary> => ({
  name: 'MOSS',
  library: {
    items: [
      { id: 'cu13', kind: 'engine', name: 'MOSS 引擎', note: 'CUDA 13', size: 4e8, state: 'available', recommended: true },
      {
        id: 'moss-int8',
        kind: 'model',
        name: 'MOSS-Image INT8',
        size: 9e9,
        state: 'available',
        recommended: true,
        licence: { name: 'Some Licence', commercial },
      },
    ],
  },
})

function recommended(engine: Partial<LibraryItem>, model: Partial<LibraryItem>) {
  const start = startOf(true)
  const [build, file] = start.library!.items
  Object.assign(build!, engine)
  Object.assign(file!, model)
  return start
}

/** The ways to start on `machine`, once what they ask for has answered, and the starts asked for there. */
async function ways(machine: Machine | Store = {}) {
  const store = machine instanceof Store ? machine : firstRun(machine)
  const started = vi.fn<(ask: StartAsk) => void>()
  const page = mount(<StartWays store={store} started={started} />)
  await page.settle()
  return { page, store, started }
}
type Page = Awaited<ReturnType<typeof ways>>['page']

/** The names of the white buttons, each the one to take next. */
const white = (page: Page) => {
  const buttons = page.tagged('button')
  return page.said().filter((_, i) => buttons[i]?.class?.split(' ').includes('primary'))
}
/** Presses the button whose name starts with `name`, as a model's row does. */
const pick = (page: Page, name: string) => page.click(page.said().find((said) => said.startsWith(name)) ?? name)

/* ---- which way, and what it takes ---- */

it.each<[string, Machine, string]>([
  ['this computer where a plan fits it', {}, '下载 9.0 GB'],
  ['the cloud on a machine without an NVIDIA GPU', { noGpu: true }, '选择平台'],
  ['the cloud where no plan fits the GPU', { noPlan: true }, '选择平台'],
  ['the cloud for a member of a server', { role: 'member' }, '选择平台'],
])('the one white button is that of %s', async (_, machine, button) => {
  const { page } = await ways(machine)
  expect(white(page)).toEqual([button])
})

it('no button is white while the machine is looked at, so the white one does not move as the answer comes', async () => {
  const store = firstRun()
  vi.spyOn(api, 'firstRun').mockReturnValue(new Promise(() => {}))
  const { page } = await ways(store)
  expect([page.text().includes('正在检测…'), white(page)]).toEqual([true, []])
})

it('says what a picture takes each way: free and about how long here, and in the cloud its price at a new picture’s quality', async () => {
  const store = firstRun()
  // The platform's one model prices a picture by the run at 高, the tier a new picture takes, and lower at 标准.
  const prices = [
    { tier: 'standard', per: 'run' as const, amount: 0.1, currency: 'CNY' },
    { tier: 'high', per: 'run' as const, amount: 0.2, currency: 'CNY' },
  ]
  store.set({ backend: { ...store.state.backend, models: store.state.backend.models.map((m) => ({ ...m, prices })) } })
  const { page } = await ways(store)
  // The machine's 12 GB GPU, which no model's declared time speaks for, gives about 15 seconds.
  expect(['免费，约 15 秒一张', '每张约 ¥0.20'].map((said) => page.text().includes(said))).toEqual([true, true])
  await page.click('选择平台')
  expect(page.text()).toContain('¥0.20/张')
})

it('the cloud’s price is its cheapest platform’s in the currency most of them name, as none is converted', async () => {
  const store = firstRun({ platforms: [{ name: '乙台' }, { name: '丙台' }] })
  const at = (backend: string, amount: number, currency: string) => ({
    ...model(`${backend}-m`, backend),
    prices: [{ tier: 'high', per: 'run', amount, currency }],
  })
  const models = [at('cloud', 0.28, 'USD'), at('cloud-0', 0.07, 'USD'), at('cloud-1', 0.05, 'CNY')]
  store.set({ backend: { ...store.state.backend, models: models as never } })
  const { page } = await ways(store)
  expect(page.text()).toMatch(/每张约 \D*0\.07/)
})

/* ---- this computer ---- */

it.each<[string, Machine, string]>([
  ['without an NVIDIA GPU', { noGpu: true }, '没有 NVIDIA 显卡'],
  ['whose memory no plan fits', { noPlan: true }, '显存或内存不足'],
])('a computer %s says so and leads to the other models', async (_, machine, said) => {
  const { page } = await ways(machine)
  expect(page.text()).toContain(said)
  await page.click('其他模型')
  expect(page.said()).toContain('选择模型文件夹…')
})

it('a model recommended where no plan fits is offered under 其他模型, and once picked its download is the white button', async () => {
  const { page } = await ways({ noGpu: true, engines: [startOf(true)] })
  await page.click('其他模型')
  await pick(page, 'MOSS-Image INT8')
  expect(white(page)).toEqual(['下载 9.4 GB'])
})

it('a model picked under 其他模型 is still the one to download after another page was shown', async () => {
  const { page, store } = await ways({ alternatives: [{ name: 'SD 1.5', vramGb: 6, bytes: 2e9 }] })
  await page.click('其他模型')
  await pick(page, 'SD 1.5')
  page.show(null)
  page.show(<StartWays store={store} started={() => undefined} />)
  await page.settle()
  expect(white(page)).toEqual(['下载 4.0 GB'])
})

it('leads with the engine recommended for this machine and its model, with its licence, and downloads both', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const plan = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const { page } = await ways({ engines: [startOf(false)] })
  expect(['MOSS-Image INT8', '非商用', 'SDXL Turbo'].map((said) => page.text().includes(said))).toEqual([true, true, false])
  await page.click('下载 9.4 GB')
  expect(call.mock.calls).toEqual([
    ['download', ['cu13'], 'engine-0'],
    ['download', ['moss-int8'], 'engine-0'],
  ])
  expect(plan).not.toHaveBeenCalled()
})

it.each<[string, Machine, string, Partial<StartAsk>]>([
  [
    'a plan by its id, with the environment its engine is built in',
    {},
    '下载 9.0 GB',
    { plan: 'diffusers/sdxl-turbo', env: { plugin: 'diffusers', id: 'diffusers' }, backend: 'diffusers' },
  ],
  ['the recommended start by its engine', { engines: [startOf(true)] }, '下载 9.4 GB', { backend: 'engine-0' }],
])('a download asked for names what the new picture’s card waits on: %s', async (_, machine, button, ask) => {
  vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const { page, started } = await ways(machine)
  await page.click(button)
  expect(started).toHaveBeenCalledOnce()
  expect(started.mock.calls[0]?.[0]).toMatchObject(ask)
})

it('each model under 其他模型 names its engine and says whether it may be used commercially', async () => {
  const { page } = await ways({ engines: [startOf(true)] })
  await page.click('其他模型')
  const rows = ['MOSS-Image INT8', 'SDXL Turbo'].map((name) => page.said().find((said) => said.startsWith(name)))
  expect(rows).toEqual([expect.stringMatching(/MOSS可商用/), expect.stringMatching(/Diffusers.*非商用/)])
})

it('the finds and the folder show while the model site has not answered, whose download has no size yet', async () => {
  const { page } = await ways({ site: 'silent' })
  expect(page.said()).toEqual(expect.arrayContaining(['下载', '更改模型位置', '使用找到的模型']))
})

it.each([
  ['the kernel’s words', '没有读到「SDXL Turbo」的文件', '没有读到「SDXL Turbo」的文件'],
  ['words for the browser’s', 'Failed to fetch', '无法读取模型文件，请检查网络'],
])('a plan whose files cannot be read says why in %s and does not start', async (_, raw, why) => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const { page } = await ways({ site: new Error(raw) })
  expect(page.text()).toContain(why)
  expect(page.text()).not.toContain('Failed to fetch')
  await page.click('下载')
  expect(start).not.toHaveBeenCalled()
})

it('reads a plan’s files again on 重试, which then can start', async () => {
  const { page } = await ways({ site: new Error('Failed to fetch') })
  vi.mocked(api.starterSize).mockResolvedValue({ bytes: 7e9 })
  await page.click('重试')
  expect(page.text()).not.toContain('无法读取模型文件')
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  await page.click('下载 9.0 GB')
  expect(start).toHaveBeenCalledOnce()
})

it('looks at the machine again on 重试 after that failed, and then offers what it can run', async () => {
  const store = firstRun()
  vi.mocked(api.firstRun).mockRejectedValueOnce(new Error('spawn nvidia-smi: failed'))
  const { page } = await ways(store)
  expect(page.text()).toContain('操作未完成，请重试')
  await page.click('重试')
  expect([page.text().includes('操作未完成'), white(page)]).toEqual([false, ['下载 9.0 GB']])
})

it('a plan larger than the free space says what it needs and offers another folder in place of the download', async () => {
  const { page } = await ways({ free: 5.9e9 })
  // The engine's 2 GB and the model's 7 GB.
  expect(page.text()).toContain('需要 9.0 GB，只剩 5.9 GB')
  expect(page.said().filter((said) => said.startsWith('下载') || said === '更改模型位置')).toEqual(['更改模型位置'])
})

const ALTERNATIVES = [
  { name: 'FLUX.1 schnell', vramGb: 24, bytes: 33.7e9 },
  { name: 'SD 1.5', vramGb: 6, bytes: 2e9 },
]

it('of the other models only those that fit the free space can be picked', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const { page } = await ways({ alternatives: ALTERNATIVES, free: 9.5e9 })
  await page.click('其他模型')
  expect(page.text()).toContain('需要 35.7 GB，只剩 9.5 GB')
  // Pressed, the one that does not fit leaves the list open for the next press.
  for (const name of ['FLUX.1 schnell', 'SD 1.5']) await pick(page, name)
  await page.click('下载 4.0 GB')
  expect(start.mock.calls).toEqual([['diffusers/SD 1.5']])
})

it('offers the first plan that fits the free space when the recommended one does not', async () => {
  const { page } = await ways({ alternatives: ALTERNATIVES, free: 5.9e9 })
  expect([white(page), page.text().includes('SD 1.5')]).toEqual([['下载 4.0 GB'], true])
})

it('weighs the plan against the space left where the models are moved to', async () => {
  picked.path = '/small/models'
  const move = vi.spyOn(api, 'setDownloadFolder').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 5.9e9, total: 64e9 })
  const { page } = await ways()
  await page.click('更改模型位置')
  expect(move).toHaveBeenCalledWith('/small/models')
  expect(['/small/models', '需要 9.0 GB，只剩 5.9 GB'].map((said) => page.text().includes(said))).toEqual([true, true])
})

it('a long folder shows its last two folders, and is whole on hover and read out', async () => {
  picked.path = '/mnt/big/ai/models'
  vi.spyOn(api, 'setDownloadFolder').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const { page } = await ways()
  await page.click('更改模型位置')
  const path = page.tagged('span').find((s) => s.class?.split(' ').includes('start-path'))
  expect([page.text().includes('…/ai/models'), path?.['data-tip'], path?.['aria-description']]).toEqual([true, picked.path, picked.path])
})

it('a plan that did not fit starts once space is made and checked again', async () => {
  const start = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 50e9, total: 500e9 })
  const { page } = await ways({ free: 5.9e9 })
  await page.click('重新检查')
  await page.click('下载 9.0 GB')
  expect(start).toHaveBeenCalledWith('diffusers/sdxl-turbo')
})

it.each<[string, Partial<DownloadGroup>, boolean]>([
  [
    'reads 下载中 while the kernel’s download for it runs, whatever page the site read',
    { starter: 'diffusers/sdxl-turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo/tree/main' },
    true,
  ],
  [
    'can still be downloaded while a download from its page that it did not start runs',
    { page: 'https://huggingface.co/stabilityai/sdxl-turbo' },
    false,
  ],
  ['can still be downloaded while another plan’s download runs', { starter: 'diffusers/other' }, false],
])('the plan %s', async (_, download, own) => {
  const { page } = await ways({ downloads: [{ id: 'a', state: 'running', ...download }] })
  expect([page.text().includes('下载中'), page.said().includes('下载 9.0 GB')]).toEqual([own, !own])
})

it('a plan whose download failed leads to why and retries only that group, keeping its place on the picture', async () => {
  const resume = vi.spyOn(api, 'resumeDownload').mockResolvedValue(undefined)
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const starter = 'diffusers/sdxl-turbo'
  const { page, store, started } = await ways({
    downloads: [
      { id: 'a', state: 'failed', starter },
      { id: 'b', state: 'done', starter },
      { id: 'c', state: 'running', starter },
      { id: 'd', state: 'failed', starter: 'diffusers/other' },
    ],
  })
  expect([page.text().includes('模型下载失败'), white(page)]).toEqual([true, ['重试']])
  await page.click('重试')
  expect(resume).toHaveBeenCalledExactlyOnceWith('a', { starter })
  expect(start).not.toHaveBeenCalled()
  expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ plan: starter, backend: 'diffusers' }))
  await page.click('查看原因')
  expect(store.state.place).toMatchObject({ section: 'downloads' })
})

it('the local card gives the slowest time of the plan’s own transfers, and keeps the jump to downloads', async () => {
  const starter = 'diffusers/sdxl-turbo'
  const { page, store } = await ways({
    downloads: [
      { id: 'one', state: 'running', starter, etaSeconds: 90 },
      { id: 'two', state: 'running', starter, etaSeconds: 5400 },
      { id: 'other', state: 'running', starter: 'diffusers/other', etaSeconds: 9000 },
    ],
  })
  expect(page.text()).toContain('剩余约 1 小时 30 分')
  await page.click('查看下载')
  expect(store.state.place).toMatchObject({ section: 'downloads' })
})

it.each<[string, Partial<DownloadGroup>, string]>([
  ['paused', { state: 'paused', etaSeconds: 10 }, '已暂停'],
  ['still reversible', { state: 'paused', cancelPending: true, etaSeconds: 10 }, '已取消'],
  ['cancelled in another window', { state: 'failed', cancelPending: true }, '已取消'],
  ['queued', { state: 'queued' }, '下载中'],
  ['stalled', { state: 'running', bytesPerSecond: 0, etaSeconds: 10 }, '下载中'],
  ['without an estimate', { state: 'running', bytesPerSecond: 1e6 }, '下载中'],
  ['with a paused part', { state: 'failed', parts: [{ id: 'p', name: 'p', state: 'paused', bytes: 0 }] }, '已暂停'],
])('a plan %s offers the queue, not a restart or an old estimate', async (_, transfer, word) => {
  const { page } = await ways({ downloads: [{ id: 'a', starter: 'diffusers/sdxl-turbo', ...transfer }] })
  expect(white(page)).toEqual(['查看下载'])
  expect(page.text()).toContain(word)
  expect(page.text()).not.toMatch(/剩余|重试/)
})

const cancelledStart: DownloadGroup = {
  id: 'old',
  starter: 'diffusers/sdxl-turbo',
  name: 'SDXL Turbo',
  state: 'cancelled',
  parts: [],
  bytes: 6e9,
  size: 7e9,
  etaSeconds: 10,
}

it('a saved cancellation offers a new download on reopening, with its full size, licence and price, only on an explicit press', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const resume = vi.spyOn(api, 'resumeDownload').mockClear().mockResolvedValue(undefined)
  const { page, started } = await ways({ downloads: [cancelledStart] })
  expect(white(page)).toEqual(['重新下载 9.0 GB'])
  expect(page.text()).toContain('已取消')
  expect(page.text()).toContain('免费，约 15 秒一张')
  expect(page.text()).toContain('非商用')
  expect(page.text()).not.toMatch(/剩余|重试|查看下载/)
  expect(start).not.toHaveBeenCalled()
  await page.click('重新下载 9.0 GB')
  expect(start).toHaveBeenCalledExactlyOnceWith('diffusers/sdxl-turbo')
  expect(started).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ plan: 'diffusers/sdxl-turbo', env: { plugin: 'diffusers', id: 'diffusers' }, backend: 'diffusers' }),
  )
  expect(resume).not.toHaveBeenCalled()
})

it('the undo period offers only the queue; undo restores progress, expiry only offers a new download', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const resume = vi.spyOn(api, 'resumeDownload').mockClear().mockResolvedValue(undefined)
  const pending = { ...cancelledStart, state: 'paused' as const, cancelPending: true as const }
  const { page, store, started } = await ways({ downloads: [pending] })
  const show = (...downloads: DownloadGroup[]) => page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads } }))
  expect(white(page)).toEqual(['查看下载'])
  await show({ ...cancelledStart, state: 'running' })
  expect(page.text()).toContain('下载中')
  await show(pending)
  expect(white(page)).toEqual(['查看下载'])
  await show(cancelledStart)
  expect(white(page)).toEqual(['重新下载 9.0 GB'])
  await show(cancelledStart, { ...cancelledStart, id: 'next', state: 'queued' })
  expect(white(page)).toEqual(['查看下载'])
  expect(page.text()).toContain('下载中')
  expect(page.text()).not.toContain('已取消')
  expect(started).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()
})

it('a new download after cancellation cannot count discarded bytes or bypass the disk check', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const { page } = await ways({ downloads: [cancelledStart], free: 8e9 })
  expect(page.text()).toContain('需要 9.0 GB，只剩 8.0 GB')
  expect(white(page)).toEqual(['更改模型位置'])
  expect(start).not.toHaveBeenCalled()
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 9e9, total: 500e9 })
  await page.click('重新检查')
  await page.click('重新下载 9.0 GB')
  expect(start).toHaveBeenCalledExactlyOnceWith('diffusers/sdxl-turbo')
})

it('a cancelled recommendation cannot bypass a refusal to list its files or a missing install permission', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const { page, store, started } = await ways({ downloads: [cancelledStart], site: new Error('无法读取模型文件') })
  await page.click('重新下载')
  await page.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run'] } }))
  vi.mocked(api.starterSize).mockResolvedValue({ bytes: 7e9 })
  await page.click('重试')
  await page.click('重新下载 9.0 GB')
  expect(start).not.toHaveBeenCalled()
  expect(started).not.toHaveBeenCalled()
})

it('a failed transfer checks space for what remains and keeps the original explanation reachable', async () => {
  const resume = vi.spyOn(api, 'resumeDownload').mockClear().mockResolvedValue(undefined)
  const { page, store } = await ways({
    free: 2e9,
    downloads: [{ id: 'a', state: 'failed', starter: 'diffusers/sdxl-turbo', size: 7e9, bytes: 4e9 }],
  })
  expect(page.text()).toContain('需要 3.0 GB，只剩 2.0 GB')
  expect(page.said()).not.toContain('重试')
  await page.click('查看原因')
  expect(store.state.place).toMatchObject({ section: 'downloads' })
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 3e9, total: 500e9 })
  await page.click('重新检查')
  await page.click('重试')
  expect(resume).toHaveBeenCalledExactlyOnceWith('a', { starter: 'diffusers/sdxl-turbo' })
})

it('a checksum retry needs room for the entire discarded file, but not the sibling already saved', async () => {
  const parts = [
    { id: 'a', name: 'encoder', state: 'done' as const, size: 2e9, bytes: 2e9 },
    { id: 'b', name: 'weights', state: 'failed' as const, size: 5e9, bytes: 0 },
  ]
  const { page } = await ways({
    free: 4e9,
    downloads: [{ id: 'a', state: 'failed', starter: 'diffusers/sdxl-turbo', problem: '文件校验失败', size: 7e9, bytes: 2e9, parts }],
  })
  expect(page.text()).toContain('需要 5.0 GB，只剩 4.0 GB')
  expect(page.said()).not.toContain('重试')
})

it.each(['downloading', 'installed'] as const)('the recommended model retries alone with its engine %s', async (state) => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const engine = recommended({ state }, { state: 'failed', problem: '下载中断' })
  const { page, started } = await ways({ engines: [engine] })
  expect(page.text()).toContain('模型下载失败')
  await page.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['moss-int8'], 'engine-0')
  expect(started).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ backend: 'engine-0' }))
})

it('an engine that failed to activate keeps its reason and retries activation without downloading anything', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const engine = recommended({ state: 'installed', problem: '驱动不兼容' }, { state: 'installed' })
  const { page, store } = await ways({ engines: [engine] })
  expect(page.text()).toContain('引擎启用失败')
  expect(page.tagged('span').some((s) => s['aria-description'] === '驱动不兼容')).toBe(true)
  await page.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('use', ['cu13'], 'engine-0')
  await page.click('查看原因')
  expect(store.state.place).toMatchObject({ section: 'engine', plugin: 'engine-0' })
})

it('an installed engine that cannot start leads to the engine card with its reason, not another model download', async () => {
  const engine = { ...recommended({ state: 'installed' }, { state: 'installed' }), problem: '找不到运行库' }
  const { page, store } = await ways({ engines: [engine] })
  expect(page.text()).toContain('引擎启动失败')
  expect(page.tagged('span').some((s) => s['aria-description'] === engine.problem)).toBe(true)
  expect(white(page)).toEqual(['引擎与平台'])
  await page.click('引擎与平台')
  expect(store.state.place).toMatchObject({ section: 'engine', plugin: 'engine-0' })
})

const onDisk: LibraryEntry = {
  id: 'path:/data/models/sdxl',
  path: '/data/models/sdxl',
  copies: [],
  kind: 'model',
  format: 'folder',
  size: 7e9,
  modified: 0,
  downloaded: true,
  source: { page: INFO.plans[0]!.model.page },
  card: { name: 'SDXL Turbo' },
}

it('a shared environment failure does not turn a new model’s download into an environment-only repair', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const install = vi.spyOn(api, 'envInstall').mockClear().mockResolvedValue(undefined)
  const store = firstRun({ free: 7e9, downloads: [{ id: 'other', state: 'failed', starter: 'diffusers/other' }] })
  store.set({ envs: [{ plugin: 'diffusers', id: 'diffusers', name: '环境', state: 'failed', previous: false, problem: '安装中断' }] })
  const { page } = await ways(store)
  expect(page.text()).toContain('引擎安装失败')
  expect(white(page)).toEqual(['下载 9.0 GB'])
  await page.click('下载 9.0 GB')
  expect(start).toHaveBeenCalledExactlyOnceWith('diffusers/sdxl-turbo')
  expect(install).not.toHaveBeenCalled()
})

it('removed starter files are offered again, but a completed queue record never downloads them without a press', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const store = firstRun({ downloads: [{ id: 'a', state: 'done', starter: 'diffusers/sdxl-turbo', path: '/data/models/sdxl' }] })
  store.set({ models: { ...store.state.models, models: [onDisk] } })
  const { page } = await ways(store)
  expect(page.text()).toContain('下载完成')
  await page.settle(() => store.set({ models: { ...store.state.models, models: [] } }))
  expect(white(page)).toEqual(['下载 9.0 GB'])
  expect(start).not.toHaveBeenCalled()
  await page.click('下载 9.0 GB')
  expect(start).toHaveBeenCalledExactlyOnceWith('diffusers/sdxl-turbo')
})

it('clearing the download history leaves a model still held by the library out of an environment retry', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const install = vi.spyOn(api, 'envInstall').mockClear().mockResolvedValue(undefined)
  const store = firstRun({ free: 0 })
  store.set({
    models: { ...store.state.models, models: [onDisk] },
    envs: [{ plugin: 'diffusers', id: 'diffusers', name: '环境', state: 'failed', previous: false }],
  })
  const { page } = await ways(store)
  await page.click('重试')
  expect(install).toHaveBeenCalledExactlyOnceWith('diffusers', 'diffusers')
  expect(start).not.toHaveBeenCalled()
})

it('a failed native model only needs room for the part that has not arrived', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const engine = recommended({ state: 'installed' }, { state: 'failed', size: 5.4e9, progress: { fraction: 4.8 / 5.4 } })
  const { page } = await ways({ engines: [engine], free: 1e9 })
  await page.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['moss-int8'], 'engine-0')
})

it('a native engine retry is not measured against the models disk', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const engine = recommended({ state: 'failed', problem: '安装中断' }, { state: 'installed' })
  const { page } = await ways({ engines: [engine], free: 0 })
  await page.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['cu13'], 'engine-0')
})

it('an environment that failed to install retries without queuing the model that already arrived', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const install = vi.spyOn(api, 'envInstall').mockClear().mockResolvedValue(undefined)
  const store = firstRun({ free: 0, downloads: [{ id: 'a', state: 'done', starter: 'diffusers/sdxl-turbo', path: '/data/models/sdxl' }] })
  store.set({
    models: { ...store.state.models, models: [onDisk] },
    envs: [{ plugin: 'diffusers', id: 'diffusers', name: '环境', state: 'failed', previous: false, problem: '安装中断', bytes: 2e9 }],
  })
  const { page } = await ways(store)
  expect(page.text()).toContain('引擎安装失败')
  await page.click('重试')
  expect(install).toHaveBeenCalledExactlyOnceWith('diffusers', 'diffusers')
  expect(start).not.toHaveBeenCalled()
})

it('one measured file does not put a time on the whole recommended download', async () => {
  const engine = recommended({ state: 'downloading' }, { state: 'downloading', progress: { fraction: 0.3, etaSeconds: 90 } })
  const { page } = await ways({ engines: [engine] })
  expect(page.text()).toContain('下载中')
  expect(page.text()).not.toContain('剩余')
})

it.each([false, true])('the recommendation shows time from live model progress only (paused: %s)', async (paused) => {
  const item = recommended({ state: 'installed' }, { state: 'downloading', paused, progress: { fraction: 0.4, etaSeconds: 90 } })
  const { page } = await ways({ engines: [item] })
  expect(page.text().includes('剩余约 1 分 30 秒')).toBe(!paused)
  expect(page.text()).toContain(paused ? '已暂停' : '下载中')
  expect(white(page)).toEqual(['查看下载'])
})

it('a model’s licence links to its text, and a site that needs a sign-in to the model’s page', async () => {
  const { page } = await ways({ signIn: true })
  expect(page.text()).toContain('需要先在 模型网站 登录')
  const href = 'https://huggingface.co/stabilityai/sdxl-turbo'
  // SPDX lists no such licence, so its text is on the model's page.
  expect(page.links()).toEqual([
    { name: '非商用', href },
    { name: '打开模型页', href },
  ])
})

it('names the tools whose folders hold models not shared yet, and 使用 shares those where they are', async () => {
  const share = vi.spyOn(api, 'importModels').mockResolvedValue(1)
  const store = firstRun()
  const found = [
    { ...FOUND[0]!, count: 0 },
    { ...FOUND[1]!, count: 19 },
  ]
  vi.spyOn(api, 'firstRun').mockResolvedValue({ ...INFO, found })
  const { page } = await ways(store)
  expect([page.text().includes('Hugging Face 缓存'), page.text().includes('ComfyUI')]).toEqual([true, false])
  await page.click('使用找到的模型')
  expect(share).toHaveBeenCalledWith(['/hf/hub'])
})

it('a find shared already is not offered again', async () => {
  const { page } = await ways({ left: [] })
  expect(page.text()).not.toContain('找到')
})

it('选择模型文件夹… shares the folder the person picks where it is', async () => {
  picked.paths = ['/data/sd-models']
  const share = vi.spyOn(api, 'importModels').mockResolvedValue(1)
  const { page } = await ways()
  await page.click('其他模型')
  await page.click('选择模型文件夹…')
  expect(share).toHaveBeenCalledWith(['/data/sd-models'])
})

it('an engine of the person’s own, reached at an address, leads to its card, which asks for the address', async () => {
  const store = firstRun({ engines: [{}] })
  const address = { plugin: 'engine-0', key: 'url', type: 'text', title: '地址', saved: false }
  const plugins = [...store.state.plugins.plugins, { id: 'engine-0', credentials: [address] }]
  store.set({ plugins: { ...store.state.plugins, plugins: plugins as never } })
  const { page } = await ways(store)
  await page.click('其他模型')
  await page.click('连接 小引擎…')
  expect(store.state.place).toMatchObject({ section: 'engine', plugin: 'engine-0' })
})

/* ---- the cloud ---- */

it('the platforms take the keys as they open, and the way back gives them to 选择平台', async () => {
  const { page } = await ways()
  await page.click('选择平台')
  const opened = page.focused()
  await page.click('云端平台')
  expect([opened, page.focused()]).toEqual(['云端平台', '选择平台'])
})

it('shows three platforms, and the rest once 其他平台 is pressed', async () => {
  const { page } = await ways({ platforms: ['乙台', '丙台', '丁台', '戊台'].map((name) => ({ name })) })
  await page.click('选择平台')
  const shown = () => page.said().filter((said) => said.startsWith('使用 '))
  const first = shown()
  await pick(page, '其他平台')
  expect([first.length, shown().length]).toEqual([3, 5])
})

it('使用 puts the keys in the platform’s key field, and a pasted key is saved and left to the kernel to check', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const check = vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown' })
  const { page } = await ways()
  await page.click('选择平台')
  await page.click('使用 云')
  expect(page.focused()).toBe('云的API 密钥')
  await page.fire('paste', '云的API 密钥', { clipboardData: { getData: () => 'sk-1' }, preventDefault: () => undefined })
  expect(save.mock.calls).toEqual([['cloud', 'apiKey', 'sk-1']])
  expect(check).not.toHaveBeenCalled()
})

it('a platform’s open field links to where its key is got and lists the steps there', async () => {
  const steps = [{ text: '注册账号', url: 'https://cloud.example/join' }, { text: '在「密钥」页新建一个' }]
  const { page } = await ways({ credential: { getKeyUrl: 'https://cloud.example/keys', steps } })
  await page.click('选择平台')
  await page.click('使用 云')
  expect(page.links()).toEqual([
    { name: '获取密钥', href: 'https://cloud.example/keys' },
    { name: '注册账号', href: 'https://cloud.example/join' },
  ])
  expect(page.text()).toContain('在「密钥」页新建一个')
})

it('a platform whose plugin names no steps has its sentence on the key under the field', async () => {
  const { page } = await ways({ credential: { description: '在云的控制台创建。' } })
  await page.click('选择平台')
  await page.click('使用 云')
  expect(page.text()).toContain('在云的控制台创建。')
})

it('a key the platform refused shows the platforms at once, says so once with why on hover, and asks for another', async () => {
  const reason = 'API 密钥无效或无权限'
  const { page } = await ways({ platform: { missing: undefined, key: { state: 'invalid', reason } } })
  expect(page.text().match(/密钥无效/g)).toHaveLength(1)
  expect(page.tagged('span').filter((s) => s['data-tip'] === reason)).toHaveLength(1)
  expect(page.tagged('input').find((i) => i['aria-label'] === '云的API 密钥')?.placeholder).toBe('粘贴新的密钥')
})

it('a key whose check could not reach the platform shows 未连接 with why, and 重试 asks again', async () => {
  const check = vi.spyOn(api, 'checkKey').mockResolvedValue({ state: 'unknown', offline: true })
  const reason = '无法连接平台：检查网络或代理后重试'
  const { page } = await ways({ platform: { missing: undefined, key: { state: 'unknown', reason, offline: true } } })
  expect(['未连接', reason].map((said) => page.text().includes(said))).toEqual([true, true])
  await page.click('重试')
  expect(check).toHaveBeenCalledWith('cloud')
})

it('a key the kernel is asking about shows 检查中', async () => {
  const { page } = await ways({ platform: { missing: undefined, checking: true } })
  expect(page.text()).toContain('检查中')
})

it('platforms keep their place while a key is saved', async () => {
  const { page, store } = await ways({ platforms: [{ name: '乙台' }, { name: '丙台' }] })
  await page.click('选择平台')
  const { backend } = store.state
  const saved = backend.backends.map((b) => (b.name === '丙台' ? { ...b, missing: undefined, key: { state: 'valid' as const } } : b))
  await page.settle(() => store.set({ backend: { ...backend, backends: saved } }))
  expect(page.text()).toMatch(/乙台.*丙台.*密钥有效/)
})

it('a saved key can be replaced, or cleared once 确认清除 is pressed', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const { page } = await ways({ platform: { missing: undefined, key: { state: 'unknown' } } })
  await page.click('更换密钥')
  await page.type('云的API 密钥', 'sk-2')
  await page.press('云的API 密钥', 'Enter')
  await page.click('清除密钥')
  const asked = save.mock.calls.length
  await page.click('确认清除')
  expect(asked).toBe(1)
  expect(save.mock.calls).toEqual([
    ['cloud', 'apiKey', 'sk-2'],
    ['cloud', 'apiKey', ''],
  ])
})

it('Escape in the row of a key being replaced keeps the saved key and gives the keys back to 更换密钥', async () => {
  const { page } = await ways({ platform: { missing: undefined, key: { state: 'valid' } } })
  await page.click('更换密钥')
  const asked = page.focused()
  // On the field's 取消, as a key sent to a field goes through React's handling of old browsers' typing.
  await page.fire('keydown', '取消', { key: 'Escape' })
  expect([asked, page.focused()]).toEqual(['云的API 密钥', '更换密钥'])
  expect(page.text()).toContain('密钥有效')
})

it('清除密钥 hands the keys to its 取消, so Escape takes back 确认清除', async () => {
  const save = vi.spyOn(api, 'saveCredential').mockResolvedValue(undefined)
  const { page } = await ways({ platform: { missing: undefined, key: { state: 'valid' } } })
  await page.click('清除密钥')
  const asking = page.said().filter((name) => ['更换密钥', '清除密钥', '确认清除', '取消'].includes(name))
  await page.key('Escape')
  expect(asking).toEqual(['确认清除', '取消'])
  expect(page.said()).toEqual(expect.arrayContaining(['更换密钥', '清除密钥']))
  expect(save).not.toHaveBeenCalled()
})

/** The platforms with a saved key that its platform refuses while they show, which opens its field by itself. */
async function refused() {
  const { page, store } = await ways({ platform: { missing: undefined, key: { state: 'unknown' } } })
  const tell = (key: BackendSummary['key']) => {
    const { backend } = store.state
    return page.settle(() => store.set({ backend: { ...backend, backends: backend.backends.map((b) => (b.cloud ? { ...b, key } : b)) } }))
  }
  await tell({ state: 'invalid', reason: '平台说：密钥不存在' })
  return { page, tell }
}

it.each<[string, (row: Awaited<ReturnType<typeof refused>>) => Promise<unknown>]>([
  ['取消 is pressed', ({ page }) => page.click('取消')],
  ['a key saved elsewhere is taken', ({ tell }) => tell({ state: 'valid' })],
])('a refused key’s field opens by itself, and what was typed there is dropped once %s', async (_, close) => {
  const row = await refused()
  const { page } = row
  await page.type('云的API 密钥', 'sk-typo')
  const typed = page.said().includes('保存')
  await close(row)
  await page.click('更换密钥')
  // A typed key offers 保存 beside the field.
  expect([typed, page.said().includes('取消'), page.said().includes('保存')]).toEqual([true, true, false])
})

/* ---- a server ---- */

it('a member of a server sees the server in this computer’s place: its name, GPU and rate, and nothing to download', async () => {
  const store = firstRun({ role: 'member' })
  store.set({ serverState: { online: true, view: { gpus: ['RTX 4090'] } as never, rate: { amount: 2, currency: 'CNY' } } })
  const { page } = await ways(store)
  expect(page.headings()).toEqual(['机房', '云端平台'])
  expect(page.tagged('h3')[0]?.['data-tip']).toBe('RTX 4090')
  expect(page.text()).toContain('¥2.00/显卡小时')
  expect(page.said()).toEqual(['选择平台'])
})

/** An engine the app installed, as its library lists the build. */
const built: Partial<BackendSummary> = {
  library: { items: [{ id: 'cu13', kind: 'engine', name: 'MOSS 引擎', size: 4e8, state: 'installed' }] },
}

it.each<[string, Partial<BackendSummary>, string]>([
  ['the engine its owner installed is starting', { ...built, busy: '引擎启动中', machine: 'server' }, '服务器上的引擎正在启动'],
  ['the engine its owner installed started with no model', { ...built, noModels: true, machine: 'server' }, '所有者还没准备模型'],
  ['only an engine not on the server is starting', { ...built, busy: '引擎启动中' }, '所有者还没安装引擎'],
  ['only an engine not on the server is installed', { ...built, noModels: true }, '所有者还没安装引擎'],
])('a member of a server is told why it runs nothing when %s', async (_, engine, said) => {
  const { page } = await ways({ role: 'member', engines: [engine] })
  const why = ['服务器上的引擎正在启动', '所有者还没准备模型', '所有者还没安装引擎']
  expect(why.filter((part) => page.text().includes(part))).toEqual([said])
})

it('the owner of a server is offered the server’s own start by its engine’s own name, and no folder of the server’s', async () => {
  const engines = [{ ...startOf(true), name: 'MOSS（服务器）', ownName: 'MOSS', machine: 'server' }]
  const { page } = await ways({ role: 'owner', engines })
  expect(page.headings()).toEqual(['服务器', '云端平台'])
  expect([page.text().includes('/data/models'), page.said().includes('更改模型位置')]).toEqual([false, false])
  await page.click('其他模型')
  expect(page.said()).toContain('MOSS-Image INT8MOSS可商用9.4 GB')
})
