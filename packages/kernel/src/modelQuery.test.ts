import type { ModelEntry } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { libraryModels, queryModels, type Holdings } from './modelQuery'
import type { BackendInfo, BackendModel } from './shared/api'
import { modelQuerySchema, type LibraryEntry, type LibraryModel } from './shared/models'

const lora: ModelEntry = {
  id: 'sha256:aa',
  sha256: 'aa',
  path: '/data/models/film.safetensors',
  copies: [],
  kind: 'lora',
  architecture: 'sd1',
  format: 'safetensors',
  size: 10,
  modified: 0,
  downloaded: true,
  source: {},
  card: { name: 'Film' },
}

/** A platform's model, which the backends' catalogs name by its 模型库 id. */
const offered = (backend: string, id: string): BackendModel => ({
  id: `cloud:${backend}:${id}`,
  name: id,
  backend,
  tiers: [],
  capabilities: ['text-to-video'],
})
const backend = (id: string, missing?: string): BackendInfo['backends'][number] => ({
  id,
  name: id,
  plugin: id,
  ready: true,
  cloud: true,
  ...(missing ? { missing } : {}),
  offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
})

const holdings: Holdings = {
  entries: [lora],
  about: () => ({}),
  info: {
    models: [offered('keyed', 'clip-maker'), offered('keyless', 'other-maker'), offered('refused', 'third-maker')],
    runsOn: {},
    backends: [
      backend('keyed'),
      backend('keyless', 'API Key'),
      { ...backend('refused'), key: { state: 'invalid', reason: 'API 密钥无效' } },
    ],
  },
  libraries: [],
  incoming: [{ path: '/data/models/new.safetensors', name: 'New', kind: 'lora', bytes: 4, size: 8 }],
  updates: { 'sha256:aa': { version: 'v2', page: 'https://hub.example/m/1' } },
}

describe('libraryModels', () => {
  it('lists a newer version, a download under way and the models of platforms with a key, one refused too, each in its state', () => {
    expect(libraryModels(holdings).map(({ id, state, kind, source }) => ({ id, state, kind, source }))).toEqual([
      { id: 'sha256:aa', state: 'update', kind: 'lora', source: 'downloaded' },
      { id: 'download:/data/models/new.safetensors', state: 'downloading', kind: 'lora', source: 'downloaded' },
      { id: 'cloud:keyed:clip-maker', state: 'ready', kind: 'video', source: 'cloud' },
      { id: 'cloud:refused:third-maker', state: 'ready', kind: 'video', source: 'cloud' },
    ])
  })

  it.each([
    ['a picture', ['text-to-image'], 'model'],
    ['a video', ['image-to-video'], 'video'],
    ['only an edit step’s task', ['remove-background'], 'other'],
  ] as const)('a platform’s model that makes %s is of kind %s', (_, capabilities, kind) => {
    const models = [{ ...offered('keyed', 'm'), capabilities: [...capabilities] }]
    const [listed] = libraryModels({ ...holdings, entries: [], incoming: [], info: { ...holdings.info, models } })
    expect(listed?.kind).toBe(kind)
  })

  it('offers a part a model lacks only from the backends that run it, and none once the person calls it a LoRA', () => {
    const flux: ModelEntry = { ...lora, id: 'sha256:bb', path: '/data/models/flux.safetensors', kind: 'model', architecture: 'flux' }
    const vae = { id: 'ae', kind: 'vae' as const, name: 'AE', state: 'available' as const }
    const local: BackendModel = { id: flux.id, name: 'Flux', backend: 'local', tiers: [], capabilities: [], file: flux.path }
    const lacking: Holdings = {
      ...holdings,
      entries: [flux],
      about: () => ({ lacks: ['vae'] }),
      info: { ...holdings.info, models: [local], backends: [backend('local'), backend('other')] },
      libraries: [
        ['local', { items: [vae] }],
        ['other', { items: [{ ...vae, id: 'sd-vae' }] }],
      ],
      incoming: [],
      updates: {},
    }
    expect(libraryModels(lacking)[0]).toMatchObject({
      state: 'partial',
      missing: [{ kind: 'vae', offers: [{ backend: 'local', item: 'ae' }] }],
    })
    expect(libraryModels({ ...lacking, entries: [{ ...flux, kind: 'lora' }] })[0]).toMatchObject({ state: 'ready' })
  })

  it.each<[string, Partial<BackendModel>[], LibraryModel['lacking']]>([
    [
      'one engine lacks for it, with where to get it',
      [{ lacking: ['VAE 文件'], note: '缺少VAE 文件，请导入' }],
      { count: 1, why: '缺少VAE 文件，请导入' },
    ],
    ['one engine lacks where another cannot run it', [{ unfit: '显存不足' }, { lacking: ['A', 'B'] }], { count: 2, why: '缺少 A、B' }],
    ['nothing, as another engine runs it', [{ lacking: ['A'] }, {}], undefined],
    ['nothing, as no engine can run it', [{ unfit: '显存不足' }], undefined],
  ])('tells of a model file %s', (_, offers, lacking) => {
    const file: ModelEntry = { ...lora, id: 'sha256:bb', kind: 'model' }
    const models = offers.map((m, i): BackendModel => ({ id: file.id, name: 'M', backend: `b${i}`, tiers: [], capabilities: [], ...m }))
    const held: Holdings = { ...holdings, entries: [file], incoming: [], updates: {}, info: { ...holdings.info, models } }
    expect(libraryModels(held)[0]?.lacking).toEqual(lacking)
  })

  it.each<[string, LibraryEntry, LibraryModel['machines']]>([
    [
      'one held only by a remote machine',
      { ...lora, path: undefined, machines: { 'm-a': { present: true, checkedAt: 1 } } },
      [{ machine: 'm-a', present: true }],
    ],
    [
      'one held here and by a remote machine that no longer lists it',
      { ...lora, machines: { 'm-a': { present: false, checkedAt: 1 } } },
      [
        { machine: null, present: true },
        { machine: 'm-a', present: false },
      ],
    ],
  ])('lists the machines that hold %s, this one first', (_, entry, machines) => {
    const held: Holdings = { ...holdings, entries: [entry], incoming: [], updates: {} }
    expect(libraryModels(held)[0]).toMatchObject({ id: lora.id, machines })
  })

  it.each([
    ['its entry', { id: lora.id }],
    ['its own id and the path of its file', { id: 'film', file: lora.path }],
    ['its own id and only the name of its file', { id: 'film', fileName: 'film.safetensors' }],
  ])('lists a backend that offers a LoRA by %s as one it runs on', (_, named) => {
    const comfy = { ...backend('comfy'), offers: { ...backend('comfy').offers, loras: [{ ...named, name: 'Film' }] } }
    const offering: Holdings = { ...holdings, info: { ...holdings.info, models: [], backends: [comfy] }, incoming: [], updates: {} }
    expect(libraryModels(offering).find((m) => m.id === lora.id)?.runsOn).toEqual(['comfy'])
  })
})

describe('queryModels', () => {
  it('locates an exact id beyond the first page of matching names without bypassing other filters', () => {
    const models = [lora.id, 'sha256:ab'].map((id) => ({ ...lora, id }))
    const all = libraryModels({ ...holdings, entries: models, incoming: [] })
    const by = (filters: object) => queryModels(all, modelQuerySchema.parse({ text: 'Film', limit: 1, ...filters }), [], holdings.info, [])
    expect(by({}).models.map((m) => m.id)).toEqual([lora.id])
    expect(by({ id: 'sha256:ab' })).toMatchObject({ total: 1, models: [{ id: 'sha256:ab' }], disk: { kinds: { lora: 20 } } })
    expect(by({ id: 'sha256:ab', facets: { kind: ['video'] } }).total).toBe(0)
    expect(by({ id: 'sha256:a' }).total).toBe(0)
  })

  it('finds tools provided by any running place, counting each model once and keeping tasks separate', () => {
    const file: ModelEntry = { ...lora, kind: 'model' }
    const models: BackendModel[] = [
      { ...offered('keyed', 'clip'), creative: { motion: { mode: 'prompt' } } },
      {
        id: file.id,
        name: '海报',
        tiers: [],
        backend: 'a',
        capabilities: ['text-to-image'],
        creative: { layout: { modes: ['generate'] } },
      },
      {
        id: file.id,
        name: '海报',
        tiers: [],
        backend: 'b',
        capabilities: ['text-to-image'],
        creative: { layout: { modes: ['reference'], palette: { global: 2, region: 1 } } },
      },
    ]
    const info = { ...holdings.info, models }
    const all = libraryModels({ ...holdings, entries: [file], incoming: [], info })
    const by = (tool: string) => queryModels(all, modelQuerySchema.parse({ facets: { makes: [tool] } }), [], info, [])
    const posters = by('creative:palette')
    expect(posters.models.map((m) => [m.id, m.capabilities])).toEqual([[file.id, ['text-to-image']]])
    expect(posters.facets.makes).toMatchObject({ 'creative:layout': 1, 'creative:palette': 1, 'creative:motion': 1 })
    expect(by('creative:motion').models.map((m) => m.name)).toEqual(['clip'])
  })
  it('counts each model under the state its card says, as a platform not reached or an engine not installed', () => {
    const ark = { ...backend('ark'), key: { state: 'unknown' as const, offline: true as const } }
    const build = { id: 'cpu', kind: 'engine' as const, name: 'CPU', state: 'available' as const }
    const sdcpp = { ...backend('sdcpp'), cloud: false, ready: false, library: { items: [build] } }
    const listed = (patch: Partial<LibraryModel>): LibraryModel => ({
      id: 'm',
      name: 'M',
      kind: 'model',
      state: 'ready',
      source: 'cloud',
      locations: [],
      machines: [],
      size: 0,
      runsOn: ['ark'],
      capabilities: ['text-to-image'],
      favourite: false,
      ...patch,
    })
    const models = [
      ...['a', 'b', 'c', 'd'].map((id) => listed({ id: `cloud:ark:${id}` })),
      listed({ id: lora.id, kind: 'lora', state: 'partial', source: 'imported', runsOn: ['sdcpp'] }),
    ]
    const page = queryModels(models, modelQuerySchema.parse({}), [], { backends: [ark, sdcpp] }, [])
    expect(page.facets.state).toEqual({ disconnected: 4, uninstalled: 1 })
  })
})
