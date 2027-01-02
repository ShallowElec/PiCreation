import { thumbUrl, type BackendInfo, type Contribution, type Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, nodeRect, PROMPT, readImage, runRecipe, type Input, type Recipe } from '@picreation/kernel/shared/image'
import { composePrompt, replacesOwn, TEXT, TEXT_OUT, type TextMode } from '@picreation/kernel/shared/text'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import type { LibraryEntry } from '@picreation/kernel/shared/models'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { COLAB_LANE, type ColabStatus } from '@picreation/kernel/shared/calls/colab'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSweep, runWithModels } from '../actions/image'
import { api } from '../bridge'
import { commandsOf, mount } from '../fakeDom'
import { leftOfCards } from '../film/project'
import { machineCard } from '../chrome/settings/MachineBilling'
import { CANVAS, placeAt } from '../places/places'
import { keepFolds, keepInspector, Store } from '../store'
import { storyOf } from '../storyboard/fakeStory'
import { chooseModel, choosePlace, RunAll, runAll } from './CardControls'
import { Inspector, type Inspected } from './Inspector'
import { NodesLayer, type Picture } from './layers/NodesLayer'
import { RunOne } from './cardControls/RunOne'
import { FrameBar } from './FrameNode'
import { CardTiers } from './lod'
import { CardTools, ParamsButton, SelectionToolbar } from './SelectionToolbar'
import { createIndex } from './spatial'
import { SweepFields } from './SweepFields'
import { keyHandlers } from './useCanvasKeys'
import { View } from './view'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    devicePixelRatio: 1,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  vi.stubGlobal('HTMLElement', class {})
  // The picture selected on its own is decoded ahead of its focus view.
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => Promise.resolve()
    },
  )
  // Where a chip's menu opens is measured against the window.
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
const made = (size: Partial<Recipe> = {}) => ({
  ...defaultRecipe({ model: 'm', tier: '', width: 512, height: 384, count: 1 }, backend, '海边的灯塔'),
  ...size,
})
const picture = (id: string, recipe = made()) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 },
})

const storeWith = (nodes: ReturnType<typeof picture>[], entries: Contribution[] = [], info = backend, edges = {}) => {
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges },
      rev: 0,
      runs: [],
      backend: info,
      settings: { model: 'm', tier: '', width: 512, height: 384, count: 1 },
      models: { models: [] },
      preferences: { agent: { provider: null, model: null } },
      contributions: { entries },
      plugins: { plugins: [], problems: [] },
      envs: [],
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
      llmSpent: [],
      spent: [],
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ inspectorFolded: false })
  return store
}

const none = () => undefined
const actions = { run: none, cancel: none, fix: none, review: none, select: none, edit: none, askPrompt: none }
/** What stands beside the card of a selection: 更多参数, and over a picture's card too small for its own, its run. */
const inspector = (store: Store, inspected: Inspected, tiers = new CardTiers()) => (
  <>
    {inspected.kind === 'picture' && <RunOne store={store} id={inspected.id} tiers={tiers} actions={actions} also={undefined} />}
    <Inspector store={store} inspected={inspected} tiers={tiers} actions={actions} picks={{}} setPicks={none} sweep={none} />
  </>
)
/** The run button of several pictures, which the bar over them holds. */
const runBar = (store: Store, ids: string[]) => <RunAll store={store} ids={ids} actions={actions} />

it('shows the source recording length instead of the strip dimensions in a sound recipe', () => {
  const audio = { kind: 'audio' as const, asset: `${'b'.repeat(64)}.wav`, width: 1024, height: 256, duration: 2.25 }
  const recipe = made({
    output: 'audio',
    width: 1024,
    height: 256,
    duration: 2.25,
    creation: { studio: { spec: { kind: 'separate', anchors: [], visual: 'none' }, media: [audio] } },
  })
  const card = picture('sound', recipe)
  const store = storeWith([{ ...card, params: { ...card.params, results: [audio] } }])
  const page = mount(inspector(store, { kind: 'picture', id: 'sound' }))
  expect(page.text()).toContain('2.25 秒')
  expect(page.text()).not.toContain('1024 × 256')
  expect(page.said()).toContain('创作工具箱')
  expect(page.said()).not.toContain('对比参数')
})

function colabPicture(status: Partial<ColabStatus> = {}) {
  const node = picture('n1')
  const asset = readImage(node)?.results[0]?.asset
  if (!asset) throw new Error('picture needs an asset')
  const store = storeWith([node])
  store.set({ principal: { ...store.state.principal, kind: 'owner', scopes: ['view', 'edit', 'run', 'own', 'admin'] } })
  vi.spyOn(api, 'colabStatus').mockResolvedValue({
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [],
    held: [],
    busy: false,
    ...status,
  })
  const preview = vi.spyOn(api, 'colabPreview').mockClear()
  const generated = vi.spyOn(api, 'colabGenerate').mockClear().mockResolvedValue(undefined)
  const job = { id: '00000000-0000-4000-8000-000000000000', node: node.id, asset, prompt: '海边的灯塔', seed: 7 }
  return { store, preview, generated, job }
}

it('shows the Colab confirmation before it sends the selected project image', async () => {
  const { store, preview, generated, job } = colabPicture()
  preview.mockResolvedValue({ ...job, plan: { gpu: 'T4' } })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('用 Google Colab 生成')
  expect(preview).toHaveBeenCalledExactlyOnceWith('n1', job.asset, { gpu: 'T4' })
  expect(page.text()).toContain('Hugging Face · Stable Diffusion 1.5')
  expect(page.text()).toContain('SD 1.5 看不懂中文提示词')
  expect(page.text()).toContain('DPM++ 2M · 20 步 · 强度 0.6 · CFG 7.5')
  expect(page.text()).toContain('立即申请 T4，任务结束即释放')
  expect(page.text()).toContain('5 秒后重试')
  expect(page.text()).toContain('最多等待 24 小时')
  expect(page.text()).toContain('发送底图和提示词')
  expect(generated).not.toHaveBeenCalled()
  await page.click('确认并生成')
  expect(generated).toHaveBeenCalledExactlyOnceWith(job.id)
})

it('does not warn for the Chinese lettering of an English prompt sent to Colab', async () => {
  const { store, preview, job } = colabPicture()
  preview.mockResolvedValue({ ...job, prompt: 'a lighthouse with a sign “码头”', plan: { gpu: 'T4' } })
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  await page.click('用 Google Colab 生成')
  expect(page.text()).toContain('a lighthouse with a sign “码头”')
  expect(page.text()).not.toContain('看不懂中文提示词')
})

it('restores automatic retries only when the picture’s retry interval is cleared', async () => {
  const { store, preview, job } = colabPicture()
  preview.mockResolvedValue({ ...job, plan: { gpu: 'T4' } })
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  for (const value of ['4', '5.5', '1e2', ' ']) {
    await page.type('Colab 重试间隔（秒）', value)
    await page.click('用 Google Colab 生成')
    expect(preview).not.toHaveBeenCalled()
    expect(page.text()).toContain('不小于 5 的整数')
  }
  await page.type('Colab 重试间隔（秒）', '')
  await page.click('用 Google Colab 生成')
  expect(preview).toHaveBeenCalledExactlyOnceWith(job.node, job.asset, { gpu: 'T4' })
  expect(page.text()).toContain('5 秒后重试，间隔逐步延长至 5 分钟')
})

it('never substitutes an immediate run for an empty, past or distant local schedule', async () => {
  vi.setSystemTime(new Date('2028-01-12T23:00'))
  const { store, preview, generated, job } = colabPicture()
  const plan = { gpu: 'A100', startAt: new Date('2028-01-13T01:20').getTime(), retrySeconds: 5 } as const
  preview.mockResolvedValue({ ...job, plan })
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  await page.fire('change', 'Colab 显卡', {}, { value: plan.gpu })
  await page.fire('change', 'Colab 申请方式', {}, { value: 'later' })
  await page.type('Colab 重试间隔（秒）', '5')
  for (const when of ['', '2028-01-12T22:59', '2028-01-13T23:01']) {
    await page.type('Colab 开始时间', when)
    await page.click('用 Google Colab 生成')
  }
  expect(preview).not.toHaveBeenCalled()
  await page.type('Colab 开始时间', '2028-01-13T01:20')
  await page.click('用 Google Colab 生成')
  expect(preview).toHaveBeenCalledExactlyOnceWith(job.node, job.asset, plan)
  expect(page.text()).toContain('01:20')
  expect(page.text()).toContain('申请 A100')
  expect(page.text()).toContain('每 5 秒重试一次')
  expect(page.text()).not.toContain('间隔逐步延长')
  expect(page.text()).toContain('最多等待 24 小时')
  await page.click('返回')
  expect(page.valueOf('Colab 开始时间')).toBe('2028-01-13T01:20')
  expect(page.valueOf('Colab 重试间隔（秒）')).toBe('5')
  expect(generated).not.toHaveBeenCalled()
})

it('confirms the bound VM by name and GPU without requesting a fresh GPU', async () => {
  const vm = { id: 'studio', name: '海边', gpu: 'L4', owned: false } as const
  const { store, preview, generated, job } = colabPicture({ vm })
  preview.mockResolvedValue({ ...job, vm })
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  expect(page.text()).toContain('海边（L4）')
  expect(page.text()).not.toContain('定时申请')
  expect(page.text()).not.toContain('重试间隔')
  await page.click('用 Google Colab 生成')
  expect(preview).toHaveBeenCalledExactlyOnceWith(job.node, job.asset)
  expect(page.text()).toContain('海边（L4）')
  expect(page.text()).toContain('不会关机')
  expect(page.text()).not.toContain('申请 T4')
  await page.click('确认并生成')
  expect(generated).toHaveBeenCalledExactlyOnceWith(job.id)
})

it('refuses a preview captured for a different VM even when the GPU and name match', async () => {
  const vm = { id: 'studio', name: '海边', gpu: 'L4', owned: false } as const
  const { store, preview, generated, job } = colabPicture({ vm })
  preview.mockResolvedValue({ ...job, vm: { ...vm, id: 'replaced' } })
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  await page.click('用 Google Colab 生成')
  expect(page.text()).toContain('绑定的虚拟机已变化')
  await page.click('确认并生成')
  expect(generated).not.toHaveBeenCalled()
})

it('shows a waiting picture as waiting, and cancels the picture’s own task', async () => {
  const waiting = { kind: 'task', id: 'job-1', gpu: 'L4', attempt: 3, nextAt: Date.now() + 60_000, until: Date.now() + 600_000 } as const
  const { store, job } = colabPicture({ busy: true, waiting, held: [{ id: waiting.id, waiting: true }] })
  store.set({ runs: new Map([[job.node, { node: job.node, state: 'queued', kind: 'generate', lane: COLAB_LANE }]]) })
  const cancel = vi.spyOn(api, 'cancel').mockClear().mockResolvedValue(undefined)
  const page = mount(inspector(store, { kind: 'picture', id: job.node }))
  await page.settle()
  expect(page.text()).toContain('已尝试 3 次')
  await page.click('取消')
  expect(cancel).toHaveBeenCalledExactlyOnceWith(job.node)
  expect(page.text()).toContain('正在取消')
})

it.each<[string, { blocked?: true }, number]>([
  ['an earlier task whose GPU may still be held', { blocked: true }, 0],
  ['nothing beside a damaged record', {}, 1],
])('waits with a Colab task for %s', async (_, blocked, asked) => {
  const store = storeWith([picture('n1')])
  store.set({ principal: { ...store.state.principal, kind: 'owner', scopes: ['view', 'edit', 'run', 'own', 'admin'] } })
  const status = {
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown' as const,
    pending: [{ id: 'job-1' }],
    held: [],
    busy: false,
  }
  vi.spyOn(api, 'colabStatus').mockResolvedValue({ ...status, ...blocked })
  const preview = vi.spyOn(api, 'colabPreview').mockRejectedValue(new Error('没有发送'))
  preview.mockClear()
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('用 Google Colab 生成')
  expect(page.text()).toContain('GPU 未释放')
  expect(preview).toHaveBeenCalledTimes(asked)
})

it('does not present another machine’s run as a Colab run', async () => {
  const node = picture('n1')
  const store = storeWith([node])
  store.set({
    principal: {
      id: 'owner',
      kind: 'owner',
      name: '我',
      account: undefined,
      root: undefined,
      scopes: ['view', 'edit', 'run', 'own', 'admin'],
    },
    runs: new Map([['n1', { node: 'n1', state: 'queued', kind: 'generate', lane: { id: 'machine:ssh', slots: 1 } }]]),
  })
  vi.spyOn(api, 'colabStatus').mockResolvedValue({
    available: true,
    added: true,
    name: 'Google Colab',
    cli: 'unknown',
    pending: [],
    held: [],
    busy: false,
  })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.text()).toContain('用 Google Colab 生成')
  expect(page.text()).not.toContain('Google Colab排队中')
})

/** Picture `n1` selected: its card, and the inspector beside it. */
function selectedCard(info = backend, writing: string | null = null, node = picture('n1')) {
  const p = readImage(node)
  if (!p) throw new Error('not a picture')
  const item: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }
  const store = storeWith([node], [], info)
  const view = new View()
  const selected = new Set(['n1'])
  const page = mount(
    <>
      <NodesLayer
        store={store}
        view={view}
        writing={writing}
        doc={store.state.doc}
        run={undefined}
        state={null}
        backend={info}
        items={[item]}
        cards={[]}
        rectOf={() => item.rect}
        index={createIndex([{ id: node.id, rect: item.rect }])}
        hidden={new Map()}
        selected={selected}
        solo="n1"
        open={undefined}
        moving={[]}
        near={selected}
        zoom={1}
        actions={actions}
        editing={null}
        link={null}
        picking={null}
        dropping={null}
        arriving={[]}
        quiet={false}
        pulsed={null}
        found={null}
        picks={{}}
      />
      {inspector(store, { kind: 'picture', id: 'n1' }, view.tiers)}
    </>,
  )
  return { page, store, view }
}

/** What the panel's labels name of `words`, with the picture's card drawn at `tier`. */
async function labelled(tier: 'full' | 'compact', words: string[], recipe = made(), left = {}) {
  const store = storeWith([picture('n1', recipe)], [], leveledHere)
  store.set({ preferences: { ...store.state.preferences, advanced: true }, ...left })
  const tiers = new CardTiers()
  tiers.draw('n1', 320, tier === 'full' ? 1 : 0.5, true)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }, tiers))
  await page.settle()
  const shown = [page.text(), ...page.tagged('textarea').map((field) => field.placeholder)].join()
  return words.filter((word) => shown.includes(word))
}

/** Model `m`, in two 质量, on an engine here that samples. */
const leveledHere = {
  models: [{ id: 'm', name: 'SDXL', tiers: ['fast', 'high'], capabilities: ['text-to-image'], backend: 'a' }],
  backends: [{ id: 'a', name: '本机', ready: true, offers: { controls: [], loras: [], vaes: [], samplers: ['euler'], schedulers: [] } }],
  runsOn: {},
} as unknown as BackendInfo

it('editing the negative prompt in the inspector immediately updates the card notice without touching its positive prompt', async () => {
  const info = { ...leveledHere, models: leveledHere.models.map((model) => ({ ...model, promptLanguages: ['en'] })) }
  const own = made({ prompt: 'a lighthouse', tier: 'high', negative: '文字', english: [{ of: '文字', text: 'lettering' }] })
  const { page, store } = selectedCard(info, null, picture('n1', own))
  const execute = vi.spyOn(api, 'execute').mockClear().mockResolvedValue({ ok: true, result: null, rev: 1 })
  await page.settle(() => store.set({ openCard: 'n1' }))
  expect(page.text()).toContain('lettering')
  await page.type('反向提示词', '水印')
  expect(page.text()).toContain('SDXL 看不懂中文提示词')
  expect(page.text()).not.toContain('lettering')
  expect(page.valueOf('描述你想要的画面，回车生成')).toBe('a lighthouse')
  expect(execute).not.toHaveBeenCalled()
  await page.fire('focusout', '反向提示词')
  expect(execute.mock.calls[0]?.[0]).toMatchObject({ command: 'image.setRecipe', args: { id: 'n1', recipe: { negative: '水印' } } })
})

const ON_CARD = ['描述你想要的画面', '运行于', '比例']
const BESIDE = ['反向提示词', '质量', '输入', '数量', '自定义尺寸', '步数', '种子']

it.each<['full' | 'compact', string, string | null, string[]]>([
  ['full', 'open', 'n1', BESIDE],
  // 自定义 is in 比例's own menu there.
  ['full', 'closed', null, [...ON_CARD, ...BESIDE.filter((word) => word !== '自定义尺寸')]],
  ['compact', 'closed', null, [...ON_CARD, ...BESIDE.filter((word) => word !== '自定义尺寸')]],
])('更多参数 beside a card drawn %s and %s holds what that card does not', async (tier, _, openCard, holds) => {
  expect(await labelled(tier, [...ON_CARD, ...BESIDE], made({ tier: 'high' }), { openCard })).toEqual(holds)
})

it('更多参数 is closed until it is opened, then stays so for every selection and after a restart', async () => {
  const kept = new Map<string, string>()
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  const load = () => {
    const store = storeWith([picture('a'), picture('b')])
    store.set({ inspectorFolded: new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' }).state.inspectorFolded })
    keepInspector(store, storage)
    return store
  }
  const store = load()
  const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
  const open = () => page.tagged('aside').length
  const seen = [open()]
  await page.settle(() => store.set({ inspectorFolded: false }))
  page.show(inspector(store, { kind: 'picture', id: 'b' }))
  seen.push(open())
  page.show(inspector(load(), { kind: 'picture', id: 'b' }))
  seen.push(open())
  await page.click(page.said().find((b) => b.startsWith('关闭更多参数')) ?? '')
  page.show(inspector(load(), { kind: 'picture', id: 'b' }))
  expect([...seen, open()]).toEqual([0, 1, 1, 0])
})

it.each([
  ['on its card, 更多参数 staying closed', 1, 0],
  ['in 更多参数, which opens, once its card is too small for controls', 0.5, 1],
])('what a run asks for, where it runs or another model, opens %s', async (_, z, panels) => {
  const { page, store, view } = selectedCard(twoPlaces())
  await page.settle(() => view.setCamera({ x: 0, y: 0, z }))
  await page.settle(() => vi.advanceTimersByTime(120))
  await page.settle(() => store.set({ inspectorFolded: true }))
  await page.settle(() => choosePlace(store, 'n1'))
  const place = page.text().includes('第一次用这个模型时问一次')
  const beside = page.tagged('aside').length
  await page.settle(() => store.set({ choosingPlace: null, inspectorFolded: true }))
  await page.settle(() => chooseModel(store, 'n1'))
  const models = page.tagged('button').filter((b) => b.role === 'menuitemradio').length
  const after = page.tagged('aside').length
  expect({ place, beside, models, after }).toEqual({ place: true, beside: panels, models: 1, after: panels })
  // Opened so, it stays once the choice is made, though the person keeps it closed.
  await page.settle(() => store.set({ choosingModel: null }))
  expect({ panels: page.tagged('aside').length, folded: store.state.inspectorFolded }).toEqual({ panels, folded: true })
})

it.each<[string, number, string[]]>([
  ['on a full card without unfolding the inspector’s sections', 1, ['提示词', '模型设置']],
  ['in the inspector of a compact card, unfolding only the prompt', 0.5, ['模型设置']],
])('P focuses the prompt %s', async (_, z, folded) => {
  const { page, store, view } = selectedCard(leveledHere)
  await page.settle(() => store.set({ inspectorFolded: true, foldedSections: ['提示词', '模型设置'] }))
  await page.settle(() => view.setCamera({ x: 0, y: 0, z }))
  await page.settle(() => vi.advanceTimersByTime(120))
  const { handlers } = keyHandlers({ store, view, scene: { solo: 'n1' } } as unknown as Parameters<typeof keyHandlers>[0])
  await page.settle(() => handlers.prompt({ preventDefault: none } as unknown as KeyboardEvent))
  expect(page.caret()).toBe('海边的灯塔'.length)
  expect(store.state.writePrompt).toBeNull()
  expect(store.state.foldedSections).toEqual(folded)
})

it('a chooser open on a card goes with its controls as the person zooms out, opening no panel', async () => {
  const { page, store, view } = selectedCard(twoPlaces())
  await page.settle(() => store.set({ inspectorFolded: true }))
  await page.settle(() => chooseModel(store, 'n1'))
  const open = () => page.tagged('button').some((b) => b.role === 'menuitemradio')
  const before = open()
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.5 }))
  await page.settle(() => vi.advanceTimersByTime(120))
  expect([before, open(), page.tagged('aside').length, store.state.choosingModel]).toEqual([true, false, 0, null])
})

it.each<['full' | 'compact', string | null, boolean]>([
  ['full', 'n1', false],
  ['full', null, true],
  ['compact', null, true],
])(
  '更多参数 beside a card drawn %s, open %s, has 创作 and the heading 提示词 only where the card has neither: %j',
  async (tier, openCard, shown) => {
    const store = storeWith([picture('n1')], [], leveledHere)
    store.set({ openCard })
    const tiers = new CardTiers()
    tiers.draw('n1', 320, tier === 'full' ? 1 : 0.5, true)
    const page = mount(inspector(store, { kind: 'picture', id: 'n1' }, tiers))
    await page.settle()
    expect({
      make: page.said().includes('创作工具箱'),
      // The headings: with the prompt on the card, what must not appear is all the panel has of words.
      prompt: page.said().includes('提示词'),
      negative: page.said().includes('反向提示词'),
    }).toEqual({ make: shown, prompt: shown, negative: !shown })
  },
)

it('⚙ on the bar over a picture opens 更多参数, and closes it again', async () => {
  const store = storeWith([picture('n1')])
  store.set({ inspectorFolded: true })
  const page = mount(<ParamsButton store={store} solo="n1" />)
  const button = () => page.said().find((b) => b.startsWith('更多参数')) ?? ''
  const open: boolean[] = []
  for (let press = 0; press < 2; press++) {
    await page.click(button())
    open.push(!store.state.inspectorFolded)
  }
  expect(open).toEqual([true, false])
})

it.each([
  ['on its card, drawn in full', 1, { runs: 1, over: false }],
  ['in the bar over it, once its card steps down to compact', 0.5, { runs: 1, over: true }],
])('the one picture selected has one run button: %s', async (_, z, where) => {
  const { page, view } = selectedCard()
  await page.settle(() => view.setCamera({ x: 0, y: 0, z }))
  await page.settle(() => vi.advanceTimersByTime(120))
  expect({
    runs: page.said().filter((b) => b.startsWith('再来')).length,
    over: page.tagged('div').some((a) => a.class === 'bar selection-run'),
  }).toEqual(where)
})

it('keeps the active card draft and a single run action when zooming out to compact', async () => {
  const { page, view } = selectedCard(backend, 'n1')
  const field = '描述你想要的画面，回车生成'
  const execute = vi.spyOn(api, 'execute')
  await page.type(field, '雾中灯塔\n海面很安静')
  await page.settle(() => view.setCamera({ x: 30, y: 20, z: 0.4 }))
  expect(page.valueOf(field)).toBe('雾中灯塔\n海面很安静')
  expect(page.said().filter((b) => b.startsWith('再来'))).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
  await page.type(field, '海边的灯塔')
})

/** Model `m`, which this machine's one backend offers. */
const offered = {
  models: [{ id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }],
  backends: [{ id: 'a', name: '本机', ready: true }],
  runsOn: {},
} as unknown as BackendInfo

it.each([
  ['shows its owner’s GPU rate for a run on the server’s engine', 'server', true],
  ['shows none for a run on a platform of the member’s own', undefined, false],
])('a member’s estimate %s', async (_, machine, shown) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 8 })
  const info = {
    models: [{ id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image'], backend: 'w' }],
    backends: [{ id: 'w', name: '引擎', ready: true, ...(machine ? { machine } : { cloud: true }) }],
    runsOn: {},
  } as unknown as BackendInfo
  const { page, store } = selectedCard(info)
  await page.settle(() =>
    store.set({
      server: { name: '机房', role: 'member' },
      serverState: { online: true, view: null, rate: { amount: 2, currency: 'CNY' } },
    }),
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text().includes('¥2.00/显卡小时')).toBe(shown)
})

it('the foot says what a run takes while the run button is on the card', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 8 })
  const { page } = selectedCard(offered)
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.tagged('span').some((a) => a.class === 'inspector-summary') && page.text().includes('约 8 秒')).toBe(true)
})

it.each([
  ['as free on this machine', {}, true],
  ['with no price where a platform runs it and names none', { cloud: true }, false],
])('the foot shows a run’s time as a label over its value, with no bar to read it by, and its cost %s', async (_, place, free) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 15 })
  const info = { ...offered, backends: [{ ...offered.backends[0], ...place }] } as BackendInfo
  const { page } = selectedCard(info)
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect({
    time: page.text().includes('预计用时约 15 秒'),
    bar: page.tagged('span').some((a) => a.role === 'meter'),
    free: page.text().includes('预计花费免费'),
  }).toEqual({ time: true, bar: false, free })
})

it('the foot of a picture at a platform whose check tells no time says the time its model usually takes, and 价格未知 for no price', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const info = {
    ...offered,
    models: [{ ...offered.models[0], seconds: 6 }],
    backends: [{ ...offered.backends[0], cloud: true }],
  } as BackendInfo
  const { page } = selectedCard(info)
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect({ time: page.text().includes('预计用时约 6 秒'), cost: page.text().includes('预计花费价格未知') }).toEqual({
    time: true,
    cost: true,
  })
})

it('the foot shows no part of an estimate until the run’s check answers, then its time and its cost together', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 15 })
  const { page } = selectedCard(offered)
  await page.settle()
  const before = page.text().includes('预计')
  await page.settle(() => vi.advanceTimersByTime(400))
  expect({ before, after: page.text().includes('预计用时约 15 秒') && page.text().includes('预计花费免费') }).toEqual({
    before: false,
    after: true,
  })
})

/** Model `m` offered in two places, neither chosen yet. */
function twoPlaces() {
  const model = { id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image'] }
  return {
    models: [
      { ...model, backend: 'a' },
      { ...model, backend: 'b' },
    ],
    backends: [
      { id: 'a', name: '本机', ready: true },
      { id: 'b', name: '另一台', ready: true },
    ],
    runsOn: {},
  } as unknown as BackendInfo
}

/** Picture `n1` in the inspector, its card too small for its run button, its model not yet told where it runs. */
function askingWhere() {
  const store = storeWith([picture('n1')], [], twoPlaces())
  return { store, page: mount(inspector(store, { kind: 'picture', id: 'n1' })) }
}

it('the run button over a card too small for its own, for a model not yet told where it runs says what fixes it, as the card’s does', async () => {
  const { page } = askingWhere()
  await page.settle()
  const count = (word: string) => page.said().filter((b) => b.includes(word)).length
  // 运行于 in 模型 says what is missing, and the button alone what to do.
  expect({ place: count('未选运行位置'), fixes: count('在哪里运行'), runs: count('生成') }).toEqual({ place: 1, fixes: 1, runs: 0 })
})

it('its run button opens 运行于 even with 模型设置 folded, unfolding it', async () => {
  const { page } = askingWhere()
  await page.settle()
  await page.click('模型设置')
  const folded = page.text().includes('运行于')
  await page.click('在哪里运行')
  expect([folded, page.text().includes('第一次用这个模型时问一次')]).toEqual([false, true])
})

it('换模型 on a port opens the selected picture’s model chooser, the panel and its 模型设置 section folded as they were', async () => {
  const store = storeWith([picture('n1')], [], twoPlaces())
  store.set({ inspectorFolded: true, foldedSections: ['模型设置'] })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.settle(() => chooseModel(store, 'n1'))
  const models = page.tagged('button').filter((b) => b.role === 'menuitemradio')
  expect(models.map((b) => b['aria-label'])).toEqual(['SDXL'])
})

it('a 缺 1 项 menu left open as its need is met stays closed once an undo brings the need back', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const gone = picture('n1', made({ model: 'old', refs: [{ kind: 'model', name: 'SDXL' }] }))
  const store = storeWith([gone], [], offered)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('缺 1 项')
  const doc = store.state.doc
  await page.settle(() => store.set({ doc: { ...doc, nodes: { n1: picture('n1') } } }))
  await page.settle(() => store.set({ doc }))
  expect(page.tagged('button').some((b) => String(b['aria-expanded']) === 'true' && b['data-tip'] === '缺少的模型和插件')).toBe(false)
})

it('the run key on several pictures that each lack a model opens what they lack at their run button', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = lacking()
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle()
  const { handlers } = keyHandlers({
    store,
    scene: { selected: new Set(['a', 'b']), solo: null, frameById: new Map() },
    setSelection: none,
    askPrompt: none,
    draftRun: { current: null },
  } as unknown as Parameters<typeof keyHandlers>[0])
  await page.settle(() => handlers.run({ preventDefault: none } as unknown as KeyboardEvent))
  const menu = page.tagged('button').some((b) => String(b['aria-expanded']) === 'true' && b['data-tip'] === '缺少的模型和插件')
  expect(menu).toBe(true)
})

it('运行于 of a model nothing here can run is greyed as 未安装, opens no chooser, and leads to the 引擎与平台', async () => {
  const store = storeWith([picture('n1')])
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('在哪里运行未安装')
  const chooser = page.text().includes('第一次用这个模型时问一次')
  await page.click('去引擎与平台')
  expect({ chooser, place: store.state.place }).toEqual({ chooser: false, place: { ...placeAt('engine'), from: CANVAS } })
})

it('运行于 of a ComfyUI workflow on a page that does not manage the engines asks the owner to install ComfyUI, with no way there', async () => {
  const comfy = {
    ...backend,
    backends: [
      {
        id: 'comfyui',
        name: 'ComfyUI',
        plugin: 'picreation.comfyui',
        ready: false,
        offers: {},
        library: { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'available' }] },
      },
    ],
  } as unknown as BackendInfo
  const workflow = made({ model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui', title: '工作流' }] })
  const store = storeWith([picture('n1', workflow)], [], comfy)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const place = page.tagged('button').find((b) => b.class === 'chip unavailable')
  expect({ tip: place?.['data-tip'], way: page.said().includes('去引擎与平台') }).toEqual({
    tip: '未安装：这个工作流需要 ComfyUI，请所有者安装',
    way: false,
  })
})

it('运行于 of a workflow whose engine’s plugin is off after its crashes opens that plugin, where it is started again', async () => {
  const comfy = {
    ...backend,
    backends: [{ id: 'comfyui', name: 'ComfyUI', plugin: 'picreation.comfyui', ready: false, offers: {} }],
  } as unknown as BackendInfo
  const workflow = made({ model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui', title: '工作流' }] })
  const store = storeWith([picture('n1', workflow)], [], comfy)
  store.set({
    principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] },
    plugins: { plugins: [{ id: 'picreation.comfyui', state: 'struck', credentials: [] }], problems: [] } as unknown as Session['plugins'],
  })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const place = page.tagged('button').find((b) => b.class === 'chip unavailable')
  await page.click('去插件')
  expect({ tip: place?.['data-tip'], place: store.state.place }).toEqual({
    tip: '未启动：「ComfyUI」多次崩溃，已停止运行',
    place: { ...placeAt('plugins', 'picreation.comfyui'), from: CANVAS },
  })
})

it('运行于 of a workflow whose engine is on a remote machine opens that machine, with a way back to the canvas', async () => {
  const comfy = {
    ...backend,
    backends: [
      {
        id: 'comfyui@m1',
        name: 'ComfyUI（工作站）',
        plugin: 'picreation.comfyui',
        machine: 'm1',
        ready: false,
        offers: {},
        library: { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'installed' }] },
      },
    ],
  } as unknown as BackendInfo
  const workflow = made({ model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui@m1', title: '工作流' }] })
  const store = storeWith([picture('n1', workflow)], [], comfy)
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('去引擎与平台')
  expect(store.state.place).toEqual({ ...machineCard('m1'), from: CANVAS })
})

it('运行于 of a model while the engines and platforms are still starting says they are starting, not 未安装', async () => {
  const store = storeWith([picture('n1')], [], { ...backend, starting: true })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const place = page.tagged('button').find((b) => b.class === 'chip unavailable')
  expect({ named: page.said().includes('在哪里运行未启动'), tip: place?.['data-tip'] }).toEqual({
    named: true,
    tip: '未启动：引擎与平台正在启动',
  })
})

it('a video with no inputs says to wire pictures into the video', async () => {
  const page = mount(inspector(storeWith([picture('n1', made({ output: 'video' }))]), { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.text()).toContain('从其他图片的输出点连线到这段视频。')
})

it('a section folded for one picture stays folded for the next one selected', async () => {
  const store = storeWith([picture('a'), picture('b')])
  const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
  await page.settle()
  const before = page.text().includes('反向提示词')
  await page.click('提示词')
  page.show(inspector(store, { kind: 'picture', id: 'b' }))
  await page.settle()
  expect([before, page.text().includes('反向提示词')]).toEqual([true, false])
})

it('高级, with the sampler’s settings and the VAE, starts folded, and opening it is kept in the person’s preferences', async () => {
  const saved = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const info = {
    ...three,
    backends: [{ id: 'a', name: '本机', ready: true, offers: { ...offers, vaes: [{ id: 'v', name: 'vae' }], samplers: ['euler'] } }],
  }
  const store = storeWith([picture('n1')], [], info as unknown as BackendInfo)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const before = { sampler: page.text().includes('采样器'), vae: page.text().includes('VAE') }
  await page.click('高级')
  expect({ before, after: page.text().includes('采样器'), kept: saved.mock.calls.at(-1)?.[0].advanced }).toEqual({
    before: { sampler: false, vae: false },
    after: true,
    kept: true,
  })
})

it('⋯ on the one picture selected lists what plugins put in node.bar, and runs the one picked', async () => {
  const run = vi.spyOn(api, 'runPluginCommand').mockResolvedValue(undefined as never)
  const plugin = { plugin: 'test.flip', version: '1.0.0', enabled: true, builtIn: false }
  const store = storeWith(
    [picture('n1')],
    [
      { ...plugin, kind: 'commands', id: 'flip', data: { title: '水平翻转', effect: 'edit' } },
      { ...plugin, kind: 'menus', id: '0', data: { menu: 'node.bar', command: 'flip' } },
    ],
  )
  const page = mount(<CardTools store={store} id="n1" verbs={{ variant: none, same: none, reference: none }} />)
  await page.click('更多')
  await page.click('水平翻转')
  expect(run.mock.calls).toEqual([['test.flip.flip']])
})

it.each([
  ['pictures count it in 张', made(), '1 张'],
  ['a picture beside a video count it in neither 张 nor 段', made({ output: 'video' }), '1'],
])('several selected %s', async (_, other, said) => {
  const page = mount(inspector(storeWith([picture('a'), picture('b', other)]), { kind: 'pictures', ids: ['a', 'b'], label: '已选 2 项' }))
  await page.settle()
  expect(page.said()).toContain(said)
})

it('several pictures that differ in 张数 say 混合 there, and a count picked is set on all of them in one step', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(
    inspector(storeWith([picture('a'), picture('b', made({ count: 3 }))]), { kind: 'pictures', ids: ['a', 'b'], label: '已选 2 张' }),
  )
  await page.settle()
  const mixed = page.said().filter((b) => b === '混合').length
  await page.click('混合')
  await page.click('2 张')
  expect([mixed, commandsOf(execute)]).toEqual([
    1,
    [
      {
        command: 'image.setRecipes',
        args: {
          items: [
            { id: 'a', recipe: { count: 2 } },
            { id: 'b', recipe: { count: 2 } },
          ],
        },
      },
    ],
  ])
})

/** Pictures `a`, making one, and `b`, making three, of a model no backend here offers; their recipes name it SDXL, as model `m` is called. */
const lacking = () => {
  const recipe = (count: number) => made({ model: 'old', count, refs: [{ kind: 'model', name: 'SDXL' }] })
  return storeWith([picture('a', recipe(1)), picture('b', recipe(3))], [], offered)
}

/** Pictures `a`, making one, and `b`, making three, of model `m`, which runs here. */
const runnable = () => storeWith([picture('a', made({ count: 1 })), picture('b', made({ count: 3 }))], [], offered)

it.each<[string, Record<string, { seconds: number; cost?: { amount: number; currency: string } }>, string]>([
  [
    'the run bar of several pictures says each one’s price times its count, added up',
    { a: { seconds: 8, cost: { amount: 0.1, currency: 'USD' } }, b: { seconds: 5, cost: { amount: 0.2, currency: 'USD' } } },
    'US$0.70',
  ],
  [
    'the run bar of several whose pictures have no price says each one’s time times its count, added up',
    { a: { seconds: 8 }, b: { seconds: 5 } },
    '约 23 秒',
  ],
])('%s', async (_, checks, estimate) => {
  vi.spyOn(api, 'check').mockImplementation((id: string) => Promise.resolve({ ok: true, ...checks[id] }))
  const page = mount(runBar(runnable(), ['a', 'b']))
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.tagged('span').some((a) => a.class === 'inspector-summary') && page.text().includes(estimate)).toBe(true)
})

it.each<[string, Partial<StepCheck>, string]>([
  ['adds the time of the edit steps each one’s run goes on to', { seconds: 20 }, '约 36 秒'],
  [
    'says 价格未知 for one that goes to a platform that tells no price',
    { unpriced: [{ task: 'remove-background', on: 'fal', model: 'birefnet', platform: 'fal' }] },
    '预计花费价格未知',
  ],
])('the run bar of several pictures %s', async (_, step, said) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 8 })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [], ...step }])
  const upscaled = picture('a', made({ count: 1 }))
  Object.assign(upscaled.params, { steps: [{ id: 's1', on: true, kind: 'test.steps:upscale', version: 1, settings: {} }] })
  const store = storeWith([upscaled, picture('b', made({ count: 1 }))], [], offered)
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text()).toContain(said)
})

it.each<[string, object, number | null, object, string]>([
  ['at a price and one on a platform that tells none', { cloud: true }, 0.1, { cloud: true }, '预计花费¥0.10 + 价格未知'],
  ['at a price and one made here for nothing', { cloud: true }, 0.1, {}, '预计花费¥0.10'],
  [
    'on a server at its owner’s rate and one on a platform that tells no price',
    { machine: 'server' },
    null,
    { cloud: true },
    '预计花费价格未知显卡费率¥2.00/显卡小时',
  ],
])('the run bar of several pictures, one %s', async (_, first, amount, second, said) => {
  const cost = amount === null ? {} : { cost: { amount, currency: 'CNY' } }
  vi.spyOn(api, 'check').mockImplementation(async (id: string) => ({ ok: true, ...(id === 'a' && cost) }))
  const [model] = offered.models
  const [engine] = offered.backends
  const info = {
    models: [model, { ...model, id: 'n', name: 'Flux', backend: 'b' }],
    backends: [
      { ...engine, ...first },
      { ...engine, id: 'b', ...second },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const store = storeWith([picture('a', made({ count: 1 })), picture('b', made({ count: 1, model: 'n' }))], [], info)
  store.set({ server: { name: '机房', role: 'member' }, serverState: { online: true, view: null, rate: { amount: 2, currency: 'CNY' } } })
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle()
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(/预计花费.*?(?=全部)/.exec(page.text())?.[0]).toBe(said)
})

const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
/** What an engine on this machine offers: a sampler, so its models take CFG, steps and a sampler, as a grid sweeps them. */
const engine = { ...offers, samplers: ['euler'] }
const textToImage = { tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
/** Models SDXL (`m`), Flux (`n`) and Qwen (`q`), each offered by backend 本机 alone. */
const three = {
  models: [
    { ...textToImage, id: 'm', name: 'SDXL' },
    { ...textToImage, id: 'n', name: 'Flux' },
    { ...textToImage, id: 'q', name: 'Qwen' },
  ],
  backends: [{ id: 'a', name: '本机', ready: true, offers: engine }],
  runsOn: {},
} as unknown as BackendInfo

it('an input’s role is changed from its row in 输入', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const info = {
    models: [{ id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image', 'image-to-image', 'references'], backend: 'a' }],
    backends: [{ id: 'a', name: '本机', ready: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
  const edges = { e1: { id: 'e1', from: { node: 'src', port: 'image' }, to: { node: 'a', port: 'init' } } }
  const page = mount(inspector(storeWith([picture('src'), picture('a')], [], info, edges), { kind: 'picture', id: 'a' }))
  await page.settle()
  await page.click('底图')
  await page.click('参考图取内容和风格')
  expect(execute.mock.calls.map(([call]) => call)).toEqual([
    { command: 'edge.rewire', args: { id: 'e1', to: { node: 'a', port: 'reference' } } },
  ])
})

it('an input shows what its line carries, its source as the edit steps leave it', async () => {
  const [asset, cut] = ['a', 'b'].map((c) => `${c.repeat(64)}.png`)
  const source = picture('src')
  const step = { id: 's', on: true, kind: 'test.steps:crop', version: 1, settings: {} }
  const output = { asset: cut, width: 4, height: 3, made: { input: asset, step: { kind: step.kind, version: 1, settings: {} } } }
  Object.assign(source.params, { steps: [step], outputs: { s: output } })
  const edges = { e1: { id: 'e1', from: { node: 'src', port: 'image' }, to: { node: 'a', port: 'init' } } }
  const store = storeWith([source, picture('a', made({ count: 1 }))], [], three, edges)
  const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
  await page.settle()
  expect(page.tagged('img').map((i) => i.src)).toContain(thumbUrl(cut!, 256))
})

/**
 * The inspector of a picture whose layout input is a photo, on a machine whose engine that reads depth has its model
 * `there` or offers it to download, where the system is not `unsupported` by it. The page is an owner's unless `scopes`
 * say otherwise.
 */
function photoLayout(
  there: boolean,
  { unsupported, scopes = ['view', 'edit', 'run', 'admin'] }: { unsupported?: string; scopes?: string[] } = {},
) {
  const recipe = made()
  const info = {
    models: [
      { id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image', 'control'], backend: 'a' },
      ...(there ? [{ id: 'd', name: 'Depth', tiers: [], capabilities: ['depth'], backend: 'b' }] : []),
    ],
    backends: [
      { id: 'a', name: '本机', ready: true, offers: { ...offers, controls: [{ id: 'c', name: 'Depth', kinds: ['depth'] }] } },
      {
        id: 'b',
        name: 'ONNX Runtime',
        plugin: 'p',
        ready: there,
        offers,
        library: {
          items: [{ id: 'd', kind: 'model', name: 'Depth', size: 99e6, state: 'available', capabilities: ['depth'] }],
          ...(unsupported === undefined ? {} : { unsupported }),
        },
      },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const edges = { e1: { id: 'e1', from: { node: 'src', port: 'image' }, to: { node: 'a', port: 'control' } } }
  const target = picture('a', { ...recipe, control: { ...recipe.control, from: 'picture' } })
  const store = storeWith([picture('src'), target], [], info, edges)
  store.set({ principal: { scopes } as never, components: [] })
  return { page: mount(inspector(store, { kind: 'picture', id: 'a' })), recipe }
}

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  'creative tools require an explicit change to full-range control only when declared by model %s or adapter %s',
  async (model, adapter) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
    execute.mockClear()
    const controls = [{ id: 'pose', name: '姿势', kinds: ['pose'], ...(adapter && { fullRange: true as const }) }]
    const info: BackendInfo = {
      models: [
        {
          id: 'm',
          name: '插画',
          tiers: [''],
          capabilities: ['text-to-image', 'control'],
          backend: 'a',
          creative: { drawing: { kinds: ['pose'], fullRange: model } },
        },
      ],
      backends: [{ id: 'a', name: '本机', plugin: 'local', ready: true, offers: { ...offers, controls } }],
      runsOn: {},
    }
    const before = { adapter: 'pose', kind: 'pose', strength: 0.8, start: 0.15, end: 0.9 }
    const edges = { e: { id: 'e', from: { node: 'src', port: 'image' }, to: { node: 'a', port: 'control' } } }
    const store = storeWith([picture('src'), picture('a', made({ control: before }))], [], info, edges)
    const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
    await page.settle()
    const timing = page.tagged('input').filter((i) => i['aria-label'] === '介入时机' || i['aria-label'] === '终止时机')
    expect(timing.map((i) => i['aria-label'])).toEqual(model || adapter ? [] : ['介入时机', '终止时机'])
    expect(commandsOf(execute)).toEqual([])
    if (model || adapter) await page.click('改为全程生效')
    const patch = { command: 'image.setRecipe', args: { id: 'a', recipe: { control: { ...before, start: 0, end: 1 } } } }
    expect(commandsOf(execute)).toEqual(model || adapter ? [patch] : [])
  },
)

it('a layout input that is a photo shows the depth map runs follow, until it is said to be one itself', async () => {
  const [asset, map] = ['a', 'd'].map((c) => `${c.repeat(64)}.png`)
  const read = vi.spyOn(api, 'depthMap').mockResolvedValue(map!)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { page, recipe } = photoLayout(true)
  await page.settle()
  expect(read.mock.calls).toEqual([[asset]])
  expect(page.tagged('img').find((i) => i.alt === '深度图')?.src).toBe(thumbUrl(map!, 256))
  await page.click('深度图')
  expect(execute.mock.calls.map(([call]) => call.args)).toEqual([{ id: 'a', recipe: { control: recipe.control } }])
})

it('a layout input that is a photo offers what reading its depth needs while no engine here can', async () => {
  vi.spyOn(api, 'depthMap').mockRejectedValue(new Error('没有能生成深度图的模型'))
  const { page } = photoLayout(false)
  await page.settle()
  expect(page.text()).toContain('生成深度图首次使用需下载约 100 MB下载')
  expect(page.text()).not.toContain('没有能生成深度图的模型')
})

it.each([
  ['on a system the engine does not run on', { unsupported: '需要 macOS 14 或更高版本' }, '「ONNX Runtime」：需要 macOS 14 或更高版本'],
  ['for a member, who may not install it', { scopes: ['view', 'edit', 'run'] }, '「ONNX Runtime」：联系所有者安装'],
])('a layout input that is a photo can be taken for a depth map %s, which says why', async (_, place, why) => {
  vi.spyOn(api, 'depthMap').mockRejectedValue(new Error('没有能生成深度图的模型'))
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { page, recipe } = photoLayout(false, place)
  await page.settle()
  expect(page.text()).toContain(`${why}改用深度图`)
  expect(page.text()).not.toContain('重试')
  await page.click('改用深度图')
  expect(execute.mock.calls.map(([call]) => call.args)).toEqual([{ id: 'a', recipe: { control: recipe.control } }])
})

it('shows the selected model’s real input name and hides an unsent redraw strength', async () => {
  const info = {
    models: [
      {
        id: 'm',
        name: '单图编辑',
        tiers: [''],
        capabilities: ['image-to-image', 'references'],
        backend: 'a',
        imageInputs: { mode: 'source', maxImages: 1, strength: false },
      },
    ],
    backends: [{ id: 'a', name: '本机', ready: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
  const edges = { e1: { id: 'e1', from: { node: 'src', port: 'image' }, to: { node: 'a', port: 'reference' } } }
  const page = mount(inspector(storeWith([picture('src'), picture('a')], [], info, edges), { kind: 'picture', id: 'a' }))
  await page.settle()
  expect({ source: page.text().includes('原图'), strength: page.text().includes('重绘幅度') }).toEqual({ source: true, strength: false })
})

it('shows the composed prompt when a snippet feeds the picture', async () => {
  const recipe = made()
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '人物设定', text: '水彩' } }
  const edge = { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'a', port: PROMPT } }
  const store = storeWith([picture('a', recipe), text as never], [], backend, { e: edge })
  const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
  await page.settle()
  expect(page.text()).toContain(runRecipe(store.state.doc, 'a', recipe).prompt)
  expect(page.text().match(/完整提示词/g)).toHaveLength(1)
})

it('keeps an unsupported snippet removable without offering to edit or preview a prompt the workflow cannot send', async () => {
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '人物设定', text: '水彩' } }
  const edge = { id: 'e', from: { node: 't', port: TEXT_OUT }, to: { node: 'a', port: PROMPT } }
  const info = { ...offered, models: [{ ...offered.models[0], takes: ['size'] }] } as BackendInfo
  const store = storeWith([picture('a'), text as never], [], info, { e: edge })
  const page = mount(inspector(store, { kind: 'picture', id: 'a' }))
  await page.settle()
  expect(page.text()).toContain('当前工作流不接收提示词')
  expect(page.said()).toContain('断开')
  expect(page.text()).not.toContain('完整提示词')
  expect(page.tagged('textarea')).toHaveLength(0)
})

it('several pictures of different models say 混合 under 模型, and a model picked is set on all of them in one step', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const store = storeWith([picture('a'), picture('b', made({ model: 'n' }))], [], three)
  const page = mount(inspector(store, { kind: 'pictures', ids: ['a', 'b'], label: '已选 2 张' }))
  await page.settle()
  await page.click('混合')
  await page.click('Qwen')
  const picked = expect.objectContaining({ model: 'q' }) as unknown
  expect(commandsOf(execute)).toEqual([
    {
      command: 'image.setRecipes',
      args: {
        items: [
          { id: 'a', recipe: picked },
          { id: 'b', recipe: picked },
        ],
      },
    },
  ])
})

it.each([
  ['pictures of one model show where it runs', 'm', true],
  ['pictures of different models do not', 'n', false],
])('运行于 under 模型: %s', async (_, other, shown) => {
  const page = mount(
    inspector(storeWith([picture('a'), picture('b', made({ model: other }))], [], three), {
      kind: 'pictures',
      ids: ['a', 'b'],
      label: '已选 2 张',
    }),
  )
  await page.settle()
  expect(page.text().includes('运行于')).toBe(shown)
})

it.each<[string, { amount: number; currency: string } | null, { amount: number; currency: string }[], string | null]>([
  [
    'the budget less what was spent in its currency',
    { amount: 10, currency: 'CNY' },
    [
      { amount: 2.5, currency: 'CNY' },
      { amount: 4, currency: 'USD' },
    ],
    '¥7.50',
  ],
  ['nothing left once spending passed the budget', { amount: 10, currency: 'CNY' }, [{ amount: 12, currency: 'CNY' }], '¥0.00'],
  ['nothing at all without a budget', null, [{ amount: 2.5, currency: 'CNY' }], null],
])('本项目预算还剩 in the foot shows %s', async (_, budget, spent, left) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = storeWith([picture('a'), picture('b')])
  store.set({ preferences: { ...store.state.preferences, budget }, spent })
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle()
  expect(/本项目预算还剩(¥[\d.]+)/.exec(page.text())?.[1] ?? null).toBe(left)
})

it.each<[string, () => Store, string, { ran: string[]; menu: boolean; chosen: string | null; selected: string[][] }]>([
  [
    'the ones that can run, counted on the button',
    () => storeWith([picture('a'), picture('b', made({ model: 'old', refs: [{ kind: 'model', name: 'SDXL' }] }))], [], offered),
    '全部重新生成 1/2 张',
    { ran: ['a'], menu: false, chosen: null, selected: [] },
  ],
  [
    'the ones with a prompt, counted on the button',
    () => storeWith([picture('a'), picture('b', made({ prompt: '' }))], [], offered),
    '全部重新生成 1/2 张',
    { ran: ['a'], menu: false, chosen: null, selected: [] },
  ],
  [
    'the ones their model can make as they stand, counted on the button',
    () => storeWith([picture('a'), picture('b', made({ tier: 'turbo' }))], [], offered),
    '全部重新生成 1/2 张',
    { ran: ['a'], menu: false, chosen: null, selected: [] },
  ],
  ['none while each lacks a model, opening what they lack', lacking, '全部重新生成', { ran: [], menu: true, chosen: null, selected: [] }],
  [
    'none while none is told where it runs, selecting the first to choose where',
    () => storeWith([picture('a'), picture('b')], [], twoPlaces()),
    '全部重新生成',
    { ran: [], menu: false, chosen: 'a', selected: [['a']] },
  ],
])('全部生成 of several pictures runs %s', async (_, made, label, outcome) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = made()
  const select = vi.fn()
  const page = mount(<RunAll store={store} ids={['a', 'b']} actions={{ ...actions, select }} />)
  await page.settle()
  await page.click(label)
  await page.settle()
  expect({
    ran: run.mock.calls.flatMap((c) => c[0]),
    menu: page.tagged('button').some((b) => String(b['aria-expanded']) === 'true' && b['data-tip'] === '缺少的模型和插件'),
    chosen: store.state.choosingPlace,
    selected: select.mock.calls,
  }).toEqual(outcome)
})

it.each([
  ['videos in 段', 'video', '全部重新生成 1/7 段'],
  ['pictures and videos together in 项', 'image', '全部重新生成 1/7 项'],
] as const)('全部生成 counts %s', async (_, others, label) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  // One video that can run, and six that lack their model.
  const gone = made({ model: 'old', output: others, refs: [{ kind: 'model', name: 'SDXL' }] })
  const ids = ['v', 'a', 'b', 'c', 'd', 'e', 'f']
  const store = storeWith([picture('v', made({ output: 'video' })), ...ids.slice(1).map((id) => picture(id, gone))], [], offered)
  const page = mount(runBar(store, ids))
  await page.settle()
  expect(page.said()).toContain(label)
})

it.each([
  ['全部重新生成 once each has a result', picture('b'), '全部重新生成'],
  ['全部生成 while one has none yet', { ...picture('b'), params: { ...picture('b').params, results: [] } }, '全部生成'],
  [
    '全部重新生成 with those it runs counted once each of them has a result, as a finished grid’s cells, one that cannot run having none',
    { ...picture('b', made({ tier: 'turbo' })), params: { ...picture('b', made({ tier: 'turbo' })).params, results: [] } },
    '全部重新生成 1/2 张',
  ],
])('the run button of several pictures reads %s', async (_, b, label) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const page = mount(runBar(storeWith([picture('a'), b], [], offered), ['a', 'b']))
  await page.settle()
  expect(page.said()).toContain(label)
})

it.each<[string, string[], string, string | null, string[]]>([
  ['only waits for the jobs each of them lost, at no price', ['a', 'b'], '重新连接', null, []],
  ['makes the ones that lost none, at the price of those alone, and waits for the others', ['a'], '全部重新生成', '¥0.10', ['b']],
])('the run button of several pictures %s', async (_, lost, label, price, made) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: { amount: 0.1, currency: 'CNY' } })
  const store = storeWith([picture('a'), picture('b')], [], offered)
  store.set({
    openRequests: lost.map((node) => ({ id: `r-${node}`, title: '生成', node, kind: 'generate', at: 1, status: 'lost', reconnects: true })),
  })
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(/¥[\d.]+/.exec(page.text())?.[0] ?? null).toBe(price)
  await page.click(label)
  await page.settle()
  expect({ waited: reconnect.mock.calls.flat(), made: run.mock.calls.flatMap(([ids]) => ids) }).toEqual({
    waited: lost.map((node) => `r-${node}`),
    made,
  })
})

it('全部重新生成 of several pictures carries the price it says, though dearer ones of some steps are in and it waits for the rest', async () => {
  vi.useFakeTimers()
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  const run = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  const check = vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.04) })
  const checkSteps = vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [usd(0.04)], shown: {} }])
  const steps = [{ id: 's', on: true, kind: 'test.steps:instruct', version: 1, settings: {} }]
  const stepped = (id: string) => ({ ...picture(id), params: { ...picture(id).params, steps } })
  const store = storeWith([stepped('a'), stepped('b')], [], offered)
  const page = mount(runBar(store, ['a', 'b']))
  const later = () => page.settle(() => vi.advanceTimersByTime(400))
  await later()
  check.mockReturnValue(new Promise(() => undefined))
  checkSteps.mockResolvedValue([{ id: 's', costs: [usd(0.4)], shown: {} }])
  const models = offered.models.map((m) => ({ ...m, prices: [{ ...usd(0.4), tier: '', per: 'run' as const }] }))
  await page.settle(() => store.set({ backend: { ...offered, models } }))
  await later()
  vi.useRealTimers()
  const said = page.text().includes('US$0.16')
  store.set({ rev: 1 })
  await page.click('全部重新生成')
  await page.settle()
  const each = <T,>(value: T) => ({ a: value, b: value })
  const carried = { shown: each({ s: { places: {}, cost: [usd(0.04)] } }), prices: each({ cost: usd(0.04) }) }
  expect({ said, run: run.mock.calls }).toEqual({ said: true, run: [[['a', 'b'], carried]] })
})

it('the run bar of several with two runs queued says 排队中 and cancels exactly those two in one click', async () => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = storeWith([picture('a'), picture('b'), picture('c')], [], offered)
  store.set({
    runs: new Map([
      ['b', { node: 'b', state: 'queued', kind: 'generate' }],
      ['c', { node: 'c', state: 'queued', kind: 'generate' }],
    ]),
  })
  const cancel = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const page = mount(runBar(store, ['a', 'b', 'c']))
  await page.settle()
  const queued = page.text().includes('排队中')
  await page.click('全部取消排队')
  await page.settle()
  expect({ queued, cancelled: cancel.mock.calls.flat(), ran: run.mock.calls.length }).toEqual({
    queued: true,
    cancelled: ['b', 'c'],
    ran: 0,
  })
})

it('全部停止生成 takes the runs that wait out of the queue before it stops the one under way', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = storeWith([picture('a'), picture('b'), picture('c')], [], offered)
  store.set({
    runs: new Map([
      ['a', { node: 'a', state: 'running', kind: 'generate', progress: 0.5 }],
      ['b', { node: 'b', state: 'queued', kind: 'generate' }],
      ['c', { node: 'c', state: 'queued', kind: 'generate' }],
    ]),
  })
  const answered: (() => void)[] = []
  const cancel = vi.spyOn(api, 'cancel').mockImplementation(() => new Promise<void>((done) => answered.push(done)))
  const page = mount(runBar(store, ['a', 'b', 'c']))
  await page.settle()
  await page.click('全部停止生成')
  const first = cancel.mock.calls.flat()
  await page.settle(() => answered.forEach((done) => done()))
  expect({ first, all: cancel.mock.calls.flat() }).toEqual({ first: ['b', 'c'], all: ['b', 'c', 'a'] })
})

it('the stop of several pictures restarts the engine once all of them stop and it does not answer', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const restarted = vi.spyOn(api, 'restartEngine').mockResolvedValue(undefined)
  const store = storeWith([picture('a'), picture('b')], [], offered)
  const run = { node: 'a', state: 'running', kind: 'generate', progress: 0.5, stopping: true, unanswered: true } as const
  store.set({ runs: new Map([['a', run]]) })
  const page = mount(runBar(store, ['a', 'b']))
  await page.settle()
  await page.click('重新启动引擎')
  expect(restarted).toHaveBeenCalledOnce()
})

it('a run asked for several pictures, as the run key does, leaves out the ones already queued or under way', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const run = vi.spyOn(api, 'run').mockResolvedValue({} as never)
  const store = storeWith([picture('a'), picture('b'), picture('c')], [], offered)
  store.set({
    runs: new Map([
      ['a', { node: 'a', state: 'running', kind: 'generate', progress: 0.5 }],
      ['c', { node: 'c', state: 'queued', kind: 'generate' }],
    ]),
  })
  runAll(store, ['a', 'b', 'c'], { select: none, lacking: none, prompt: none })
  await vi.waitFor(() => expect(run).toHaveBeenCalled())
  expect(run.mock.calls[0]?.[0]).toEqual(['b'])
})

const fresh = (id: string) => ({ ...picture(id), params: { ...picture(id).params, results: [] } })
const imported = (id: string) => ({
  ...picture(id),
  params: { ...picture(id).params, recipe: null, steps: [{ id: 's', on: true, kind: 'test.steps:cut', version: 1, settings: {} }] },
})

/** A new picture with no words, which its run skips. */
const wordless = (id: string) => {
  const p = fresh(id)
  return { ...p, params: { ...p.params, recipe: { ...p.params.recipe!, prompt: '' } } }
}

it.each([
  ['three new pictures, one generating', [fresh('a'), fresh('b'), fresh('c')], 'generate' as const, '生成中0/3'],
  [
    'three new pictures, one generating and one skipped as it cannot run',
    [fresh('a'), fresh('b'), wordless('c')],
    'generate' as const,
    '生成中0/2',
  ],
  [
    'two made pictures and an imported one running its edit steps',
    [picture('b'), picture('c'), imported('a')],
    'steps' as const,
    '生成中2/3',
  ],
])('the foot of %s counts the done ones of all and offers no run', async (_, nodes, kind, progress) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = storeWith(nodes as ReturnType<typeof picture>[], [], offered)
  store.set({ runs: new Map([['a', { node: 'a', state: 'running', kind, progress: 0.4 }]]) })
  const page = mount(
    runBar(
      store,
      nodes.map((n) => n.id),
    ),
  )
  await page.settle()
  expect({
    progress: page.text().includes(progress),
    runs: page.said().filter((b) => /^(全部(重新)?生成|生成 \d)/.test(b)),
    stop: page.said().includes('全部停止生成'),
  }).toEqual({ progress: true, runs: [], stop: true })
})

it('the panel says of a run under way only that its GPU is nearly full, as how far it is and what it costs stand on its card', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const store = storeWith([picture('n1')], [], offered)
  const run = { progress: 0.42, phase: '采样中', etaSeconds: 30, cost: { amount: 0.5, currency: 'CNY' } }
  const vram = { usedBytes: 23.5 * 2 ** 30, totalBytes: 24 * 2 ** 30 }
  store.set({ runs: new Map([['n1', { node: 'n1', state: 'running', kind: 'generate', ...run, vram }]]) })
  const tiers = new CardTiers()
  tiers.draw('n1', 320, 1, true)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }, tiers))
  await page.settle()
  const text = page.text()
  expect(['42%', '约 30 秒', '采样中', '约 ¥0.50', '显存 23.5'].filter((word) => text.includes(word))).toEqual(['显存 23.5'])
})

it('the bar over a card too small for its controls says how far its run is, what it costs and where else it may go, 更多参数 closed', async () => {
  const store = storeWith([picture('n1')], [], offered)
  const run = { node: 'n1', state: 'running', kind: 'generate', cost: { amount: 0.5, currency: 'CNY' } } as const
  const under = { ...run, progress: 0.42, phase: '采样中', etaSeconds: 30 }
  const instead = { to: 'fal', cost: { amount: 0.2, currency: 'CNY' }, places: {} }
  const waits = {
    ...run,
    kind: 'steps',
    progress: 0,
    step: { id: 's', index: 0, count: 1 },
    waits: { why: '正在启动引擎', instead },
  } as const
  store.set({ inspectorFolded: true, runs: new Map([['n1', under]]) })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const said = () =>
    ['采样中', '42%', '约 30 秒', '约 ¥0.50', '停止生成', '正在启动引擎', '改用 fal'].filter((word) => page.text().includes(word))
  const going = said()
  await page.settle(() => store.set({ runs: new Map([['n1', waits]]) }))
  expect({ going, waiting: said() }).toEqual({
    going: ['采样中', '42%', '约 30 秒', '约 ¥0.50', '停止生成'],
    waiting: ['约 ¥0.50', '停止生成', '正在启动引擎', '改用 fal'],
  })
})

it('the bar over what is selected is no wider than the room beside the tools', () => {
  const view = new View()
  const page = mount(null)
  const Element = document.createElement('div').constructor
  vi.stubGlobal('HTMLElement', Element)
  Object.defineProperty(Element.prototype, 'firstElementChild', {
    configurable: true,
    get(this: { childNodes: unknown[] }) {
      return this.childNodes[0]
    },
  })
  page.show(
    <SelectionToolbar
      view={view}
      box={() => ({ x: 0, y: 200, w: 300, h: 300 })}
      others={() => []}
      room={() => ({ x: 64, y: 56, w: 318, h: 700 })}
    >
      <b />
    </SelectionToolbar>,
  )
  Reflect.deleteProperty(Element.prototype, 'firstElementChild')
  expect(page.styleOf('toolbar2d-pill')?.maxWidth).toBe('318px')
})

it('重命名 in a group’s bar asks for its name', async () => {
  const store = storeWith([picture('a')])
  const page = mount(<FrameBar store={store} id="f" f={{ name: '海边', w: 400, h: 300, collapsed: false }} members={['a']} more={null} />)
  await page.click('重命名')
  expect(store.state.renameNode).toBe('f')
})

it('a picture whose run was held after a restart has a worded 继续 in its run button’s place that lets it go', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const going = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const store = storeWith([picture('n1')], [], offered)
  store.set({ runs: new Map([['n1', { node: 'n1', state: 'queued', kind: 'generate', paused: true }]]) })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  // Read out by its words, not by the label of an icon.
  const worded = page.said().includes('继续') && !page.tagged('button').some((b) => b['aria-label'] === '继续')
  await page.click('继续')
  expect({ worded, cancel: page.said().includes('取消'), continued: going.mock.calls }).toEqual({
    worded: true,
    cancel: true,
    continued: [[['n1']]],
  })
})

it('比例 of a size the model offers no preset of names its shape, its size in px in the tip', async () => {
  const page = mount(inspector(storeWith([picture('n1', made({ width: 1152, height: 896 }))]), { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect({
    shape: page.said().includes('9:7'),
    px: page.said().some((name) => name.includes('1152×896')),
    tip: page.tagged('button').some((b) => b['data-tip'] === '尺寸 1152 × 896'),
  }).toEqual({ shape: true, px: false, tip: true })
})

it('a failed run’s 状态 sends the person to the 模型库 searched for the picture’s model', async () => {
  const store = storeWith([picture('n1')], [], offered)
  // Only a page that may change the machine has the 模型库 to go to.
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  store.set({ runs: new Map([['n1', { node: 'n1', state: 'failed', kind: 'generate', message: '找不到模型文件：在「模型库」中检查' }]]) })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('模型库')
  expect(store.state.place).toEqual({ ...placeAt('models'), search: 'SDXL', from: CANVAS })
})

it('what several pictures lack is listed once, and 使用本机文件 puts it into all of them in one step', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(runBar(lacking(), ['a', 'b']))
  await page.settle()
  await page.click('缺 1 项')
  const swaps = page.said().includes('换成默认模型')
  await page.click('使用本机文件')
  expect({ swaps, sent: commandsOf(execute) }).toEqual({
    swaps: false,
    sent: [
      {
        command: 'image.setRecipes',
        args: {
          items: [
            { id: 'a', recipe: { model: 'm', refs: [] } },
            { id: 'b', recipe: { model: 'm', refs: [] } },
          ],
        },
      },
    ],
  })
})

it('全部重新生成 of pictures whose workflow its server’s owner declined changes no recipe, and offers 换成默认模型, which puts the default model into them', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const declined = {
    ...offered,
    models: [...offered.models, { ...offered.models[0], id: 'flow', name: '雨夜', approval: 'declined' }],
  } as unknown as BackendInfo
  const flow = made({ model: 'flow' })
  const page = mount(runBar(storeWith([picture('a', flow), picture('b', flow)], [], declined), ['a', 'b']))
  await page.settle()
  await page.click('全部重新生成')
  const clicked = execute.mock.calls.length
  await page.click('换成默认模型')
  const swapped = (id: string) => ({ id, recipe: expect.objectContaining({ model: 'm' }) })
  expect({ clicked, sent: commandsOf(execute) }).toEqual({
    clicked: 0,
    sent: [{ command: 'image.setRecipes', args: { items: [swapped('a'), swapped('b')] } }],
  })
})

it('a model nothing here offers, which several pictures lack, is listed once, and 换成默认模型 puts the default model into all of them in one step', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const gone = made({ model: 'old', refs: [{ kind: 'model', name: '旧模型' }] })
  const page = mount(runBar(storeWith([picture('a', gone), picture('b', gone)], [], offered), ['a', 'b']))
  await page.settle()
  await page.click('缺 1 项')
  await page.click('换成默认模型')
  const swapped = (id: string) => ({ id, recipe: expect.objectContaining({ model: 'm' }) })
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipes', args: { items: [swapped('a'), swapped('b')] } }])
})

it('a selected picture’s inspector shows its states, each opening the picture page at that state', async () => {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const step = { id: 's', on: true, kind: 'test.steps:instruct', version: 1, settings: {} }
  const node = picture('n1')
  const kind = {
    kind: 'editSteps',
    plugin: 'test.steps',
    id: 'instruct',
    enabled: true,
    data: { name: '按描述修改', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: {} },
  } as unknown as Contribution
  const store = storeWith([{ ...node, params: { ...node.params, steps: [step] } } as typeof node], [kind])
  const editStep = vi.fn()
  const page = mount(
    <Inspector
      store={store}
      inspected={{ kind: 'picture', id: 'n1' }}
      tiers={new CardTiers()}
      actions={actions}
      picks={{}}
      setPicks={none}
      sweep={none}
      editStep={editStep}
    />,
  )
  const state = page.said().find((name) => name.includes('按描述修改'))
  if (!state) throw new Error('The state card is missing')
  await page.click(state)
  expect(editStep.mock.calls).toEqual([['s']])
})

it.each([
  ['one that cannot run until it is set up says so', [{ id: 's', blocker: '尚未涂抹需要重绘的区域', costs: [] }], undefined, '待设置'],
  [
    'the one a run is on says so, and how far it has got only its card says',
    [],
    { node: 'n1', state: 'running', kind: 'steps', progress: 0.4, step: { id: 's', index: 0, count: 1 } } as const,
    '生成中',
  ],
])('a state in the inspector has the state its picture page card has: %s', async (_, checks, run, state) => {
  vi.spyOn(api, 'checkSteps').mockResolvedValue(checks)
  const step = { id: 's', on: true, kind: 'test.steps:inpaint', version: 1, settings: {} }
  const node = picture('n1')
  const kind = {
    kind: 'editSteps',
    plugin: 'test.steps',
    id: 'inpaint',
    enabled: true,
    data: { name: '局部重绘', hue: 0, version: 1, media: ['image'], needs: [], defaults: {}, settings: {} },
  } as unknown as Contribution
  const store = storeWith([{ ...node, params: { ...node.params, steps: [step] } } as typeof node], [kind])
  if (run) store.set({ runs: new Map([['n1', run]]) })
  const tiers = new CardTiers()
  tiers.draw('n1', 320, 1, true)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }, tiers))
  // The steps are checked a moment after the picture last changed.
  await page.settle(() => vi.advanceTimersByTime(200))
  // The card carries both the step name and its state. The state tag is drawn over its picture, before its name.
  expect(page.text()).toContain('局部重绘')
  expect(page.text()).toContain(state)
  expect(page.text()).not.toContain('40%')
})

/**
 * Picture `n1` of recipe `own`, showing its older result, made from `older` with `inputs`, beside its newest, made from
 * 海边的灯塔.
 */
function olderShown(own: string, inputs: Input[] = [], older = '雪山') {
  const node = picture('n1', made({ prompt: own }))
  const result = (seed: number, prompt: string, from: Input[] = []) => ({
    asset: `${String(seed).repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: made({ prompt }), inputs: from, seed },
  })
  const results = [result(8, older, inputs), result(7, '海边的灯塔')]
  return storeWith([{ ...node, params: { ...node.params, results, current: 0 } }])
}

it('the inspector opens another picture on a panel of its own, at its top, not where the last was scrolled to', () => {
  const store = storeWith([picture('n1'), picture('n2')])
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  const body = () => page.tagged('div').find((d) => d.class === 'inspector-body')
  const before = body()
  page.show(inspector(store, { kind: 'picture', id: 'n2' }))
  expect({ before: !!before, same: body() === before }).toEqual({ before: true, same: false })
})

/** A picture `n1` showed an older result made with as its reference, no longer joined to it. */
const gone: Input = { role: 'reference', node: 'n2', asset: `${'b'.repeat(64)}.png` }

it('a picture showing an older result made from other settings shows them under 这张的参数, marked where they differ from its own', () => {
  const page = mount(inspector(olderShown('海边的灯塔'), { kind: 'picture', id: 'n1' }))
  const marked = page.tagged('span').filter((a) => a.class?.split(' ').includes('differs'))
  expect({ shown: page.text().includes('这张的参数'), marked: marked.map((a) => a['data-tip']) }).toEqual({
    shown: true,
    marked: ['提示词不同'],
  })
})

it.each<[string, string, Input[], unknown[]]>([
  [
    'makes what differs its recipe in one step',
    '海边的灯塔',
    [],
    [{ command: 'image.setRecipe', args: { id: 'n1', recipe: { prompt: '雪山' } } }],
  ],
  ['is greyed while only an input it was made from differs, which is no part of its recipe', '雪山', [gone], []],
])('用这张的参数 of an older result a picture shows %s', async (_, own, inputs, sent) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(inspector(olderShown(own, inputs), { kind: 'picture', id: 'n1' }))
  await page.click('用这张的参数')
  expect(commandsOf(execute)).toEqual(sent)
})

it('an older result made from what the picture runs now, though another run made the newest, shows no 这张的参数', () => {
  const page = mount(inspector(olderShown('雪山'), { kind: 'picture', id: 'n1' }))
  expect(page.text()).not.toContain('这张的参数')
})

it('用这张的参数 leaves 这张的参数 in place, greyed, once they are the picture’s recipe, so nothing moves under the pointer', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const store = olderShown('海边的灯塔')
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.click('用这张的参数')
  const node = store.state.doc.nodes.n1!
  await page.settle(() =>
    store.set({ doc: { ...store.state.doc, nodes: { n1: { ...node, params: { ...node.params, recipe: made({ prompt: '雪山' }) } } } } }),
  )
  const use = page.tagged('button').find((b) => b.class === 'inspector-use')
  expect({ shown: page.text().includes('这张的参数'), greyed: use?.['data-tip'] }).toEqual({ shown: true, greyed: '已是这张的参数' })
})

/** What 这张的参数 on `page` says, and the tips of the VAE marked in it. */
const older = (page: ReturnType<typeof mount>) => ({
  text: page.text().split('这张的参数')[1] ?? '',
  vae: page
    .tagged('span')
    .flatMap((a) => (a.class?.split(' ').includes('differs') && a['data-tip']?.startsWith('VAE') ? [a['data-tip']] : [])),
})
/** Picture `n1` of recipe `own`, showing its result made from `recipe`, `more` what else its run recorded. */
const showing = (own: Partial<Recipe>, recipe: Partial<Recipe>, info = backend, more: object = {}) => {
  const node = picture('n1', made(own))
  const result = { asset: `${'c'.repeat(64)}.png`, width: 4, height: 3, made: { recipe: made(recipe), inputs: [], seed: 7, ...more } }
  return storeWith([{ ...node, params: { ...node.params, results: [result, ...node.params.results] } }], [], info)
}

it.each([
  ['the same as the picture’s own', 'vae-ft-mse', []],
  ['marked where it differs from the picture’s own', '', ['VAE：vae-ft-mse → 模型自带']],
])('an older result’s VAE reads as a value under its label, %s', (_, own, marks) => {
  const store = showing({ vae: own, prompt: '夜里的灯塔' }, { vae: 'vae-ft-mse' })
  const { text, vae } = older(mount(inspector(store, { kind: 'picture', id: 'n1' })))
  expect([text.includes('VAEvae-ft-mse'), vae]).toEqual([true, marks])
})

const VAE = `sha256:${'e'.repeat(64)}`
const vaeOffered = {
  ...offered,
  backends: [
    { ...offered.backends[0], offers: { vaes: [{ id: VAE, name: '清透' }], loras: [], samplers: [], schedulers: [], controls: [] } },
  ],
} as unknown as BackendInfo
it.each([
  ['as the backend of its model offers it', vaeOffered, [], undefined],
  ['as the model library has it', backend, [{ id: VAE, card: { name: '清透' }, copies: [] }], undefined],
  ['as the result made with it recorded it', backend, [], [{ kind: 'vae' as const, id: VAE, name: '清透' }]],
])(
  'an older result’s VAE reads by its name %s, never by its id, also where it differs from the picture’s own',
  (_, info, library, models) => {
    const provenance = models && { app: '0.1.0', backend: { id: 'a', plugin: 'p', version: '1.0.0' }, models }
    const store = showing({}, { vae: VAE }, info, provenance && { provenance })
    store.set({ models: { ...store.state.models, models: library as unknown as LibraryEntry[] } })
    const { text, vae } = older(mount(inspector(store, { kind: 'picture', id: 'n1' })))
    expect([text.includes('VAE清透'), text.includes('sha256:'), vae]).toEqual([true, false, ['VAE：清透 → 模型自带']])
  },
)

it('a disabled 这张的参数 names an input difference as well as a snippet difference', async () => {
  const node = picture('n1', made({ prompt: '猫' }))
  const result = {
    asset: `${'a'.repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: made({ prompt: '猫' }), ownPrompt: '猫', inputs: [], seed: 7 },
  }
  const newest = {
    ...result,
    asset: `${'b'.repeat(64)}.png`,
    made: {
      recipe: made({ prompt: '猫，水彩' }),
      ownPrompt: '猫',
      inputs: [{ node: 'source', role: 'init', asset: `${'a'.repeat(64)}.png` }],
      seed: 7,
    },
  }
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
  const source = picture('source')
  const edges = {
    text: { id: 'text', from: { node: 't', port: 'text' }, to: { node: 'n1', port: PROMPT } },
    input: { id: 'input', from: { node: 'source', port: 'image' }, to: { node: 'n1', port: 'init' } },
  }
  const current = { ...node, params: { ...node.params, results: [result, newest], current: 0 } }
  const store = storeWith([current, source, text as unknown as ReturnType<typeof picture>], [], backend, edges)
  const page = mount(
    inspector(store, {
      kind: 'picture',
      id: 'n1',
    }),
  )
  const use = page.tagged('button').find((button) => button.class === 'inspector-use')
  expect({ disabled: use?.disabled, tip: use?.['data-tip'] }).toEqual({ disabled: '', tip: '输入不同，需在画布上调整' })
})

it.each([
  ['its own prompt then, which the snippet still feeding it joins once', true, '猫，水彩', '猫', '猫，水彩'],
  ['the prompt it was made from, joined, once the snippet no longer feeds it', false, '猫，水彩', '猫', '猫，水彩'],
  ['its own prompt as it is, which the snippet joins, from a result that kept none', true, '水彩', undefined, '狗，水彩'],
])('用这张的参数 on an older result made with a snippet’s words runs the picture next from %s', async (_, fed, then, ownPrompt, next) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const own = made({ prompt: '狗' })
  const node = picture('n1', own)
  const older = {
    asset: `${'c'.repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: made({ prompt: then, steps: 12 }), ...(ownPrompt === undefined ? {} : { ownPrompt }), inputs: [], seed: 7 },
  }
  const results = [older, ...node.params.results]
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
  const edges = fed ? { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'n1', port: PROMPT } } } : {}
  const nodes = [{ ...node, params: { ...node.params, textMode: 'after', results } }, text as unknown as ReturnType<typeof picture>]
  const store = storeWith(nodes, [], backend, edges)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('用这张的参数')
  const sent = execute.mock.calls.map(([call]) => (call.args as { recipe: Partial<Recipe> }).recipe)
  expect(sent.map((patch) => runRecipe(store.state.doc, 'n1', { ...own, ...patch }).prompt)).toEqual([next])
})

it.each([
  ['marks it as the snippet’s when only the snippet’s words changed since', '猫', '油画', ['提示词片段不同']],
  ['marks it as its own when the picture’s own prompt changed since', '狗', '水彩', ['提示词不同']],
  ['marks it as both its own and the snippet’s when both changed since', '狗', '油画', ['提示词不同\n提示词片段不同']],
])('这张的参数 of a picture a snippet feeds compares its prompt by the picture’s own: it %s', (_, now, words, marks) => {
  const node = picture('n1', made({ prompt: now }))
  const result = (seed: number, prompt: string) => ({
    asset: `${String(seed).repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: made({ prompt }), ownPrompt: '猫', inputs: [], seed },
  })
  const results = [result(8, '猫，水彩'), result(7, '猫，油画')]
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: words } }
  const edges = { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'n1', port: PROMPT } } }
  const nodes = [
    { ...node, params: { ...node.params, textMode: 'after', results, current: 0 } },
    text as unknown as ReturnType<typeof picture>,
  ]
  const page = mount(inspector(storeWith(nodes, [], backend, edges), { kind: 'picture', id: 'n1' }))
  const marked = page.tagged('span').flatMap((a) => (a.class?.split(' ').includes('differs') ? [a['data-tip']] : []))
  expect({ shown: page.text().includes('这张的参数'), marked }).toEqual({ shown: true, marked: marks })
})

it.each<[string, TextMode, string, { prompt: string; ownPrompt?: string }]>([
  ['made before the snippet was connected', 'after', '猫', { prompt: '猫', ownPrompt: '猫' }],
  [
    'made before a snippet took the place of the picture’s own prompt, which changed since',
    'replace',
    '狗',
    { prompt: '猫', ownPrompt: '猫' },
  ],
  [
    'made while the snippet took the place of the picture’s own prompt, which changed after the snippet came to join it,',
    'after',
    '狗',
    { prompt: '水彩' },
  ],
])(
  '这张的参数 of an older result %s marks 提示词 as the snippet’s and greys 用这张的参数, saying the settings are the same',
  async (_, mode, own, older) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
    const node = picture('n1', made({ prompt: own }))
    const result = (seed: number, prompt: string, ownPrompt?: string) => ({
      asset: `${String(seed).repeat(64)}.png`,
      width: 4,
      height: 3,
      made: { recipe: made({ prompt }), ...(ownPrompt === undefined ? {} : { ownPrompt }), inputs: [], seed },
    })
    const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
    const edges = { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'n1', port: PROMPT } } }
    const nodes = [
      {
        ...node,
        params: {
          ...node.params,
          textMode: mode,
          results: [
            result(8, older.prompt, older.ownPrompt),
            // The newest, made with the line as it is.
            result(7, composePrompt(own, '水彩', mode), replacesOwn('水彩', mode) ? undefined : own),
          ],
          current: 0,
        },
      },
      text as unknown as ReturnType<typeof picture>,
    ]
    const page = mount(inspector(storeWith(nodes, [], backend, edges), { kind: 'picture', id: 'n1' }))
    await page.click('用这张的参数')
    const marked = page.tagged('span').flatMap((a) => (a.class?.split(' ').includes('differs') ? [a['data-tip']] : []))
    const use = page.tagged('button').find((b) => b.class === 'inspector-use')
    expect({ marked, tip: use?.['data-tip'], sent: execute.mock.calls }).toEqual({
      marked: ['提示词片段不同'],
      tip: '参数相同，差异在提示词片段',
      sent: [],
    })
  },
)

it('a picture that takes its description from a text lists that text among its inputs', async () => {
  const note = { id: 'note', type: TEXT, position: { x: 0, y: 0 }, params: { name: '雪景', text: '雪夜里的灯塔' } }
  const edge = { id: 'e', from: { node: 'note', port: 'text' }, to: { node: 'n1', port: PROMPT } }
  const store = storeWith([picture('n1'), note as unknown as ReturnType<typeof picture>], [], backend, { e: edge })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect({ listed: page.text().includes('雪景'), none: page.text().includes('没有输入') }).toEqual({ listed: true, none: false })
})

it('the inspector of a picture whose recipe changed since its result says why it is stale', async () => {
  const node = picture('n1', made({ steps: 10 }))
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, made: { recipe: made(), inputs: [], seed: 1 } }]
  const page = mount(inspector(storeWith([{ ...node, params: { ...node.params, results } }]), { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.text()).toContain('已改动：提示词或参数已更改')
})

/** Field `id` of plugin acme.style's recipe fields, at `order`, of a plugin turned on or off. */
const styleField = (id: string, field: object, order: number, enabled = true) =>
  ({ kind: 'recipeFields', plugin: 'acme.style', id, enabled, data: { title: id, field, order } }) as unknown as Contribution
const STYLE = {
  type: 'choice',
  title: '风格',
  options: [
    { value: 'ink', title: '水墨' },
    { value: 'oil', title: '油画' },
  ],
}
const CAPTION = { type: 'text', title: '题字', placeholder: '写题字' }
const GRAIN = { type: 'number', title: '颗粒', min: 0, max: 1, default: 0.2 }

/** Picture `n1` in the inspector, whose recipe holds acme.style's 风格 as 水墨, with that plugin's fields `fields`. */
function styled(fields: Contribution[]) {
  const node = picture('n1', made({ plugins: { 'acme.style': { style: 'ink' } } }))
  const store = storeWith([node], fields)
  store.set({ plugins: { plugins: [{ id: 'acme.style', name: '风格插件' }], problems: [] } as never })
  return mount(inspector(store, { kind: 'picture', id: 'n1' }))
}

it('a plugin’s recipe fields follow the app’s, under the plugin’s name, by their order, and set the recipe’s values', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = styled([styleField('grain', GRAIN, 2), styleField('style', STYLE, 1)])
  await page.settle()
  const said = page.said()
  const section = page.text().slice(page.text().indexOf('风格插件') + '风格插件'.length)
  await page.click('油画')
  expect([said.indexOf('对比模型') < said.indexOf('风格插件'), section.indexOf('风格') < section.indexOf('颗粒')]).toEqual([true, true])
  expect(commandsOf(execute)).toEqual([
    { command: 'image.setRecipe', args: { id: 'n1', recipe: { plugins: { 'acme.style': { style: 'oil' } } } } },
  ])
})

it('a plugin turned off keeps its values in the recipe, shown as missing with its name and not to be changed', async () => {
  const page = styled([styleField('style', STYLE, 1, false)])
  await page.settle()
  expect([page.text().includes('插件「风格插件」已停用'), page.text().includes('ink'), page.said().includes('水墨')]).toEqual([
    true,
    true,
    false,
  ])
})

/** The workflow 山水 of plugin acme.flow, with a field of each type, two of them under 画面, beside the model m. */
const flowing = {
  models: [
    {
      id: 'flow',
      name: '山水',
      tiers: [''],
      capabilities: ['text-to-image'],
      backend: 'local',
      fields: [
        { id: 'style', title: '风格', group: '画面', field: STYLE },
        { id: 'caption', title: '题字', group: '画面', field: CAPTION },
        { id: 'duration', title: '时长', field: { type: 'number', title: '时长', min: 1, max: 10, integer: true, default: 4 } },
        { id: 'grain', title: '颗粒', field: { type: 'boolean', title: '颗粒' } },
      ],
    },
    { id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image'], backend: 'local' },
  ],
  backends: [{ id: 'local', name: '本机', plugin: 'acme.flow', ready: true }],
  runsOn: {},
} as unknown as BackendInfo

it.each<[string, string, Contribution[], Partial<Recipe>]>([
  ['a plugin’s recipe field', 'acme.style', [styleField('caption', CAPTION, 1)], {}],
  ['a model’s own field', 'acme.flow', [], { model: 'flow' }],
])('words written in %s ask where someone else wrote others there meanwhile, and replace none', async (_, plugin, entries, recipe) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 2 } as never)
  const saying = (caption: string) => picture('n1', made({ ...recipe, plugins: { [plugin]: { caption } } }))
  const store = storeWith([saying('春')], entries, flowing)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.type('写题字', '夏')
  await page.settle(() => store.set({ doc: { nodes: { n1: saying('秋') }, edges: {} }, rev: 1 }))
  await page.settle(() => page.show(null))
  expect([execute.mock.calls, leftOfCards(store, ['n1'])]).toEqual([[], '「灯塔」：两边都改了'])
})

it.each<[string, Contribution[], BackendInfo, Partial<Recipe>, Partial<Recipe>]>([
  [
    'a plugin’s recipe field',
    [styleField('style', STYLE, 1)],
    backend,
    { plugins: { 'acme.style': { style: 'oil' } } },
    { plugins: { 'acme.style': { style: 'ink' } } },
  ],
  [
    'a model’s own field, such as a ComfyUI App’s input',
    [],
    flowing,
    {
      model: 'flow',
      plugins: { 'acme.flow': { style: 'oil' } },
      modelFields: { 'acme.flow': { style: { model: 'flow', title: '风格' } } },
    },
    {
      model: 'flow',
      plugins: { 'acme.flow': { style: 'ink' } },
      modelFields: { 'acme.flow': { style: { model: 'flow', title: '风格' } } },
    },
  ],
  [
    'the input a workflow marks while it takes only a prompt and a size',
    [],
    { ...flowing, models: [{ ...flowing.models[0], takes: ['prompt', 'size'] }] } as unknown as BackendInfo,
    {
      model: 'flow',
      plugins: { 'acme.flow': { style: 'oil' } },
      modelFields: { 'acme.flow': { style: { model: 'flow', title: '风格' } } },
    },
    {
      model: 'flow',
      plugins: { 'acme.flow': { style: 'ink' } },
      modelFields: { 'acme.flow': { style: { model: 'flow', title: '风格' } } },
    },
  ],
])(
  'an older result made with another value of %s is marked by the field’s title, and 用这张的参数 sets that value alone back',
  async (_, entries, info, then, now) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
    const node = picture('n1', made(now))
    const result = (seed: number, change: Partial<Recipe>) => ({
      asset: `${String(seed).repeat(64)}.png`,
      width: 4,
      height: 3,
      made: { recipe: made(change), inputs: [], seed },
    })
    const results = [result(8, then), result(7, now)]
    const store = storeWith([{ ...node, params: { ...node.params, results, current: 0 } }], entries, info)
    const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
    const marked = page.tagged('span').flatMap((a) => (a.class?.split(' ').includes('differs') ? [a['data-tip']] : []))
    await page.click('用这张的参数')
    expect({ marked, sent: commandsOf(execute) }).toEqual({
      marked: ['风格：油画 → 水墨'],
      sent: [{ command: 'image.setRecipe', args: { id: 'n1', recipe: { plugins: then.plugins } } }],
    })
  },
)

it('这张的参数 of a workflow that takes only a prompt and a size shows and marks only those, beside its model and where it ran', () => {
  const info = { ...flowing, models: [{ ...flowing.models[0], takes: ['prompt', 'size'] }] } as unknown as BackendInfo
  const then = made({ model: 'flow', prompt: '雪山', negative: '文字', shift: 3 })
  const now = made({ model: 'flow', prompt: '海边的灯塔', negative: '', shift: 5, width: 768, height: 512 })
  const result = (seed: number, recipe: Recipe) => ({
    asset: `${String(seed).repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe, inputs: [], seed },
  })
  const node = picture('n1', now)
  const store = storeWith([{ ...node, params: { ...node.params, results: [result(8, then), result(7, now)], current: 0 } }], [], info)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  const text = page.text()
  const marked = page.tagged('span').flatMap((a) => (a.class?.split(' ').includes('differs') ? [a['data-tip']] : []))
  expect({ shown: text.slice(text.indexOf('这张的参数') + '这张的参数'.length, text.indexOf('用这张的参数')), marked }).toEqual({
    shown: '提示词雪山模型山水运行于未记录尺寸512 × 384',
    marked: ['提示词不同', '尺寸：512×384 → 768×512'],
  })
})

/** Picture `n1` of `recipe` in the inspector, with 山水 offered and its plugin turned on. */
function flowed(recipe: Partial<Recipe>) {
  const store = storeWith([picture('n1', made(recipe))], [], flowing)
  store.set({ plugins: { plugins: [{ id: 'acme.flow', name: '流程插件', enabled: true, state: 'active' }], problems: [] } as never })
  return { store, page: mount(inspector(store, { kind: 'picture', id: 'n1' })) }
}

it('a model’s fields show in their own section of the inspector', async () => {
  const { page } = flowed({ model: 'flow' })
  await page.settle()
  const said = page.said()
  // The model chip in 模型设置 says its name too; the section's is the last.
  const section = said.lastIndexOf('山水')
  expect({
    order: said.indexOf('输出') < section && section < said.indexOf('对比模型'),
    controls: ['水墨', '油画', '开', '关'].every((b) => said.includes(b)) && ['题字', '时长'].every((t) => page.text().includes(t)),
    headings: page.headings(),
    plugin: page.text().includes('流程插件'),
  }).toEqual({ order: true, controls: true, headings: ['画面'], plugin: false })
})

it('changing a model field is one undoable step', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { page } = flowed({ model: 'flow' })
  await page.settle()
  await page.click('油画')
  expect(commandsOf(execute)).toEqual([
    {
      command: 'image.setRecipe',
      args: {
        id: 'n1',
        recipe: {
          plugins: { 'acme.flow': { style: 'oil' } },
          modelFields: { 'acme.flow': { style: { model: 'flow', title: '风格' } } },
        },
      },
    },
  ])
})

it('switching models keeps the other model’s field values hidden', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const kept = { plugins: { 'acme.flow': { style: 'oil' } } }
  const { store, page } = flowed({ model: 'm', ...kept })
  await page.settle()
  const hidden = !page.said().includes('油画') && !page.text().includes('oil')
  await page.settle(() => store.set({ doc: { nodes: { n1: picture('n1', made({ model: 'flow', ...kept })) }, edges: {} } }))
  // 油画 is the value already, so a click on it changes nothing.
  await page.click('油画')
  expect({ hidden, shown: page.said().includes('油画'), sent: execute.mock.calls }).toEqual({ hidden: true, shown: true, sent: [] })
})

it('a value for a field the model no longer has counts as missing and can be removed', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const gone = {
    plugins: { 'acme.flow': { '9.seed': 7 } },
    modelFields: { 'acme.flow': { '9.seed': { model: 'flow', title: '第二种子' } } },
  }
  const { page } = flowed({ model: 'flow', ...gone })
  await page.settle()
  await page.click('缺 1 项')
  const row = page.text().includes('缺少：工作流已没有输入「第二种子」')
  await page.click('移除')
  expect({ row, sent: commandsOf(execute) }).toEqual({
    row: true,
    sent: [{ command: 'image.setRecipe', args: { id: 'n1', recipe: { plugins: { 'acme.flow': {} }, modelFields: { 'acme.flow': {} } } } }],
  })
})

it('a model field’s value out of its range says so in the field’s words and keeps the picture from running', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const { page } = flowed({ model: 'flow', plugins: { 'acme.flow': { duration: 20 } } })
  await page.settle()
  expect([page.text().includes('「时长」不能大于 10'), page.said().includes('再来一张不支持')]).toEqual([true, true])
})

it('a value set for another model’s field of the same id is unset for this model, so neither checked nor blocking', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const { page } = flowed({
    model: 'flow',
    plugins: { 'acme.flow': { duration: 20 } },
    modelFields: { 'acme.flow': { duration: { model: 'm', title: '时长' } } },
  })
  await page.settle()
  expect([page.text().includes('不能大于'), page.said().includes('再来一张不支持')]).toEqual([false, false])
})

it('高级 shows the recipe’s sampler and scheduler for a model no backend here offers, as one not installed', async () => {
  const recipe = made({ model: 'sdxl', sampler: 'dpmpp_2m', scheduler: 'karras' })
  const store = storeWith([picture('n1', recipe)], [], offered)
  store.set({ preferences: { ...store.state.preferences, advanced: true } })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(['dpmpp_2m', 'karras'].filter((value) => page.said().includes(value))).toEqual(['dpmpp_2m', 'karras'])
})

it('对比参数’s model menu lists each model once, however many places offer it, its 质量 a chip, the picture’s own checked', async () => {
  const model = (id: string, name: string, tiers: string[], backend: string) => ({
    id,
    name,
    tiers,
    capabilities: ['text-to-image'],
    backend,
  })
  const info = {
    models: [
      model('sft', 'MOSS-Image SFT', ['reference', 'high'], 'a'),
      model('sft', 'MOSS-Image SFT', ['reference', 'high'], 'b'),
      model('kontext', 'FLUX.1 Kontext', [''], 'b'),
      model('kontext', 'FLUX.1 Kontext', [''], 'c'),
    ],
    backends: ['a', 'b', 'c'].map((id) => ({ id, name: id, ready: true, offers: engine })),
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = made({ model: 'sft', tier: 'high' })
  const store = storeWith([picture('n1', recipe)], [], info)
  const page = mount(<SweepFields store={store} id="n1" recipe={recipe} backend={info} roles={[]} create={none} />)
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('模型')
  await page.click('1 个模型')
  const rows = page.tagged('button').flatMap((b) => (b.role === 'menuitemcheckbox' ? [String(b['aria-checked'])] : []))
  expect({ rows, said: page.said().filter((name) => /SFT|Kontext/.test(name)) }).toEqual({
    rows: ['true', 'false'],
    said: ['MOSS-Image SFT高✓', 'FLUX.1 Kontext+'],
  })
})

it('对比参数’s 质量 axis greys the levels the picture’s model does not have, says why, and a click does not add one', async () => {
  const info = {
    models: [{ id: 'base', name: 'MOSS-Image Base', tiers: ['reference', 'high'], capabilities: ['text-to-image'], backend: 'a' }],
    backends: [{ id: 'a', name: '本机', ready: true, offers: engine }],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = made({ model: 'base', tier: 'high' })
  const store = storeWith([picture('n1', recipe)], [], info)
  const page = mount(<SweepFields store={store} id="n1" recipe={recipe} backend={info} roles={[]} create={none} />)
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('质量')
  await page.click('1 个质量')
  await page.click('极速不支持+')
  const rows = page
    .tagged('button')
    .flatMap((b) => (b.role === 'menuitemcheckbox' ? [[String(b['aria-checked']), b['aria-disabled'] ?? '', b['data-tip'] ?? '']] : []))
  const why = (level: string) => `不支持：MOSS-Image Base 没有质量「${level}」`
  expect(rows).toEqual([
    ['false', 'true', why('极速')],
    ['false', 'true', why('标准')],
    ['true', '', ''],
    ['false', '', ''],
  ])
})

it('对比参数’s model menu greys a model whose platform has no key, says 需密钥, and a click does not add it', async () => {
  const info = {
    models: [
      { id: 'm', name: 'SDXL', tiers: [''], capabilities: ['text-to-image'], backend: 'a' },
      { id: 'pro', name: 'FLUX.2 [pro]', tiers: [''], capabilities: ['text-to-image'], backend: 'bfl' },
    ],
    backends: [
      { id: 'a', name: '本机', ready: true, offers: engine },
      { id: 'bfl', name: 'Black Forest Labs', ready: true, cloud: true, missing: 'API 密钥', offers },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = made()
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)], [], info)} id="n1" recipe={recipe} backend={info} roles={[]} create={none} />,
  )
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('模型')
  await page.click('1 个模型')
  await page.click(page.said().find((name) => name.startsWith('FLUX.2 [pro]')) ?? '')
  const rows = page
    .tagged('button')
    .flatMap((b) => (b.role === 'menuitemcheckbox' ? [[String(b['aria-checked']), b['aria-disabled'] ?? '', b['data-tip'] ?? '']] : []))
  expect(rows).toEqual([
    ['true', '', ''],
    ['false', 'true', '需密钥：「Black Forest Labs」未填写密钥'],
  ])
})

/** Model `m` of backend 本机, which offers it the LoRAs `loras`. */
const offering = (loras: { id: string; name: string }[]) =>
  ({ ...three, backends: [{ id: 'a', name: '本机', ready: true, offers: { ...offers, loras } }] }) as unknown as BackendInfo

it.each([
  ['not for a model offered none, in a recipe that uses none', [], [], false],
  ['for a model offered one', [{ id: 'film', name: '胶片' }], [], true],
  ['for a recipe that uses one its model is not offered', [], [{ id: 'film', strength: 0.8 }], true],
])('the inspector has a LoRA section only where it applies: %s', async (_, loras, used, shown) => {
  const store = storeWith([picture('n1', made({ loras: used }))], [], offering(loras))
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.said().includes('LoRA')).toBe(shown)
})

it.each([
  ['a cloud platform’s, offered no VAE or sampler, has neither', offers, false],
  [
    'a local one, offered both, has both',
    { ...offers, vaes: [{ id: 'ft-mse', name: 'vae-ft-mse' }], samplers: ['euler'], schedulers: ['normal'] },
    true,
  ],
])(
  'the inspector shows the sampler and the VAE only where the model is offered them, and the seed both take: %s',
  async (_, given, taken) => {
    const info = { ...three, backends: [{ id: 'a', name: '本机', ready: true, offers: given }] } as unknown as BackendInfo
    const store = storeWith([picture('n1')], [], info)
    // 高级, which holds them, opened as the person left it.
    store.set({ preferences: { ...store.state.preferences, advanced: true } })
    const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
    await page.settle()
    const text = page.text()
    expect({ sampler: text.includes('采样器'), vae: text.includes('VAE'), seed: text.includes('种子') }).toEqual({
      sampler: taken,
      vae: taken,
      seed: true,
    })
  },
)

it('对比参数 opens one form from the inspector header and leaves the model comparison independent', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 2 })
  const store = storeWith([picture('n1', made({ count: 3 }))], [], three)
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.saidIn('inspector-head')).toContain('对比参数')
  expect(page.said()).not.toContain('生成网格')
  await page.click('对比参数')
  expect(page.said()).not.toContain('不对比')
  expect(page.text()).toContain('每种组合生成 3 张')
  expect(page.text()).toContain('数值越大，画面通常越贴近提示词')
  await page.type('横轴的值', '3，5')
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text()).toContain('2 × 1 × 3 = 6 张')
  expect(page.text()).toContain('免费')
  await page.click('对比模型')
  expect(page.said()).toContain('不对比')
  expect(page.said().filter((name) => name === '对比参数' || name === '生成网格')).toEqual(['对比参数', '生成网格'])
  expect(page.valueOf('横轴的值')).toBe('3，5')
  await page.click('对比参数')
  expect(page.said()).not.toContain('生成网格')
  expect(page.said()).toContain('不对比')
})

it.each(['edit', 'run'])('withdraws the comparison form when the page loses %s permission', async (missing) => {
  const store = storeWith([picture('n1')])
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.click('对比参数')
  expect(page.said()).toContain('生成网格')
  await page.settle(() =>
    store.set({ principal: { ...store.state.principal, scopes: missing === 'edit' ? ['view', 'run'] : ['view', 'edit'] } }),
  )
  expect(page.said()).not.toContain('对比参数')
  expect(page.said()).not.toContain('生成网格')
})

it('the 对比参数… command brings the form into view without unfolding any other section', async () => {
  const store = storeWith([picture('n1')])
  store.set({ inspectorFolded: true, foldedSections: ['提示词', '对比与网格'] })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const before = page.text().includes('横轴')
  const { handlers } = keyHandlers({
    store,
    scene: { solo: 'n1', byId: new Map([['n1', { p: readImage(picture('n1')) }]]) },
  } as unknown as Parameters<typeof keyHandlers>[0])
  await page.settle(() => handlers.sweep({} as KeyboardEvent))
  expect(page.said()).not.toContain('不对比')
  expect(store.state.foldedSections).toEqual(['提示词', '对比与网格'])
  expect({ before, after: page.text().includes('横轴'), scrolled: page.scrolled().length }).toEqual({
    before: false,
    after: true,
    scrolled: 1,
  })
})

it.each<[string, ReturnType<typeof storyOf>, string]>([
  ['that says what its shot does follow it too', storyOf('s3', '船靠岸'), ''],
  ['whose shot was taken out say what that said last', storyOf('s4', ''), '船靠岸'],
])('the cells 生成网格 makes of a card %s', async (_, story, prompt) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 5 })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, rev: 1, result: { ids: ['f', 'a', 'b'] } })
  const card = picture('n1', made({ prompt }))
  const followed = { recipe: made({ prompt: '船离岸' }), inputs: [], seed: 1, followed: '船离岸' }
  const params = { ...card.params, shotId: 's3', results: card.params.results.map((r) => ({ ...r, made: followed })) }
  const store = storeWith([{ ...card, params }], [], three)
  // At the revision the tests before left the kernel at, so the grid, which waits to be caught up, does not wait.
  store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...story } }, rev: 1, sweeping: 'n1' })
  const page = mount(
    <Inspector
      {...{ store, tiers: new CardTiers(), actions, picks: {}, setPicks: none, deselect: none }}
      inspected={{ kind: 'picture', id: 'n1' }}
      sweep={(id, cells, title) => void createSweep(store, id, cells, title, () => true)}
    />,
  )
  await page.settle()
  await page.type('横轴的值', '3, 5')
  const answer = Promise.withResolvers<{ grant?: string }>()
  run.mockReturnValueOnce(answer.promise)
  await page.click('生成网格')
  expect(gridButton(page)).toMatchObject({ disabled: '' })
  expect(page.text()).toContain('生成中')
  await page.settle(() => answer.resolve({}))
  expect(page.text()).toContain('生成网格')
  const { nodes } = execute.mock.calls[0]?.[0].args as { nodes: ReturnType<typeof picture>[] }
  expect({
    weighed: run.mock.calls[0]?.[1]?.planned?.map(({ recipe }) => recipe.prompt),
    kept: nodes.filter((n) => n.type === IMAGE).map((n) => n.params.recipe.prompt),
  }).toEqual({ weighed: ['船靠岸', '船靠岸'], kept: [prompt, prompt] })
})

/** An element of the fake page, as a ref hands it over. */
interface Drawn {
  attrs: Record<string, string>
  childNodes: Drawn[]
  textContent: string
}

it('no section of a picture’s inspector is named as one of its own fields is', async () => {
  const store = storeWith([picture('n1', made({ output: 'video' }))])
  store.set({ foldedSections: [] })
  let root: Drawn | null = null
  const page = mount(<div ref={(el) => void (root = el as unknown as Drawn)}>{inspector(store, { kind: 'picture', id: 'n1' })}</div>)
  await page.settle()
  const all = (n: Drawn): Drawn[] => [n, ...n.childNodes.flatMap(all)]
  const classed = (n: Drawn, name: string) => all(n).filter((c) => c.attrs.class?.split(' ').includes(name))
  const sections = (root ? classed(root, 'inspector-section') : []).map((s) => ({
    name: classed(s, 'inspector-section-name')[0]?.textContent ?? '',
    fields: classed(s, 'label').map((l) => l.textContent),
  }))
  expect({
    fields: sections.flatMap((s) => s.fields).length > 6,
    repeated: sections.filter((s) => s.fields.includes(s.name)).map((s) => s.name),
  }).toEqual({ fields: true, repeated: [] })
})

it('结果 shows how the current result was made, each a label over its value: its seed, its time and its cost, and what it did not follow', async () => {
  const result = (seed: number, ms: number, amount: number, note?: string) => ({
    asset: `${String(seed % 10).repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: made(), inputs: [], seed, ms, cost: { amount, currency: 'USD' }, ...(note ? { note } : {}) },
  })
  const node = picture('n1')
  const params = { ...node.params, results: [result(7, 3000, 0.2, '旧说明'), result(42, 8000, 0.1, 'ControlNet 没有生效')], current: 1 }
  const page = mount(inspector(storeWith([{ ...node, params }]), { kind: 'picture', id: 'n1' }))
  await page.settle()
  const says = (texts: string[]) => texts.filter((text) => page.text().includes(text))
  expect(says(['种子42', '用时8.0 秒', '花费US$0.10', 'ControlNet 没有生效', '种子7', '旧说明'])).toEqual([
    '种子42',
    '用时8.0 秒',
    '花费US$0.10',
    'ControlNet 没有生效',
  ])
})

it.each([
  ['free on this machine', {}, '花费免费'],
  ['价格未知 at a platform that names no price, as its estimate says', { cloud: true }, '花费价格未知'],
])('结果 says a result that recorded no cost was %s', async (_, place, said) => {
  const provenance = { app: '1', backend: { id: 'a', plugin: 'p', version: '1' }, models: [] }
  const result = { asset: `${'1'.repeat(64)}.png`, width: 4, height: 3, made: { recipe: made(), inputs: [], provenance } }
  const node = picture('n1')
  const info = { ...offered, backends: [{ ...offered.backends[0], ...place }] } as BackendInfo
  const page = mount(
    inspector(storeWith([{ ...node, params: { ...node.params, results: [result] } }], [], info), { kind: 'picture', id: 'n1' }),
  )
  await page.settle()
  expect(page.text()).toContain(said)
})

it.each([
  ['none of them for a model offered nothing that names no VAE', {}, made(), []],
  ['its steps for a model that declares their range', { limits: { steps: { min: 1, max: 8 } } }, made(), ['步数']],
  ['its VAE for a recipe that names one', {}, made({ vae: 'ft-mse' }), ['VAE']],
])('an older result’s 这张的参数 from a cloud platform lists only the settings its model took: %s', (_, own, recipe, listed) => {
  const info = {
    models: [{ ...textToImage, id: 'm', name: 'FLUX.2 [pro]', backend: 'bfl', ...own }],
    backends: [{ id: 'bfl', name: 'Black Forest Labs', ready: true, cloud: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
  const { text } = older(mount(inspector(showing({ prompt: '夜里的灯塔' }, recipe, info), { kind: 'picture', id: 'n1' })))
  expect(['采样器', '调度器', 'VAE', '步数', 'CFG'].filter((label) => text.includes(label))).toEqual(listed)
})

/** The app's 提交内容 section, as the contributions index lists it. */
const flow = {
  plugin: APP,
  version: '',
  enabled: true,
  builtIn: true,
  kind: 'detailSections',
  id: 'flow',
  data: { title: '提交内容' },
} as Contribution

it('提交内容 and 对比模型 start folded, and 提交内容 asks the kernel nothing until it is unfolded', async () => {
  const pipeline = vi.spyOn(api, 'pipeline').mockReturnValue(new Promise(() => undefined))
  const page = mount(inspector(storeWith([picture('n1')], [flow]), { kind: 'picture', id: 'n1' }))
  await page.settle()
  const folded = { asked: pipeline.mock.calls.length, models: page.said().includes('不对比'), grid: page.said().includes('生成网格') }
  await page.click('提交内容')
  expect([folded, pipeline.mock.calls.length]).toEqual([{ asked: 0, models: false, grid: false }, 1])
})

it('the sections folded and unfolded stay so after a restart, as the device keeps them', async () => {
  const kept = new Map<string, string>()
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  const before = storeWith([picture('n1')])
  keepFolds(before, storage)
  const page = mount(inspector(before, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('输出')
  await page.click('对比模型')
  const after = storeWith([picture('n1')])
  keepFolds(after, storage)
  page.show(inspector(after, { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect({ output: page.text().includes('比例'), models: page.said().includes('不对比') }).toEqual({ output: false, models: true })
})

it.each([
  ['cannot be made when none of its cells can run', () => true, { made: false, says: false }],
  ['is made when some cells can run, and says how many cannot', (model: string) => model === 'n', { made: true, says: true }],
])('a sweep across models %s', async (_, refuses, outcome) => {
  vi.spyOn(api, 'check').mockImplementation((_id: string, recipe?: { model: string }) =>
    Promise.resolve(refuses(recipe?.model ?? 'm') ? { ok: false, reason: '缺少文件' } : { ok: true, seconds: 5 }),
  )
  const recipe = made()
  const store = storeWith([picture('n1', recipe)], [], three)
  const page = mount(<SweepFields store={store} id="n1" recipe={recipe} backend={three} roles={[]} create={none} />)
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('模型')
  await page.click('1 个模型')
  await page.click('Flux+')
  await page.settle(() => vi.advanceTimersByTime(400))
  const grid = page.tagged('button').find((b) => b.class === 'chip' && !('aria-expanded' in b) && 'disabled' in b)
  expect({ made: grid === undefined, says: page.text().includes('缺 1 项') }).toEqual(outcome)
})

it('a sweep’s time counts each cell at the picture’s 数量, and says it is only a floor when a cell tells none', async () => {
  vi.spyOn(api, 'check').mockImplementation((_id: string, recipe?: { model: string }) =>
    Promise.resolve(recipe?.model === 'n' ? { ok: true } : { ok: true, seconds: 5 }),
  )
  const recipe = made({ count: 2 })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)], [], three)} id="n1" recipe={recipe} backend={three} roles={[]} create={none} />,
  )
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('模型')
  await page.click('1 个模型')
  await page.click('Flux+')
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text()).toContain('至少 10 秒')
})

const cny = (amount: number) => ({ cost: { amount, currency: 'CNY' } })
/** `three` on a platform, which may charge whether or not it says what. */
const platform = { ...three, backends: three.backends.map((b) => ({ ...b, cloud: true })) } as BackendInfo
/** What the server charges a member for its engine, by the hour. */
const byHour = { rate: { amount: 2, currency: 'CNY' } }
const onServer = {
  models: three.models.map((m) => ({ ...m, prices: [{ tier: '', per: 'hour', ...byHour.rate }] })),
  backends: three.backends.map((b) => ({ ...b, machine: SERVER_MACHINE })),
  runsOn: {},
} as unknown as BackendInfo
it.each<[string, BackendInfo, Record<'m' | 'n', JobCheck> | null, string, object[]]>([
  ['a free local run only after both checks answer', three, { m: { ok: true }, n: { ok: true } }, '免费', [{}, {}]],
  [
    'what each costs, by the check of its model',
    platform,
    { m: { ok: true, ...cny(0.1) }, n: { ok: true, ...cny(0.5) } },
    '预计花费 ¥1.20',
    [cny(0.2), cny(1)],
  ],
  ['no price while a check has yet to answer, which 花费未知 says', platform, null, '花费未知', []],
  [
    'no price where a platform names none of one, which 花费未知 says too',
    platform,
    { m: { ok: true, ...cny(0.1) }, n: { ok: true } },
    '花费未知',
    [],
  ],
  [
    'the rate of the server’s GPU, which it says to a member',
    onServer,
    { m: { ok: true, ...byHour }, n: { ok: true, ...byHour } },
    '¥2.00/显卡小时',
    ['m', 'n'].map((model) => ({ hourly: { ...byHour, card: expect.objectContaining({ model, count: 2 }) as unknown } })),
  ],
])('the grid’s form hands over with its cells %s', async (_, info, checks, says, prices) => {
  vi.spyOn(api, 'check').mockImplementation((_id: string, recipe?: { model: string }) =>
    checks ? Promise.resolve(checks[recipe?.model === 'n' ? 'n' : 'm']) : new Promise(() => undefined),
  )
  const recipe = made({ count: 2 })
  const create = vi.fn()
  const store = storeWith([picture('n1', recipe)], [], info)
  store.set({ server: { name: '机房', role: 'member' }, serverState: { online: true, view: null, ...byHour } })
  const page = mount(<SweepFields store={store} id="n1" recipe={recipe} backend={info} roles={[]} create={create} />)
  await page.settle()
  for (const label of ['提示词强度（CFG）', '模型', '1 个模型', 'Flux+']) await page.click(label)
  expect(page.text()).toContain('花费未知')
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text()).toContain('2 × 1 × 2 = 4 张')
  expect(create).not.toHaveBeenCalled()
  await page.click('生成网格')
  const handed = (create.mock.lastCall?.[2] as unknown[]).filter((price) => price !== undefined)
  expect({ says: page.text().includes(says), handed }).toEqual({ says: true, handed: prices })
})

it('the run button of a picture that lacks 2 of its 4 says what those and a whole copy with another model cost, and carries each', async () => {
  vi.spyOn(api, 'check').mockImplementation((_id: string, recipe?: { model: string }) =>
    Promise.resolve({ ok: true, ...cny(recipe?.model === 'n' ? 0.5 : 0.1) }),
  )
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const store = storeWith([picture('n1', made({ count: 4 }))], [], platform)
  const failed = { node: 'n1', state: 'failed', kind: 'generate', message: '连接中断', partial: { made: 2, of: 4 } } as const
  store.set({ rev: 1, runs: new Map([['n1', failed]]) })
  const others = [{ model: 'n', tier: '' }]
  const page = mount(<RunOne {...{ store, tiers: new CardTiers(), actions, id: 'n1', also: others }} />)
  await page.settle(() => vi.advanceTimersByTime(400))
  await page.settle(() => void runWithModels(store, 'n1', others))
  const [, options] = run.mock.calls[0] ?? []
  expect({
    says: page.text().includes('¥2.20'),
    prices: options?.prices,
    copies: options?.planned?.map((p) => p.price),
  }).toEqual({ says: true, prices: { n1: cny(0.2) }, copies: [cny(2)] })
})

it('对比参数’s 纵轴 menu greys the kind the 横轴 has, saying it is used there', async () => {
  const recipe = made()
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)])} id="n1" recipe={recipe} backend={backend} roles={[]} create={none} />,
  )
  await page.settle()
  await page.click('无')
  // The menu's options only: 生成网格 waits too, for the 横轴's values.
  const options = page.tagged('button').filter((b) => b.role === 'menuitemradio')
  expect({ greyed: options.filter((b) => b['aria-disabled']).length, said: page.text().includes('提示词强度（CFG）已用于横轴') }).toEqual({
    greyed: 1,
    said: true,
  })
})

it('对比参数 on a platform’s model offers only what the model takes, 种子 first, so no CFG grid of the same paid run', async () => {
  const cloud = {
    models: [{ ...textToImage, id: 'c', name: '映射模型', backend: 'p' }],
    backends: [{ id: 'p', name: '映射云', ready: true, cloud: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = made({ model: 'c' })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)], [], cloud)} id="n1" recipe={recipe} backend={cloud} roles={[]} create={none} />,
  )
  await page.settle()
  await page.click('种子')
  const roles = page.tagged('button').map((b) => b.role)
  expect(page.said().filter((_, i) => roles[i] === 'menuitemradio')).toEqual(['种子✓', '模型', '质量', '提示词'])
})

it.each([
  ['with no words is held back for that, not as one that lacks a file', '', { says: true, held: true }],
  ['with words is made', '渡轮', { says: false, held: false }],
])('the grid of a picture %s', async (_, prompt, expected) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const recipe = made({ prompt })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)], [], three)} id="n1" recipe={recipe} backend={three} roles={[]} create={none} />,
  )
  await page.settle()
  await page.type('横轴的值', '3, 5')
  const [text, held] = [page.text(), 'disabled' in (gridButton(page) ?? {})]
  expect({ says: text.includes('还没有提示词'), held, lacks: /缺 \d 项|无法生成/.test(text) }).toEqual({ ...expected, lacks: false })
})

it('a sweep of a video counts its cells in 段', async () => {
  const recipe = made({ output: 'video' })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)])} id="n1" recipe={recipe} backend={backend} roles={[]} create={none} />,
  )
  await page.settle()
  await page.type('横轴的值', '3, 5')
  expect(page.text()).toContain('2 段')
})

/** The 生成网格 button's attributes: the chip that opens no menu. */
const gridButton = (page: ReturnType<typeof mount>) => page.tagged('button').find((b) => b.class === 'chip' && !('aria-expanded' in b))

it.each<[string, string[]]>([
  ['a fresh CFG axis', []],
  ['质量 picked as 横轴, its one level the recipe’s own', ['提示词强度（CFG）', '质量']],
])('%s waits for its values without an error, 生成网格 off with what is left to set', async (_, clicks) => {
  const recipe = made({ tier: 'high' })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)])} id="n1" recipe={recipe} backend={backend} roles={[]} create={none} />,
  )
  await page.settle()
  for (const label of clicks) await page.click(label)
  const grid = gridButton(page)
  expect({
    bad: page.tagged('span').some((s) => s.class?.split(' ').includes('bad')),
    off: grid?.['aria-disabled'],
    tip: grid?.['data-tip'],
  }).toEqual({ bad: false, off: 'true', tip: '待设置：至少选两个值，输入时用逗号隔开' })
})

it('a sweep counts each cell at the picture’s 数量', async () => {
  const recipe = made({ count: 3 })
  const page = mount(
    <SweepFields store={storeWith([picture('n1', recipe)])} id="n1" recipe={recipe} backend={backend} roles={[]} create={none} />,
  )
  await page.settle()
  await page.type('横轴的值', '3, 5')
  expect(page.text()).toContain('2 × 1 × 3 = 6 张')
})

/** Base has 质量 最高 and 高, Half only 高, Lite only 极速. */
const leveled = {
  models: [
    { ...textToImage, id: 'base', name: 'Base', tiers: ['reference', 'high'] },
    { ...textToImage, id: 'half', name: 'Half', tiers: ['high'] },
    { ...textToImage, id: 'lite', name: 'Lite', tiers: ['turbo'] },
  ],
  backends: [{ id: 'a', name: '本机', ready: true, offers: engine }],
  runsOn: {},
} as unknown as BackendInfo

it('offers the supported reference tier after a quality conflict without resubmitting the run', async () => {
  const store = storeWith([picture('n1', made({ model: 'base', tier: 'high' }))], [], leveled)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  store.set({
    runs: new Map([['n1', { node: 'n1', state: 'failed', kind: 'generate', code: 'incompatible_tier', message: '当前模型不支持此质量' }]]),
  })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  await page.click('改为最高质量')
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipe', args: { id: 'n1', recipe: { tier: 'reference' } } }])
})

it('a picture at a 质量 its model has none of shows the setting as 不支持, with the highest the model has one click away', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(
    inspector(storeWith([picture('n1', made({ model: 'half', tier: 'turbo' }))], [], leveled), { kind: 'picture', id: 'n1' }),
  )
  await page.settle()
  const said = page.tagged('button').filter((b) => b['data-tip'] === '不支持：Half 没有质量「极速」')
  expect([said.some((b) => b.class === 'chip warn'), page.said().includes('极速不支持')]).toEqual([true, true])
  await page.click('改为高质量')
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipe', args: { id: 'n1', recipe: { tier: 'high' } } }])
})

it('全部生成 of pictures at a 质量 their model has none of offers the highest it has for all of them in one step', async () => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const turbo = made({ model: 'half', tier: 'turbo' })
  const page = mount(runBar(storeWith([picture('a', turbo), picture('b', turbo)], [], leveled), ['a', 'b']))
  await page.settle()
  await page.click('全部重新生成')
  await page.click('改为高质量')
  const high = (id: string) => ({ id, recipe: { tier: 'high' } })
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipes', args: { items: [high('a'), high('b')] } }])
})

/** 对比参数 of a Base picture at 高 with models across and 质量 down, 最高 picked too, its model menu open. */
async function modelByQuality() {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 5 })
  const recipe = made({ model: 'base', tier: 'high' })
  const page = mount(
    <SweepFields
      store={storeWith([picture('n1', recipe)], [], leveled)}
      id="n1"
      recipe={recipe}
      backend={leveled}
      roles={[]}
      create={none}
    />,
  )
  await page.settle()
  await page.click('提示词强度（CFG）')
  await page.click('模型')
  await page.click('无')
  await page.click('质量')
  await page.click('1 个质量')
  await page.click('最高+')
  await page.click('1 个模型')
  return page
}

it('a model axis left on the picture’s own model beside two 质量 levels makes a grid of two', async () => {
  const page = await modelByQuality()
  await page.settle(() => vi.advanceTimersByTime(400))
  const grid = gridButton(page)
  expect({ count: page.text().includes('1 × 2 = 2 张'), disabled: 'disabled' in (grid ?? {}), waits: grid?.['aria-disabled'] }).toEqual({
    count: true,
    disabled: false,
    waits: undefined,
  })
})

it('对比参数’s model menu greys only a model with none of the 质量 levels picked, and says why', async () => {
  const page = await modelByQuality()
  const greyed = page.tagged('button').flatMap((b) => (b['aria-disabled'] && /Half|Lite/.test(b['data-tip'] ?? '') ? [b['data-tip']] : []))
  expect({ said: page.said().filter((name) => /^(Half|Lite)/.test(name)), greyed }).toEqual({
    said: ['Half+', 'Lite不支持+'],
    greyed: ['不支持：Lite 没有质量「高」；Lite 没有质量「最高」'],
  })
})

it('a grid with a cell its model cannot make as named says 不支持, not 缺 N 项, names the pair and can still be made', async () => {
  const page = await modelByQuality()
  await page.click('Half+')
  await page.settle(() => vi.advanceTimersByTime(400))
  const said = ['2 × 2 = 4 张', '不支持', '缺 1 项', '「Half 最高」的 1 张无法生成'].filter((fact) => page.text().includes(fact))
  expect({ said, on: !('disabled' in (gridButton(page) ?? {})) }).toEqual({
    said: ['2 × 2 = 4 张', '不支持', '「Half 最高」的 1 张无法生成'],
    on: true,
  })
})

it('a workflow’s panel shows only the settings it takes, and what it keeps as labels over their values', async () => {
  const workflow = {
    ...textToImage,
    id: 'workflow:1',
    name: '工作流',
    tiers: [],
    takes: ['prompt', 'seed', 'size'],
    fixed: { model: 'z_image_turbo_bf16', sampler: 'res_multistep', scheduler: 'simple' },
  }
  // ComfyUI offers samplers, VAEs and LoRAs, which its checkpoints take and a workflow does not.
  const comfy = { ...engine, vaes: [{ id: 'v', name: 'sdxl-vae' }], loras: [{ id: 'l', name: 'ink' }] }
  const info = {
    models: [workflow],
    backends: [{ id: 'a', name: 'ComfyUI', ready: true, offers: comfy }],
    runsOn: {},
  } as unknown as BackendInfo
  const store = storeWith([picture('n1', made({ model: workflow.id, seed: 7 }))], [], info)
  // 高级, which holds the seed, opened as the person left it.
  store.set({ preferences: { ...store.state.preferences, advanced: true } })
  const page = mount(inspector(store, { kind: 'picture', id: 'n1' }))
  await page.settle()
  const said = page.said()
  const fields = [...page.tagged('input'), ...page.tagged('textarea')]
  expect({
    seed: said.includes('7'),
    shape: said.includes('4:3'),
    sampler: said.includes('euler'),
    vae: said.includes('模型自带'),
    lora: said.includes('+ 添加 LoRA'),
    sliders: fields.filter((f) => f.type === 'range').length,
    negative: fields.some((f) => f.placeholder === '例如：文字、水印'),
    kept: ['z_image_turbo_bf16', 'res_multistep', 'simple'].every((value) => page.text().includes(value)),
  }).toEqual({ seed: true, shape: true, sampler: false, vae: false, lora: false, sliders: 0, negative: false, kept: true })
})

it.each([
  ['takes the seed has 高级, to set it there', ['prompt', 'seed', 'size'], true],
  ['keeps its own sampler, seed and VAE has no 高级, which would fold nothing', ['prompt', 'size'], false],
])('a workflow that %s', async (_, takes, shown) => {
  const workflow = { ...textToImage, id: 'workflow:1', name: '工作流', tiers: [], takes }
  // The engine offers a sampler and a VAE, which a checkpoint of it would take in 高级.
  const info = {
    models: [workflow],
    backends: [{ id: 'a', name: 'ComfyUI', ready: true, offers: { ...engine, vaes: [{ id: 'v', name: 'sdxl-vae' }] } }],
    runsOn: {},
  } as unknown as BackendInfo
  const page = mount(inspector(storeWith([picture('n1', made({ model: workflow.id }))], [], info), { kind: 'picture', id: 'n1' }))
  await page.settle()
  expect(page.said().includes('高级')).toBe(shown)
})

it.each([
  ['LoRA', { kind: 'lora' as const, name: 'ink wash', strength: 0.7 }, '0.70'],
  ['VAE', { kind: 'vae' as const, name: 'sdxl_vae' }, ''],
])(
  'a %s the recipe names that no file here answers to shows in place, greyed with 缺 1 项, and its one way out removes it',
  async (kind, ref, weight) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
    const info = {
      models: [{ ...textToImage, id: 'm', name: 'SDXL' }],
      backends: [{ id: 'a', name: '本机', ready: true, offers: engine }],
      runsOn: {},
    }
    const page = mount(
      inspector(storeWith([picture('n1', made({ refs: [ref] }))], [], info as unknown as BackendInfo), { kind: 'picture', id: 'n1' }),
    )
    await page.settle()
    const text = page.text()
    const shown = {
      name: text.includes(ref.name),
      weight: text.includes(weight),
      badge: page.tagged('span').some((s) => s['data-tip'] === `缺 1 项：模型库里没有这个 ${kind}`),
    }
    await page.click(`移除这个 ${kind}`)
    expect({ shown, sent: commandsOf(execute) }).toEqual({
      shown: { name: true, weight: true, badge: true },
      sent: [{ command: 'image.setRecipe', args: { id: 'n1', recipe: expect.objectContaining({ refs: [] }) } }],
    })
  },
)

it('a grid whose answer was lost is the same grid when its form is opened and pressed again', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 5 })
  vi.spyOn(api, 'run').mockReset().mockResolvedValue({}).mockResolvedValueOnce({}).mockRejectedValueOnce(new TypeError('fetch failed'))
  const execute = vi
    .spyOn(api, 'execute')
    .mockReset()
    .mockResolvedValue({ ok: true, rev: 1, result: { ids: ['f', 'a', 'b'] } })
  const recipe = made({ seed: null })
  const store = storeWith([picture('n1', recipe)], [], three)
  store.set({ rev: 1 })
  const orders: Promise<unknown>[] = []
  for (const _press of [1, 2]) {
    const form = mount(
      <SweepFields
        store={store}
        id="n1"
        recipe={recipe}
        backend={store.state.backend}
        roles={[]}
        create={(cells, title) => void orders.push(createSweep(store, 'n1', cells, title, () => true))}
      />,
    )
    await form.settle()
    await form.type('横轴的值', '3, 5')
    await form.click('生成网格')
    await orders.at(-1)
    const { nodes } = store.state.doc
    store.set({
      doc: { nodes: { ...nodes, ...Object.fromEntries(['f', 'a', 'b'].map((id) => [id, { ...nodes['n1']!, id }])) }, edges: {} },
    })
  }
  const asked = execute.mock.calls.map(([ask]) => ask.id)
  expect([asked.length, new Set(asked).size]).toEqual([2, 1])
})
