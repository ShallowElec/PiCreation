import type { BackendInfo, Contribution, Session } from '@picreation/kernel/shared/api'
import type { LibraryModel, ModelsPage } from '@picreation/kernel/shared/models'
import type { LibraryState } from '@picreation/plugin-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { placeAt } from '../../places/places'
import { draggedOf, FacetColumn, familyNames, Models, ModelTile, OFFERED, Offered } from './Models'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A family `id` named `name` that a plugin, turned on or not, contributes. */
const family = (id: string, name: string, enabled = true) =>
  ({ plugin: 'p', version: '1', enabled, builtIn: false, kind: 'modelFamilies', id, data: { name, kind: 'image' } }) as Contribution

const NAMES = { backends: new Map([['comfyui', 'ComfyUI']]), families: familyNames([family('flux', 'Flux'), family('sdxl', 'SDXL')]) }

const model = (patch: Partial<LibraryModel>): LibraryModel => ({
  id: 'm',
  name: 'FLUX.1 dev',
  kind: 'model',
  state: 'ready',
  source: 'imported',
  locations: ['/models/flux.safetensors'],
  size: 23.8e9,
  runsOn: ['comfyui'],
  capabilities: ['text-to-image'],
  favourite: false,
  ...patch,
})

const VAE = { kind: 'vae' as const, offers: [{ backend: 'comfyui', item: 'ae', name: 'FLUX VAE', size: 335e6 }] }

it.each([
  ['a ready model', {}, ['可用', '23.8 GB', 'ComfyUI', '图片']],
  ['a model lacking a part a backend offers', { state: 'partial', missing: [VAE] }, ['缺配件', '补全 VAE', '335 MB']],
  ['a model lacking a part nothing offers', { state: 'partial', missing: [{ kind: 'text-encoder', offers: [] }] }, ['缺 文本编码器']],
  ['a model downloading', { state: 'downloading', progress: { bytes: 6e9, size: 24e9 } }, ['下载中', '25%']],
  ['a model with a newer version', { state: 'update' }, ['可更新']],
  ['a model no backend runs', { runsOn: [] }, ['暂无引擎']],
  [
    'a platform’s model',
    { source: 'cloud', locations: [], size: 0, prices: [{ tier: 'high', per: 'run', amount: 0.3, currency: 'CNY' }] },
    ['云端', '¥0.30/张'],
  ],
  [
    'a model under a non-commercial licence',
    { entry: { card: { name: 'FLUX.1 dev', licence: 'flux-1-dev-non-commercial-license' } } },
    ['非商用许可'],
  ],
] as [string, Partial<LibraryModel>, string[]][])('a card shows how %s stands', (_, patch, shown) => {
  const html = renderToStaticMarkup(<ModelTile model={model(patch)} names={NAMES} selected={false} onSelect={() => undefined} />)
  for (const text of shown) expect(html).toContain(text)
})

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
  ['asks for a value of a facet', {}, '基础模型2', { kind: ['model'] }],
  ['asks for another value of the same facet besides', { kind: ['model'] }, 'LoRA1', { kind: ['model', 'lora'] }],
  ['asks a value of another facet too', { kind: ['model'] }, 'SDXL3', { kind: ['model'], base: ['sdxl'] }],
  ['drops a value asked, and the facet with its last value', { kind: ['model'], base: ['sdxl'] }, '基础模型2', { base: ['sdxl'] }],
  ['asks for a state from the list of states', {}, '缺配件1', { state: ['partial'] }],
])('clicking a facet’s chip %s', async (_, facets, chip, asked) => {
  const onChange = vi.fn()
  const shown = mount(
    <FacetColumn page={PAGE} facets={facets} names={NAMES} unrecognised={false} onChange={onChange} onUnrecognised={() => undefined} />,
  )
  await shown.click(chip)
  expect(onChange).toHaveBeenCalledWith(asked)
})

const choice = (id: string, file: string) => ({ id, name: id, file })
const offers = { vaes: [], loras: [choice('detail-lora', '/models/loras/detail.safetensors')], samplers: [], schedulers: [], controls: [] }
/** ComfyUI, ready, running SDXL (the default, as the first) and Flux from their files, named by their entries, with one LoRA. */
const INFO = {
  id: 'comfyui',
  name: 'ComfyUI',
  ready: true,
  capabilities: ['text-to-image'],
  ...offers,
  models: [choice('sha256:sdxl', '/models/sdxl.safetensors'), choice('sha256:flux', '/models/flux.safetensors')].map((c) => ({
    ...c,
    backend: 'comfyui',
    tiers: ['high'],
    capabilities: ['text-to-image'],
  })),
  backends: [{ id: 'comfyui', name: 'ComfyUI', plugin: 'p', ready: true, offers }],
  settings: [],
  credentials: [],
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
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  ['a model a backend runs drafts with that model', { id: 'sha256:flux' }, { model: 'sha256:flux', refs: [] }],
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

it('offers the model files of every backend, not only the one that runs pictures, and fetches each from its own', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockResolvedValue(undefined)
  const session = {
    runs: [],
    backend: { id: 'moss', backends: [backend('comfyui', 'Wan 2.2'), backend('moss', 'MOSS-Image')] },
  }
  const shown = mount(<Offered store={new Store(session as unknown as Session, { state: 'idle' })} />)
  expect(shown.text()).toContain('MOSS-Image')
  expect(shown.text()).toContain('Wan 2.2')
  expect(shown.text()).not.toContain('Wan 2.2 引擎')
  await shown.click('下载')
  expect(call).toHaveBeenCalledWith('download', ['Wan 2.2'], 'comfyui')
})

it('an empty library offers each way in: the recommended models, a folder to import, and each other tool’s folder found', async () => {
  const empty: ModelsPage = { ...PAGE, models: [], total: 0 }
  vi.spyOn(api, 'queryModels').mockResolvedValue(empty)
  const share = vi.spyOn(api, 'importModels').mockResolvedValue(undefined as never)
  const session = {
    runs: [],
    backend: { id: 'moss', models: [], backends: [backend('moss', 'MOSS-Image')] },
    models: { models: [], folders: [], found: [{ tool: 'ComfyUI', path: '/home/me/ComfyUI/models' }] },
    downloads: { downloads: [] },
    contributions: { entries: [] },
  }
  const shown = mount(<Models store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  expect(shown.text()).toContain('模型库还是空的')
  expect(shown.said()).toEqual(expect.arrayContaining(['下载推荐的', '导入文件夹', '共用 /home/me/ComfyUI/models']))
  await shown.click('共用 /home/me/ComfyUI/models')
  expect(share).toHaveBeenCalledWith(['/home/me/ComfyUI/models'])
})

it.each([
  ['at 可下载 brings them into view once its first page has given the grid its height, and not again', OFFERED, 1],
  ['at its top leaves 可下载 where it is', placeAt('models'), 0],
])('the library opened %s', async (_, where, times) => {
  let answer!: (page: ModelsPage) => void
  vi.spyOn(api, 'queryModels').mockReturnValue(new Promise((resolve) => (answer = resolve)))
  const session = {
    runs: [],
    backend: { id: 'moss', models: [], backends: [backend('moss', 'MOSS-Image')] },
    models: { models: [model({})], folders: [], found: [] },
    downloads: { downloads: [] },
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ place: where })
  const shown = mount(<Models store={store} />)
  expect(shown.scrolled()).toEqual([])
  await shown.settle(() => answer(PAGE))
  await shown.settle(() => store.set({ downloads: { ...store.state.downloads } }))
  const offered = shown.scrolled().filter((s) => s.attrs['data-setting'] === OFFERED.setting)
  expect(offered.map((s) => s.times)).toEqual(times ? [times] : [])
})
