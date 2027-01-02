import type { BackendInfo, BackendModel, BackendSummary, Contribution, Session } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import type { LibraryEntry, LibraryModel, ModelsPage } from '@picreation/kernel/shared/models'
import { workload } from '@picreation/kernel/shared/performance'
import type { Capability, LibraryItem, LibraryState } from '@picreation/plugin-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { EDITOR_TYPE } from '../../canvas/incoming'
import { ModelMenu, recipeRows } from '../../canvas/ModelPicker'
import { mount } from '../../fakeDom'
import { familyNames } from '../../labels'
import { holdModal, ownsKeys } from '../../modal'
import { Store } from '../../store'
import { CANVAS, placeAt } from '../../places/places'
import { PlaceToolsContext } from '../../places/stepIn'
import type { PlatformState } from './Engine'
import { machineCard } from './MachineBilling'
import {
  DownloadTo,
  draggedOf,
  EngineForImported,
  FacetColumn,
  Held,
  ModelLine,
  Models,
  ModelTile,
  OFFERED,
  Offered,
  OfferedModels,
} from './Models'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, an open menu listens to it for Escape, and `act` warns unless
// told it runs in a test. A click on a card asks whether it landed on an `Element`.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// None of the person's projects uses a model, unless a test says otherwise.
beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(api, 'projectModels').mockResolvedValue([])
})

/** A family `id` named `name` that a plugin, turned on or not, contributes. */
const family = (id: string, name: string, enabled = true) =>
  ({ plugin: 'p', version: '1', enabled, builtIn: false, kind: 'modelFamilies', id, data: { name, kind: 'image' } }) as Contribution

/** A remote machine, connected, with `free` bytes left on the disk of its data folder. */
const machine = (id: string, name: string, free = 300e9): MachineInfo => ({
  id,
  name,
  transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
  billed: false,
  state: { state: 'connected' },
  engines: [],
  models: 0,
  disk: { free, size: 500e9 },
})
const ROOM = machine('m-aaaaaaaaaa', '机房')

/**
 * A backend of this machine, named after its id, whose engine is a build it offers: on disk and running, not on disk,
 * on disk and not reported yet, or on disk and busy starting it.
 */
const engine = (id: string, name: string, how: 'ready' | 'absent' | 'starting' | 'busy') =>
  ({
    id,
    name,
    plugin: `picreation.${id}`,
    ready: how === 'ready',
    ...(how === 'starting' && { starting: true }),
    ...(how === 'busy' && { busy: '正在启动引擎' }),
    library: { items: [{ kind: 'engine', id: `${id}-build`, name, state: how === 'absent' ? 'available' : 'installed' }] },
  }) as unknown as BackendSummary

const NAMES = {
  backends: new Map([['comfyui', 'ComfyUI']]),
  info: { backends: [engine('comfyui', 'ComfyUI', 'ready')] },
  envs: [],
  families: familyNames([family('flux', 'Flux'), family('sdxl', 'SDXL')]),
  machines: new Map([[ROOM.id, ROOM]]),
}

/** The names with `backends` in place of ComfyUI. */
const namesOf = (backends: BackendSummary[]) => ({
  ...NAMES,
  backends: new Map(backends.map((b) => [b.id, b.name])),
  info: { backends },
})

const model = (patch: Partial<LibraryModel>): LibraryModel => ({
  id: 'm',
  name: 'FLUX.1 dev',
  kind: 'model',
  state: 'ready',
  source: 'imported',
  locations: ['/models/flux.safetensors'],
  machines: [{ machine: null, present: true }],
  size: 23.8e9,
  runsOn: ['comfyui'],
  capabilities: ['text-to-image'],
  favourite: false,
  ...patch,
})

const VAE = { kind: 'vae' as const, offers: [{ backend: 'comfyui', item: 'ae', name: 'FLUX VAE', size: 335e6 }] }

it.each([
  ['a ready model', {}, ['可用', '23.8 GB', 'ComfyUI', '图片']],
  [
    'a model with several editors',
    { creativeTags: ['creative:layout', 'creative:palette', 'creative:drawing'] },
    ['画框布局', '配色', '绘制构图'],
  ],
  ['a model lacking a part a backend offers', { state: 'partial', missing: [VAE] }, ['缺配件', '补全 VAE', '335 MB']],
  ['a model lacking a part nothing offers', { state: 'partial', missing: [{ kind: 'text-encoder', offers: [] }] }, ['缺 文本编码器']],
  [
    'a model its engine lacks two things for',
    { lacking: { count: 2, why: '缺少 Qwen3 4B、Flux.2 VAE' } },
    ['缺 2 项', 'data-tip="缺少 Qwen3 4B、Flux.2 VAE"', 'ComfyUI'],
  ],
  ['a model downloading', { state: 'downloading', progress: { bytes: 6e9, size: 24e9 } }, ['下载中', '25%']],
  ['a model with a newer version', { state: 'update' }, ['可更新']],
  [
    'a platform’s model',
    {
      source: 'cloud',
      locations: [],
      size: 0,
      platforms: [{ backend: 'ark', prices: [{ tier: 'high', per: 'run', amount: 0.3, currency: 'CNY' }] }],
    },
    ['云端', '¥0.30/张'],
  ],
  [
    'a model under a non-commercial licence',
    { entry: { card: { name: 'FLUX.1 dev', licence: 'flux-1-dev-non-commercial-license' } } },
    ['非商用许可'],
  ],
] as [string, Partial<LibraryModel>, string[]][])('a card shows how %s stands', (_, patch, shown) => {
  const html = renderToStaticMarkup(
    <ModelTile model={model(patch)} names={NAMES} selected={false} onSelect={() => undefined} onEngines={() => undefined} />,
  )
  for (const text of shown) expect(html).toContain(text)
})

const SDCPP = 'stable-diffusion.cpp'
it.each([
  ['the engine that lists it is installed and running', [engine('sdcpp', SDCPP, 'ready')], {}, '可用', [SDCPP]],
  ['the engine that lists it is not installed', [engine('sdcpp', SDCPP, 'absent')], {}, '未安装', [`未安装：${SDCPP}`, `安装 ${SDCPP}`]],
  [
    'the engine that lists it is installed and starting',
    [engine('sdcpp', SDCPP, 'starting')],
    {},
    '未启动',
    [`未启动：「${SDCPP}」正在启动`, SDCPP],
  ],
  [
    'the engine that lists it is installed and busy starting',
    [engine('sdcpp', SDCPP, 'busy')],
    {},
    '未启动',
    [`未启动：「${SDCPP}」正在启动`, SDCPP],
  ],
  [
    'the engine that lists a file lacking a part is not installed',
    [engine('sdcpp', SDCPP, 'absent')],
    { state: 'partial', missing: [VAE] },
    '未安装',
    [`安装 ${SDCPP}`],
  ],
  [
    'no engine lists it while one is installed, as sd.cpp lists no LoRA',
    [engine('sdcpp', SDCPP, 'ready')],
    { kind: 'lora', runsOn: [] },
    '可用',
    [],
  ],
  [
    'no engine lists it and none is installed',
    [engine('sdcpp', SDCPP, 'absent')],
    { kind: 'lora', runsOn: [] },
    '未安装',
    ['未安装：没有能用它的引擎', '安装引擎'],
  ],
  ['no engine lists a text encoder, which engines take in unlisted', [], { kind: 'text-encoder', runsOn: [] }, '可用', []],
] as [string, BackendSummary[], Partial<LibraryModel>, string, string[]][])(
  'a model file shows one state when %s',
  (_, backends, patch, state, shown) => {
    const names = namesOf(backends)
    const html = renderToStaticMarkup(
      <ModelTile
        model={model({ runsOn: ['sdcpp'], ...patch })}
        names={names}
        selected={false}
        onSelect={() => undefined}
        onEngines={() => undefined}
      />,
    )
    expect([...html.matchAll(/ui-status[^>]*><span[^>]*><\/span>([^<]+)</g)].map((m) => m[1])).toEqual([state])
    for (const text of shown) expect(html).toContain(text)
    expect(html.includes('class="link"')).toBe(state === '未安装')
  },
)

it('a model file no installed engine runs leads to the card of the engine that would', async () => {
  const backends = [engine('sdcpp', SDCPP, 'absent')]
  const onEngines = vi.fn()
  const shown = mount(
    <ModelTile
      model={model({ runsOn: ['sdcpp'] })}
      names={namesOf(backends)}
      selected={false}
      onSelect={() => undefined}
      onEngines={onEngines}
    />,
  )
  await shown.click(`安装 ${SDCPP}`)
  expect(onEngines).toHaveBeenCalledWith('picreation.sdcpp')
})

/** The card of a file cut short that the app downloaded, or that the person brought in. */
const cutFile = (downloaded: boolean) => {
  const entry = { downloaded, format: 'safetensors', source: { url: 'https://hub.example/flux.safetensors' }, card: {} } as LibraryEntry
  const file = model({ state: 'incomplete', runsOn: [], entry })
  return mount(<ModelTile model={file} names={NAMES} selected={false} onSelect={() => undefined} onEngines={() => undefined} />)
}

it('a file cut short that the app downloaded reads 不完整 and is downloaded again from its card', async () => {
  const again = vi.spyOn(api, 'downloadModelAgain').mockResolvedValue(undefined)
  const shown = cutFile(true)
  expect(shown.text()).toContain('不完整')
  await shown.click('重新下载')
  expect(again).toHaveBeenCalledExactlyOnceWith('m')
})

it('a file cut short that the person brought in offers no download, as the app knows no address', () => {
  const shown = cutFile(false)
  expect(shown.text()).toContain('不完整')
  expect(shown.text()).not.toContain('重新下载')
})

it('a file lacking a part that no installed engine runs offers the engine and not the part, as a card and as a row', async () => {
  const names = namesOf([engine('sdcpp', SDCPP, 'absent')])
  const props = {
    model: model({ state: 'partial', missing: [VAE], runsOn: ['sdcpp'] }),
    names,
    selected: false,
    onSelect: () => undefined,
    onEngines: () => undefined,
  }
  for (const shown of [mount(<ModelTile {...props} />), mount(<ModelLine {...props} />)]) {
    expect(shown.said()).toContain(`安装 ${SDCPP}`)
    expect(shown.text()).not.toContain('补全')
  }
})

const PLATFORMS = new Map([
  ['bfl', 'Black Forest Labs'],
  ['fal', 'fal.ai'],
])
/** Platform `id`, of those above, whose key stands at `state`. */
const platform = (id: string, state: PlatformState): BackendSummary => ({
  id,
  name: PLATFORMS.get(id) ?? id,
  plugin: `picreation.${id}`,
  ready: true,
  cloud: true,
  offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
  ...(state === 'none' ? { missing: 'API 密钥' } : {}),
  ...(state === 'valid' ? { key: { state: 'valid' } } : {}),
  ...(state === 'invalid' ? { key: { state: 'invalid', reason: '401' } } : {}),
  ...(state === 'offline' ? { key: { state: 'unknown', offline: true } } : {}),
})

/** An engine whose remote machine is unavailable but whose last catalog remains in the model library. */
const offlineMachine = (id = 'comfyui@m1'): BackendSummary => ({
  ...engine(id, 'ComfyUI（机房）', 'ready'),
  plugin: 'picreation.comfyui',
  ready: false,
  machine: 'm1',
  machineOffline: true,
  problem: '机房未连接',
})
it.each([
  ['its key was refused', { bfl: 'invalid' }, '密钥无效', '密钥无效：「Black Forest Labs」拒绝了这个密钥', '更换密钥'],
  ['no key was given', { bfl: 'none' }, '需密钥', '需密钥：「Black Forest Labs」未填写密钥', '填写密钥'],
  ['the last check reached no platform', { bfl: 'offline' }, '未连接', '未连接：上次检查连不上「Black Forest Labs」', '重试'],
  [
    'one platform has no key and another was not reached',
    { bfl: 'none', fal: 'offline' },
    '未连接',
    '未连接：上次检查连不上「fal.ai」',
    '重试',
  ],
  ['one platform refused the key and another took it', { bfl: 'invalid', fal: 'valid' }, '云端', undefined, 'fal.ai'],
  ['its key was not checked yet', { bfl: 'unchecked' }, '云端', undefined, 'Black Forest Labs'],
] as [string, Record<string, PlatformState>, string, string | undefined, string][])(
  'a platform’s model shows one state and the way on when %s',
  (_, states, label, tip, way) => {
    const names = { ...namesOf(Object.entries(states).map(([id, state]) => platform(id, state))), backends: PLATFORMS }
    const html = renderToStaticMarkup(
      <ModelTile
        model={model({ source: 'cloud', locations: [], size: 0, runsOn: Object.keys(states) })}
        names={names}
        selected={false}
        onSelect={() => undefined}
        onEngines={() => undefined}
      />,
    )
    expect([...html.matchAll(/ui-status[^>]*><span[^>]*><\/span>([^<]+)</g)].map((m) => m[1])).toEqual([label])
    expect(html.includes(`data-tip="${tip}"`)).toBe(tip !== undefined)
    expect(html).toContain(`>${way}<`)
  },
)

it.each([
  ['only here names no place', [{ machine: null, present: true }], []],
  [
    'here and on a remote machine names both',
    [
      { machine: null, present: true },
      { machine: ROOM.id, present: true },
    ],
    ['本机', '机房'],
  ],
  ['only on a remote machine names that machine', [{ machine: ROOM.id, present: true }], ['机房']],
] as [string, LibraryModel['machines'], string[]][])('a card of a model %s', (_, machines, places) => {
  const html = renderToStaticMarkup(
    <ModelTile model={model({ machines })} names={NAMES} selected={false} onSelect={() => undefined} onEngines={() => undefined} />,
  )
  for (const place of ['本机', '机房']) expect(html.includes(place)).toBe(places.includes(place))
})

it.each([
  ['on a server’s page leaves to the engine’s chip, its own copy and its worker’s being in one place', true, []],
  ['elsewhere names this machine and the server', false, ['本机', '服务器']],
])('a card of a model the server holds %s, never 远程机器', (_, server, places) => {
  const machines = [
    { machine: null, present: true },
    { machine: 'server', present: true },
  ]
  const html = renderToStaticMarkup(
    <ModelTile
      model={model({ machines })}
      names={{ ...NAMES, server }}
      selected={false}
      onSelect={() => undefined}
      onEngines={() => undefined}
    />,
  )
  const chips = [...html.matchAll(/class="ui-chip[^"]*"[^>]*>([^<]+)</g)]
    .map((m) => m[1])
    .filter((t) => ['本机', '服务器', '远程机器'].includes(t!))
  expect(chips).toEqual(places)
})

/** A model of the library with an entry, which came from `url` when one is given. */
const held = (id: string, url?: string, on: LibraryModel['machines'] = [{ machine: null, present: true }]) =>
  model({
    id,
    machines: on,
    size: 20e9,
    entry: { id, format: 'safetensors', sha256: 'a'.repeat(64), source: url ? { url } : {}, card: { name: id } } as unknown as LibraryEntry,
  })

it('getting models onto a machine has it download one it can fetch itself, and sends one with no source from here', async () => {
  const download = vi.spyOn(api, 'machineDownload').mockResolvedValue('d1')
  const upload = vi.spyOn(api, 'machineUpload').mockResolvedValue('u1')
  const close = vi.fn()
  const shown = mount(
    <DownloadTo models={[held('flux', 'https://huggingface.co/flux.safetensors'), held('mine')]} machines={[ROOM]} close={close} />,
  )
  expect(shown.text()).toContain('下载后剩余')
  await shown.click('机房')
  expect(close).toHaveBeenCalled()
  expect(download).toHaveBeenCalledExactlyOnceWith(ROOM.id, 'flux')
  expect(upload).toHaveBeenCalledExactlyOnceWith(ROOM.id, 'mine')
})

it('offers a declared tool before its local files exist, with the actual usage conditions and no workflow removal', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const id = 'workshop-keyer'
  const licence = { name: 'Studio', commercial: false, terms: '成片可商用，集成软件需另行授权。', url: 'https://example.org/licence' }
  const item: LibraryItem = { id: 'keyer', name: '绿幕模型', state: 'available', kind: 'model', setup: { python: id }, licence }
  const b = { ...backend(id, '绿幕模型'), local: true, ready: false, library: { items: [item] } }
  const store = offering(
    [b],
    [],
    [{ id: item.id, offer: item.id, backend: id, lacking: ['权重'], creative: { studio: { kind: 'keyer' } } }],
  )
  store.set({ envs: [{ plugin: id, id, backend: id, name: '运行环境', state: 'absent', previous: false }] })
  expect(mount(<Held store={store} />).text()).not.toContain(item.name)
  const page = mount(<OfferedModels store={store} />)
  await page.settle()
  expect(page.text()).toContain('商用受限')
  expect(page.text()).toContain(licence.terms)
  expect(page.links()).toContainEqual({ name: '来源与许可', href: licence.url })
  expect(call).not.toHaveBeenCalled()
  await page.click('安装')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', [item.id], id)
})

it('a local non-owner cannot request a transfer through the server member controls', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear()
  const store = offering([backend('here', '本机模型')])
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] } })
  const page = mount(<OfferedModels store={store} />)
  expect(page.text()).toContain('请联系所有者安装模型')
  expect(page.said()).not.toContain('请求下载')
  expect(page.said()).not.toContain('下载')
  expect(call).not.toHaveBeenCalled()
})

it.each([
  ['holds them already', ROOM, [{ machine: ROOM.id, present: true }], '已存在'],
  ['has no room for them', machine('m-bbbbbbbbbb', '小机器', 5e9), undefined, '空间不足 17.1 GB'],
  ['would have less than the reserve left', machine('m-bbbbbbbbbb', '小机器', 21e9), undefined, '空间不足 1.1 GB'],
] as [string, MachineInfo, LibraryModel['machines'] | undefined, string][])(
  'a machine that %s cannot be picked to get models onto, and says why',
  async (_, m, on, why) => {
    const download = vi.spyOn(api, 'machineDownload').mockClear()
    const shown = mount(<DownloadTo models={[held('flux', 'https://example.com/f', on)]} machines={[m]} close={() => undefined} />)
    expect(shown.text()).toContain(why)
    expect(shown.tagged('button').find((b) => b['aria-label'] === m.name)).toHaveProperty('disabled')
    await shown.click(m.name)
    expect(download).not.toHaveBeenCalled()
  },
)

it('a card shows a non-commercial licence before its family and what it can make, which two lines may not hold', () => {
  const html = renderToStaticMarkup(
    <ModelTile
      model={model({
        architecture: 'flux',
        capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'outpaint', 'references', 'control', 'instruct-edit'],
        entry: { card: { name: 'FLUX.1 dev', licence: 'flux-1-dev-non-commercial-license' } } as LibraryModel['entry'],
      })}
      names={NAMES}
      selected={false}
      onSelect={() => undefined}
      onEngines={() => undefined}
    />,
  )
  expect(html.indexOf('非商用许可')).toBeGreaterThan(-1)
  expect(html.indexOf('非商用许可')).toBeLessThan(html.indexOf('Flux'))
})

it('names the text encoders the library names and the families of the plugins turned on, and no other family', () => {
  const names = familyNames([family('ltx2', 'LTX-2'), family('mochi', 'Mochi', false)])
  expect([names.get('clip'), names.get('ltx2'), names.get('mochi'), names.get('sdxl')]).toEqual(['CLIP', 'LTX-2', undefined, undefined])
})

const PAGE: ModelsPage = {
  models: [],
  total: 3,
  facets: {
    kind: { model: 2, lora: 1 },
    base: { sdxl: 3 },
    makes: {},
    runsOn: {},
    source: {},
    state: { ready: 2, partial: 1 },
    licence: {},
    favourite: {},
  },
  disk: { kinds: {}, folders: {} },
}

it.each([
  ['asks for a value of a facet', {}, '大模型2', { kind: ['model'] }],
  ['asks for another value of the same facet besides', { kind: ['model'] }, 'LoRA1', { kind: ['model', 'lora'] }],
  ['asks a value of another facet too', { kind: ['model'] }, 'SDXL3', { kind: ['model'], base: ['sdxl'] }],
  ['drops a value asked, and the facet with its last value', { kind: ['model'], base: ['sdxl'] }, '大模型2', { base: ['sdxl'] }],
  ['asks for a state from the list of states', {}, '缺配件1', { state: ['partial'] }],
])('clicking a facet’s chip %s', async (_, facets, chip, asked) => {
  const onChange = vi.fn()
  const shown = mount(<FacetColumn page={PAGE} facets={facets} names={NAMES} onChange={onChange} onUnrecognised={() => undefined} />)
  await shown.click(chip)
  expect(onChange).toHaveBeenCalledWith(asked)
})

const choice = (id: string, file: string) => ({ id, name: id, file })
const offers = { vaes: [], loras: [choice('detail-lora', '/models/loras/detail.safetensors')], samplers: [], schedulers: [], controls: [] }
/** ComfyUI, ready, running SDXL (the default, as the first) and Flux from their files, named by their entries, with one LoRA. */
const INFO = {
  models: [choice('sha256:sdxl', '/models/sdxl.safetensors'), choice('sha256:flux', '/models/flux.safetensors')].map((c) => ({
    ...c,
    backend: 'comfyui',
    tiers: ['high'],
    capabilities: ['text-to-image'],
  })),
  backends: [{ id: 'comfyui', name: 'ComfyUI', plugin: 'p', ready: true, offers }],
  runsOn: {},
} as unknown as BackendInfo

function storeWith(info: BackendInfo) {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: info,
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: { depthView: true },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    envs: [],
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  [
    'a model a backend runs drafts with that model and no ref, which a pick of another would keep',
    { id: 'sha256:flux' },
    { model: 'sha256:flux', refs: [] },
  ],
  [
    'a LoRA drafts the default model with it',
    { kind: 'lora', name: 'detail', locations: ['/models/loras/detail.safetensors'] },
    { model: 'sha256:sdxl', loras: [{ id: 'detail-lora', strength: 1 }], refs: [] },
  ],
  [
    'a model no backend runs keeps its name and ref',
    { name: 'Odd model', locations: ['/elsewhere/odd.safetensors'] },
    { model: 'Odd model', refs: [{ kind: 'model', name: 'Odd model' }] },
  ],
] as [string, Partial<LibraryModel>, Partial<act.Draft['recipe']>][])('dragged onto the canvas, %s', (_, patch, drafted) => {
  const dragged = draggedOf(model(patch), INFO)
  expect(dragged).not.toBeNull()
  expect(act.modelRecipe(storeWith(INFO), dragged!)).toMatchObject(drafted)
})

it.each([
  ['only edits', { capabilities: ['instruct-edit'] }],
  ['cannot run here', { capabilities: [], unfit: '该模型需要 8 GB 显存' }],
])('a model that %s is not dragged onto the canvas, where another would make the picture', (_, patch) => {
  const info = { ...INFO, models: INFO.models.map((m) => ({ ...m, ...patch })) } as BackendInfo
  expect(draggedOf(model({ id: 'sha256:flux' }), info)).toBeNull()
})

/** A backend `id` whose library has its engine build and one model file, `model`, to download. */
const backend = (id: string, model: string) => {
  const library: LibraryState = {
    items: [
      { id: `engine:${id}`, kind: 'engine', name: `${model} 引擎`, state: 'installed', active: true },
      { id: model, kind: 'model', name: model, state: 'available' },
    ],
  }
  return { id, name: id, plugin: id, ready: true, offers: {}, library }
}

/**
 * The page's state with the backends `backends`, whose catalogs list `models`, and, with remote machines on, the
 * machines `machines`.
 */
const offering = (backends: unknown[], machines: MachineInfo[] = [], models: unknown[] = []) => {
  const store = new Store(
    {
      runs: [],
      backend: { backends, models },
      envs: [],
      preferences: { remoteMachines: machines.length > 0 },
      principal: { scopes: ['view', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ machines: { keyProtection: 'vault', machines } })
  return store
}

it('offers the model files of every backend, and with no machine to take one, 下载 fetches it from its own at once', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const shown = mount(<Offered store={offering([backend('comfyui', 'Wan 2.2'), backend('moss', 'MOSS-Image')])} />)
  expect(shown.text()).toContain('MOSS-Image')
  expect(shown.text()).toContain('Wan 2.2')
  expect(shown.text()).not.toContain('Wan 2.2 引擎')
  await shown.click('下载')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['Wan 2.2'], 'comfyui')
})

it.each([
  ['', false],
  [', also one a member brought that is not offered here, which the owner manages', true],
])('a model a backend holds itself is listed apart from 可下载%s, and 移除 deletes it from that backend', async (_, unoffered) => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const b = { ...backend('comfyui', 'Wan 2.2'), ...(unoffered ? { unoffered: ['workflow:abc'] } : {}) }
  b.library.items.push({ id: 'workflow:abc', kind: 'model', name: 'Lighthouse', note: '拖入的工作流', state: 'installed' })
  const store = offering(
    [b],
    [],
    unoffered ? [] : [{ id: 'workflow:abc', name: 'Lighthouse', backend: 'comfyui', tiers: [], capabilities: ['text-to-image'] }],
  )
  expect(mount(<Offered store={store} />).text()).not.toContain('Lighthouse')
  const held = mount(<Held store={store} />)
  expect(held.text()).toContain('Lighthouse')
  await held.click('移除')
  expect(call).toHaveBeenCalledExactlyOnceWith('remove', ['workflow:abc'], 'comfyui')
})

it('with no machine to take one, 下载 on a model larger than this disk’s free room is greyed and says how much is missing', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 10e9, total: 500e9 })
  const offered = backend('comfyui', 'Wan 2.2')
  offered.library.items[1]!.size = 15.4e9
  const shown = mount(<Offered store={offering([offered])} />)
  await shown.settle()
  await shown.click('下载')
  expect(call).not.toHaveBeenCalled()
  expect(shown.tagged('button').find((b) => b['aria-label'] === '下载')?.['data-tip']).toBe('空间不足：还差 5.4 GB')
})

it.each([
  ['installed', { state: 'installed' }, true],
  ['recommended for its GPU, as sd.cpp’s CPU build is on any machine', { state: 'available', recommended: true }, true],
  ['neither, as MOSS’s CUDA builds without an NVIDIA GPU', { state: 'available' }, false],
] as [string, Partial<LibraryItem>, boolean][])('offers a backend’s models when a build of its engine is %s', (_, build, offered) => {
  const b = backend('sdcpp', 'Stable Diffusion 1.5')
  Object.assign(b.library.items[0]!, { active: false, ...build })
  const shown = mount(<Offered store={offering([b])} />)
  expect(shown.text().includes('Stable Diffusion 1.5')).toBe(offered)
})

it.each([
  ['has none, as ONNX Runtime, which is a Python environment', {}, true],
  ['could not be asked for them', { problem: '连不上 github.com' }, false],
  ['has none for this machine', { unsupported: '需要 NVIDIA 显卡' }, false],
] as [string, Partial<LibraryState>, boolean][])('offers the models of a backend without engine builds when it %s', (_, said, offered) => {
  const b = backend('onnx', 'SAM 2.1 Small')
  b.library = { items: b.library.items.slice(1), ...said }
  const shown = mount(<Offered store={offering([b])} />)
  expect(shown.text().includes('SAM 2.1 Small')).toBe(offered)
})

it('tags 推荐 only on the model of the start recommended on this machine, not on what its plugins recommend besides', () => {
  const recommendedBy = (id: string, items: LibraryItem[]) => {
    const b = backend(id, `${id} 模型`)
    b.library.items = [
      { id: `engine:${id}`, kind: 'engine', name: id, state: 'available', recommended: true },
      { ...b.library.items[1]!, recommended: true },
      ...items,
    ]
    return b
  }
  const encoder: LibraryItem = { id: 'qwen', kind: 'text-encoder', name: '文本编码器', state: 'available', recommended: true }
  const shown = mount(<Offered store={offering([recommendedBy('moss', [encoder]), recommendedBy('sdcpp', [])])} />)
  // A row's name runs straight into its chips.
  expect(['moss 模型推荐', 'sdcpp 模型推荐', '文本编码器推荐'].map((tagged) => shown.text().includes(tagged))).toEqual([true, false, false])
})

it.each([
  ['this machine', '本机', 'comfyui'],
  ['a connected machine whose worker runs the backend', '机房', `comfyui@${ROOM.id}`],
])('下载 on an offered model shows where it can go, and starts it only once %s is picked', async (_, place, on) => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const offered = backend('comfyui', 'Wan 2.2')
  offered.library.items[1]!.size = 15.4e9
  const room = { ...ROOM, engines: [{ id: `comfyui@${ROOM.id}`, name: 'ComfyUI', ready: true }] }
  const shown = mount(<Offered store={offering([offered], [room])} />)
  await shown.click('下载')
  await shown.settle()
  expect(call).not.toHaveBeenCalled()
  expect(shown.text()).toContain('15.4 GB')
  expect(shown.text()).toContain('84.6 GB')
  expect(shown.said()).toEqual(expect.arrayContaining(['本机', '机房']))
  await shown.click(place)
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['Wan 2.2'], on)
})

it('offers a model to a connected machine by what its own library fetches there, which may hold part of what it needs', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const here = backend('comfyui', 'Wan 2.2')
  here.library.items[1]!.size = 15.4e9
  const there = backend(`comfyui@${ROOM.id}`, 'Wan 2.2')
  there.library.items[1]!.size = 5.4e9
  const room = { ...machine(ROOM.id, ROOM.name, 10e9), engines: [{ id: there.id, name: 'ComfyUI', ready: true }] }
  const shown = mount(<Offered store={offering([here, there], [room])} />)
  await shown.click('下载')
  await shown.settle()
  await shown.click(ROOM.name)
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['Wan 2.2'], there.id)
})

it('an empty library offers each way in: the recommended models, a folder to import, and each other tool’s folder found', async () => {
  const empty: ModelsPage = { ...PAGE, models: [], total: 0 }
  vi.spyOn(api, 'queryModels').mockResolvedValue(empty)
  const share = vi.spyOn(api, 'importModels').mockResolvedValue(undefined as never)
  const session = {
    runs: [],
    backend: { models: [], backends: [backend('moss', 'MOSS-Image')] },
    models: { models: [], folders: [], found: [{ tool: 'ComfyUI', path: '/home/me/ComfyUI/models' }] },
    downloads: { downloads: [] },
    envs: [],
    contributions: { entries: [] },
    preferences: { remoteMachines: false },
    principal: { scopes: ['view', 'own', 'admin'] },
  }
  const shown = mount(<Models store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  expect(shown.text()).toContain('模型库还是空的')
  expect(shown.said()).toEqual(expect.arrayContaining(['下载推荐模型', '导入文件夹', '共用 /home/me/ComfyUI/models']))
  // The bar's button and the empty state's: the folders below offer it only once there are models.
  expect(shown.said().filter((said) => said === '导入文件夹')).toHaveLength(2)
  await shown.click('共用 /home/me/ComfyUI/models')
  expect(share).toHaveBeenCalledWith(['/home/me/ComfyUI/models'])
})

it('下载推荐模型 in an empty library opens 获取模型 at the recommended models', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [], total: 0 })
  const session = {
    runs: [],
    backend: { models: [], backends: [backend('moss', 'MOSS-Image')] },
    models: { models: [], folders: [], found: [] },
    downloads: { downloads: [] },
    envs: [],
    contributions: { entries: [] },
    preferences: { remoteMachines: false },
    principal: { scopes: ['view', 'own', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ place: { place: 'models', section: 'models' } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('下载推荐模型')
  expect(store.state.place).toEqual({ place: 'models', section: 'sites', setting: OFFERED.setting })
})

it('Escape on the 模型库 lets go of the selected models first, and leaves the place only when nothing is selected', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const keys = new Set<(e: { key: string }) => void>()
  Object.assign(window, {
    addEventListener: (type: string, listener: (e: { key: string }) => void) => type === 'keydown' && keys.add(listener),
    removeEventListener: (_: string, listener: (e: { key: string }) => void) => keys.delete(listener),
  })
  const escape = () => [...keys].forEach((listener) => listener({ key: 'Escape' }))
  const session = {
    runs: [],
    gpu: { devices: [] },
    backend: { models: [], backends: [] },
    models: { models: [model({})], folders: [], found: [] },
    downloads: { downloads: [] },
    envs: [],
    contributions: { entries: [] },
    preferences: { remoteMachines: false },
    principal: { scopes: ['view', 'own', 'admin'] },
  }
  // Held as the place holds it while it shows, which leaves on Escape when the keys are its own (places/Stage.tsx).
  const place = holdModal('place')
  try {
    const shown = mount(<Models store={new Store(session as unknown as Session, { state: 'idle' })} />)
    await shown.settle()
    await shown.click('选择 FLUX.1 dev')
    expect(shown.said()).toContain('取消选择')
    expect(ownsKeys('place')).toBe(false)
    await shown.settle(escape)
    expect(shown.said()).not.toContain('取消选择')
    expect(ownsKeys('place')).toBe(true)
  } finally {
    place()
  }
})

it.each([
  ['a figure alone while the library is too small a part of its disk for a bar to show', 4e3, false, '4 KB'],
  ['used of all on a bar once its part of the disk shows', 100e9, true, '100.0 GB / 500.0 GB'],
])('the 模型库’s 占用 is %s', async (_, used, bar, said) => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1, disk: { kinds: { model: used }, folders: {} } })
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 300e9, total: 500e9 })
  const session = {
    runs: [],
    backend: { models: [], backends: [] },
    models: { models: [model({})], folders: [], found: [] },
    downloads: { downloads: [] },
    envs: [],
    contributions: { entries: [] },
    preferences: { remoteMachines: false },
    principal: { scopes: ['view', 'own', 'admin'] },
  }
  const shown = mount(<Models store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  const meter = shown.tagged('span').some((s) => s.role === 'meter' && s['aria-label'] === '占用')
  expect([meter, shown.text().includes(said)]).toEqual([bar, true])
})

it('the 模型库’s 占用 bar says its figures in its tip too, as on the place’s heading line it shows alone', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1, disk: { kinds: { model: 100e9 }, folders: {} } })
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 300e9, total: 500e9 })
  const shown = mount(<Models store={holding([model({})])} />)
  await shown.settle()
  expect(shown.tagged('span').find((s) => s.class === 'models-disk')?.['data-tip']).toBe('占用 100.0 GB，下载位置所在磁盘共 500.0 GB')
})

it('the 模型库’s toolbar on the place’s heading line keeps its actions under 更多', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const shown = mount(null)
  // A short window wide enough, as a browser answers the page's media queries there, after the fake DOM's, which match
  // none; the place's room on its heading line is the top layer here, where the fake DOM hears clicks in it.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('height <= 860px'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  shown.show(
    <PlaceToolsContext value={document.body as unknown as HTMLElement}>
      <Models store={holding([model({})])} />
    </PlaceToolsContext>,
  )
  await shown.settle()
  const actions = ['全选', '导入文件夹', '导入模型文件', '重新扫描模型文件夹']
  const count = (name: string) => shown.said().filter((label) => label === name).length
  const before = actions.map(count)
  await shown.click('更多')
  expect([before, actions.map(count)]).toEqual([
    [0, 1, 0, 0],
    [1, 2, 1, 1],
  ])
})

it('a platform’s model with no price shows no size, as it has no file', () => {
  const html = renderToStaticMarkup(
    <ModelTile
      model={model({ source: 'cloud', locations: [], size: 0 })}
      names={NAMES}
      selected={false}
      onSelect={() => undefined}
      onEngines={() => undefined}
    />,
  )
  expect(html).not.toContain('KB')
})

it('names an edit step’s task among what models can make in words, not by its id', () => {
  const page = { ...PAGE, facets: { ...PAGE.facets, makes: { 'remove-background': 1, 'video-interpolate': 1 } } }
  const shown = mount(<FacetColumn page={page} facets={{}} names={NAMES} onChange={() => undefined} onUnrecognised={() => undefined} />)
  expect(shown.said()).toEqual(expect.arrayContaining(['抠图1', '补帧1']))
})

/** The page's state with the library holding `models`, and the backends `backends`. */
const holding = (models: LibraryModel[], backends: unknown[] = []) =>
  new Store(
    {
      runs: [],
      backend: { models: [], backends, runsOn: {} },
      gpu: { devices: [] },
      settings: { model: '', tier: 'high', width: 1024, height: 1024, count: 1 },
      models: { models, folders: [], found: [] },
      downloads: { downloads: [] },
      envs: [],
      contributions: { entries: [] },
      plugins: { plugins: [{ id: 'studio.files', name: '画室笔记' }], problems: [] },
      preferences: { remoteMachines: false, modelsView: 'grid', modelsSort: 'name' },
      principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )

const qwen = { revision: 'qwen-image-2.1', name: 'Qwen Image 2.1', format: 'GGUF' }
const full: LibraryItem = { id: 'qwen-image-2.1:bf16', kind: 'model', name: qwen.name, state: 'installed', size: 14e9 }
const quant: LibraryItem = { id: 'qwen-image-2.1:q4_k', kind: 'model', name: qwen.name, state: 'available', size: 80e6 }
const installed: BackendModel = {
  id: full.id,
  name: full.name,
  backend: 'multimodal',
  capabilities: ['text-to-image'],
  tiers: ['high'],
  seconds: 99,
}
const variants = [
  { ...qwen, precision: 'BF16', model: full.id, offer: full.id },
  { ...qwen, precision: 'Q4_K', model: quant.id, offer: quant.id },
]

function comparing(items: LibraryItem[], models = [installed], patch: Partial<BackendSummary> = {}) {
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const local: BackendSummary = {
    ...engine('multimodal', 'Multimodal.cpp', 'ready'),
    offers,
    local: true,
    build: '1.0',
    library: { items },
    variants,
    ...patch,
  }
  const store = holding([], [local])
  store.set({ backend: { backends: [local], models, runsOn: {} } })
  return { store, local }
}

it.each<[string, typeof Held | typeof OfferedModels, LibraryItem]>([
  ['获取模型', OfferedModels, quant],
  ['引擎保存的模型', Held, full],
])('%s compares the actual downloads inline and drafts only the chosen installed weights', async (_, View, anchor) => {
  const { store, local } = comparing([full, quant])
  const elsewhere = { ...engine('other', '另一位置', 'ready'), offers, machine: ROOM.id }
  const runsOn = { [full.id]: elsewhere.id }
  store.set({
    backend: { backends: [local, elsewhere], models: [{ ...installed, backend: elsewhere.id }, installed], runsOn },
    place: OFFERED,
  })
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const shown = mount(<View store={store} />)
  expect(shown.said()).not.toContain('新建图片')
  await shown.click('比较本机方案')
  expect(shown.tagged('div')).toContainEqual(expect.objectContaining({ role: 'group', 'aria-label': '本机运行方案' }))
  expect(shown.tagged('li').flatMap((li) => li['data-setting'] ?? [])).toEqual([itemOffered(local.id, anchor.id)])
  expect(shown.said().filter((label) => label === '下载')).toEqual(['下载'])
  for (const fact of ['BF16', 'GGUF', '本机可直接运行', '无需下载', 'Q4_K', '额外下载80 MB', '沿用已选位置「另一位置」'])
    expect(shown.text()).toContain(fact)
  expect(shown.text()).not.toContain('99 秒')
  expect(store.state.draftModel).toBeNull()
  await shown.click('新建图片')
  expect(store.state.draftModel).toEqual({ model: full.id, ref: { kind: 'model', name: full.name } })
  expect(store.state.place).toEqual(CANVAS)
  expect(store.state.backend.runsOn).toEqual({ [full.id]: elsewhere.id })
  expect(call).not.toHaveBeenCalled()
})

it('a file that lacks a component is not a runnable recommendation or a draft, even beside an unknown download', async () => {
  const unknown: LibraryItem = { id: quant.id, name: quant.name, state: 'available', kind: 'model' }
  const { store } = comparing([full, unknown], [{ ...installed, lacking: ['VAE'], note: '缺少 VAE' }])
  const shown = mount(<Held store={store} />)
  await shown.click('比较本机方案')
  for (const fact of ['未就绪', '缺少 VAE', '大小未知', '用时暂无实测', '显存峰值暂无数据']) expect(shown.text()).toContain(fact)
  expect(shown.text()).not.toMatch(/可直接运行|用时最短|需下载的数据量最小|99 秒/)
  expect(shown.said()).not.toContain('新建图片')
})

it('a catalog without installed models can recommend the smallest known download, but not a speed', async () => {
  const available: LibraryItem = { ...full, state: 'available' }
  const { store } = comparing([available, quant], [], { ready: false, noModels: true })
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const shown = mount(<OfferedModels store={store} />)
  await shown.click('比较本机方案')
  expect(shown.text()).toContain('Q4_KGGUF推荐需下载的数据量最小')
  expect(shown.text()).not.toMatch(/同条件最快|本机实测|新建图片默认设置/)
  expect(shown.said().filter((label) => label === '下载')).toHaveLength(2)
  await shown.click('下载')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', [quant.id], installed.backend)
  await shown.click('比较本机方案')
  expect(shown.text()).not.toContain('需下载的数据量最小')
  expect(shown.said().filter((label) => label === '下载')).toHaveLength(2)
})

it('the default task keeps its local time separate from the published peak and drops both for another resolution', async () => {
  const { store, local } = comparing([full, quant])
  const recipe = act.modelRecipe(store, { model: full.id, ref: { kind: 'model', name: full.name } })
  const work = workload(recipe, [])
  const gpu = 'RTX 4080'
  const totalBytes = 16 * 2 ** 30
  const url = 'https://example.com/qwen'
  const report = {
    source: 'upstream' as const,
    gpu,
    url,
    output: 'image' as const,
    phase: 'total' as const,
    width: work.width,
    height: work.height,
    tier: work.tier,
    steps: work.steps,
    inputs: 0,
    seconds: 17,
    peakBytes: 9 * 2 ** 30,
  }
  store.set({
    gpu: { devices: [{ index: 0, name: gpu, totalBytes }], others: [], holders: [], pressure: 'ok' },
    backend: {
      ...store.state.backend,
      backends: [
        {
          ...local,
          history: [{ at: 1, model: full.id, name: full.name, build: '1.0', gpu, totalBytes, work, seconds: 8 }],
          variants: [
            { ...variants[0]!, benchmarks: [report] },
            { ...variants[1]!, benchmarks: [{ ...report, phase: 'step', seconds: 0.2 }] },
          ],
        },
      ],
    },
  })
  const shown = mount(<OfferedModels store={store} />)
  await shown.click('比较本机方案')
  expect(shown.text()).toContain('本机实测 1 次中位数 8 秒观测显存峰值 未记录')
  expect(shown.text()).toContain('上游测试17 秒 / 次测试显存峰值 9.0 GB')
  expect(shown.links()).toEqual([{ name: '上游测试', href: url }])
  expect(shown.text()).toContain('目标分辨率1024 × 1024')
  expect(shown.text()).not.toContain('0.2 秒')
  await shown.settle(() => store.set({ settings: { ...store.state.settings, width: 768 } }))
  expect(shown.text()).not.toMatch(/本机实测|上游测试|9.0 GB/)
  expect(shown.text()).toContain('暂无实测')
})

it('an open comparison follows the transfer, resumes against the missing bytes and retries the same failed offer once', async () => {
  const paused: LibraryItem = { ...quant, state: 'downloading', paused: true, progress: { fraction: 0.75 } }
  const { store, local } = comparing([full, paused])
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 25e6, total: 500e9 })
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const shown = mount(<OfferedModels store={store} />)
  await shown.click('比较本机方案')
  expect(shown.text()).toContain('额外下载20 MB')
  expect(shown.said().filter((label) => label === '继续')).toEqual(['继续'])
  await shown.click('继续')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', [quant.id], local.id)
  call.mockClear()
  const failed: LibraryItem = { ...quant, state: 'failed', size: 20e6, problem: '镜像连接中断' }
  await shown.settle(() => store.set({ backend: { ...store.state.backend, backends: [{ ...local, library: { items: [full, failed] } }] } }))
  expect(shown.text()).toContain('镜像连接中断')
  expect(shown.said()).not.toContain('继续')
  expect(shown.said().filter((label) => label === '重试')).toEqual(['重试'])
  await shown.click('重试')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', [quant.id], local.id)
})

it('a single offer has no comparison with a missing sibling or a service that is not confirmed local', async () => {
  const { store, local } = comparing([quant], [])
  const outside: BackendSummary = { ...engine('remote', '远端服务', 'ready'), offers, variants, library: { items: [full] } }
  store.set({ backend: { backends: [local, outside], models: [{ ...installed, backend: outside.id }], runsOn: {} } })
  const shown = mount(<OfferedModels store={store} />)
  await shown.settle()
  expect(shown.said()).not.toContain('比较本机方案')
})

it('the 模型库 opens again as the list it was left as, which the preferences keep for the next start', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const store = holding([model({})])
  const first = mount(<Models store={store} />)
  await first.settle()
  await first.click('列表')
  const again = mount(<Models store={store} />)
  await again.settle()
  expect(again.tagged('div').some((d) => d.class === 'models-list')).toBe(true)
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelsView: 'list' }))
})

it('dragging a model hides the browser card image for the canvas landing preview', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const store = holding([model({})])
  const shown = mount(<Models store={store} />)
  await shown.settle()
  const setData = vi.fn()
  const setDragImage = vi.fn()
  await shown.fire('dragstart', 'model-cell', { dataTransfer: { setData, setDragImage, effectAllowed: '' } })
  expect(setData).toHaveBeenCalledWith('text/plain', 'FLUX.1 dev')
  expect(setDragImage.mock.calls[0]?.slice(1)).toEqual([0, 0])
  expect(setDragImage).toHaveBeenCalledOnce()
  expect(store.state.place).toEqual(CANVAS)
})

/** The library with one model file, which its engine takes for a FLUX.2 klein 4B that only edits. */
async function withEditor() {
  const klein = model({ id: 'sha256:klein', runsOn: ['sdcpp'], capabilities: ['instruct-edit'] })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [klein], total: 1 })
  const store = holding([klein], [engine('sdcpp', 'stable-diffusion.cpp', 'ready')])
  const choice = { id: klein.id, name: klein.name, backend: 'sdcpp', tiers: [], capabilities: ['instruct-edit'] as Capability[] }
  store.set({ backend: { ...store.state.backend, models: [{ ...choice, note: 'Flux.2 · 按 klein 4B 运行' }] } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  return { store, shown }
}

it('a model that only edits can be dragged to the canvas, which is told so and gets nothing to draft with', async () => {
  const { store, shown } = await withEditor()
  const setData = vi.fn()
  await shown.fire('dragstart', 'model-cell', { dataTransfer: { setData, setDragImage: vi.fn(), effectAllowed: '' } })
  expect(setData.mock.calls.map(([type]) => type)).toEqual([EDITOR_TYPE])
  expect(store.state.place).toEqual(CANVAS)
})

it('the details of a model file say what its engine takes it for', async () => {
  const { shown } = await withEditor()
  await shown.click('选择 FLUX.1 dev')
  expect(shown.text()).toContain('stable-diffusion.cppFlux.2按 klein 4B 运行')
})

const sheet = (plugin: string, data: Contribution<'modelSheets'>['data']): Contribution<'modelSheets'> => ({
  kind: 'modelSheets',
  id: 'poster',
  plugin,
  enabled: true,
  builtIn: false,
  version: '1.0.0',
  data,
})

const guide = { source: 'official' as const, url: 'https://example.org/guide', checked: '2020-01-01' }

it('a file with no engine shows only its repository’s sheet, falling back live as plugins are disabled', async () => {
  const file = held('poster')
  const entry = { ...file.entry!, kind: file.kind, architecture: 'base', source: { ref: { repo: 'studio/poster' } } }
  const local = { ...file, name: entry.card.name, entry, runsOn: [] }
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [local], total: 1 })
  const specific = sheet('studio.files', {
    of: [{ repo: 'studio/poster' }],
    facts: [
      { ...guide, topic: 'writing', text: '先写主体' },
      { ...guide, topic: 'writing', text: '再写光线', source: 'community', url: 'https://example.org/example', checked: '2020-02-05' },
    ],
  })
  const general = sheet('studio.base', {
    of: [{ family: 'base' }],
    facts: [{ ...guide, topic: 'parameters', text: '建议 20 步', source: 'measured' }],
  })
  const store = holding([local])
  const update = (...entries: Contribution[]) => store.set({ contributions: { entries } })
  update(general, specific)
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 poster')
  expect(shown.text()).toContain('资料来自 画室笔记')
  expect(shown.text()).toMatch(/提示词写法.*先写主体.*官方.*2020-01-01.*再写光线.*社区.*2020-02-05/)
  expect(shown.text()).toContain('推荐参数未知')
  expect(shown.text()).not.toMatch(/建议 20 步|可能已过时/)
  expect(shown.tagged('a')).toMatchObject([
    { href: guide.url, target: '_blank', rel: 'noreferrer' },
    { href: 'https://example.org/example', target: '_blank', rel: 'noreferrer' },
  ])

  await shown.settle(() => update(general, { ...specific, enabled: false }))
  expect(shown.text()).toContain('资料来自 studio.base')
  expect(shown.text()).toContain('建议 20 步实测')
  expect(shown.text()).not.toMatch(/画室笔记|先写主体/)
  await shown.settle(() => update({ ...general, enabled: false }))
  expect(shown.text()).toContain('没有资料')
  expect(shown.links()).toEqual([])
  await shown.settle(() => update(specific))
  expect(shown.text()).toContain('先写主体')
  expect(shown.text()).not.toContain('没有资料')
})

async function openFromPicker(store: Store, name: string) {
  const info = store.state.backend
  const pick = vi.fn()
  const shown = mount(
    <ModelMenu
      store={store}
      info={info}
      doc={{ nodes: {}, edges: {} }}
      library={store.state.models.models}
      gpu={store.state.gpu}
      listed={recipeRows(info, defaultRecipe(store.state.settings, info), [])}
      picked=""
      tier="high"
      pick={pick}
      close={vi.fn()}
      onKeys={vi.fn()}
    />,
  )
  await shown.click(`查看「${name}」的资料`)
  expect(pick).not.toHaveBeenCalled()
  expect(store.state.place).toMatchObject({ ...placeAt('models'), from: CANVAS })
  shown.show(<Models store={store} />)
  await shown.settle()
  return shown
}

it('an engine’s own weights open the same sheet from the picker and from their row without a file in the index', async () => {
  const { store } = comparing([full], [{ ...installed, identity: 'qwen-image-2.1' }])
  const facts = sheet('studio.files', {
    of: [{ identity: 'qwen-image-2.1' }],
    facts: [{ ...guide, topic: 'writing', text: '把要写进图里的文字放在引号里' }],
  })
  store.set({ contributions: { entries: [facts] } })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [], total: 0 })
  const shown = await openFromPicker(store, full.name)
  expect(store.state.place.setting).toBe(itemOffered(installed.backend, installed.id))
  expect(shown.text()).toContain('把要写进图里的文字放在引号里')
  await shown.click('模型资料')
  expect(shown.links()).toEqual([])
  await shown.click('模型资料')
  expect(shown.links().map((link) => link.href)).toEqual([guide.url])
  expect(shown.said()).toContain('移除')
})

it('the picker finds a member’s exact platform model beyond the first page and credits a plugin absent from personal settings', async () => {
  const cloud = model({
    id: 'cloud:poster',
    name: '海报',
    source: 'cloud',
    locations: [],
    runsOn: ['bfl', 'fal'],
    platforms: [{ backend: 'bfl' }, { backend: 'fal' }],
  })
  const store = holding([], [platform('bfl', 'valid'), platform('fal', 'valid')])
  const m = { ...installed, id: cloud.id, name: cloud.name, identity: 'poster' }
  const info = {
    ...store.state.backend,
    models: [
      { ...m, backend: 'bfl', imageInputs: { maxImages: 3 } },
      { ...m, backend: 'fal', imageInputs: { maxReferences: 6 } },
    ],
  }
  const one = sheet('studio.files', {
    of: [{ identity: 'poster' }],
    facts: [
      { ...guide, topic: 'input', text: '按序号指定参考图' },
      { ...guide, topic: 'terms', text: '发布时须注明来源', url: 'https://example.org/terms' },
    ],
  })
  store.set({
    backend: info,
    server: { name: '工作室', role: 'member' },
    principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] },
    plugins: { ...store.state.plugins, plugins: [] },
    contributions: { entries: [{ ...one, pluginName: '画室笔记' }] },
  })
  const others = Array.from({ length: 200 }, (_, i) => model({ id: `other:${i}`, name: cloud.name }))
  vi.spyOn(api, 'queryModels').mockImplementation((query) => {
    if (query.facets?.favourite) return Promise.resolve({ ...PAGE, models: [], total: 0 })
    if (query.id === cloud.id && !query.text) return Promise.resolve({ ...PAGE, models: [cloud], total: 1 })
    return Promise.resolve({ ...PAGE, models: others, total: others.length + 1 })
  })
  const shown = await openFromPicker(store, cloud.name)
  expect(store.state.place.search).toBe('海报')
  expect(shown.focused()).toBe('海报的模型详情')
  expect(shown.text()).toContain('资料来自 画室笔记')
  expect(shown.text()).toMatch(/Black Forest Labs.*输入图片上限3 张.*fal\.ai.*参考图上限6 张/)
  expect(shown.text()).toContain('擅长未知不擅长未知')
  expect(shown.text()).toContain('许可证未知')
  expect(shown.text()).toContain('使用条款发布时须注明来源官方2020-01-01 核对可能已过时')
  expect(shown.text().match(/可能已过时/g)).toHaveLength(1)
  expect(shown.links().map((link) => link.href)).toEqual([guide.url, 'https://example.org/terms'])
  await shown.click('新建图片')
  expect(store.state.draftModel?.model).toBe(cloud.id)
})

it('a file recommends only a working engine and offers other weights as a separate download without switching models', async () => {
  const original = model({ runsOn: ['unfit', 'local'] })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [original], total: 1 })
  vi.spyOn(api, 'libraryDisk').mockResolvedValue({ free: 100e9, total: 500e9 })
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const variant = { revision: 'flux-dev', name: original.name, format: 'safetensors', precision: 'BF16', model: original.id }
  const local = {
    ...engine('local', '本地引擎', 'ready'),
    offers,
    local: true as const,
    variants: [variant, { ...variant, model: 'quant', precision: 'INT8', offer: 'weights' }],
    library: { items: [{ id: 'weights', kind: 'model' as const, name: '轻量权重', state: 'available' as const, size: 6.2e9 }] },
  }
  const store = holding([original], [local, { ...engine('unfit', '另一引擎', 'ready'), local: true, offers }])
  const choice = { id: original.id, name: original.name, tiers: ['high'], capabilities: original.capabilities }
  store.set({
    backend: {
      ...store.state.backend,
      models: [
        { ...choice, backend: 'local' },
        { ...choice, backend: 'unfit', unfit: '需要 32 GB 显存', seconds: 1 },
      ],
    },
  })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  expect(shown.text()).toContain('本地引擎推荐')
  expect(shown.text()).toContain('需要 32 GB 显存')
  expect(shown.text()).not.toContain('轻量权重')
  expect(shown.text()).not.toContain('最快')
  await shown.click('更多运行方案1')
  expect(shown.text()).toContain('INT8')
  expect(shown.text()).toContain('额外下载6.2 GB')
  expect(call).not.toHaveBeenCalled()
  await shown.click('下载')
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['weights'], 'local')
  await shown.click('新建图片')
  expect(store.state.draftModel?.model).toBe(original.id)
})

it('the 模型库 opened at a model a message names searches for it', async () => {
  const query = vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [], total: 0 })
  const store = holding([model({})])
  store.set({ place: { ...placeAt('models'), search: 'SDXL base' } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'SDXL base' }))
})

it('an empty library keeps no column for facets beside its ways in', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [], total: 0 })
  const shown = mount(<Models store={holding([])} />)
  await shown.settle()
  expect(shown.tagged('aside')).toEqual([])
  expect(shown.tagged('div').some((d) => d.class === 'models-main no-facets')).toBe(true)
})

it('selecting a platform’s model shows each platform it runs on with its price there, and the way to each platform', async () => {
  const flux = model({
    id: 'cloud:flux-1-kontext-pro',
    source: 'cloud',
    locations: [],
    size: 0,
    runsOn: ['bfl', 'fal'],
    platforms: [
      { backend: 'bfl', prices: [{ tier: 'high', per: 'run', amount: 0.04, currency: 'USD' }] },
      { backend: 'fal', prices: [{ tier: 'high', per: 'run', amount: 0.05, currency: 'USD' }] },
    ],
  })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  const store = holding(
    [],
    [
      { id: 'bfl', name: 'Black Forest Labs', plugin: 'picreation.bfl', ready: true, cloud: true, offers: {} },
      { id: 'fal', name: 'fal.ai', plugin: 'picreation.fal', ready: true, cloud: true, offers: {} },
    ],
  )
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  expect(shown.text()).toMatch(/Black Forest Labs.*US\$0\.04\/张.*fal\.ai.*US\$0\.05\/张/)
  expect(shown.said()).toContain('查看「fal.ai」的密钥和花费')
  await shown.click('查看「Black Forest Labs」的密钥和花费')
  expect(store.state.place).toEqual({ ...placeAt('engine', 'picreation.bfl'), from: CANVAS })
})

it('sorting the 模型库 asks the kernel for the order picked', async () => {
  const query = vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const shown = mount(<Models store={holding([model({})])} />)
  await shown.settle()
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'name' }))
  await shown.click('名称')
  await shown.click('大小')
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'size' }))
})

it('the 模型库 keeps the order picked when it opens again, which the preferences keep for the next start', async () => {
  const query = vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  const store = holding([model({})])
  const first = mount(<Models store={store} />)
  await first.settle()
  await first.click('名称')
  await first.click('大小')
  query.mockClear()
  const again = mount(<Models store={store} />)
  await again.settle()
  expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'size' }))
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ modelsSort: 'size' }))
})

it('a member of a server sees its models with what changes the library greyed in place, 仅所有者, and changes nothing', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const imported = vi.spyOn(api, 'importModels').mockClear()
  const removed = vi.spyOn(api, 'removeModels').mockClear()
  const store = holding([model({})])
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  const owners = ['导入文件夹', '导入模型文件', '重新扫描模型文件夹', '重新读取资料', '移动到文件夹', '删除']
  const greyed = shown.tagged('button').filter((b) => owners.includes(b['aria-label'] ?? ''))
  expect(greyed.map((b) => [b['aria-label'], b['aria-disabled'], b['data-tip']])).toEqual(
    owners.map((label) => [label, 'true', '仅所有者：模型库由服务器所有者管理']),
  )
  await shown.click('删除')
  expect([shown.said().includes('确认删除'), imported.mock.calls.length, removed.mock.calls.length]).toEqual([false, 0, 0])
  // The toolbar's, greyed; the grid's last cell, which imports, is not offered at all.
  expect(shown.said().filter((said) => said.includes('导入文件夹'))).toEqual(['导入文件夹'])
})

it('a member of a server stars a model for themselves, as stars are each person’s', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const favourite = vi.spyOn(api, 'favouriteModels').mockClear().mockResolvedValue(undefined)
  const store = holding([model({})])
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  await shown.click('收藏')
  expect(favourite).toHaveBeenCalledWith([model({}).id], true)
})

it.each([
  ['asks its owner for', false, '请求下载'],
  ['downloads at once, as its owner lets anyone,', true, '下载'],
])('a member of a server %s a model its engines offer', async (_, anyone, label) => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const store = holding([model({})], [backend('comfyui@server', 'Wan 2.2')])
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'own'] } })
  store.set({ serverState: { view: { anyone } } as never })
  const shown = mount(<OfferedModels store={store} />)
  await shown.settle()
  await shown.click(label)
  expect(call).toHaveBeenCalledExactlyOnceWith('download', ['Wan 2.2'], 'comfyui@server')
})

it.each([
  ['waits for its owner reads 等待批准 and asks nothing more', undefined, '等待批准', 1],
  ['its owner declined reads 已拒绝 and may be asked again', 1, '已拒绝', 2],
])(
  'a member’s model they asked for of one server engine that %s, while another engine’s item of the same id may be asked for',
  async (_, declinedAt, says, asking) => {
    vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [model({})], total: 1 })
    const engines = ['comfyui', 'swarm'].map((id) => ({ ...backend(`${id}@server`, 'Wan 2.2'), machine: 'server' }))
    const store = holding([model({})], engines)
    store.set({ principal: { ...store.state.principal, account: 'm', scopes: ['view', 'edit', 'run', 'own'] } })
    const offered = itemOffered('comfyui', 'Wan 2.2')
    const request = { id: 'r', account: { id: 'm', name: '成员' }, name: 'Wan 2.2', offered, at: 1, pickle: false, declinedAt }
    store.set({ serverState: { view: { anyone: false, requests: [request] } } as never })
    const shown = mount(<OfferedModels store={store} />)
    await shown.settle()
    expect({
      says: shown.text().split(says).length - 1,
      asking: shown.said().filter((label) => label === '请求下载').length,
    }).toEqual({ says: 1, asking })
  },
)

it('a selection of platforms’ models alone greys what the bar does to files in place, saying why', async () => {
  const flux = model({ id: 'cloud:flux', source: 'cloud', locations: [], size: 0, runsOn: [] })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  const shown = mount(<Models store={holding([])} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  const bar = shown.tagged('button').filter((b) => ['重新读取资料', '移动到文件夹', '删除'].includes(b['aria-label'] ?? ''))
  expect(bar.map((b) => [b['aria-disabled'], b['data-tip']])).toEqual(Array(3).fill(['true', '不支持：云端模型不在本机']))
  await shown.click('删除')
  expect(shown.said()).not.toContain('确认删除')
})

it.each([
  [
    'a file no engine here runs, saying which engine it needs',
    model({ state: 'partial', missing: [VAE], runsOn: ['sdcpp'] }),
    engine('sdcpp', SDCPP, 'absent'),
    `未安装：${SDCPP}`,
  ],
  [
    'a platform’s model the last check of its platform did not reach, saying so',
    model({ id: 'cloud:flux', source: 'cloud', locations: [], size: 0, runsOn: ['bfl'] }),
    platform('bfl', 'offline'),
    '未连接：上次检查连不上「Black Forest Labs」',
  ],
  [
    'a model unfit for this machine, whatever part it lacks besides',
    model({ state: 'partial', missing: [VAE], runsOn: ['sdcpp'], capabilities: [], unfit: '该模型需要 8 GB 显存' }),
    engine('sdcpp', SDCPP, 'ready'),
    '不支持：该模型需要 8 GB 显存',
  ],
] as [string, LibraryModel, BackendSummary, string][])('the details of %s grey 新建图片 in place', async (_, picked, backend, tip) => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [picked], total: 1 })
  const store = holding([], [backend])
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  const button = shown.tagged('button').find((b) => b['aria-label'] === '新建图片')
  expect([button?.['aria-disabled'], button?.['data-tip']]).toEqual(['true', tip])
  await shown.click('新建图片')
  expect(store.state.draftModel).toBeNull()
})

it('重试 on a platform’s model the last check did not reach asks that platform again', async () => {
  const check = vi.spyOn(api, 'checkKey').mockResolvedValue(undefined as never)
  const flux = model({ id: 'cloud:flux', source: 'cloud', locations: [], size: 0, runsOn: ['bfl', 'fal'] })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  const shown = mount(<Models store={holding([], [platform('bfl', 'offline'), platform('fal', 'none')])} />)
  await shown.settle()
  await shown.click('重试')
  expect(check).toHaveBeenCalledExactlyOnceWith('bfl')
})

it.each([
  ['card', ModelTile],
  ['list row', ModelLine],
])('a remote machine that is offline reads 未连接 and leads to its card from the %s', async (_, View) => {
  const remote = offlineMachine()
  const onEngines = vi.fn()
  const shown = mount(
    <View
      model={model({ runsOn: [remote.id] })}
      names={namesOf([remote])}
      selected={false}
      onSelect={() => undefined}
      onEngines={onEngines}
    />,
  )
  expect(shown.text()).toContain('未连接')
  await shown.click('去远程机器')
  expect(onEngines).toHaveBeenCalledExactlyOnceWith(remote.plugin, 'm1')
})

it('a selected model whose remote machine is offline opens that machine with a return path', async () => {
  const remote = offlineMachine()
  const flux = model({ runsOn: [remote.id] })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  const store = holding([flux], [remote])
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  expect(shown.text()).toContain('未连接')
  await shown.click('去远程机器')
  expect(store.state.place).toEqual({ ...machineCard('m1'), from: CANVAS })
})

it('全选 selects every model the search finds, past the pages the window asked for', async () => {
  const all = Array.from({ length: 1200 }, (_, i) => model({ id: `sha256:${i}`, name: `m${i}` }))
  vi.spyOn(api, 'queryModels').mockImplementation((s) =>
    Promise.resolve({ ...PAGE, models: all.slice(s.offset ?? 0, (s.offset ?? 0) + (s.limit ?? 100)), total: all.length }),
  )
  const shown = mount(<Models store={holding([])} />)
  await shown.settle()
  await shown.click('全选')
  expect(shown.text()).toContain('已选1200')
})

it('a card shows the cover set on the model’s card over its colours', () => {
  const cover = 'https://example.com/flux.jpg'
  const html = renderToStaticMarkup(
    <ModelTile
      model={model({ entry: { card: { name: 'FLUX.1 dev', cover } } as LibraryModel['entry'] })}
      names={NAMES}
      selected={false}
      onSelect={() => undefined}
      onEngines={() => undefined}
    />,
  )
  expect(html).toContain(`<img class="model-cover-picture" src="${cover}"`)
})

it.each([
  ['card', ModelTile],
  ['list row', ModelLine],
])('a favourite model shows its heart in the %s', (_, View) => {
  const html = renderToStaticMarkup(
    <View model={model({ favourite: true })} names={NAMES} selected={false} onSelect={() => undefined} onEngines={() => undefined} />,
  )
  expect(html).toContain('aria-label="已收藏"')
})

it.each([
  ['the app downloaded, whose files go anyway, without the switch to delete files', '/data/models/flux.safetensors', false],
  ['in another folder, with the switch to delete its file too', '/sd/models/flux.safetensors', true],
])('deleting a model %s says the platform’s model selected with it is left alone', async (_, path, switched) => {
  const local = model({ id: 'sha256:a', locations: [path] })
  const cloud = model({ id: 'cloud:x', name: 'Seedream', source: 'cloud', locations: [], size: 0 })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [local, cloud], total: 2 })
  const store = holding([])
  store.set({ models: { ...store.state.models, folders: [{ path: '/data/models', own: true }] } })
  const shown = mount(<Models store={store} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  await shown.click('选择 Seedream')
  await shown.click('删除')
  expect(shown.text()).toContain('选中的 1 个云端模型不受影响')
  expect(shown.said().includes('同时删除原文件')).toBe(switched)
})

it('a model says how many of the person’s projects use it, and deleting it names them', async () => {
  const entry = { format: 'file', source: {}, sha256: 'a', card: { name: 'FLUX.1 dev' } }
  const flux = model({ id: 'sha256:a', entry: entry as unknown as LibraryEntry })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  vi.spyOn(api, 'projectModels').mockResolvedValue([
    { name: '海报', refs: ['sha256:a'] },
    { name: '封面', refs: ['sha256:a', 'sha256:lora'] },
    { name: '草稿', refs: ['sha256:other'] },
  ])
  const shown = mount(<Models store={holding([flux])} />)
  await shown.settle()
  expect(shown.text()).toContain('用于 2 个项目')
  await shown.click('选择 FLUX.1 dev')
  await shown.click('删除')
  expect(shown.text()).toContain('「海报」「封面」仍在使用')
})

it('a model’s recommended settings are named as the app names those parameters', async () => {
  const card = { name: 'FLUX.1 dev', settings: { steps: 28, cfg: 3.5 } }
  const flux = model({ entry: { format: 'folder', source: {}, card } as unknown as LibraryEntry })
  vi.spyOn(api, 'queryModels').mockResolvedValue({ ...PAGE, models: [flux], total: 1 })
  const shown = mount(<Models store={holding([flux])} />)
  await shown.settle()
  await shown.click('选择 FLUX.1 dev')
  await shown.click('编辑')
  expect(shown.text()).toMatch(/步数28.*CFG3\.5/)
  expect(shown.text()).not.toContain('steps')
})

it('while no engine here can generate, the engine that lists most of the files brought in is installed for all of them in one action', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined as never)
  const absent = (id: string, name: string, size: number) =>
    ({
      ...engine(id, name, 'absent'),
      library: { items: [{ kind: 'engine', id: `${id}-build`, name, state: 'available', size }] },
    }) as unknown as BackendSummary
  const file = (id: string, backend: string) => ({ id, name: id, backend, tiers: [''], capabilities: ['text-to-image'], file: `/sd/${id}` })
  const store = new Store(
    {
      backend: {
        models: [
          ...[file('a', 'diffusers'), file('b', 'diffusers'), file('c', 'sdcpp')],
          { ...file('sam', 'onnx'), capabilities: ['segment'] },
        ],
        // One that only selects objects runs already, and generates nothing.
        backends: [
          absent('diffusers', 'Diffusers', 2.1e9),
          absent('sdcpp', 'stable-diffusion.cpp', 40e6),
          engine('onnx', 'ONNX Runtime', 'ready'),
        ],
        runsOn: {},
      },
      envs: [],
      runs: [],
      document: { nodes: {}, edges: {} },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<EngineForImported store={store} />)
  await page.click('安装 Diffusers2.1 GB')
  expect({ said: page.text().startsWith('这 2 个模型可用 Diffusers 运行'), sent: call.mock.calls }).toEqual({
    said: true,
    sent: [['download', ['diffusers-build'], 'diffusers']],
  })
})
