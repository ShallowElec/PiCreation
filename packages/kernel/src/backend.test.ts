import { createHash, randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  BackendCatalog,
  Capability,
  ControlChoice,
  Cost,
  CreativeTools,
  GenerateRequest,
  LibraryState,
  ModelChoice,
  ModelEntry,
  ModelField,
  SelectionWay,
} from '@picreation/plugin-api'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createProvider } from '@picreation/provider-kit'
import { OWNER } from './auth'
import { codec, pictureSize } from './codec'
import { runCompute, type TurnLimits } from './computeTarget'
import { LOCAL_LANE, RunQueue } from './runs'
import { STRUCK_REASON, type BackendInfo, type Contribution, type KeyCheck, type UpdatePolicy } from './shared/api'
import { SERVER_MACHINE } from './shared/calls/machines'
import { localStart } from './shared/standing'
import { OWNER as OWNER_ACCOUNT } from './shared/calls/worker'
import { levelOf, placeOf, placesOf, studioRecipe, type Input, type Recipe } from './shared/image'
import { creativePlan } from './shared/creativePlan'
import { motionSchema, type Region } from './shared/regions'
import { placesShown, offerWords, type NamedPlaces, type Offer } from './shared/places'
import type { Bitmap, Codec } from './edits'
import { lies, photo, UPRIGHT } from './fakePhoto'
import {
  Backends,
  estimated,
  requestFor,
  type BackendCalls,
  type Call,
  type GenerateHooks,
  type Job,
  type PluginCredentials,
  type CallCheck,
  type RunProgress,
  type TaskCall,
} from './backend'
import { KeptRuns } from './keptRuns'
import { libraryModels } from './modelQuery'
import { wholeRun } from './redraw'
import { ProviderHealth } from './providerHealth'
import { beyond, type Estimate } from './spend'
import { RequestFolders } from './requestFolders'
import { RunHistory } from './performance'
import { uprightCopies } from './upright'
import { workerNaming } from './worker'

let requests: RequestFolders
beforeAll(async () => {
  requests = await RequestFolders.create()
})
afterAll(() => requests.close())

const recipe: Recipe = {
  output: 'image',
  prompt: '灯塔',
  negative: '',
  model: 'm',
  tier: 'high',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'moss',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: 10,
  width: 1024,
  height: 768,
  count: 2,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 0.8, start: 0, end: 0.5 },
  refs: [],
}

const catalog = { controls: [{ id: 'adapter.safetensors', name: 'a', kinds: ['depth'] }] }

function sheet(
  id: string,
  match: Contribution<'modelSheets'>['data']['of'][number],
  samplingDefaults: NonNullable<ModelChoice['samplingDefaults']>,
  promptLanguages?: string[],
): Contribution<'modelSheets'> {
  return {
    kind: 'modelSheets',
    id,
    plugin: 'test.guide',
    version: '1.0.0',
    builtIn: false,
    enabled: true,
    data: {
      of: [match],
      facts: [
        { topic: 'parameters', text: 'Recommended settings', source: 'official', url: 'https://example.org/', checked: '2027-01-01' },
      ],
      samplingDefaults,
      ...(promptLanguages && { promptLanguages }),
    },
  }
}

const input = (role: Input['role'], asset: string): Input => ({ role, node: asset, asset })
const job = (inputs: Input[], overrides: Partial<Recipe> = {}): Job => ({ node: 'n', recipe: { ...recipe, ...overrides }, inputs })
const files = (asset: string) => `/project/assets/${asset}`

describe('requestFor', () => {
  it('sends the English kept beside the words of a recipe', () => {
    const english = [
      { of: '灯塔', text: 'a lighthouse' },
      { of: '文字', text: 'text' },
    ]
    const sent = requestFor(job([], { negative: '文字', english }), 0, { controls: [] }, files, '/tmp/run')
    expect(sent).toMatchObject({ prompt: 'a lighthouse', negative: 'text' })
  })

  it('never turns a queued sound into more expensive speech when its model stops offering sound effects', async () => {
    const sound = job([], { output: 'audio', prompt: '风声', duration: 4, tier: 'standard', count: 1 })
    const platform = (amount: number, uses: Record<string, { operation: string }>) =>
      createProvider({
        schemaVersion: 1,
        id: 'sound',
        baseUrl: 'https://sound.example/v1',
        auth: { header: 'authorization', value: 'Key {{credentials.apiKey}}' },
        currency: 'CNY',
        models: [{ id: 'm', name: 'Sound', uses, price: [{ amount }] }],
        operations: { make: { submit: { url: '/make' }, outputs: { list: 'audio', url: 'url' } } },
      })
    const speech = { 'text-to-speech': { operation: 'make' } }
    const before = platform(1, { ...speech, 'text-to-audio': { operation: 'make' } })
    const quoted = requestFor(sound, 0, before.catalog(), files, '/tmp/run')
    expect(quoted.task).toBeUndefined()
    expect(quoted.duration).toBe(4)
    expect(await before.check!(quoted, {})).toMatchObject({ ok: true, cost: { amount: 1, currency: 'CNY' } })

    const after = platform(3, speech)
    const queued = requestFor(sound, 0, after.catalog(), files, '/tmp/run')
    expect(await after.check!(queued, {})).toMatchObject({ ok: false })
    expect(await after.check!({ ...queued, task: 'text-to-speech' }, {})).toMatchObject({ ok: true, cost: { amount: 3, currency: 'CNY' } })
  })

  it.each([['text-to-audio', 'text-to-speech'], ['text-to-speech']])(
    'keeps a sound prompt unspoken when a model offers %s',
    (...capabilities) => {
      const model: ModelChoice = { id: 'm', name: 'Sound', tiers: [], capabilities }
      const engine = { ...catalog, ready: true, models: [model], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [] }
      const asked = requestFor(job([], { output: 'audio', prompt: '风声', duration: 4 }), 0, engine, files, '/tmp/run')
      expect(asked.task).toBeUndefined()
      expect(asked.duration).toBe(4)
    },
  )

  it('projects only supported controls for an explicitly selected voice, including native pauses and breaths', () => {
    const model: ModelChoice = {
      id: 'm',
      name: 'Voice',
      tiers: [],
      capabilities: ['text-to-speech', 'text-to-audio'],
      takes: ['prompt'],
      fields: [
        ...['voice', 'emotion', 'path'].map((id) => ({ id, title: id, field: { type: 'text' as const, title: id } })),
        ...['speed', 'pauseMs', 'breath'].map((id) => ({ id, title: id, field: { type: 'number' as const, title: id } })),
      ],
    }
    const engine = { ...catalog, ready: true, models: [model], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [] }
    const params = { voice: 'zm_yunxi', emotion: '低声', speed: 1.2, pauseMs: 250, breath: 0.3 }
    const speech = { backend: 'reader', plugin: 'voice' }
    const plugins = { voice: { ...params, path: '/private', unknown: 5 }, other: { voice: 'ryan' } }
    const asked = job([], { output: 'audio', prompt: '海风', speech, plugins })
    const sent = requestFor(asked, 0, engine, files, '/tmp/run')
    expect(sent).toMatchObject({ kind: 'audio', task: 'text-to-speech', prompt: '海风' })
    expect(sent.params).toEqual(params)
    expect(sent.plugins).toBeUndefined()
    expect(sent.duration).toBeUndefined()
    model.fields = model.fields!.slice(0, 1)
    model.takes = ['prompt', 'duration']
    const timed = requestFor(asked, 0, engine, files, '/tmp/run')
    expect(timed.duration).toBe(5)
    expect(timed.params).toEqual({ voice: params.voice })
  })

  it('gives each input picture to the backend as a file, in the place its role says', () => {
    const r = requestFor(
      job([input('init', 'a.png'), input('reference', 'b.png'), input('control', 'c.png')]),
      0,
      catalog,
      files,
      '/tmp/run',
    )
    expect(r.init).toEqual({ path: '/project/assets/a.png', strength: 0.6 })
    expect(r.references).toEqual(['/project/assets/b.png'])
    expect(r.control).toEqual({
      adapter: 'adapter.safetensors',
      kind: 'depth',
      path: '/project/assets/c.png',
      strength: 0.8,
      start: 0,
      end: 0.5,
    })
  })

  it.each([
    [10, 0, 10],
    [10, 1, 11],
    [null, 1, null],
  ])('makes picture %#2 of a run with a different seed that can be made again', (seed, index, expected) => {
    expect(requestFor(job([], { seed }), index, catalog, files, '/tmp/run').seed).toBe(expected)
  })

  it.each<[string, Partial<Recipe>, Recipe['plugins']]>([
    [
      'hands the values of plugins’ recipe fields to the backend',
      { plugins: { 'acme.style': { style: 'ink' } } },
      { 'acme.style': { style: 'ink' } },
    ],
    ['leaves them out when the recipe has none', {}, undefined],
    [
      'hands a value of its model’s field over, but not one set for another model’s field of the same id',
      {
        plugins: { 'acme.flow': { '6.text': '山水', '3.seed': 7 } },
        modelFields: { 'acme.flow': { '6.text': { model: 'other', title: '提示' }, '3.seed': { model: 'm', title: '种子' } } },
      },
      { 'acme.flow': { '3.seed': 7 } },
    ],
  ])('%s', (_, overrides, sent) => {
    expect(requestFor(job([], overrides), 0, catalog, files, '/tmp/run').plugins).toEqual(sent)
  })

  const box: Region = { label: 'text', caption: '斜体', text: '海风', bbox: [0.1, 0.2, 0.8, 0.4] }
  const title = { ...box, palette: ['#0088FF'] }
  const style = { lighting: '晨光', palette: ['#FEDD21'] }
  const design = { regions: [title, { ...title, text: '隐藏的草稿', hidden: true }], style, transparent: true, snapback: 'on' as const }
  const tools: Record<string, CreativeTools> = {
    line: { layout: { modes: ['generate', 'redraw'] } },
    colour: { layout: { modes: ['generate'], style: true, palette: { global: 16, region: 5 } }, background: { matchFirst: true } },
    alpha: { transparent: true },
    plain: {},
  }
  const offering = {
    backends: [],
    models: Object.entries(tools).map(([backend, creative]) => ({
      id: recipe.model,
      name: backend,
      backend,
      tiers: [],
      capabilities: ['text-to-image'],
      creative,
    })),
  }
  it('only sends visible layout boxes to the selected engine when it supports them, keeping the others in the recipe', () => {
    const plugins = { 'picreation.backend-moss': { regions: [{ text: '未经审核' }] }, 'other.style': { colour: 'blue' } }
    const asked = job([], { plugins, creation: design })
    const plain = requestFor(asked, 0, { ...catalog, offering, on: 'plain' }, files, '/tmp/run')
    expect(plain.creation).toBeUndefined()
    expect(plain.plugins).toEqual({ 'other.style': { colour: 'blue' } })
    expect(requestFor(asked, 0, { ...catalog, offering, on: 'line' }, files, '/tmp/run').creation).toEqual({ regions: [box] })
    expect(asked.recipe.creation?.regions?.[1]).toEqual({ ...title, text: '隐藏的草稿', hidden: true })
  })

  it('sends only settings active for this model, selected place and type of generation', () => {
    const sent = (on: string, inputs: Input[] = []) =>
      requestFor(job(inputs, { creation: design }), 0, { ...catalog, on, offering }, files, '/tmp/run').creation
    expect(sent('colour')).toEqual({ style, regions: [title] })
    expect(sent('colour', [input('reference', 'b.png')])).toEqual({ snapback: 'on' })
    expect(sent('colour', [input('init', 'a.png'), input('reference', 'b.png')])).toBeUndefined()
    expect(sent('line', [input('init', 'a.png')])).toEqual({ regions: [box] })
    expect(sent('alpha')).toEqual({ transparent: true })
    expect(sent('plain')).toBeUndefined()
    expect(sent('colour')).toEqual({ style, regions: [title] })
  })

  it('checks only the first reference against a background lock and leaves unknown sizes for the engine', () => {
    const r = { ...recipe, creation: design }
    const ref = { role: 'reference', width: recipe.width, height: recipe.height }
    const other = { ...ref, height: 32 }
    expect(creativePlan(offering, r, [other, ref], 'colour').problem).toContain('第一张参考图')
    expect(creativePlan(offering, r, [ref, other], 'colour').problem).toBeUndefined()
    expect(creativePlan(offering, r, [{ role: 'reference' }], 'colour').matchesFirst).toBeUndefined()
    expect(creativePlan(offering, r, [other], 'plain').inactive).toContain('背景处理')
  })

  it('turns a timed path into the same video directions shown in the preview without forwarding the path or changing the prompt', () => {
    const motion = motionSchema.parse({
      subject: '纸船',
      points: [
        { x: 0, y: 0.8, t: 0 },
        { x: 0.5, y: 0.8, t: 0.25 },
        { x: 0.8, y: 0.2, t: 1 },
      ],
    })
    const asked = job([], { output: 'video', duration: 8, creation: { motion } })
    const info = {
      backends: [],
      models: [
        {
          id: recipe.model,
          name: 'Clip',
          backend: 'clip',
          capabilities: ['text-to-video'],
          tiers: [],
          creative: { motion: { mode: 'prompt' as const } },
        },
      ],
    }
    const req = requestFor(asked, 0, { ...catalog, offering: info }, files, '/tmp/run')
    expect(req.prompt).toEqual(creativePlan(info, asked.recipe, []).prompt)
    expect(req.prompt).toMatch(/^灯塔\n运动提示：纸船.*0–2 秒向右移动.*2–8 秒向右上移动.*80%.*20%/)
    expect(req.creation).toBeUndefined()
    expect(asked.recipe.prompt).toBe('灯塔')
    expect(requestFor(asked, 0, { ...catalog, offering }, files, '/tmp/run').prompt).toBe('灯塔')
  })

  it('uses the same family for an unassigned control map even if tile and other adapters came first', () => {
    const controls = [
      { id: 'z', family: 'z', name: 'Z', kinds: ['scribble'] },
      { id: 'tile', family: 'q', name: 'Tile', kinds: ['tile-upscale'] },
      { id: 'ink', family: 'q', name: 'Ink', kinds: ['scribble'] },
      { id: 'q', family: 'q', name: 'Q', kinds: ['scribble', 'pose'] },
    ]
    const creative: CreativeTools = { drawing: { kinds: ['pose', 'scribble'], fullRange: true } }
    const local = {
      backends: [{ id: 'local', offers: { controls, vaes: [], loras: [], samplers: [], schedulers: [] } }],
      models: [{ id: recipe.model, backend: 'local', name: 'Q', family: 'q', tiers: [], capabilities: ['control'], creative }],
    }
    const asked = job([input('control', 'pose.png')], { control: { ...recipe.control, kind: 'pose', end: 1 } })
    expect(requestFor(asked, 0, { controls, offering: local }, files, '/tmp/run').control?.adapter).toBe('q')
    const partial = { ...asked.recipe, control: { ...asked.recipe.control, start: 0.2 } }
    expect(creativePlan(local, partial, asked.inputs).problem).toContain('全程生效')
    expect(creativePlan(local, { ...partial, control: { ...partial.control, kind: 'lineart' } }, asked.inputs).problem).toContain('类型')
  })
  it('refuses a layout input when the backend has no control adapter', () => {
    expect(() => requestFor(job([input('control', 'c.png')]), 0, { controls: [] }, files, '/tmp/run')).toThrow('ControlNet')
  })

  it('asks for a video with its length and frame rate, starting and ending on the pictures connected for that', () => {
    const r = requestFor(
      job([input('first', 'a.png'), input('last', 'b.png')], { output: 'video', duration: 4, fps: 12 }),
      0,
      catalog,
      files,
      '/tmp/run',
    )
    expect(r).toMatchObject({
      kind: 'video',
      duration: 4,
      fps: 12,
      firstFrame: '/project/assets/a.png',
      lastFrame: '/project/assets/b.png',
    })
  })
})

describe('estimated', () => {
  it.each([
    ['the share the backend reports', { fraction: 0.3 }, 10, 20, 0.3],
    ['the time passed against how long the model usually takes', {}, 10, 20, 0.5],
    ['short of done when the run takes longer than usual', {}, 40, 20, 0.95],
    ['where it was when the model gives no usual time', {}, 10, undefined, 0.2],
  ])('is %s', (_, progress, elapsed, typical, fraction) => {
    expect(estimated(progress, elapsed, typical, 0.2).fraction).toBe(fraction)
  })
})

describe('wholeRun', () => {
  it.each([
    ['the first of three, each taking as long as it looks to', 0, 3, { fraction: 0.5, etaSeconds: 4 }, 0.5 / 3, 4 + 2 * 8],
    ['the last of three, with only its own time left', 2, 3, { fraction: 0.5, etaSeconds: 4 }, 2.5 / 3, 4],
    ['a run of one, as the request says', 0, 1, { fraction: 0.5, etaSeconds: 4 }, 0.5, 4],
    ['a request that tells no time left, with none', 1, 2, { fraction: 0.5 }, 0.75, undefined],
  ])('makes %s', (_, index, count, now, fraction, eta) => {
    expect(wholeRun(now, 4, index, count)).toEqual({ fraction, ...(eta === undefined ? {} : { etaSeconds: eta }) })
  })
})

describe('Backends', () => {
  it('shows each backend’s library with that backend, and sends a library call to the one it names', async () => {
    const libraryCall = vi.fn(async () => {})
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach(
      [
        { id: 'moss', name: 'MOSS', plugin: 'p', version: '1.0.0' },
        { id: 'fake', name: 'Fake', plugin: 'q', version: '1.0.0' },
      ],
      { libraryCall } as unknown as BackendCalls,
    )
    const state: LibraryState = { items: [] }
    backends.library('fake', state)
    expect(backends.info(OWNER).backends.map((b) => b.library)).toEqual([undefined, state])
    backends.library('moss', state)
    await backends.libraryCall('download', ['engine:cu13'], 'moss')
    await backends.libraryCall('download', ['engine:v1'], 'fake')
    expect(libraryCall.mock.calls).toEqual([
      ['moss', 'download', ['engine:cu13']],
      ['fake', 'download', ['engine:v1']],
    ])
  })

  it('shows what a refused download said without the paths and the login of a proxy in it', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'onnx', name: 'ONNX', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const detail = "EACCES: open '/home/ming/models/rmbg.onnx' via http://ming:hunter2@proxy.lan:8080"
    backends.library('onnx', { items: [{ id: 'a', kind: 'model', name: 'A', state: 'failed', problem: '下载失败', detail }] })
    const shown = backends.info(OWNER).backends[0]?.library?.items[0]?.detail
    expect(shown).toContain('rmbg.onnx')
    expect(shown).not.toMatch(/home|ming|hunter2/)
  })

  it('lists the models of every backend in the order they are declared, ready or not, and checks a run on the backend whose model it uses', async () => {
    const check = vi.fn(async () => ({ ok: true }))
    const backends = new Backends(
      (plugin): PluginCredentials =>
        plugin === 'q' ? { fields: [], values: { apiKey: 'k' } } : { fields: [], values: {}, missing: 'API 密钥' },
      () => undefined,
      requests,
    )
    backends.attach(
      [
        { id: 'local', name: '本地', plugin: 'p', version: '1.0.0' },
        { id: 'cloud', name: '云端', plugin: 'q', version: '1.0.0' },
        { id: 'off', name: '未就绪', plugin: 'q', version: '1.0.0' },
      ],
      { check } as unknown as BackendCalls,
    )
    const offering = (ids: string[], ready = true, cloud?: boolean) => ({
      ready,
      ...(cloud ? { cloud } : {}),
      models: ids.map((id) => ({ id, name: id, tiers: ['standard'] })),
      capabilities: ['text-to-image' as const],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    backends.catalog('local', offering(['m']))
    backends.catalog('cloud', offering(['c'], true, true))
    backends.catalog('off', offering(['x'], false))
    const info = backends.info(OWNER)
    expect(info.models.map((m) => [m.id, m.backend, m.capabilities])).toEqual([
      ['m', 'local', ['text-to-image']],
      ['cloud:cloud:c', 'cloud', ['text-to-image']],
      ['x', 'off', ['text-to-image']],
    ])
    expect(info.backends.map((b) => [b.id, b.cloud, b.missing])).toEqual([
      ['local', undefined, 'API 密钥'],
      ['cloud', true, undefined],
      ['off', undefined, undefined],
    ])
    await backends.check(job([], { model: 'cloud:cloud:c', tier: 'standard' }), files)
    expect(check).toHaveBeenCalledWith('cloud', expect.objectContaining({ model: 'c' }), { apiKey: 'k' })
  })

  describe('the models of every backend', () => {
    const offering = (id: string) => ({
      ready: true,
      models: [{ id, name: id, tiers: ['standard'] }],
      capabilities: ['text-to-image' as const],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    const declared = [
      { id: 'local', name: '本地', plugin: 'p', version: '1.0.0' },
      { id: 'cloud', name: '云端', plugin: 'q', version: '1.0.0' },
    ]
    const make = () =>
      new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
    const listed = (backends: Backends) => backends.info(OWNER).models.map((m) => m.id)

    it('reports the recommended model’s prompt languages before the engine is installed', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      backends.library('local', {
        items: [
          { kind: 'engine', id: 'cpu', name: 'CPU', recommended: true, state: 'available' },
          { kind: 'model', id: 'small', name: 'Small', recommended: true, state: 'available', family: 'ink' },
        ],
      })
      const start = () => localStart(backends.info(OWNER).backends, [])?.model
      expect(start()?.promptLanguages).toBeUndefined()
      backends.modelFamilies([{ id: 'ink', promptLanguages: ['en'] }])
      expect(start()?.promptLanguages).toEqual(['en'])
    })

    it.each([undefined, 'ink'])('looks up an offer by repository before installation, with family %s', (family) => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const item = { id: 'int8', name: 'Ink', recommended: true, repo: 'author/ink', ...(family && { family }), promptLanguages: ['fr'] }
      backends.library('local', {
        items: [
          { kind: 'engine', id: 'cuda', name: 'CUDA', recommended: true, state: 'available' },
          { kind: 'model', state: 'available', ...item },
        ],
      })
      const languages = () => localStart(backends.info(OWNER).backends, [])?.model?.promptLanguages
      const families = [{ id: 'ink', promptLanguages: ['en'] }]
      backends.modelFamilies(families, [sheet('ink', { repo: 'author/ink' }, {}, ['zh'])])
      expect(languages()).toEqual(['zh'])
      backends.modelFamilies(families)
      expect(languages()).toEqual(family ? ['en'] : undefined)
    })

    it('keeps only supported sampling defaults that fit both the recipe and the model', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const bad = { steps: 12.5, cfg: 31, prompt: 'not a default' }
      backends.catalog('local', {
        ...offering('m'),
        samplers: ['euler'],
        models: [
          { id: 'ok', name: 'OK', tiers: [], samplingDefaults: { steps: 17, cfg: 0 } },
          { id: 'fixed', name: 'Fixed', tiers: [], takes: ['steps'], samplingDefaults: { steps: 9, cfg: 5 } },
          { id: 'short', name: 'Short', tiers: [], limits: { steps: { min: 1, max: 6 } }, samplingDefaults: { steps: 9, cfg: 4.5 } },
          { id: 'bad', name: 'Bad', tiers: [], samplingDefaults: bad },
        ],
      })
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults)).toEqual([
        { steps: 17, cfg: 0 },
        { steps: 9 },
        { cfg: 4.5 },
        undefined,
      ])
    })

    it('start a file alike on every backend: from its card, else what is said of the model, else its family', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const file = (id: string, own?: ModelChoice['samplingDefaults']): ModelChoice => ({
        ...{ id, name: id, tiers: [], file: `/m/${id}`, family: 'sdxl' },
        ...(own && { samplingDefaults: own }),
      })
      const models = [file('card', { steps: 9, cfg: 1 }), file('model', { steps: 9 }), file('family'), { ...file('other'), family: 'flux' }]
      for (const id of ['local', 'cloud']) backends.catalog(id, { ...offering('m'), samplers: ['euler'], models })
      backends.modelFamilies([{ id: 'sdxl', samplingDefaults: { steps: 40, cfg: 5 }, promptLanguages: ['en'] }, { id: 'flux' }])
      for (const { family, promptLanguages } of backends.info(OWNER).models)
        expect(promptLanguages).toEqual(family === 'sdxl' ? ['en'] : undefined)
      backends.libraryModels([
        {
          ...{ id: 'path:/m/card', path: '/m/card', copies: [], kind: 'model', format: 'safetensors', size: 1, modified: 0 },
          ...{ downloaded: false, source: {}, card: { name: 'card', settings: { steps: 4, cfg: 'low' } } },
        },
      ])
      const start = { 'path:/m/card': { steps: 4, cfg: 1 }, model: { steps: 9, cfg: 5 }, family: { steps: 40, cfg: 5 }, other: undefined }
      for (const backend of ['local', 'cloud'])
        expect(
          Object.fromEntries(backends.info(OWNER).models.flatMap((m) => (m.backend === backend ? [[m.id, m.samplingDefaults]] : []))),
        ).toEqual(start)
    })

    it.each<[string, ModelEntry['source']]>([
      ['the source reference', { ref: { repo: 'author/turbo' }, page: 'https://huggingface.co/author/base' }],
      ['the repository page of a bundled download', { page: 'https://huggingface.co/author/turbo' }],
    ])('uses the repository in %s across engines and withdraws disabled recommendations without a new catalog', (_, source) => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const sha256 = 'a'.repeat(64)
      const path = '/models/unrelated.gguf'
      backends.libraryModels([
        {
          ...{ id: `sha256:${sha256}`, sha256, path, copies: [], kind: 'model', format: 'gguf', size: 1, modified: 0 },
          ...{ downloaded: true, architecture: 'ink', source, card: { name: 'Sketch', settings: { cfg: 0 } } },
        },
      ])
      const model = { id: 'sketch', name: 'Sketch', tiers: [], samplingDefaults: { pixels: 512 ** 2 } }
      const base = { ...offering('m'), samplers: ['euler'] }
      backends.catalog('local', { ...base, models: [{ ...model, file: path }] })
      backends.catalog('cloud', { ...base, models: [{ ...model, sha256 }] })
      const families = [{ id: 'ink', samplingDefaults: { steps: 30, cfg: 6 }, promptLanguages: ['en'] }]
      const series = sheet('ink', { family: 'ink' }, { steps: 25, cfg: 7 }, ['en', 'zh'])
      const exact = sheet('turbo', { repo: 'author/turbo' }, { steps: 4, cfg: 1, pixels: 1024 ** 2 }, ['zh'])
      const both = (steps: number, promptLanguages: string[]) => {
        const start = { repo: 'author/turbo', samplingDefaults: { steps, cfg: 0, pixels: 512 ** 2 }, promptLanguages }
        expect(backends.info(OWNER).models).toMatchObject([start, start])
      }
      backends.modelFamilies(families, [series, exact])
      both(4, ['zh'])
      backends.modelFamilies(families, [series])
      both(25, ['en', 'zh'])
      backends.modelFamilies(families)
      both(30, ['en'])
    })

    it('shares a verified file’s repository and configuration across machines, not a private workflow’s settings', () => {
      const backends = make()
      const calls = {} as BackendCalls
      backends.attach([declared[0]!], calls)
      const sha256 = 'b'.repeat(64)
      const path = '/models/local.gguf'
      backends.libraryModels([
        {
          ...{ id: `sha256:${sha256}`, sha256, path, copies: [], kind: 'model', format: 'gguf', size: 1, modified: 0 },
          ...{ downloaded: false, source: {}, card: { name: 'Sketch' } },
        },
      ])
      const base = { ...offering('m'), samplers: ['euler'] }
      const model = { id: 'sketch', name: 'Sketch', tiers: [] }
      backends.catalog('local', { ...base, models: [{ ...model, file: path, samplingDefaults: { cfg: 0 } }] })
      const engine = { ...declared[1]!, id: 'ink@server', machine: 'server' }
      const remote = { ...model, sha256, repo: 'author/ink', samplingDefaults: { cfg: 2 }, rawSampling: true as const }
      backends.declare(engine, calls, { ...base, models: [remote] })
      const privateModel = { ...remote, carriedBy: ['alice'], samplingDefaults: { steps: 12 }, promptLanguages: ['en'] }
      backends.declare({ ...engine, id: 'private@server' }, calls, { ...base, models: [privateModel] })
      backends.modelFamilies([], [sheet('ink', { repo: 'author/ink' }, { steps: 8 }, ['zh'])])
      const start = { repo: 'author/ink', samplingDefaults: { steps: 8, cfg: 0 }, promptLanguages: ['zh'] }
      expect(backends.info(OWNER).models).toMatchObject([start, start])
      expect(backends.info('alice').models.find((m) => m.backend === 'local')).toMatchObject(start)
      backends.undeclare(engine.id)
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults)).toEqual([{ cfg: 0 }])
    })

    it('fills gaps in the local card from a remote copy’s card before applying engine configuration or a sheet', () => {
      const backends = make()
      const calls = {} as BackendCalls
      backends.attach([declared[0]!], calls)
      const sha256 = 'c'.repeat(64)
      const path = '/models/ink.gguf'
      backends.libraryModels([
        {
          ...{ id: `sha256:${sha256}`, sha256, path, copies: [], kind: 'model', format: 'gguf', size: 1, modified: 0 },
          ...{ downloaded: false, source: {}, architecture: 'ink', card: { name: 'Ink', settings: { cfg: 0 } } },
          machines: {
            removed: { present: false, checkedAt: 1, settings: { steps: 12 } },
            server: { present: true, checkedAt: 2, settings: { steps: 8, cfg: 5 } },
          },
        },
      ])
      const base = { ...offering('m'), samplers: ['euler', 'dpmpp_2m'], schedulers: ['normal', 'karras'] }
      const model = { id: 'ink', name: 'Ink', tiers: [] }
      backends.catalog('local', { ...base, models: [{ ...model, file: path, samplingDefaults: { steps: 10 } }] })
      backends.declare({ ...declared[1]!, machine: 'server' }, calls, { ...base, models: [{ ...model, sha256 }] })
      const family = { steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras' }
      backends.modelFamilies([], [sheet('ink', { family: 'ink' }, family)])
      const expected = { steps: 8, cfg: 0 }
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults)).toEqual([expected, expected])
    })

    it('ignores an older worker’s merged defaults until it identifies raw settings in a refreshed catalog', () => {
      const backends = make()
      const calls = {} as BackendCalls
      backends.attach([declared[0]!], calls)
      const sha256 = 'd'.repeat(64)
      const path = '/models/turbo.safetensors'
      backends.libraryModels([
        {
          ...{ id: `sha256:${sha256}`, sha256, path, copies: [], kind: 'model', format: 'safetensors', size: 1, modified: 0 },
          ...{ downloaded: true, source: { ref: { repo: 'author/turbo' } }, card: { name: 'Turbo' } },
        },
      ])
      const base = { ...offering('m'), samplers: ['euler'] }
      const model = { id: 'm', name: 'Ink', tiers: [], family: 'ink' }
      backends.catalog('local', { ...base, models: [{ ...model, file: path }] })
      const engine = { ...declared[1]!, machine: 'server' }
      const cached = { ...model, sha256, samplingDefaults: { steps: 25, cfg: 7 }, promptLanguages: ['en'] }
      backends.declare({ ...engine, machineOffline: true }, calls, { ...base, models: [cached] })
      const exact = { samplingDefaults: { steps: 4, cfg: 1 }, promptLanguages: ['zh'] }
      backends.modelFamilies([], [sheet('fast', { repo: 'author/turbo' }, exact.samplingDefaults, exact.promptLanguages)])
      expect(backends.info(OWNER).models).toMatchObject([exact, exact])
      backends.declare(engine, calls, { ...base, models: [cached] })
      expect(backends.info(OWNER).models).toMatchObject([exact, exact])
      const fresh = { ...cached, rawSampling: true as const, samplingDefaults: { steps: 12 } }
      backends.declare(engine, calls, { ...base, models: [fresh] })
      const configured = { samplingDefaults: { steps: 12, cfg: 1 }, promptLanguages: ['en'] }
      expect(backends.info(OWNER).models).toMatchObject([configured, configured])
    })

    it('keeps an older live worker’s distilled folder settings ahead of the broad family, on that worker only', () => {
      const backends = make()
      const calls = {} as BackendCalls
      backends.attach([declared[0]!], calls)
      const family = 'hunyuan-video'
      const base = { ...offering('m'), samplers: ['euler'] }
      const model = { id: 'm', name: 'Video', tiers: [], family }
      const samplingDefaults = { steps: 12, cfg: 1 }
      const ordinary = { steps: 50, cfg: 6 }
      backends.modelFamilies([{ id: family, samplingDefaults: ordinary }])
      backends.catalog('local', { ...base, models: [model] })
      const worker = { ...declared[1]!, machine: 'server' }
      const catalog = { ...base, models: [{ ...model, samplingDefaults }] }
      backends.declare(worker, calls, catalog)
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults)).toEqual([ordinary, samplingDefaults])
      backends.declare({ ...worker, machineOffline: true }, calls, catalog)
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults)).toEqual([ordinary, ordinary])
    })

    it('distinguishes local variants by identity, not their shared name or family', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const common = { name: 'Turbo', tiers: [], family: 'ink', takes: ['steps' as const] }
      backends.catalog('local', {
        ...offering('m'),
        models: [
          { ...common, id: 'first', identity: 'ink-turbo' },
          { ...common, id: 'second', identity: 'ink-base' },
          { ...common, id: 'ink-turbo' },
        ],
      })
      backends.modelFamilies(
        [],
        [
          sheet('family', { family: 'ink' }, { steps: 25 }),
          sheet('base', { identity: 'ink-base' }, { steps: 40 }),
          sheet('turbo', { identity: 'ink-turbo' }, { steps: 9 }),
        ],
      )
      expect(backends.info(OWNER).models.map((m) => m.samplingDefaults?.steps)).toEqual([9, 40, 25])
    })

    it.each([undefined, 4.5, 20])('takes the sampler pair from the first usable step count, skipping %s', (steps) => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const settings = { ...(steps !== undefined && { steps }), sampler: 'euler', scheduler: 'normal' }
      backends.libraryModels([
        {
          ...{ id: 'path:/file', path: '/file', copies: [], kind: 'model', format: 'safetensors', size: 1, modified: 0 },
          ...{ downloaded: false, source: { ref: { repo: 'author/ink' } }, card: { name: 'Ink', settings } },
        },
      ])
      backends.catalog('local', {
        ...offering('m'),
        samplers: ['euler', 'dpmpp_2m'],
        schedulers: ['normal', 'karras'],
        models: [{ id: 'm', name: 'Ink', file: '/file', family: 'ink', tiers: [], limits: { steps: { min: 1, max: 8 } } }],
      })
      const pair = { steps: 6, sampler: 'dpmpp_2m', scheduler: 'karras' }
      backends.modelFamilies(
        [{ id: 'ink', samplingDefaults: { pixels: 512 ** 2 } }],
        [
          sheet('exact', { repo: 'author/ink' }, { steps: 25, cfg: 3, sampler: 'euler', scheduler: 'normal' }),
          sheet('series', { family: 'ink' }, pair),
        ],
      )
      expect(backends.info(OWNER).models[0]?.samplingDefaults).toEqual({ ...pair, cfg: 3, pixels: 512 ** 2 })
    })

    it('start with a sampler only where the backend has it with its schedule, and its steps are not those of a faster file', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      const start = { steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras', negative: 'blurry', pixels: 1024 * 1024 }
      const file = (id: string, more: Partial<ModelChoice> = {}): ModelChoice => ({ id, name: id, tiers: [], family: 'sdxl', ...more })
      const sizes = [{ width: 1024, height: 1024 }]
      const models = [file('own'), file('fast', { samplingDefaults: { steps: 4, cfg: 1 } }), file('sized', { limits: { sizes } })]
      backends.catalog('local', { ...offering('m'), samplers: ['euler', 'dpmpp_2m'], schedulers: ['normal', 'karras'], models })
      backends.catalog('cloud', { ...offering('m'), samplers: ['dpmpp_2m'], schedulers: ['normal'], models: [file('other')] })
      backends.modelFamilies([{ id: 'sdxl', samplingDefaults: start }])
      const { pixels: _, ...unsized } = start
      expect(Object.fromEntries(backends.info(OWNER).models.map((m) => [m.id, m.samplingDefaults]))).toEqual({
        own: start,
        fast: { steps: 4, cfg: 1, pixels: start.pixels },
        sized: unsized,
        other: { steps: 25, cfg: 7, negative: 'blurry', pixels: start.pixels },
      })
    })

    it('are listed as each backend reports, none waiting for another, and leave with a backend that drops out', () => {
      const backends = make()
      backends.attach(declared, {} as BackendCalls)
      backends.catalog('cloud', offering('c'))
      expect(listed(backends)).toEqual(['c'])
      backends.catalog('local', offering('m'))
      expect(listed(backends)).toEqual(['m', 'c'])
      backends.catalog('local', null)
      expect(listed(backends)).toEqual(['c'])
    })

    const found = (b: Backends) => b.attach(declared, {} as BackendCalls)
    it.each<[string, (b: Backends) => void, boolean]>([
      ['before the plugins are found', () => undefined, true],
      [
        'until every backend has reported, though one has',
        (b) => {
          found(b)
          b.catalog('cloud', offering('c'))
        },
        true,
      ],
      [
        'no more once every backend has reported, even one that dropped out since',
        (b) => {
          found(b)
          b.catalog('cloud', offering('c'))
          b.catalog('local', offering('m'))
          b.catalog('local', null)
        },
        false,
      ],
      [
        'no more once a backend whose plugin failed before it reported dropped out',
        (b) => {
          found(b)
          b.catalog('cloud', offering('c'))
          b.catalog('local', null)
        },
        false,
      ],
      [
        'while a backend has told only what it is busy with, listing no model, as while it starts its engine',
        (b) => {
          found(b)
          b.catalog('cloud', offering('c'))
          b.catalog('local', { ...offering('m'), ready: false, busy: '正在启动引擎', models: [] })
        },
        true,
      ],
      [
        'no more once a backend busy starting lists its models, which says which it runs',
        (b) => {
          found(b)
          b.catalog('cloud', offering('c'))
          b.catalog('local', { ...offering('m'), ready: false, busy: '正在启动引擎' })
        },
        false,
      ],
    ])('are said to be still to come %s', (_, arrange, starting) => {
      const backends = make()
      arrange(backends)
      expect(backends.info(OWNER).starting === true).toBe(starting)
    })
  })

  it('gives each model the hash and family the library knows for its file, and each backend its own offers', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach(
      [
        { id: 'local', name: '本地', plugin: 'p', version: '1.0.0' },
        { id: 'cloud', name: '云端', plugin: 'q', version: '1.0.0' },
      ],
      {} as BackendCalls,
    )
    const offers = { vaes: [], controls: [], schedulers: [] }
    backends.catalog('local', {
      ready: true,
      models: [
        { id: 'hashed', name: 'a', tiers: [], file: '/copy/a.safetensors' },
        { id: 'unhashed', name: 'b', tiers: [], file: '/m/b.safetensors', family: 'sdxl' },
        { id: 'named', name: 'c', tiers: [] },
      ],
      capabilities: ['text-to-image'],
      loras: [{ id: 'detail', name: 'detail' }],
      samplers: ['euler'],
      ...offers,
    })
    backends.catalog('cloud', {
      ready: true,
      models: [{ id: 'flux', name: 'Flux', tiers: [], family: 'flux' }],
      capabilities: ['text-to-image'],
      loras: [],
      samplers: [],
      ...offers,
    })
    const library = [
      { id: 'sha256:ab', sha256: 'ab', path: '/m/a.safetensors', copies: ['/copy/a.safetensors'], architecture: 'sd1' },
      { id: 'path:/m/b.safetensors', path: '/m/b.safetensors', copies: [] },
    ].map((e): ModelEntry => ({
      kind: 'model',
      format: 'safetensors',
      size: 1,
      modified: 0,
      downloaded: false,
      source: {},
      card: { name: e.id },
      ...e,
    }))
    backends.libraryModels(library)
    const info = backends.info(OWNER)
    expect(info.models.map((m) => [m.id, m.sha256, m.family])).toEqual([
      ['sha256:ab', 'ab', 'sd1'],
      ['path:/m/b.safetensors', undefined, 'sdxl'],
      ['named', undefined, undefined],
      ['flux', undefined, 'flux'],
    ])
    expect(info.backends.map((b) => [b.id, b.offers.samplers, b.offers.loras.map((l) => l.id)])).toEqual([
      ['local', ['euler'], ['detail']],
      ['cloud', [], []],
    ])
  })

  it('takes a remote machine’s model of a hash to be the library’s entry of it, with the family the library made of it', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const sha256 = 'a'.repeat(64)
    backends.catalog('local', {
      ...empty,
      ready: true,
      models: [{ id: '/m/a.safetensors', name: 'a', tiers: [], file: '/m/a.safetensors' }],
    })
    backends.declare({ id: 'diffusers@m-a', name: '机房', plugin: 'p', version: '1.0.0', machine: 'm-a' }, {} as BackendCalls, {
      ...empty,
      ready: true,
      models: [{ id: 'worker-own-id', name: 'a', tiers: [], sha256, family: 'flux' }],
    })
    backends.libraryModels([
      {
        id: `sha256:${sha256}`,
        sha256,
        path: '/m/a.safetensors',
        copies: [],
        kind: 'model',
        architecture: 'sd1',
        format: 'safetensors',
        size: 1,
        modified: 0,
        downloaded: false,
        source: {},
        card: { name: 'a' },
      },
    ])
    expect(backends.info(OWNER).models.map((m) => [m.id, m.backend, m.family])).toEqual([
      [`sha256:${sha256}`, 'local', 'sd1'],
      [`sha256:${sha256}`, 'diffusers@m-a', 'sd1'],
    ])
  })

  it.each([
    ['a server’s', SERVER_MACHINE, '仅本机：ComfyUI 在服务器上运行，这台设备打不开它的页面'],
    ['a remote machine’s', 'm-a', '仅本机：ComfyUI 在远程机器上运行，这台设备打不开它的页面'],
  ])('puts nothing into the editor of %s engine', async (_, machine, refusal) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    const edit = vi.fn(() => Promise.resolve({ url: 'http://127.0.0.1:8188/' }))
    backends.declare(
      { id: `comfy@${machine}`, name: 'ComfyUI', plugin: 'p', version: '1.0.0', machine },
      { edit } as unknown as BackendCalls,
      {
        ...{ capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
        ready: true,
        models: [{ id: 'workflow:a.json', name: 'a', tiers: ['high'] }],
        engine: { name: 'ComfyUI', version: '0.45.0', page: 'http://127.0.0.1:8188/' },
      },
      true,
    )
    const refused = await backends.edit(job([], { model: 'workflow:a.json' }), files).then(
      () => 'opened',
      (error: Error) => error.message,
    )
    expect({ refused, sent: edit.mock.calls.length }).toEqual({ refused: refusal, sent: 0 })
  })

  it('says a job is made by the backend owning its model, with its plugin’s version, its engine and the hashes of the files it uses', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach(
      [
        { id: 'local', name: '本地', plugin: 'p', version: '1.0.0' },
        { id: 'comfy', name: 'ComfyUI', plugin: 'q', version: '2.3.0' },
      ],
      {} as BackendCalls,
    )
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', { ready: true, models: [{ id: 'other', name: 'o', tiers: [] }], ...empty })
    backends.catalog('comfy', {
      ...empty,
      ready: true,
      engine: { name: 'ComfyUI', version: '0.45.0' },
      models: [{ id: 'sdxl', name: 'SDXL', tiers: [], file: '/m/sdxl.safetensors' }],
      loras: [{ id: 'detail', name: '细节', file: '/m/detail.safetensors' }],
      vaes: [{ id: 'fix', name: 'VAE fix' }],
      controls: [{ id: 'depth', name: '深度', kinds: ['depth'] }],
    })
    backends.libraryModels(
      ['/m/sdxl.safetensors', '/m/detail.safetensors'].map((path, i): ModelEntry => ({
        id: `sha256:${i}`,
        sha256: `${i}`.repeat(64),
        path,
        copies: [],
        kind: 'model',
        format: 'safetensors',
        size: 1,
        modified: 0,
        downloaded: false,
        source: {},
        card: { name: path },
      })),
    )
    const loras = [
      { id: 'sha256:1', strength: 1 },
      { id: 'unlisted', strength: 1 },
    ]
    expect(backends.provenance(job([input('control', 'c.png')], { model: 'sha256:0', loras, vae: 'fix' }))).toEqual({
      backend: { id: 'comfy', plugin: 'q', version: '2.3.0' },
      engine: { name: 'ComfyUI', version: '0.45.0' },
      models: [
        { kind: 'model', id: 'sha256:0', name: 'SDXL', sha256: '0'.repeat(64) },
        { kind: 'lora', id: 'sha256:1', name: '细节', sha256: '1'.repeat(64) },
        { kind: 'vae', id: 'fix', name: 'VAE fix' },
        { kind: 'control', id: 'depth', name: '深度' },
      ],
    })
  })

  it('names what a job runs with: its files on this machine, or a platform’s model by its id in the 模型库', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach(
      [
        { id: 'local', name: '本地', plugin: 'p', version: '1.0.0' },
        { id: 'cloud', name: '云端', plugin: 'q', version: '1.0.0' },
      ],
      {} as BackendCalls,
    )
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', {
      ...empty,
      ready: true,
      models: [{ id: 'sdxl', name: 'SDXL', tiers: [], file: '/m/sdxl.safetensors' }],
      loras: [{ id: 'detail', name: '细节', file: '/m/detail.safetensors' }],
    })
    backends.catalog('cloud', { ...empty, ready: true, cloud: true, models: [{ id: 'seedream', name: 'Seedream', tiers: [] }] })
    expect(backends.uses(job([], { model: 'sdxl', loras: [{ id: 'detail', strength: 1 }] }))).toEqual({
      files: ['/m/sdxl.safetensors', '/m/detail.safetensors'],
      ids: [],
    })
    expect(backends.uses(job([], { model: 'cloud:cloud:seedream' }))).toEqual({ files: [], ids: ['cloud:cloud:seedream'] })
  })

  it('shows a page what a job would send with no path or credential of the kernel’s machine, in the request or the backend’s own form of it', async () => {
    const workflow = 'workflow:/home/me/flows/flux.json'
    const backends = new Backends(
      () => ({ fields: [], values: { apiKey: 'sk-live-123456' } }),
      () => undefined,
      requests,
    )
    const describe = async (_: string, request: GenerateRequest) => ({
      title: 'ComfyUI 工作流',
      format: 'comfy-api' as const,
      body: {
        '1': { inputs: { image: request.init?.path, auth: 'Bearer sk-live-123456', ckpt_name: 'C:\\Models\\x.safetensors' } },
        '2': { inputs: { text: request.prompt } },
      },
    })
    backends.attach([{ id: 'comfy', name: 'ComfyUI', plugin: 'q', version: '2.3.0' }], { describe } as unknown as BackendCalls)
    backends.catalog('comfy', {
      ready: true,
      models: [{ id: workflow, name: 'flux', tiers: [] }],
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [{ id: 'depth', name: '深度', kinds: ['depth'] }],
    })
    const info = await backends.pipeline(
      job([input('init', 'a.png'), input('control', 'c.png')], { model: workflow, prompt: '/imagine 灯塔' }),
      files,
    )
    expect(JSON.stringify(info)).not.toMatch(/\/project|\/home|\/tmp|C:\\\\|sk-live/)
    expect(info.request).toMatchObject({
      model: 'workflow:flux.json',
      prompt: '/imagine 灯塔',
      init: { path: 'a.png' },
      control: { path: 'c.png' },
    })
    expect(info.description?.body).toEqual({
      '1': { inputs: { image: 'a.png', auth: 'Bearer ••••', ckpt_name: 'x.safetensors' } },
      '2': { inputs: { text: '/imagine 灯塔' } },
    })
  })

  it('refuses to run until the plugin’s credentials are filled in', async () => {
    const backends = new Backends(
      () => ({ fields: [], values: {}, missing: 'API 密钥' }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'cloud', name: '云端', plugin: 'p', version: '1.0.0' }], { check: vi.fn() } as unknown as BackendCalls)
    backends.catalog('cloud', {
      ready: true,
      models: [{ id: 'm', name: 'M', tiers: ['high'] }],
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    await expect(backends.check(job([]), files)).rejects.toThrow('先在「引擎与平台」中填写「云端」的API 密钥')
  })

  describe('a newer engine build', () => {
    const library = (state: 'installed' | 'update'): LibraryState => ({
      items: [
        { id: 'engine:v2', kind: 'engine', name: 'v2', state, active: true },
        { id: 'engine:v1', kind: 'engine', name: 'v1', state: 'update' },
      ],
    })

    it.each<[UpdatePolicy, string[], string]>([
      ['notify', [], 'update'],
      ['auto', ['engine:v2'], 'update'],
      ['pinned', [], 'installed'],
    ])('under %s starts the update of the build in use %j and shows it as %s', (policy, started, shown) => {
      const libraryCall = vi.fn(async () => {})
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
        undefined,
        () => policy,
      )
      backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], { libraryCall } as unknown as BackendCalls)
      backends.library('local', library('update'))
      // A later report of the same listing does not start it again.
      backends.library('local', library('update'))
      expect(libraryCall.mock.calls).toEqual(started.map((id) => ['local', 'download', [id]]))
      expect(backends.info(OWNER).backends[0]?.library?.items[0]?.state).toBe(shown)
    })

    it('pinning hides update errors without relabelling them as a failed activation of the installed build', () => {
      let policy: UpdatePolicy = 'pinned'
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
        undefined,
        () => policy,
      )
      backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
      const state = library('update')
      state.items[0] = { ...state.items[0]!, problem: '升级失败', detail: 'checksum mismatch', size: 512 }
      backends.library('local', state)
      const item = () => backends.info(OWNER).backends[0]?.library?.items[0]
      expect(item()).toEqual(library('installed').items[0])
      policy = 'notify'
      backends.updatePolicyChanged('local')
      expect(item()).toMatchObject({ state: 'update', problem: '升级失败', detail: 'checksum mismatch' })
    })
    it('under auto starts what is listed as soon as the policy is chosen', () => {
      const libraryCall = vi.fn(async () => {})
      let policy: UpdatePolicy = 'notify'
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
        undefined,
        () => policy,
      )
      backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], { libraryCall } as unknown as BackendCalls)
      backends.library('local', library('update'))
      policy = 'auto'
      backends.updatePolicyChanged('local')
      expect(libraryCall).toHaveBeenCalledWith('local', 'download', ['engine:v2'])
    })
  })

  describe('a platform key check', () => {
    /** What provider-kit throws when a platform refuses the key. */
    const AUTH = 'API 密钥无效或无权限'
    const OFFLINE = '无法连接平台：检查网络或代理后重试'
    /** OFFLINE as a check of the platform `cloud`, 云端, says it, naming the platform not reached. */
    const UNREACHED = '无法连接「云端」：检查网络或代理后重试'
    /** Backends with one platform, `cloud`, whose summaries as the kernel tells them are in `told`. */
    const setup = (balance: () => Promise<Cost | null>, checkKey?: () => Promise<boolean>) => {
      let values: Record<string, string> = { apiKey: 'sk-first-0123456789' }
      const told: BackendInfo[] = []
      const backends = new Backends(
        () => ({ fields: [], values }),
        (info) => told.push(info),
        requests,
      )
      const calls = { balance: vi.fn(balance), ...(checkKey ? { checkKey: vi.fn(checkKey) } : {}) }
      backends.attach([{ id: 'cloud', name: '云端', plugin: 'p', version: '1.0.0' }], calls as unknown as BackendCalls)
      return { backends, calls, told, replaceKey: (apiKey: string) => (values = { apiKey }) }
    }
    const READY: BackendCatalog = {
      ready: true,
      cloud: true,
      models: [],
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }

    it.each<[string, () => Promise<Cost | null>, KeyCheck]>([
      [
        'takes the key with the balance it answers',
        async () => ({ amount: 18.4, currency: 'USD' }),
        { state: 'valid', balance: { amount: 18.4, currency: 'USD' } },
      ],
      ['refuses the key with the platform’s reason', () => Promise.reject(new Error(AUTH)), { state: 'invalid', reason: AUTH }],
      ['cannot tell when the platform has no balance call', async () => null, { state: 'unknown' }],
      [
        'cannot tell when the platform cannot be reached, naming it',
        () => Promise.reject(new Error(OFFLINE)),
        { state: 'unknown', reason: UNREACHED, offline: true },
      ],
      [
        'cannot tell when the platform does not answer in time, naming it',
        () => Promise.reject(new Error('平台长时间没有回应：检查网络或代理后重试')),
        { state: 'unknown', reason: '「云端」长时间没有回应：检查网络或代理后重试', offline: true },
      ],
      [
        'cannot tell when the account is empty',
        () => Promise.reject(new Error('账户余额不足，请充值后重试')),
        { state: 'unknown', reason: '账户余额不足，请充值后重试' },
      ],
    ])('%s, and the backend shows it without the key', async (_, balance, check) => {
      const { backends } = setup(balance)
      expect(await backends.checkKey('cloud', OWNER)).toEqual(check)
      const info = backends.info(OWNER)
      expect(info.backends[0]?.key).toEqual(check)
      expect(JSON.stringify(info)).not.toContain('sk-first')
    })

    it.each<[string, () => Promise<boolean>, KeyCheck]>([
      ['takes the key its key check answers, with no balance', async () => true, { state: 'valid' }],
      ['refuses the key its key check refuses', () => Promise.reject(new Error(AUTH)), { state: 'invalid', reason: AUTH }],
    ])('where the platform tells no balance, %s', async (_, checkKey, check) => {
      const { backends } = setup(async () => null, checkKey)
      expect(await backends.checkKey('cloud', OWNER)).toEqual(check)
    })

    it('asks the platform once for checks of one key made at the same time, as a page that saved it and the kernel do', async () => {
      const { backends, calls } = setup(
        async () => null,
        () => Promise.reject(new Error(OFFLINE)),
      )
      const checks = await Promise.all([backends.checkKey('cloud', OWNER), backends.checkKey('cloud', OWNER)])
      expect(calls.checkKey).toHaveBeenCalledTimes(1)
      expect(checks).toEqual([checks[0], checks[0]])
    })

    // A key with characters an address encodes, so the masked forms differ from the key as typed.
    const KEY = 'sk-first/0123+456789'
    it.each([
      ['as typed', `Incorrect API key provided: ${KEY}`],
      ['in an address', `GET https://api.example.com/v1/balance?key=${encodeURIComponent(KEY)} failed`],
    ])('keeps the key out of a reason that carries it %s', async (_, message) => {
      const { backends, replaceKey } = setup(() => Promise.reject(new Error(message)))
      replaceKey(KEY)
      const check = await backends.checkKey('cloud', OWNER)
      expect(check).toMatchObject({ state: 'unknown', reason: expect.stringContaining('••••') })
      for (const form of [KEY, encodeURIComponent(KEY)]) {
        expect(JSON.stringify(check)).not.toContain(form)
        expect(JSON.stringify(backends.info(OWNER))).not.toContain(form)
      }
    })

    it('asks about a saved key on its own once its platform is ready, as after a restart, and only once for each key', async () => {
      const { backends, calls, replaceKey } = setup(() => Promise.reject(new Error(AUTH)))
      backends.catalog('cloud', READY)
      backends.info(OWNER)
      await vi.waitFor(() => expect(backends.info(OWNER).backends[0]?.key).toEqual({ state: 'invalid', reason: AUTH }))
      expect(calls.balance).toHaveBeenCalledTimes(1)
      replaceKey('sk-second-0123456789')
      backends.info(OWNER)
      backends.info(OWNER)
      await vi.waitFor(() => expect(calls.balance).toHaveBeenCalledTimes(2))
    })

    it('asks again on its own about a key put back after another was saved', async () => {
      let answer = (): Promise<Cost | null> => Promise.reject(new Error(AUTH))
      const { backends, calls, replaceKey } = setup(() => answer())
      backends.catalog('cloud', READY)
      await vi.waitFor(() => expect(backends.info(OWNER).backends[0]?.key).toEqual({ state: 'invalid', reason: AUTH }))
      answer = async () => ({ amount: 1, currency: 'USD' })
      replaceKey('sk-second-0123456789')
      backends.info(OWNER)
      await vi.waitFor(() => expect(backends.info(OWNER).backends[0]?.key).toMatchObject({ state: 'valid' }))
      answer = () => Promise.reject(new Error(AUTH))
      replaceKey('sk-first-0123456789')
      backends.info(OWNER)
      await vi.waitFor(() => expect(backends.info(OWNER).backends[0]?.key).toEqual({ state: 'invalid', reason: AUTH }))
      expect(calls.balance).toHaveBeenCalledTimes(3)
    })

    it('asks once about a key just saved, and says the check is under way until the summary it tells has what it found', async () => {
      let answer = (_took: boolean) => {}
      const { backends, calls, told, replaceKey } = setup(
        async () => null,
        () => new Promise<boolean>((resolve) => (answer = resolve)),
      )
      backends.catalog('cloud', READY)
      await vi.waitFor(() => expect(calls.checkKey).toHaveBeenCalledTimes(1))
      answer(true)
      await vi.waitFor(() => expect(told.at(-1)?.backends[0]?.key).toEqual({ state: 'valid' }))
      // The save, then the refresh it makes and the page's own read of the summary.
      replaceKey('sk-second-0123456789')
      backends.refresh()
      expect(backends.info(OWNER).backends[0]).toMatchObject({ checking: true })
      await vi.waitFor(() => expect(calls.checkKey).toHaveBeenCalledTimes(2))
      answer(true)
      await vi.waitFor(() => expect(told.at(-1)?.backends[0]?.key).toEqual({ state: 'valid' }))
      expect(told.at(-1)?.backends[0]?.checking).toBeUndefined()
      backends.info(OWNER)
      expect(calls.checkKey).toHaveBeenCalledTimes(2)
    })

    it('answers a check that cannot reach the platform as offline, naming it, and still shows a refusal of the key until it is replaced', async () => {
      let answer = () => Promise.reject(new Error(AUTH))
      const { backends, replaceKey } = setup(() => answer())
      await backends.checkKey('cloud', OWNER)
      answer = () => Promise.reject(new Error(OFFLINE))
      expect(await backends.checkKey('cloud', OWNER)).toEqual({ state: 'unknown', reason: UNREACHED, offline: true })
      expect(backends.info(OWNER).backends[0]?.key).toEqual({ state: 'invalid', reason: AUTH })
      replaceKey('sk-second-0123456789')
      expect(await backends.checkKey('cloud', OWNER)).toEqual({ state: 'unknown', reason: UNREACHED, offline: true })
    })

    it('is forgotten once the key is replaced', async () => {
      const { backends, replaceKey } = setup(async () => ({ amount: 1, currency: 'USD' }))
      await backends.checkKey('cloud', OWNER)
      replaceKey('sk-second-0123456789')
      expect(backends.info(OWNER).backends[0]?.key).toBeUndefined()
    })

    it.each<[string, PluginCredentials, (() => Promise<Cost | null>) | undefined, number | undefined]>([
      ['with no key', { fields: [], values: {}, missing: 'API 密钥' }, undefined, undefined],
      ['whose key it refused', { fields: [], values: { apiKey: 'sk-first-0123456789' } }, () => Promise.reject(new Error(AUTH)), undefined],
      ['whose key it took', { fields: [], values: { apiKey: 'sk-first-0123456789' } }, async () => ({ amount: 1, currency: 'USD' }), 1],
    ])('counts the models of a platform %s only while it can run them', async (_, credentials, balance, count) => {
      const backends = new Backends(
        () => credentials,
        () => undefined,
        requests,
      )
      backends.attach([{ id: 'cloud', name: '云端', plugin: 'p', version: '1.0.0' }], {
        balance: vi.fn(balance ?? (async () => null)),
      } as unknown as BackendCalls)
      const models = [{ id: 'm', name: 'm', tiers: ['standard'] }]
      backends.catalog('cloud', {
        ready: true,
        cloud: true,
        models,
        capabilities: [],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      })
      if (balance) await backends.checkKey('cloud', OWNER)
      expect(backends.info(OWNER).backends[0]?.modelCount).toBe(count)
    })
  })

  it.each<[string, Record<string, 'turbo'> | undefined, string | undefined]>([
    [
      'refuses a catalog with a tier that is no 质量 level, naming the model and the tier, not how the plugin maps it',
      undefined,
      '模型「X」的质量「fast」无法识别：需要更新插件',
    ],
    ['offers a tier its catalog maps to a level as that level', { fast: 'turbo' }, undefined],
  ])('%s', (_, levels, problem) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const model = { id: 'x', name: 'X', tiers: ['fast'], ...(levels && { levels }) }
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', { ready: true, models: [model], ...empty })
    const info = backends.info(OWNER)
    const offered = info.models.find((m) => m.id === 'x')
    expect({ problem: info.backends[0]?.problem, level: offered && levelOf('fast', offered) }).toEqual({
      problem,
      level: problem ? undefined : '极速',
    })
  })

  it.each<[string, CreativeTools]>([
    ['an unknown control mode', { motion: { mode: 'exact' } as unknown as { mode: 'prompt' } }],
    ['a reference editor without reference inputs', { layout: { modes: ['reference'] } }],
    ['an unusable palette', { layout: { modes: ['generate'], palette: { region: 0, global: 5 } } }],
  ])('rejects a plugin that advertises %s before its model is offered', (_, creative) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    backends.catalog('local', {
      ready: true,
      models: [{ id: 'cover', name: '封面', tiers: [], creative }],
      capabilities: ['text-to-image'],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    const info = backends.info(OWNER)
    expect(info.backends[0]?.problem).toContain('封面')
    expect(info.models).toEqual([])
  })
  it('a catalog model field of a type other than the four is refused, naming it', () => {
    const logged: string[] = []
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      undefined,
      OWNER,
      (_plugin, message) => logged.push(message),
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    // A plugin's host code is not held to the types, so a field may come of any type.
    const image = { id: 'image', title: '输入图', field: { type: 'file', title: '输入图' } } as unknown as ModelField
    const model = { id: 'flow', name: '流程', tiers: ['standard'], fields: [image] }
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', { ready: true, models: [model], ...empty })
    expect({ problem: backends.info(OWNER).backends[0]?.problem, logged }).toEqual({
      problem: '模型「流程」的参数「输入图」无法识别：需要更新插件',
      logged: [expect.stringContaining('「输入图」的类型 file 不能作为参数字段')],
    })
  })

  const text = (id: string, title: unknown) => ({ id, title, field: { type: 'text', title: 'x' } }) as unknown as ModelField
  it.each<[string, ModelField[], string]>([
    ['two fields of one id', [text('caption', '题字'), text('caption', '落款')], '模型「流程」的参数「落款」无法识别：需要更新插件'],
    ['a field of the id of its plugin’s recipe field', [text('style', '风格')], '模型「流程」的参数「风格」无法识别：需要更新插件'],
    ['a field whose title is no text, by its id', [text('duration', 3)], '模型「流程」的参数「duration」无法识别：需要更新插件'],
  ])('refuses a catalog with %s', (_, fields, problem) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0', recipeFields: ['style'] }], {} as BackendCalls)
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', { ready: true, models: [{ id: 'flow', name: '流程', tiers: ['standard'], fields }], ...empty })
    expect(backends.info(OWNER).backends[0]?.problem).toBe(problem)
  })

  it.each([
    ['a mark’s colour by its name', { colour: 'magenta' }, 'model "X": selection.redraw.colour: write it as #rrggbb'],
    ['a mark’s colour in three digits', { colour: '#f0f' }, 'model "X": selection.redraw.colour: write it as #rrggbb'],
    ['words that are no text', { words: 5 }, 'model "X": selection.redraw.words: write a text'],
    ['a mark of another kind', { as: 'tint' }, 'model "X": selection.redraw.as: write fill or outline'],
  ])('refuses a catalog whose model is shown a selection with %s, and logs which field', (_, wrong, fix) => {
    const logged: string[] = []
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      undefined,
      OWNER,
      (_plugin, message) => logged.push(message),
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const redraw = { as: 'fill', colour: '#FF00ff', words: '{prompt}', ...wrong } as SelectionWay
    backends.catalog('local', { ready: true, models: [{ id: 'x', name: 'X', tiers: ['high'], selection: { redraw } }], ...empty })
    expect([backends.info(OWNER).backends[0]?.problem, ...logged]).toEqual([
      '模型「X」的选区设置无法识别：需要更新插件',
      expect.stringContaining(fix),
    ])
  })

  it('logs why a catalog was refused under its plugin once, however often the plugin reports it again', () => {
    const logged: [string, string][] = []
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      undefined,
      OWNER,
      (plugin, message) => logged.push([plugin, message]),
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    const empty = { capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const report = () => backends.catalog('local', { ready: true, models: [{ id: 'x', name: 'X', tiers: ['fast'] }], ...empty })
    report()
    report()
    // The plugin's author reads there how to map it, which the card leaves out.
    expect(logged.map(([plugin, message]) => [plugin, message.includes('"fast"') && message.includes('levels')])).toEqual([['p', true]])
  })

  it.each([
    ['lacks only a model', { problem: '没有模型', noModels: true as const }, true],
    ['did not start', { problem: '引擎启动超时' }, undefined],
  ])('tells the page whether a backend that %s lacks only a model', (_, why, lacks) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    backends.catalog('local', {
      ready: false,
      ...why,
      models: [],
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    expect(backends.info(OWNER).backends[0]?.noModels).toBe(lacks)
  })

  it.each([
    ['is busy starting and tells no problem says what it is busy with', { ready: false, busy: '正在启动引擎' }, '正在启动引擎'],
    ['is busy but failed says only its problem', { ready: false, problem: '引擎无法启动', busy: '正在识别模型文件（1/2）' }, undefined],
    ['is busy while it runs says nothing of it', { ready: true, busy: '正在识别模型文件（1/2）' }, undefined],
  ])('tells the page what a backend that %s', (_, told, busy) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], {} as BackendCalls)
    backends.catalog('local', { ...told, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] })
    expect(backends.info(OWNER).backends[0]?.busy).toBe(busy)
  })

  // What the run comes to: the model its backend is asked to run, or why it is refused.
  it.each<[string, Partial<BackendCatalog>, string]>([
    ['goes ahead once its backend lists the model', { ready: true, models: [{ id: 'm', name: 'M', tiers: ['high'] }] }, 'm'],
    ['is refused once its backend tells a problem instead', { problem: '引擎无法启动' }, '还没有能生成的模型'],
  ])('a run asked while its backend is busy starting and lists no model is let through and waits, and %s', async (_, then, came) => {
    const generate = vi.fn(async (_backend: string, request: GenerateRequest) => ({
      outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
    }))
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], { generate } as unknown as BackendCalls)
    const none = { ready: false, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    backends.catalog('local', { ...none, busy: '正在启动引擎' })
    expect(backends.blocked(recipe, undefined)).toBeNull()
    const hooks = { signal: new AbortController().signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
    let settled = false
    const run = backends.runner(files).generate(job([], { count: 1 }), hooks)
    void run.then(
      () => (settled = true),
      () => (settled = true),
    )
    // A turn of the event loop, in which a run that did not wait would have been refused.
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    backends.catalog('local', { ...none, ...then })
    expect(
      await run.then(
        () => generate.mock.calls[0]?.[1].model,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      ),
    ).toBe(came)
  })

  // What the run comes to: the backend it goes to, or why it is refused.
  it.each<[string, Partial<BackendCatalog>, string]>([
    ['goes to that one once it lists the model', { ready: true, models: [{ id: 'm', name: 'M', tiers: ['high'] }] }, 'forge'],
    ['is refused in the first one’s words once that one does not', { ready: true, models: [] }, '不能运行这个模型'],
  ])('a run of a model one engine cannot run waits while another starts, and %s', async (_, then, came) => {
    const generate = vi.fn(async (_backend: string, request: GenerateRequest) => ({
      outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
    }))
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    const declared = ['sdcpp', 'forge'].map((id) => ({ id, name: id, plugin: id, version: '1.0.0' }))
    // As the plugin itself refuses a model it lists as one it does not run.
    const refusing = vi.fn(async (backend: string, request: GenerateRequest) => {
      if (backend === 'sdcpp') throw new Error('不能运行这个模型')
      return generate(backend, request)
    })
    backends.attach(declared, { generate: refusing } as unknown as BackendCalls)
    const none = { capabilities: ['text-to-image' as const], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const unfit = { id: 'm', name: 'M', tiers: ['high'], capabilities: [], unfit: '不能运行这个模型' }
    backends.catalog('sdcpp', { ...none, ready: true, models: [unfit] })
    const hooks = { signal: new AbortController().signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
    const run = backends
      .runner(files)
      .generate(job([], { count: 1 }), hooks)
      .then(
        () => generate.mock.calls[0]?.[0],
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
    // A turn of the event loop, in which a run that did not wait would have been refused.
    await new Promise((resolve) => setImmediate(resolve))
    backends.catalog('forge', { ...none, ready: false, models: [], ...then })
    expect(await run).toBe(came)
  })

  it('refuses a run on a backend busy starting in the words it is busy with', async () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    backends.attach([{ id: 'local', name: '本地', plugin: 'p', version: '1.0.0' }], { check: vi.fn() } as unknown as BackendCalls)
    const models = [{ id: 'm', name: 'M', tiers: ['high'] }]
    backends.catalog('local', {
      ready: false,
      busy: '正在启动引擎',
      models,
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    })
    await expect(backends.check(job([]), files)).rejects.toThrow('正在启动引擎')
  })

  describe('where a model runs', () => {
    const catalogOf = (models: string[], ready = true) => ({
      ready,
      ...(ready ? {} : { problem: '引擎没有安装' }),
      models: models.map((id) => ({ id, name: id.toUpperCase(), tiers: ['high'] })),
      capabilities: ['text-to-image' as const],
      vaes: [],
      loras: [],
      samplers: ['euler'],
      schedulers: [],
      controls: [],
    })

    it('uses a completed local request for the next check, never a different mode or the same model on an external service', async () => {
      const history = new RunHistory({
        file: join(requests.root, 'timings.json'),
        monitor: () => ({
          devices: () => [{ index: 0, vendor: 'nvidia', name: 'RTX 3080', totalBytes: 10 * 2 ** 30 }],
          track: () => () => 8000,
        }),
        changed: () => undefined,
        warn: (message) => {
          throw new Error(message)
        },
      })
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
        undefined,
        undefined,
        OWNER,
        undefined,
        undefined,
        undefined,
        undefined,
        history,
      )
      const calls = {
        check: async () => ({ ok: true, seconds: 60 }),
        generate: async (_: string, r: GenerateRequest) => ({
          outputs: [{ kind: 'image', file: join(r.dir, 'out.png'), mime: 'image/png', width: r.width, height: r.height }],
        }),
      }
      backends.attach([{ id: 'a', plugin: 'p', name: 'A', version: '1' }], calls as unknown as BackendCalls)
      const local = { ...catalogOf(['m']), local: true as const }
      backends.catalog('a', local)
      const asked = job([], { count: 1 })
      const seconds = async () => (await backends.check(asked, files)).seconds
      expect(await seconds()).toBe(60)
      await backends.runner(files).generate(asked, {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      })
      await history.saved()
      const samples = backends.info(OWNER).backends[0]?.history
      expect(samples).toMatchObject([{ peakBytes: 8000, model: 'm' }])
      expect(await seconds()).toBe(samples![0]!.seconds)
      backends.catalog('a', { ...local, profile: 'offload' })
      expect(await seconds()).toBe(60)
      backends.catalog('a', catalogOf(['m']))
      expect(backends.info(OWNER).backends[0]?.history).toBeUndefined()
      expect(await seconds()).toBe(60)
    })

    /** The backends `a` and `b`, offering what `offers` says, with `choices` saved. */
    /** `b: null` is a backend that has not reported yet. */
    function places(offers: { a: string[]; b: string[] | null; bReady?: boolean }, choices: Record<string, string> = {}) {
      const check = vi.fn(async (_backend: string) => ({ ok: true }))
      const generate = vi.fn()
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.remember({ get: () => choices, save: async () => undefined })
      backends.attach(
        [
          { id: 'a', name: 'A', plugin: 'pa', version: '1.0.0' },
          { id: 'b', name: 'B', plugin: 'pb', version: '1.0.0' },
        ],
        { check, generate } as unknown as BackendCalls,
      )
      backends.catalog('a', catalogOf(offers.a))
      if (offers.b) backends.catalog('b', catalogOf(offers.b, offers.bReady ?? true))
      return { backends, check, generate }
    }

    it.each<[string, Parameters<typeof places>, string]>([
      ['its only backend, with no question', [{ a: [], b: ['m'] }], 'b'],
      ['the backend chosen for it, over the one declared first', [{ a: ['m'], b: ['m'] }, { m: 'b' }], 'b'],
      [
        'the backend chosen for it, though another is the only one that offers it now',
        [{ a: ['m'], b: [] }, { m: 'b' }],
        '「B」现在没有模型「M」',
      ],
      ['the backend chosen for it, though that one is not ready', [{ a: ['m'], b: ['m'], bReady: false }, { m: 'b' }], '引擎没有安装'],
      ['the backend chosen for it, though that one has not reported yet', [{ a: ['m'], b: null }, { m: 'b' }], '正在启动引擎'],
      ['nowhere while several offer it and none is chosen', [{ a: ['m'], b: ['m'] }], '「M」可以在A、B运行：先在「运行于」中选择'],
      ['nowhere when none offers it, naming it while another model can run', [{ a: ['n'], b: [] }], '没有能运行「m」的引擎或平台'],
      ['nowhere when none offers it and no model can run', [{ a: [], b: [] }], '还没有能生成的模型'],
    ])('a run goes to %s', async (_, [offers, choices], where) => {
      const { backends, check } = places(offers, choices)
      const sent = backends.check(job([], { model: 'm' }), files).then(
        () => check.mock.calls[0]?.[0],
        (error: Error) => error.message,
      )
      expect(await sent).toBe(where)
    })

    it('keeps a model on the one place that could run it, free on this computer, once a run went there', () => {
      const { backends } = places({ a: [], b: ['m'], bReady: false })
      const local = { ...catalogOf(['m']), local: true as const }
      backends.catalog('a', local)
      const { recipe } = job([], { model: 'm' })
      const place = () => placeOf(backends.info(OWNER), 'm')
      expect([backends.blocked(recipe, OWNER), place(), backends.listed({ ...job([]), recipe, account: OWNER })?.on]).toEqual([
        null,
        'a',
        'a',
      ])
      backends.keepPlace('m', OWNER)
      backends.catalog('b', local)
      expect([backends.blocked(recipe, OWNER), place()]).toEqual([null, 'a'])
    })

    it('a machine added first leaves a model that several offer unpinned, though only one of them can run it now', async () => {
      const { backends } = places({ a: ['n'], b: ['m'], bReady: false })
      backends.catalog('a', { ...catalogOf(['m', 'n']), local: true as const })
      await backends.pinPlaces()
      expect(backends.info(OWNER).runsOn).toEqual({ n: 'a' })
    })

    const sha256 = 'ab'.repeat(32)
    it.each<[string, Recipe['refs'], string]>([
      ['by the name its recipe brought along for the file', [{ kind: 'model', name: 'SDXL base', sha256 }], 'SDXL base'],
      ['by the short hash other tools show, when nothing names it', [], 'AutoV2 ababababab'],
    ])('refuses a run of a hashed model no backend offers before it is queued, naming it %s', (_, refs, name) => {
      const { backends } = places({ a: [], b: [] })
      expect(backends.blocked(job([], { model: `sha256:${sha256}`, refs }).recipe, OWNER)).toBe(
        `没有能运行「${name}」的引擎或平台：在「模型库」中查找`,
      )
    })

    it.each<[string, Recipe['refs'], string]>([
      ['one', [{ kind: 'lora', name: 'detail' }], '缺少 LoRA「detail」：补齐后才能生成'],
      [
        'several',
        [
          { kind: 'vae', name: 'sdxl-vae' },
          { kind: 'lora', name: 'detail' },
        ],
        '缺少 VAE「sdxl-vae」等 2 项：补齐后才能生成',
      ],
    ])('refuses a run whose model has a place but which lacks %s of the files its recipe names, naming the first', (_, refs, said) => {
      expect(places({ a: ['m'], b: [] }).backends.blocked(job([], { model: 'm', refs }).recipe, OWNER)).toBe(said)
    })

    it('checks a picture with the price of an hour where its model is charged by the time, for the button to carry', async () => {
      const { backends } = places({ a: ['m'], b: [] })
      const hour = { tier: 'high', per: 'hour' as const, amount: 2, currency: 'CNY' }
      const catalog = catalogOf(['m'])
      backends.catalog('a', { ...catalog, models: catalog.models.map((m) => ({ ...m, prices: [hour] })) })
      expect(await backends.check(job([], { model: 'm' }), files)).toEqual({ ok: true, rate: { amount: 2, currency: 'CNY' } })
    })

    it.each<[string, Partial<Recipe>, string]>([
      ['a 质量 its model has no tier of', { tier: 'turbo' }, 'M 没有质量「极速」'],
      ['a sampler its backend does not offer', { sampler: 'dpmpp_2m' }, 'M 没有采样器「dpmpp_2m」'],
    ])('refuses a run, and its check, at %s, rather than fitting it to what the model has', async (_, unfit, reason) => {
      const { backends, check } = places({ a: ['m'], b: [] })
      const asked = job([], { model: 'm', ...unfit })
      expect({
        run: backends.blocked(asked.recipe, OWNER),
        check: await backends.check(asked, files),
        asked: check.mock.calls.length,
      }).toEqual({ run: reason, check: { ok: false, reason }, asked: 0 })
    })

    it.each<[string, Input[], Pick<Recipe, 'output'>, Capability[], ModelChoice['imageInputs'], string]>([
      ['a required first frame', [], { output: 'video' }, ['image-to-video'], undefined, '请添加首帧'],
      [
        'a reader instead of a sound model',
        [],
        { output: 'audio' },
        ['text-to-speech'],
        undefined,
        '当前模型不支持生成音效，请重新选择模型',
      ],
      [
        'more reference pictures than its request accepts',
        [input('reference', 'a.png'), input('reference', 'b.png')],
        { output: 'image' },
        ['text-to-image', 'references'],
        { mode: 'references', maxImages: 1 },
        '最多添加 1 张图片',
      ],
    ])('keeps a job with %s from its check and final dispatch', async (_, inputs, output, capabilities, imageInputs, reason) => {
      const { backends, check, generate } = places({ a: ['m'], b: [] })
      backends.catalog('a', {
        ...catalogOf([]),
        capabilities,
        models: [{ id: 'm', name: 'M', tiers: ['high'], ...(imageInputs ? { imageInputs } : {}) }],
      })
      const asked = job(inputs, { model: 'm', count: 1, ...output })
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }

      expect(await backends.check(asked, files)).toEqual({ ok: false, reason })
      await expect(backends.runner(files).generate(asked, hooks)).rejects.toThrow(reason)
      expect(check).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    })

    it.each(['backend', 'plugin', 'capability'] as const)('refuses a changed speech %s before a price check or upload', async (change) => {
      const { backends, generate, check } = places({ a: [], b: [] })
      const reader = { ...catalogOf(['m']), capabilities: ['text-to-speech'] }
      backends.catalog('a', reader)
      const queued = job([], { count: 1, prompt: '仅限已确认的引擎', output: 'audio', speech: { backend: 'a', plugin: 'pa' } })
      const file = join(requests.root, `speech-${change}.json`)
      const open = () =>
        KeptRuns.open(file, (error) => {
          throw error
        })
      await (await open()).set({ job: queued, results: [], index: 0 })
      await (await open()).save()
      const asked = (await open()).list()[0]!.job
      if (change === 'backend') {
        backends.catalog('b', reader)
        await backends.runOn('m', 'b', OWNER)
      } else if (change === 'plugin') {
        backends.attach([{ id: 'a', name: 'A', plugin: 'replacement', version: '1' }], { check, generate } as unknown as BackendCalls)
      } else backends.catalog('a', { ...reader, capabilities: ['text-to-audio'] })
      await expect(backends.check(asked, files)).rejects.toThrow('重新确认')
      await expect(
        backends.runner(files).generate(asked, {
          signal: new AbortController().signal,
          progress: () => {},
          preview: () => {},
          submitted: () => {},
          made: async () => {},
        }),
      ).rejects.toThrow('重新确认')
      expect(check).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    })

    it('quotes a remote dialogue card without pre-sending script or voice, then dispatches the approved task', async () => {
      const { backends, generate, check } = places({ a: [], b: [] })
      backends.catalog('a', {
        ...catalogOf([]),
        capabilities: ['text-to-speech'],
        models: [
          { id: 'm', name: 'Reader', tiers: ['high'], fields: [{ id: 'voice', title: '音色', field: { title: '音色', type: 'text' } }] },
        ],
      })
      const asked = job([], {
        count: 1,
        output: 'audio',
        prompt: '未经确认的对白',
        negative: '不发出',
        speech: { backend: 'a', plugin: 'pa' },
        plugins: { pa: { voice: '角色甲' } },
      })
      expect(await backends.check(asked, files)).toMatchObject({ ok: true })
      expect(check).toHaveBeenCalledWith(
        'a',
        expect.objectContaining({ task: 'text-to-speech', prompt: '字'.repeat(asked.recipe.prompt.length) }),
        {},
      )
      expect(JSON.stringify(check.mock.calls)).not.toMatch(/不发出|角色甲|对白/)
      generate.mockImplementation(async (_: string, request: GenerateRequest) => ({
        outputs: [{ kind: 'audio', file: join(request.dir, 'speech.wav'), mime: 'audio/wav', duration: 2 }],
      }))
      await backends.runner(files).generate(asked, {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      })
      expect(generate).toHaveBeenCalledWith(
        'a',
        expect.objectContaining({ task: 'text-to-speech', prompt: asked.recipe.prompt, params: { voice: '角色甲' } }),
        expect.anything(),
      )
    })

    it('does not send a sound prompt when the priced backend becomes a paid reader during approval', async () => {
      const { backends, generate } = places({ a: ['m'], b: [] })
      const sound = (amount: number, capability: Capability) => ({
        ...catalogOf([]),
        cloud: true,
        capabilities: [capability],
        models: [{ id: 'm', name: 'M', tiers: ['high'], prices: [{ tier: 'high', per: 'run' as const, amount, currency: 'CNY' }] }],
      })
      backends.catalog('a', sound(1, 'text-to-audio'))
      const model = backends.info(OWNER).models[0]!.id
      const asked = job([], { model, count: 1, output: 'audio', prompt: '风声' })
      await expect(
        backends.runner(files).generate(asked, {
          signal: new AbortController().signal,
          progress: () => {},
          preview: () => {},
          submitted: () => {},
          made: async () => {},
          agreed: async (_, check) => {
            await check(asked.recipe)
            backends.catalog('a', sound(3, 'text-to-speech'))
          },
        }),
      ).rejects.toThrow('重新确认')
      expect(generate).not.toHaveBeenCalled()
    })

    it('does not let one production approval fund multiple pictures', async () => {
      const { backends, check, generate } = places({ a: ['m'], b: [] })
      const asked = { ...job([], { count: 2 }), bound: { on: 'a', plugin: 'pa', cloud: false } }
      await expect(
        backends.runner(files).generate(asked, {
          signal: new AbortController().signal,
          progress: () => {},
          preview: () => {},
          submitted: () => {},
          made: async () => {},
        }),
      ).rejects.toThrow('重新确认')
      expect(check).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    })

    it('sends a marked guide but restores the original size and unmarked RGBA bytes of a strict edit', async () => {
      const { backends, generate } = places({ a: [], b: [] })
      const local: BackendCatalog = {
        ...catalogOf([]),
        local: true,
        models: [
          { id: 'm', name: 'M', tiers: [], capabilities: ['text-to-image', 'references'], creative: { studio: { kind: 'annotate' } } },
        ],
      }
      backends.catalog('a', local)
      const source = join(requests.root, 'source.png')
      await sharp({ create: { width: 87, height: 67, channels: 4, background: { r: 33, g: 55, b: 77, alpha: 0.5 } } })
        .png()
        .toFile(source)
      const original = await readFile(source)
      const input = { asset: 'a'.repeat(64) + '.png', kind: 'image' as const, width: 87, height: 67 }
      const traced = studioRecipe(
        recipe,
        'm',
        {
          media: [input, { ...input, asset: 'b'.repeat(64) + '.png' }],
          spec: {
            kind: 'annotate',
            mode: 'strict',
            marks: [
              {
                shape: 'circle',
                diameter: 0.08,
                color: '#ff0000',
                text: '蓝色车轮',
                reference: 1,
                points: [
                  { x: 0.25, y: 0.25 },
                  { x: 0.75, y: 0.75 },
                ],
              },
            ],
          },
        },
        '',
        backends.info(OWNER),
      )
      const path = (asset: string) => (asset === input.asset ? source : files(asset))
      generate.mockImplementation(async (_: string, r: GenerateRequest) => {
        expect(r.prompt).toContain('参考图 2')
        expect(r.media?.[1]).toBe(files('b'.repeat(64) + '.png'))
        const guide = await sharp(r.media![0]!).raw().toBuffer()
        expect(guide[(r.width / 2 + (r.height / 4) * r.width) * 4]).toBeGreaterThan(200)
        const file = join(r.dir, 'edit.png')
        await sharp({ create: { width: 64, height: 64, channels: 3, background: '#0000ff' } })
          .png()
          .toFile(file)
        return { outputs: [{ kind: 'image', mime: 'image/png', file, width: 64, height: 64 }] }
      })
      const asked = job([], traced)
      let restored: Bitmap | undefined
      await backends.runner(path).generate(asked, {
        ...hooks(),
        made: async (_, made) => {
          restored = await codec.read(made.outputs[0]!.file)
        },
      })
      expect(restored).toMatchObject({ width: 87, height: 67 })
      const pixel = (x: number, y: number) => [...restored!.data.slice((y * 87 + x) * 4, (y * 87 + x + 1) * 4)]
      expect(pixel(2, 3)).toEqual([33, 55, 77, 128])
      expect(pixel(43, 33)).toEqual([0, 0, 255, 255])
      expect(await readFile(source)).toEqual(original)
    })

    it('blocks an existing local operation before disclosing any source to a replacement remote runtime', async () => {
      const { backends, check, generate } = places({ a: [], b: [] })
      const local: BackendCatalog = {
        ...catalogOf([]),
        local: true,
        models: [{ id: 'm', name: 'M', tiers: [], capabilities: ['studio-image'], creative: { studio: { kind: 'layerd' } } }],
      }
      backends.catalog('a', local)
      const snapshot = studioRecipe(
        recipe,
        'm',
        { media: [{ kind: 'image', asset: 'e'.repeat(64) + '.png', width: 160, height: 160 }], spec: { kind: 'layerd', layers: 4 } },
        '',
        backends.info(OWNER),
      )
      backends.catalog('a', { ...local, cloud: true })
      const resolve = vi.fn(files)
      const asked = job([], snapshot)
      expect(await backends.check(asked, resolve)).toMatchObject({ ok: false })
      await expect(backends.runner(resolve).generate(asked, hooks())).rejects.toThrow('本机模型')
      expect(resolve).not.toHaveBeenCalled()
      expect(check).not.toHaveBeenCalled()
      expect(generate).not.toHaveBeenCalled()
    })
    it('picks up a handed job even when its current inputs would block a new dispatch', async () => {
      const { backends, generate } = places({ a: ['m'], b: [] })
      backends.catalog('a', {
        ...catalogOf([]),
        capabilities: ['image-to-video'],
        models: [{ id: 'm', name: 'M', tiers: ['high'] }],
      })
      const state = { job: 'already-sent' }
      generate.mockImplementation(async (_backend: string, request: GenerateRequest) => {
        const file = join(request.dir, 'out.png')
        await writeFile(file, 'x')
        return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: 8, height: 8 }] }
      })
      await backends.runner(files).generate(job([], { model: 'm', output: 'video', count: 1 }), {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        from: { index: 0, state },
        submitted: () => {},
        made: async () => {},
      })

      expect(generate).toHaveBeenCalledWith('a', expect.anything(), expect.objectContaining({ state, resumes: true }))
    })

    it('refuses a run asked for while the backends start, at a 质量 its model has no tier of, once it starts', async () => {
      const { backends, generate } = places({ a: ['m'], b: null })
      const turbo = job([], { model: 'm', tier: 'turbo' })
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      const queued = backends.blocked(turbo.recipe, OWNER)
      const ran = await backends
        .runner(files)
        .generate(turbo, hooks)
        .then(
          () => null,
          (error: Error) => error.message,
        )
      expect({ queued, ran, asked: generate.mock.calls.length }).toEqual({ queued: null, ran: 'M 没有质量「极速」', asked: 0 })
    })

    /** `places` whose backend `a` offers m with a field 时长 of 1 to 10, the recipe of m holding `values` for plugin pa. */
    function timed(values: Pick<Recipe, 'plugins' | 'modelFields'>) {
      const at = places({ a: ['m'], b: [] })
      const duration: ModelField = { id: 'duration', title: '时长', field: { type: 'number', title: '时长', min: 1, max: 10 } }
      at.backends.catalog('a', { ...catalogOf([]), models: [{ id: 'm', name: 'M', tiers: ['high'], fields: [duration] }] })
      return { ...at, asked: job([], { model: 'm', ...values }) }
    }
    const hooks = () => ({
      signal: new AbortController().signal,
      progress: () => {},
      preview: () => {},
      submitted: () => {},
      made: async () => {},
    })
    const ranOf = (run: Promise<void>) =>
      run.then(
        () => null,
        (error: Error) => error.message,
      )

    it.each(['fixed', 'steered'])('checks the %s compute location at actual submission after a queue delay', async (mode) => {
      const { backends, generate } = places({ a: ['m'], b: [] })
      const queue = new RunQueue({ changed: () => {} })
      const limits: TurnLimits = {}
      queue.hold(true)
      runCompute.run(mode === 'fixed' ? 'remote' : limits, () => {
        queue.start(['n'], () => ({
          lane: LOCAL_LANE,
          reads: [],
          run: () => backends.runner(files).generate(job([], { count: 1 }), hooks()),
        }))
      })
      limits.compute = 'remote'
      queue.hold(false)
      await queue.settled()
      expect(queue.states()).toMatchObject([{ state: 'failed', message: expect.stringContaining('远程机器') }])
      expect(generate).not.toHaveBeenCalled()
    })

    it('refuses a run whose recipe holds a value for a field its model no longer has, naming the field', () => {
      const { backends, asked } = timed({
        plugins: { pa: { '9.seed': 7 } },
        modelFields: { pa: { '9.seed': { model: 'm', title: '第二种子' } } },
      })
      expect(backends.blocked(asked.recipe, OWNER)).toBe('工作流已没有输入「第二种子」：移除后才能生成')
    })

    it('refuses a run whose model its backend lists as still lacking things, naming the first', () => {
      const { backends } = places({ a: [], b: [] })
      const lacking = ['节点包 ComfyUI-KJNodes', '模型文件 umt5_xxl_fp8.safetensors']
      backends.catalog('a', { ...catalogOf([]), models: [{ id: 'm', name: 'M', tiers: ['high'], lacking }] })
      expect(backends.blocked(job([], { model: 'm' }).recipe, OWNER)).toBe(
        '缺少：节点包 ComfyUI-KJNodes 等 2 项，在「引擎与平台」中补齐后才能生成',
      )
    })

    it('refuses a run whose model lacks things with the model’s note, which says where to get them', () => {
      const { backends } = places({ a: [], b: [] })
      const note = '缺少节点：SetNode — 在 http://192.168.1.5:8188 上的 ComfyUI 中安装'
      backends.catalog('a', {
        ...catalogOf([]),
        models: [{ id: 'm', name: 'M', tiers: ['high'], note, lacking: ['节点包 ComfyUI-KJNodes'] }],
      })
      expect(backends.blocked(job([], { model: 'm' }).recipe, OWNER)).toBe(note)
    })

    it.each<[string, Pick<Recipe, 'plugins' | 'modelFields'>, string | null]>([
      [
        'refuses a run, and the run once started, at a value its model’s field does not take',
        { plugins: { pa: { duration: 20 } } },
        '「时长」不能大于 10',
      ],
      [
        'lets a run go at a value set for another model’s field of the same id',
        { plugins: { pa: { duration: 20 } }, modelFields: { pa: { duration: { model: 'other', title: '时长' } } } },
        null,
      ],
    ])('%s', async (_, values, reason) => {
      const { backends, asked, generate } = timed(values)
      const queued = backends.blocked(asked.recipe, OWNER)
      const ran = await ranOf(backends.runner(files).generate({ ...asked, recipe: { ...asked.recipe, count: 1 } }, hooks()))
      // A run the backend was asked for went past the check; what the fake backend made of it is no matter here.
      expect({ queued, refused: generate.mock.calls.length ? null : ran }).toEqual({ queued: reason, refused: reason })
    })

    it('lets a run be queued once its model has a place, and while the backends are still starting', () => {
      expect(places({ a: ['m'], b: [] }).backends.blocked(job([], { model: 'm' }).recipe, OWNER)).toBeNull()
      expect(
        places({ a: [], b: null }).backends.blocked(job([], { model: 'm', refs: [{ kind: 'lora', name: 'detail' }] }).recipe, OWNER),
      ).toBeNull()
    })

    it('refuses a run on a backend that is not ready as unavailable, a state the page shows rather than a bug', async () => {
      const { backends } = places({ a: ['m'], b: ['m'], bReady: false }, { m: 'b' })
      await expect(backends.check(job([], { model: 'm' }), files)).rejects.toMatchObject({ code: 'unavailable', message: '引擎没有安装' })
    })

    it('lists a model several backends offer once for each, the one it runs on first', () => {
      const { backends } = places({ a: ['m', 'n'], b: ['m'] }, { m: 'b' })
      expect(backends.info(OWNER).models.map((m) => `${m.id}@${m.backend}`)).toEqual(['m@b', 'm@a', 'n@a'])
    })

    it('keeps the backend chosen for a model, and refuses one that does not offer it', async () => {
      const { backends } = places({ a: ['m'], b: ['m'] })
      const save = vi.fn(async (_account: string, _choices: Record<string, string>) => undefined)
      backends.remember({ get: () => ({}), save })
      await backends.runOn('m', 'b', OWNER)
      expect(save).toHaveBeenCalledWith(OWNER, { m: 'b' })
      expect(backends.info(OWNER).runsOn).toEqual({ m: 'b' })
      await expect(backends.runOn('n', 'b', OWNER)).rejects.toThrow('「B」没有模型「n」')
    })
  })

  describe('one model on several platforms', () => {
    /** A platform `id` offering FLUX.1 Kontext [pro] as `model`, at `amount` a run, under the identity platforms share. */
    const platform = (id: string, model: string, amount: number) =>
      createProvider({
        schemaVersion: 1,
        id,
        baseUrl: `https://${id}.example/v1`,
        auth: { header: 'authorization', value: 'Key {{credentials.apiKey}}' },
        currency: 'USD',
        models: [
          {
            id: model,
            name: 'FLUX.1 Kontext [pro]',
            identity: 'flux-1-kontext-pro',
            seconds: 15,
            price: [{ amount }],
            uses: { 'text-to-image': { operation: 'edit' } },
          },
        ],
        operations: { edit: { submit: { url: '/edit' }, outputs: { list: 'images[]', url: 'url' } } },
      }).catalog()
    /** Platforms `bfl` and `fal` offering the model, with a key for those in `keyed`. */
    function platforms(keyed: string[]) {
      const check = vi.fn(async (_backend: string, _request: unknown) => ({ ok: true }))
      const backends = new Backends(
        (plugin): PluginCredentials =>
          keyed.includes(plugin) ? { fields: [], values: { apiKey: 'k' } } : { fields: [], values: {}, missing: 'API Key' },
        () => undefined,
        requests,
      )
      backends.attach(
        [
          { id: 'bfl', name: 'BFL', plugin: 'bfl', version: '1.0.0' },
          { id: 'fal', name: 'fal', plugin: 'fal', version: '1.0.0' },
        ],
        { check } as unknown as BackendCalls,
      )
      backends.catalog('bfl', platform('bfl', 'flux-kontext-pro', 0.04))
      backends.catalog('fal', platform('fal', 'fal-ai/flux-pro/kontext', 0.05))
      return { backends, check }
    }

    it('is one model of the 模型库 that runs on each platform, at its price there', () => {
      const { backends } = platforms(['bfl', 'fal'])
      const listed = libraryModels({ entries: [], about: () => ({}), info: backends.info(OWNER), libraries: [], incoming: [], updates: {} })
      expect(listed.map(({ id, runsOn, platforms }) => ({ id, runsOn, platforms }))).toEqual([
        {
          id: 'cloud:flux-1-kontext-pro',
          runsOn: ['bfl', 'fal'],
          platforms: [
            { backend: 'bfl', prices: [{ tier: 'standard', amount: 0.04, currency: 'USD', per: 'run' }], seconds: 15 },
            { backend: 'fal', prices: [{ tier: 'standard', amount: 0.05, currency: 'USD', per: 'run' }], seconds: 15 },
          ],
        },
      ])
    })

    it('runs a recipe that names the model by its platform’s own id from before on the platform the person has a key for', async () => {
      const { backends, check } = platforms(['fal'])
      await backends.check(job([], { model: 'cloud:fal:fal-ai/flux-pro/kontext', tier: 'standard' }), files)
      expect(check).toHaveBeenCalledWith('fal', expect.objectContaining({ model: 'fal-ai/flux-pro/kontext' }), { apiKey: 'k' })
    })
  })

  describe('one file', () => {
    const SDXL = `sha256:${'a'.repeat(64)}`
    const INK = `sha256:${'b'.repeat(64)}`
    const entry = (id: string, path: string, kind: ModelEntry['kind']): ModelEntry => ({
      id,
      sha256: id.slice('sha256:'.length),
      path,
      copies: [],
      kind,
      format: 'safetensors',
      size: 1,
      modified: 0,
      downloaded: false,
      source: {},
      card: { name: path },
    })
    const library = [entry(SDXL, '/models/sdxl.safetensors', 'model'), entry(INK, '/models/loras/ink.safetensors', 'lora')]
    const empty = { capabilities: ['text-to-image' as const, 'control' as const], vaes: [], samplers: [], schedulers: [], controls: [] }
    /**
     * The same SDXL file and LoRA as three backends name them: diffusers by path, the ComfyUI the app runs by its file
     * name in its folders, which are the library's, and a WebUI elsewhere by the file name without its extension.
     */
    const named = {
      diffusers: { model: '/models/sdxl.safetensors', lora: '/models/loras/ink.safetensors' },
      comfyui: { model: 'sdxl.safetensors', lora: 'ink.safetensors' },
      a1111: { model: 'sdxl', lora: 'ink' },
    }
    /** How each backend tells the app which file a choice is. */
    const fileOf = (backend: string, path: string) => (backend === 'a1111' ? { fileName: path.replace(/^.*\//, '') } : { file: path })
    function three(
      check = vi.fn(async () => ({ ok: true })),
      save = vi.fn(async (_account: string, _choices: Record<string, string>) => {}),
    ) {
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.attach(
        Object.keys(named).map((id) => ({ id, name: id, plugin: id, version: '1.0.0' })),
        { check } as unknown as BackendCalls,
      )
      backends.libraryModels(library)
      backends.remember({ get: () => ({ 'sdxl.safetensors': 'comfyui' }), save })
      for (const [backend, own] of Object.entries(named))
        backends.catalog(backend, {
          ...empty,
          ready: true,
          models: [{ id: own.model, name: 'SDXL', tiers: [], ...fileOf(backend, '/models/sdxl.safetensors') }],
          loras: [{ id: own.lora, name: 'Ink', ...fileOf(backend, '/models/loras/ink.safetensors') }],
        })
      return { backends, check, save }
    }

    it('repairs a local studio installation by the offered bundle id even after its main file is identified', () => {
      const { backends } = three()
      const model = {
        id: 'line-weights',
        name: 'Ink',
        tiers: [],
        capabilities: ['studio-image'],
        file: '/models/sdxl.safetensors',
        creative: { studio: { kind: 'ink' as const } },
      }
      backends.library('diffusers', { items: [{ id: model.id, kind: 'model', name: model.name, state: 'available' }] })
      backends.catalog('diffusers', { ...empty, ready: true, local: true, models: [model], loras: [] })
      expect(backends.info(OWNER).models.find((m) => m.backend === 'diffusers')).toMatchObject({ id: SDXL, offer: 'line-weights' })
      backends.library('diffusers', { items: [] })
      expect(backends.info(OWNER).models.find((m) => m.backend === 'diffusers')?.offer).toBeUndefined()
    })

    it('is one model, which every backend that has it runs', () => {
      const info = three().backends.info(OWNER)
      expect([...new Set(info.models.map((m) => m.id))]).toEqual([SDXL])
      // The one chosen for it first.
      expect(placesOf(info, SDXL)).toEqual(['comfyui', 'diffusers', 'a1111'])
      expect(info.backends.map((b) => b.offers.loras.map((l) => l.id))).toEqual([[INK], [INK], [INK]])
    })

    it.each(Object.entries(named))('runs on %s with its model and LoRA as that backend names them', async (backend, own) => {
      const { backends, check } = three()
      await backends.runOn(SDXL, backend, OWNER)
      await backends.check(job([], { model: SDXL, loras: [{ id: INK, strength: 0.5 }] }), files)
      expect(check).toHaveBeenCalledWith(
        backend,
        expect.objectContaining({ model: own.model, loras: [{ id: own.lora, strength: 0.5 }] }),
        {},
      )
    })

    it.each([
      ['model', 'diffusers’ path', '/models/sdxl.safetensors', SDXL],
      ['model', 'ComfyUI’s file name', 'sdxl.safetensors', SDXL],
      ['model', 'the WebUI’s name', 'sdxl', SDXL],
      ['model', 'the library’s id before the file was hashed', 'path:/models/sdxl.safetensors', SDXL],
      ['model', 'its id now', SDXL, SDXL],
      ['lora', 'ComfyUI’s file name', 'ink.safetensors', INK],
      ['model', 'a file no backend has', 'gone.safetensors', undefined],
    ] as const)('names a %s that a recipe named by %s by its entry', (kind, _, id, now) => {
      expect(three().backends.current(kind, id)).toBe(now)
    })

    it('runs a job queued while its files were being hashed, with them as its backend names them, and says what it ran', async () => {
      const generate = vi.fn(async (_backend: string, request: GenerateRequest) => ({
        outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
      }))
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.attach([{ id: 'diffusers', name: 'Diffusers', plugin: 'diffusers', version: '1.0.0' }], {
        generate,
      } as unknown as BackendCalls)
      const unhashed = library.map(({ sha256: _, ...e }) => ({ ...e, id: `path:${e.path}` }))
      backends.libraryModels(unhashed)
      backends.catalog('diffusers', {
        ...empty,
        ready: true,
        models: [{ id: named.diffusers.model, name: 'SDXL', tiers: [], file: '/models/sdxl.safetensors' }],
        loras: [{ id: named.diffusers.lora, name: 'Ink', file: '/models/loras/ink.safetensors' }],
      })
      const queued = job([], {
        model: 'path:/models/sdxl.safetensors',
        loras: [{ id: 'path:/models/loras/ink.safetensors', strength: 0.5 }],
        count: 1,
      })
      backends.libraryModels(library)
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      await backends.runner(files).generate(queued, hooks)
      expect(generate).toHaveBeenCalledWith(
        'diffusers',
        expect.objectContaining({ model: named.diffusers.model, loras: [{ id: named.diffusers.lora, strength: 0.5 }] }),
        expect.anything(),
      )
      expect(backends.provenance(queued)?.models.map((m) => `${m.id} ${m.name}`)).toEqual([`${SDXL} SDXL`, `${INK} Ink`])
    })

    const VAE = `sha256:${'c'.repeat(64)}`
    const DEPTH = `sha256:${'d'.repeat(64)}`
    it.each([
      ['vae', VAE, '/models/vae/fix.safetensors', { vae: VAE }, { vae: '/models/vae/fix.safetensors' }],
      [
        'control',
        DEPTH,
        '/models/controlnet/depth.safetensors',
        { control: { ...recipe.control, adapter: DEPTH } },
        { control: expect.objectContaining({ adapter: '/models/controlnet/depth.safetensors' }) },
      ],
    ] as const)('lists a hashed %s file by its entry and runs it as its backend names it', async (kind, id, path, asked, sent) => {
      const generate = vi.fn(async (_backend: string, request: GenerateRequest) => ({
        outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
      }))
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.attach([{ id: 'diffusers', name: 'Diffusers', plugin: 'diffusers', version: '1.0.0' }], {
        generate,
      } as unknown as BackendCalls)
      backends.libraryModels([...library, entry(id, path, kind)])
      backends.catalog('diffusers', {
        ...empty,
        ready: true,
        models: [{ id: named.diffusers.model, name: 'SDXL', tiers: [], file: '/models/sdxl.safetensors' }],
        loras: [],
        vaes: [{ id: '/models/vae/fix.safetensors', name: 'fix', file: '/models/vae/fix.safetensors' }],
        controls: [
          { id: '/models/controlnet/depth.safetensors', name: 'depth', kinds: ['depth'], file: '/models/controlnet/depth.safetensors' },
        ],
      })
      const offers = backends.info(OWNER).backends[0]?.offers
      expect((kind === 'vae' ? offers?.vaes : offers?.controls)?.map((c) => c.id)).toEqual([id])
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      await backends.runner(files).generate(job([input('control', 'c.png')], { model: SDXL, count: 1, ...asked }), hooks)
      expect(generate).toHaveBeenCalledWith('diffusers', expect.objectContaining(sent), expect.anything())
    })

    it('shows the pipeline each hashed file its request uses under the id that request names it by', async () => {
      const backends = new Backends(
        () => ({ fields: [], values: {} }),
        () => undefined,
        requests,
      )
      backends.attach([{ id: 'diffusers', name: 'Diffusers', plugin: 'diffusers', version: '1.0.0' }], {
        describe: async () => null,
      } as unknown as BackendCalls)
      backends.libraryModels([
        ...library,
        entry(VAE, '/models/vae/fix.safetensors', 'vae'),
        entry(DEPTH, '/models/controlnet/depth.safetensors', 'control'),
      ])
      backends.catalog('diffusers', {
        ...empty,
        ready: true,
        models: [{ id: named.diffusers.model, name: 'SDXL', tiers: [], file: '/models/sdxl.safetensors' }],
        loras: [{ id: named.diffusers.lora, name: 'Ink', file: '/models/loras/ink.safetensors' }],
        vaes: [{ id: '/models/vae/fix.safetensors', name: 'fix', file: '/models/vae/fix.safetensors' }],
        controls: [
          { id: '/models/controlnet/depth.safetensors', name: 'depth', kinds: ['depth'], file: '/models/controlnet/depth.safetensors' },
        ],
      })
      const info = await backends.pipeline(
        job([input('control', 'c.png')], {
          model: SDXL,
          loras: [{ id: INK, strength: 0.5 }],
          vae: VAE,
          control: { ...recipe.control, adapter: DEPTH },
        }),
        files,
      )
      const { request } = info
      const shown = (kind: string, id: string | undefined) => info.models.find((m) => m.kind === kind && m.id === id)?.name
      expect([
        shown('model', request.model),
        shown('lora', request.loras[0]?.id),
        shown('vae', request.vae),
        shown('control', request.control?.adapter),
      ]).toEqual(['SDXL', 'Ink', 'fix', 'depth'])
    })

    describe('a workflow, a choice of no file whose id holds a path', () => {
      const FLOW = 'workflow:/w/flows/a.json'
      const generate = vi.fn(async (_backend: string, request: GenerateRequest) => ({
        outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
      }))
      /** Backends with ComfyUI offering the workflow, or `flow`, naming choices as `naming` does. */
      const offering = (naming?: (backend: string, id: string) => string, flow: ModelChoice = { id: FLOW, name: 'a', tiers: [] }) => {
        const backends = new Backends(
          () => ({ fields: [], values: {} }),
          () => undefined,
          requests,
          undefined,
          undefined,
          undefined,
          undefined,
          naming,
        )
        backends.attach([{ id: 'comfyui', name: 'ComfyUI', plugin: 'comfyui', version: '1.0.0' }], { generate } as unknown as BackendCalls)
        backends.catalog('comfyui', { ...empty, ready: true, loras: [], models: [flow] })
        return backends
      }
      const listed = (backends: Backends) => backends.info(OWNER).models.map((m) => m.id)

      it('is listed by a worker under an id of its key, the same with that key and another with another', () => {
        const key = randomBytes(32)
        const [once, again, other] = [key, Buffer.from(key), randomBytes(32)].map((k) => listed(offering(workerNaming(k)))[0])
        expect(once).toMatch(/^worker:[0-9a-f]{24}$/)
        expect([again, other === once]).toEqual([once, false])
      })

      it.each([
        ['the id it is listed by', (b: Backends) => listed(b)[0] ?? ''],
        ['its own id, as a recipe made before did', () => FLOW],
      ])('reaches the backend as its own id from a run naming %s', async (_, asked) => {
        generate.mockClear()
        const backends = offering(workerNaming(randomBytes(32)))
        const hooks = {
          signal: new AbortController().signal,
          progress: () => {},
          preview: () => {},
          submitted: () => {},
          made: async () => {},
        }
        await backends.runner(files).generate(job([], { model: asked(backends), count: 1 }), hooks)
        expect(generate).toHaveBeenCalledWith('comfyui', expect.objectContaining({ model: FLOW }), expect.anything())
      })

      it('reaches the backend as its path-free id from a run naming the id a worker listed it by while its id held a path', async () => {
        generate.mockClear()
        const naming = workerNaming(randomBytes(32))
        const backends = offering(naming, { id: 'workflow:a.json', name: 'a', tiers: [], formerIds: [FLOW] })
        const hooks = {
          signal: new AbortController().signal,
          progress: () => {},
          preview: () => {},
          submitted: () => {},
          made: async () => {},
        }
        await backends.runner(files).generate(job([], { model: naming('comfyui', FLOW), count: 1 }), hooks)
        expect(generate).toHaveBeenCalledWith('comfyui', expect.objectContaining({ model: 'workflow:a.json' }), expect.anything())
      })

      it('keeps its own id on a kernel that is no worker', () => {
        expect(listed(offering())).toEqual([FLOW])
      })
    })

    it('moves where a model runs, chosen under the id a backend gave it, to its entry, and keeps that', () => {
      const { backends, save } = three()
      expect(backends.info(OWNER).runsOn).toEqual({ [SDXL]: 'comfyui' })
      expect(save).toHaveBeenLastCalledWith(OWNER, { [SDXL]: 'comfyui' })
    })
  })

  describe('engine tasks', () => {
    /** A model that cuts subjects out, named as its id in capitals. */
    const cut = (id: string): ModelChoice => ({ id, name: id.toUpperCase(), tiers: ['standard'], capabilities: ['remove-background'] })
    // The recipe's model `r` lives on backend `active` and only draws from words.
    const r: ModelChoice = { id: 'r', name: 'R', tiers: ['high'], capabilities: ['text-to-image'] }
    /** What makes a model that changes pictures from words one that erases too. */
    const ERASES: Partial<ModelChoice> = {
      capabilities: ['instruct-edit'],
      selection: { erase: { as: 'fill', colour: '#ff00ff', words: 'Fill the hole.' } },
    }
    const taskCall = (overrides: Partial<TaskCall> = {}): TaskCall => ({
      task: 'remove-background',
      recipe: { ...recipe, model: 'r' },
      width: 64,
      height: 64,
      ...overrides,
    })

    const call = taskCall
    /** A model for `task` whose best level is `tier`. */
    const at = (task: Capability, id: string, tier?: string): ModelChoice => ({
      ...cut(id),
      tiers: tier ? [tier] : [],
      capabilities: [task],
    })

    const offers = (models: ModelChoice[], standing: Partial<BackendCatalog> = {}): BackendCatalog => ({
      ready: true,
      models,
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
      ...standing,
    })

    /**
     * Three backends, the cloud one declared first, reached through `calls`; those given models are ready and offer them,
     * the others are still starting. The plugin of `keyless` has no API key yet. A server's have `unnamed` null.
     */
    function tasks(
      models: { active?: ModelChoice[]; local?: ModelChoice[]; cloud?: ModelChoice[] },
      calls: Partial<BackendCalls>,
      keyless?: string,
      unnamed: string | null = OWNER,
    ) {
      const backends = new Backends(
        (plugin) => (plugin === keyless ? { fields: [], values: {}, missing: 'API 密钥' } : { fields: [], values: {} }),
        () => undefined,
        requests,
        undefined,
        undefined,
        unnamed,
      )
      backends.attach(
        [
          { id: 'cloud', name: '云端', plugin: 'c', version: '1.0.0' },
          { id: 'active', name: '当前', plugin: 'a', version: '1.0.0' },
          { id: 'local', name: '本机', plugin: 'l', version: '1.0.0' },
        ],
        calls as BackendCalls,
      )
      for (const [id, list] of Object.entries(models)) backends.catalog(id, offers(list, id === 'cloud' ? { cloud: true } : {}))
      return backends
    }

    it.each([
      [
        'the step’s model',
        { active: [r, cut('a')], local: [], cloud: [cut('c')] },
        { model: 'cloud:cloud:c' },
        { model: 'C', backend: '云端' },
        { unpriced: [{ task: 'remove-background', on: 'cloud', model: 'cloud:cloud:c', platform: '云端' }] },
      ],
      [
        'the recipe’s model',
        { active: [cut('a')], local: [cut('l')], cloud: [] },
        { recipe: { ...recipe, model: 'l' } },
        { model: 'L', backend: '本机' },
        { here: { model: 'l', on: 'local' } },
      ],
      [
        'the first local backend that can',
        { active: [r, cut('a')], local: [cut('l')], cloud: [] },
        {},
        { model: 'A', backend: '当前' },
        { here: { model: 'a', on: 'active' } },
      ],
      [
        'a local backend before a cloud one',
        { active: [r], local: [cut('l')], cloud: [cut('c')] },
        {},
        { model: 'L', backend: '本机' },
        { here: { model: 'l', on: 'local' } },
      ],
      [
        'a model of the same backend that lacks nothing before one that does',
        { active: [r, { ...cut('a'), lacking: ['VAE'] }, cut('b')], local: [], cloud: [] },
        {},
        { model: 'B', backend: '当前' },
        { here: { model: 'b', on: 'active' } },
      ],
      [
        'a cloud backend when the local model lacks a part',
        { active: [{ ...at('upscale', 'r'), lacking: ['VAE'] }], local: [], cloud: [at('upscale', 'c')] },
        { task: 'upscale' },
        { model: 'C', backend: '云端' },
        { unpriced: [{ task: 'upscale', on: 'cloud', model: 'cloud:cloud:c', platform: '云端' }] },
      ],
    ])('a task goes to %s, and its check names the model when that is on this machine', async (_, models, overrides, runs, here) => {
      const check = vi.fn(async (_backend: string, _request: GenerateRequest) => ({ ok: true }))
      const checked = await tasks(models, { check }).checkTask(call(overrides))
      expect(checked).toEqual({ ok: true, runs, shown: expect.anything() as unknown, ...here })
      expect(check.mock.calls[0]?.[1]).toMatchObject({ task: call(overrides).task, model: runs.model.toLowerCase() })
    })

    it.each<[string, Parameters<typeof tasks>[0], Partial<TaskCall>, string]>([
      [
        'the plugin of the platform it runs on',
        { active: [r], local: [], cloud: [{ ...cut('c'), capabilities: ['instruct-edit'] }] },
        { task: 'instruct-edit' },
        'c',
      ],
      // A platform's model that draws from a picture also redraws part of one, though its catalog has no task of that name.
      ['the plugin of the platform its model is on', { cloud: [r] }, { task: 'inpaint', model: 'r' }, 'c'],
      ['the app when it runs on this computer', { active: [r], local: [cut('l')], cloud: [cut('c')] }, {}, 'PiCreation'],
    ])('what a task makes is labelled as made by %s', (_, models, overrides, producer) => {
      expect(tasks(models, {}).producer(call(overrides))).toBe(producer)
    })

    it.each([
      ['selecting an object goes to the quickest local model', 'segment', 'standard', 'turbo', 'B'],
      ['cutting out goes to the best local model', 'remove-background', 'turbo', 'standard', 'B'],
      ['a model without a level counts as an ordinary one', 'segment', undefined, 'turbo', 'B'],
      ['equal models keep the order they are declared in', 'segment', 'turbo', 'low', 'A'],
      ['erasing goes to the first declared', 'erase', 'turbo', 'high', 'A'],
    ] as const)('%s, before any platform', async (_, task, first, second, expected) => {
      const check = vi.fn(async (_backend: string, _request: GenerateRequest) => ({ ok: true }))
      const models = { active: [r, at(task, 'a', first)], local: [at(task, 'b', second)], cloud: [at(task, 'c', 'reference')] }
      expect(await tasks(models, { check }).checkTask(call({ task }))).toMatchObject({ runs: { model: expected } })
      expect(check).toHaveBeenCalledOnce()
    })

    it.each([
      ['a model made for it', {}, { runs: { model: 'E' } }],
      ['the picture’s own, that is shown what is to go, once chosen for it', { chosen: 'r' }, { runs: { model: 'R' } }],
      ['none shown what is to go by itself', { without: true }, { ok: false, reason: '「R」也能擦除：在「模型」中选择' }],
    ])('erasing goes to %s', async (_, { chosen, without }: { chosen?: string; without?: boolean }, expected) => {
      const models = { active: [{ ...cut('r'), ...ERASES }], local: without ? [] : [at('erase', 'e')], cloud: [] }
      const check = async () => ({ ok: true })
      const asked = call({ task: 'erase', ...(chosen ? { model: chosen } : {}) })
      expect(await tasks(models, { check }).checkTask(asked)).toMatchObject(expected)
    })

    /** How this computer's engine stands: what its catalog lists, why it does not run and what its library offers. */
    const HERE = {
      outdated: { lists: true, problem: '运行环境需要更新', offers: {} },
      absent: { lists: false, problem: '未安装运行环境', offers: {} },
      crashed: { lists: false, problem: STRUCK_REASON, offers: null },
      unsupported: { lists: false, problem: '需要 macOS 14', offers: { unsupported: '需要 macOS 14' } },
      none: { lists: false, problem: '未连接', offers: null },
      starting: undefined,
    }
    /** A platform that can do `task`, its key given, beside this computer's engine, not ready, which stands as `HERE` says. */
    const besidePlatform = (task: Capability, how: keyof typeof HERE, unnamed?: string | null) => {
      const check = vi.fn(async (_backend: string, _request: GenerateRequest) => ({ ok: true }))
      const cloud = [{ ...cut('c'), capabilities: [task] }]
      const here = HERE[how]
      const backends = tasks({ active: [r], cloud, ...(here ? { local: [] } : {}) }, { check }, undefined, unnamed)
      if (here) {
        const { lists, problem, offers } = here
        const models = lists ? [{ ...cut('l'), capabilities: [task] }] : []
        backends.catalog('local', { ...backends.reported('local')!, ready: false, problem, models })
        const item = { id: 'l', kind: 'model' as const, name: 'L', state: 'available' as const, capabilities: [task] }
        backends.library('local', offers && { items: [item], ...offers })
      }
      return { backends, check }
    }

    describe.each([
      ['someone on their own computer', OWNER, undefined],
      ['a server’s owner', null, OWNER],
      ['a server’s member', null, 'erin'],
    ] as const)('a small tool of %s', (_, unnamed, account) => {
      it.each([
        ['is out of date', 'outdated', '「本机」能抠图：运行环境需要更新', 'uninstalled'],
        ['is not installed', 'absent', '「本机」能抠图：未安装运行环境', 'uninstalled'],
        ['crashed too often', 'crashed', `「本机」能抠图：${STRUCK_REASON}`, 'stopped'],
        ['does not run on this system', 'unsupported', '「本机」能抠图：需要 macOS 14', 'unsupported'],
        ['is not made for it', 'none', '没有能抠图的免费引擎：在「引擎与平台」中安装', 'uninstalled'],
      ] as const)('goes to no platform by itself, and nothing leaves, while the engine here %s', async (_, how, reason, lacks) => {
        const { backends, check } = besidePlatform('remove-background', how, unnamed)
        const asked = await backends.checkTask(call(account === undefined ? {} : { account }))
        expect(asked).toEqual({ ok: false, reason, lacks })
        expect(check).not.toHaveBeenCalled()
      })

      it('waits for the engine here to tell what it does, and is offered no platform meanwhile', async () => {
        const { backends, check } = besidePlatform('remove-background', 'starting', unnamed)
        const asked = await backends.checkTask(call(account === undefined ? {} : { account }))
        expect(asked).toEqual({ ok: true, waits: { why: '正在等待本机启动' }, shown: { 'remove-background': null } })
        expect(check).not.toHaveBeenCalled()
      })
    })

    it.each(['segment', 'remove-background', 'erase', 'depth'] as const)(
      'no platform gets a picture for %s by itself, though nothing else can',
      async (task) => {
        const { backends, check } = besidePlatform(task, 'none')
        expect(await backends.checkTask(call({ task }))).toMatchObject({ ok: false })
        expect(check).not.toHaveBeenCalled()
      },
    )

    it('no platform gets a picture for a small tool though the run’s check named it there, but by the person’s choice of its model', async () => {
      const generate = vi.fn(async (backend: string) => Promise.reject(new Error(`ran on ${backend}`)))
      const cloud = [cut('c')]
      const backends = tasks({ active: [r], local: [], cloud }, { check: async () => ({ ok: true }), generate } as Partial<BackendCalls>)
      const place = { backend: 'cloud', name: '云端', model: 'cloud:cloud:c', tier: 'standard', card: recipe, paid: {} }
      const run = (key: string, model?: string) =>
        backends.task(call({ named: { [key]: place }, ...(model && { model }) }), '/nowhere', new AbortController().signal, () => {})
      await expect(run('remove-background')).rejects.toThrow('没有能抠图的免费引擎')
      expect(generate).not.toHaveBeenCalled()
      await expect(run('remove-background:cloud:cloud:c', 'cloud:cloud:c')).rejects.toThrow('ran on cloud')
    })

    it.each([
      ['still lists its model', [at('segment', 'l', 'standard')]],
      ['lists none any more', []],
    ])('a second click selects on no platform by itself once the engine that did the first stops, though it %s', async (_, models) => {
      const generate = vi.fn(async (_backend: string, { dir }: GenerateRequest) => {
        await writeFile(join(dir, 'mask.png'), 'mask')
        return { outputs: [{ kind: 'image' as const, file: join(dir, 'mask.png'), mime: 'image/png', width: 64, height: 64 }] }
      })
      const offered = { active: [r], local: [at('segment', 'l', 'standard')], cloud: [at('segment', 'c', 'standard')] }
      const backends = tasks(offered, { check: async () => ({ ok: true }), generate })
      const dir = await mkdtemp(join(tmpdir(), 'picreation-click-'))
      try {
        const click = () => backends.task(call({ task: 'segment' }), dir, new AbortController().signal, () => {})
        await click()
        backends.catalog('local', { ...backends.reported('local')!, ready: false, problem: STRUCK_REASON, models })
        await expect(click()).rejects.toThrow(STRUCK_REASON)
        expect(generate.mock.calls.map(([backend]) => backend)).toEqual(['local'])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('a small tool goes to a free engine, however good one its server’s owner set a price for is, and to that only by name', async () => {
      const check = vi.fn(async () => ({ ok: true }))
      const priced = { ...cut('a'), tiers: ['high'], prices: [{ tier: 'high', per: 'hour' as const, amount: 6, currency: 'CNY' }] }
      const both = tasks({ active: [r, priced], local: [at('remove-background', 'b', 'turbo')], cloud: [] }, { check })
      expect(await both.checkTask(call())).toMatchObject({ ok: true, runs: { model: 'B' } })
      const alone = tasks({ active: [r, priced], local: [], cloud: [] }, { check })
      check.mockClear()
      const reason = '没有能抠图的免费引擎：在「引擎与平台」中安装'
      expect(await alone.checkTask(call({ recipe: { ...recipe, model: 'a' } }))).toMatchObject({ ok: false, reason })
      expect(check).not.toHaveBeenCalled()
      expect(await alone.checkTask(call({ model: 'a' }))).toMatchObject({ ok: true, runs: { model: 'A' } })
    })

    it('a small tool goes to the free model of an engine that lists one with a price for it first', async () => {
      const check = vi.fn(async () => ({ ok: true }))
      const priced = { ...cut('a'), prices: [{ tier: 'standard', per: 'hour' as const, amount: 6, currency: 'CNY' }] }
      const backends = tasks({ active: [r], local: [priced, cut('b')], cloud: [] }, { check })
      expect(await backends.checkTask(call())).toMatchObject({ ok: true, runs: { model: 'B' } })
    })

    it('a small tool goes to no machine paid for by the time by itself, though the picture was made there', async () => {
      const check = vi.fn(async () => ({ ok: true }))
      const backends = tasks({ active: [], local: [], cloud: [] }, { check })
      const rented = { id: 'far', name: '机房', plugin: 'l', version: '1.0.0', machine: 'm-a', billed: true }
      backends.declare(rented, { check } as Partial<BackendCalls> as BackendCalls, { ...backends.reported('local')!, models: [cut('x')] })
      const { id } = backends.info(undefined).models[0]!
      expect(await backends.checkTask(call({ recipe: { ...recipe, model: id } }))).toMatchObject({ ok: false })
      // One that is to cost nothing, as reading a layout's depth, advises no platform either.
      const reason = '没有能抠图的模型：在「引擎与平台」中安装引擎'
      expect(await backends.checkTask(call({ free: true }))).toMatchObject({ ok: false, reason })
      expect(check).not.toHaveBeenCalled()
    })

    it.each([
      ['a small tool whose step names the platform’s model', 'outdated', OWNER, { task: 'erase', model: 'cloud:cloud:c' }],
      ['a small tool a server’s member names its model for', 'crashed', null, { task: 'erase', model: 'cloud:cloud:c' }],
      ['any other task, by itself', 'absent', OWNER, { task: 'instruct-edit' }],
    ] as const)('a platform still does %s, whatever an engine here could do', async (_, how, unnamed, asked) => {
      const { backends } = besidePlatform(asked.task, how, unnamed)
      expect(await backends.checkTask(call({ ...asked, account: 'a' }))).toEqual({
        ok: true,
        runs: { model: 'C', backend: '云端' },
        shown: expect.anything() as unknown,
        unpriced: [{ task: asked.task, on: 'cloud', model: 'cloud:cloud:c', platform: '云端' }],
      })
    })

    it.each([
      ['a platform that tells no cost', 'cloud', undefined, ['image-to-image', 'inpaint', 'instruct-edit', 'remove-background']],
      ['no platform that tells one', 'cloud', { amount: 0.1, currency: 'USD' }, []],
      ['no engine, which charges nothing', 'local', undefined, []],
    ] as const)('each check of a call names %s, for whoever pays', async (_, on, cost, named) => {
      const model: ModelChoice = {
        ...cut('m'),
        capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'instruct-edit', 'remove-background'],
      }
      const backends = tasks({ active: [], [on]: [model] }, { check: async () => ({ ok: true, ...(cost ? { cost } : {}) }) })
      const id = on === 'cloud' ? 'cloud:cloud:m' : 'm'
      const size = { width: 64, height: 64 }
      const checks = await Promise.all([
        backends.checkRedraw({ ...recipe, model: id }, OWNER, size, null),
        backends.checkRedraw({ ...recipe, model: id }, OWNER, size, { x: 0, y: 0, width: 32, height: 32 }),
        backends.checkInstruct(recipe, OWNER, id, size, null),
        backends.checkTask(call({ model: id })),
      ])
      expect(checks.map((c) => c.ok)).toEqual([true, true, true, true])
      expect(checks.flatMap((c) => c.unpriced ?? [])).toEqual(named.map((task) => ({ task, on, model: id, platform: '云端' })))
    })

    it('a redraw past the model’s limit names a platform that tells no cost once for each of its tiles', async () => {
      const limits = { pixels: { native: 64 * 64, max: 64 * 64 }, side: 64 }
      const model: ModelChoice = { ...cut('m'), capabilities: ['text-to-image', 'image-to-image'], limits }
      const backends = tasks({ active: [], cloud: [model] }, { check: async () => ({ ok: true }) })
      const asked = { ...recipe, model: 'cloud:cloud:m' }
      // 3 by 3 tiles of 64 that overlap by half.
      expect((await backends.checkRedraw(asked, OWNER, { width: 128, height: 128 }, null)).unpriced).toHaveLength(9)
    })

    it('each check of a call to a server charging by the hour names how many requests it makes there, and at which price', async () => {
      const prices = [{ tier: 'high', per: 'hour' as const, amount: 6, currency: 'CNY' }]
      const model: ModelChoice = { ...cut('m'), prices, limits: { pixels: { native: 512 * 512, max: 512 * 512 } } }
      model.capabilities = ['text-to-image', 'image-to-image', 'instruct-edit', 'remove-background']
      const each = { amount: 0.5, currency: 'CNY' }
      const backends = tasks({ active: [], local: [model] }, { check: async () => ({ ok: true, cost: each }) })
      const checks = await Promise.all([
        backends.checkRedraw({ ...recipe, model: 'm' }, OWNER, { width: 1024, height: 512 }, null),
        backends.checkInstruct(recipe, OWNER, 'm', { width: 64, height: 64 }, null),
        backends.checkTask(call({ model: 'm' })),
      ])
      const [tiled, ...rest] = checks.map((c) => c.hourly)
      const at = { on: 'local', model: 'm', prices, each }
      expect(tiled).toEqual([{ ...at, requests: checks[0].cost!.amount / each.amount }])
      expect(tiled![0]!.requests).toBeGreaterThan(1)
      expect(rest).toEqual([[{ ...at, requests: 1 }], [{ ...at, requests: 1 }]])
    })

    it('the model and engine a check names can be asked for, though two offer the model and none was chosen for it', async () => {
      const backends = tasks({ active: [r, cut('x')], local: [cut('x')], cloud: [] }, { check: async () => ({ ok: true }) })
      const { here } = await backends.checkTask(call())
      expect(await backends.checkTask(call(here))).toMatchObject({ ok: true, runs: { model: 'X', backend: '当前' } })
    })

    it('a task stays on this computer where a remote machine has a better model for it', async () => {
      const calls = { check: vi.fn(async () => ({ ok: true })) } as Partial<BackendCalls>
      const backends = tasks({ active: [], local: [at('remove-background', 'here', 'turbo')], cloud: [] }, calls)
      const far = { ...backends.reported('local')!, models: [at('remove-background', 'there', 'high')] }
      backends.declare({ id: 'far', name: '机房', plugin: 'l', version: '1.0.0', machine: 'm-a' }, calls as BackendCalls, far)
      expect(await backends.checkTask(call())).toMatchObject({
        runs: { model: 'HERE', backend: '本机' },
        here: { model: 'here', on: 'local' },
      })
      const there = backends.info(undefined).models.find((m) => m.name === 'THERE')!.id
      const chosen = await backends.checkTask(call({ model: there }))
      expect(chosen).toEqual({ ok: true, runs: { model: 'THERE', backend: '机房' }, shown: expect.anything() as unknown })
    })

    it.each([
      ['no backend offers it', { active: [r], local: [], cloud: [] }, {}, '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台', true],
      ['the model chosen for it cannot do it', { active: [r], local: [], cloud: [] }, { model: 'r' }, '「R」不能抠图'],
      [
        'the model chosen for it is offered by two backends and none was chosen for it',
        { active: [r, cut('x')], local: [cut('x')], cloud: [] },
        { model: 'x' },
        '「X」可以在当前、本机运行：先在「运行于」中选择',
      ],
      [
        'it is offered only by a backend without credentials, naming the missing one',
        { active: [r], local: [], cloud: [cut('c')] },
        {},
        '「云端」能抠图：先在「引擎与平台」中填写「云端」的API 密钥',
        true,
      ],
      [
        'the only model that can lacks a part',
        { active: [r], local: [{ ...cut('l'), lacking: ['VAE'], note: '缺少 VAE：在「模型库」中下载或导入' }], cloud: [] },
        {},
        '「本机」能抠图：缺少 VAE：在「模型库」中下载或导入',
        true,
      ],
      [
        'it is to cost nothing and only a platform offers it',
        { active: [r], local: [], cloud: [cut('b')] },
        { free: true as const },
        '没有能抠图的模型：在「引擎与平台」中安装引擎',
        true,
      ],
    ])('a task is refused with a reason when %s', async (_, models, overrides, reason, lacks = false) => {
      const check = vi.fn()
      const refused = { ok: false, reason, ...(lacks ? { lacks: 'uninstalled' } : {}) }
      expect(await tasks(models, { check }, 'c').checkTask(call(overrides))).toEqual(refused)
      expect(check).not.toHaveBeenCalled()
    })

    it('a task an engine here can be set up for says so rather than ask for a platform’s key, and never while backends start', async () => {
      const item = { id: 'c', kind: 'model' as const, name: 'C', state: 'available' as const, capabilities: ['remove-background' as const] }
      const refusal = async (models: Parameters<typeof tasks>[0]) => {
        const backends = tasks(models, {}, 'c')
        backends.library('local', { items: [item] })
        return backends.checkTask(call())
      }
      expect([await refusal({ active: [r], local: [], cloud: [cut('c')] }), await refusal({ active: [r], local: [] })]).toEqual([
        { ok: false, reason: '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台', lacks: 'uninstalled' },
        { ok: true, waits: { why: '正在等待云端启动' }, shown: { 'remove-background': null } },
      ])
    })

    describe('while a local engine that may do a task starts, with a cloud one ready', () => {
      // One that is no small tool, which goes to nothing that costs by itself.
      const cut = (id: string): ModelChoice => ({ id, name: id.toUpperCase(), tiers: ['standard'], capabilities: ['upscale'] })
      const call = (overrides: Partial<TaskCall> = {}) => taskCall({ task: 'upscale', ...overrides })
      const starting = [
        ['has not reported yet', undefined],
        ['lists no models yet', offers([], { ready: false, busy: '正在识别模型文件' })],
        ['lists its models already', offers([cut('l')], { ready: false, busy: '正在启动引擎' })],
      ] as const
      const run = (catalog: BackendCatalog | undefined) => {
        const generate = vi.fn(async (backend: string) => Promise.reject(new Error(`ran on ${backend}`)))
        const check = vi.fn(async (backend: string) => ({
          ok: true,
          ...(backend === 'cloud' ? { cost: { amount: 0.04, currency: 'USD' } } : {}),
        }))
        const backends = tasks({ active: [r], cloud: [cut('c')] }, { generate, check })
        if (catalog) backends.catalog('local', catalog)
        const named = backends.named(call().recipe, undefined)
        const said: unknown[] = []
        const running = (to: NamedPlaces = named) =>
          backends.task(call({ named: to }), '/nowhere', new AbortController().signal, (p) => said.push(p))
        return { backends, generate, named, running, said }
      }

      it.each(starting)('the task waits for one that %s, and says so, with what the cloud one would cost', async (_, catalog) => {
        const { backends, running, said } = run(catalog)
        const places = { upscale: expect.objectContaining({ backend: 'cloud' }) as unknown }
        const waits = { why: '正在等待本机启动', instead: { to: '云端', cost: { amount: 0.04, currency: 'USD' }, places } }
        expect(await backends.checkTask(call())).toEqual({ ok: true, waits, shown: { upscale: null } })
        const ran = expect(running()).rejects.toThrow('ran on local')
        backends.catalog('local', offers([cut('l')]))
        await ran
        expect(said).toEqual([{ fraction: 0, waits }, { fraction: 0 }])
      })

      it('the task goes to the cloud one at once for a person who presses that', async () => {
        const { backends, running } = run(undefined)
        const { waits } = await backends.checkTask(call())
        await expect(running(waits?.instead?.places)).rejects.toThrow('ran on cloud')
      })

      it('the task fails, saying what still starts and still offering the cloud one, when that takes too long', async () => {
        vi.useFakeTimers()
        try {
          const ran = expect(run(undefined).running()).rejects.toMatchObject({
            message: '「本机」仍在启动：稍后重试',
            instead: { to: '云端', cost: { amount: 0.04, currency: 'USD' } },
          })
          await vi.advanceTimersByTimeAsync(20_000)
          await ran
        } finally {
          vi.useRealTimers()
        }
      })

      const PRICE = '重试将改用「云端」，约 US$0.04'
      const ready = offers([cut('l')])
      const [NONE, GONE] = ['没有能放大图片的本机模型', '「本机」不能再放大图片']
      it.each<[string, BackendCatalog | undefined, BackendCatalog | null, string]>([
        [
          'does not start',
          starting[2][1],
          offers([cut('l')], { ready: false, problem: '引擎无法启动' }),
          '「本机」能放大图片：引擎无法启动',
        ],
        [
          'stops after the run was started',
          ready,
          offers([cut('l')], { ready: false, problem: '引擎多次异常退出\n[ERROR] ggml_vulkan: device lost' }),
          '「本机」能放大图片：引擎多次异常退出',
        ],
        ['is given up, listing no model', ready, offers([], { ready: false, problem: '插件多次异常退出' }), GONE],
        ['starts with a model that lacks a part', undefined, offers([{ ...cut('l'), lacking: ['VAE'] }]), '「本机」能放大图片：缺少 VAE'],
        ['starts with no model that can do it', starting[1][1], offers([{ ...r, id: 'l' }]), NONE],
        ['is turned off after the run was started', ready, null, GONE],
        ['is turned off while the run waits for it', starting[2][1], null, NONE],
      ])('the task is not paid for instead when one that is to do it %s, but says what it would cost', async (_, first, then, why) => {
        const { backends, generate, running, named } = run(first)
        const waits = !first?.ready
        if (!waits) backends.catalog('local', then)
        const failed = expect(running()).rejects.toThrow(`${PRICE}。${why}`)
        if (waits) backends.catalog('local', then)
        await failed
        expect(generate).not.toHaveBeenCalled()
        // As a run's own check hears it, so that nobody is asked to pay for what is then refused.
        expect(await backends.checkTask(call({ named }))).toMatchObject({ dearer: { to: '云端', why }, cost: { amount: 0.04 } })
      })

      it.each<[string, { chosen?: true; named?: true }, CallCheck]>([
        [
          'it waits for one the person chose for the picture’s model',
          { chosen: true },
          { ok: true, waits: { why: '正在等待租的机器启动' } },
        ],
        ['it waits for one the run’s check named', { named: true }, { ok: true, waits: { why: '正在等待租的机器启动' } }],
        ['it goes on without one nobody sent it to', {}, { ok: true, runs: { model: 'C', backend: '云端' } }],
      ])('with the engine of a rented machine starting again, %s', async (_, sent, checked) => {
        const backends = new Backends(
          () => ({ fields: [], values: {} }),
          () => undefined,
          requests,
        )
        backends.attach(
          [
            { id: 'rented', name: '租的机器', plugin: 'r', version: '1.0.0', billed: true },
            { id: 'cloud', name: '云端', plugin: 'c', version: '1.0.0' },
          ],
          { check: async () => ({ ok: true }) } as unknown as BackendCalls,
        )
        backends.catalog('cloud', offers([cut('c')], { cloud: true }))
        backends.catalog('rented', offers([r, cut('x')]))
        backends.remember({ get: () => ({}), save: async () => undefined })
        if (sent.chosen) await backends.runOn('r', 'rented', OWNER)
        const place = backends.named(call().recipe, OWNER)['upscale']!
        backends.catalog('rented', offers([], { ready: false, busy: '正在启动引擎' }))
        const named = sent.named && { upscale: { ...place, backend: 'rented', name: '租的机器', model: 'x' } }
        expect(await backends.checkTask(call({ account: OWNER, ...(named ? { named } : {}) }))).toMatchObject(checked)
      })

      it('the task goes to the cloud one its check named, though another engine is starting again', async () => {
        const { backends, running } = run(offers([], { ready: false, problem: '引擎无法启动' }))
        backends.restarting('local')
        await expect(running()).rejects.toThrow('ran on cloud')
      })
    })

    it.each([
      ['one picture alongside a video', 1, 2, 0.12, 0.14, 0.16],
      ['an unknown count in an old plan', undefined, 0, undefined, 0.1, 0.12],
    ] as const)('holds an edit quoted for %s to the accepted price on every retry', async (_, count, files, was, now, more) => {
      const provider = createProvider({
        schemaVersion: 1,
        id: 'cloud',
        baseUrl: 'https://cloud.example/v1',
        auth: { header: 'authorization', value: 'Key {{credentials.apiKey}}' },
        currency: 'USD',
        models: [
          {
            id: 'c',
            name: 'Mix',
            price: [{ amount: 0.1 }],
            inputPrice: 0.02,
            uses: { mix: { operation: 'mix' } },
            ...(count === undefined ? {} : { limits: { sizes: [{ width: 64, height: 64 }] } }),
          },
        ],
        operations: { mix: { submit: { url: '/mix' }, outputs: { list: 'images[]', url: 'url' } } },
      })
      const check = vi.fn(async (_backend: string, request: GenerateRequest) => provider.check!(request, {}))
      const generate = vi.fn(async () => Promise.reject(new Error('sent')))
      const backends = tasks({ active: [r], local: [], cloud: provider.catalog().models }, { check, generate })
      const plan = call({
        task: 'mix',
        model: 'cloud:cloud:c',
        ...(count === undefined ? { kind: 'image' } : { kind: 'video', inputPictures: count }),
      })
      const first = await backends.checkTask(plan)
      expect(first.cost?.amount).toBe(was)
      const dir = await requests.folder('l', 'input')
      const file = join(dir, 'private')
      const clip = join(dir, 'clip.png')
      await writeFile(file, await photo(1).png().toBuffer())
      await writeFile(clip, Buffer.from('\0\0\0\x18ftypisom'))
      const submit = (named: NamedPlaces, n: number) => {
        const inputs = n ? { media: [clip, ...Array<string>(n).fill(file)] } : {}
        return backends.task({ ...plan, named, ...inputs }, dir, new AbortController().signal, () => {})
      }
      const offer = await submit(placesShown(first.shown), files).then(
        () => undefined,
        (e: { retry?: Offer }) => e.retry,
      )
      expect(offer?.cost?.amount).toBe(now)
      const named = offer!.places!
      expect((await backends.checkTask({ ...plan, named })).dearer).toBeUndefined()
      await expect(submit(named, files + 1)).rejects.toMatchObject({ retry: { cost: { amount: more } } })
      expect(generate).not.toHaveBeenCalled()
      await expect(submit(named, files)).rejects.toThrow('sent')
      expect(check.mock.calls.every(([, request]) => !request.media)).toBe(true)
    })

    describe('a run whose check said where its task goes and what it asks there', () => {
      // One that is no small tool, which goes to nothing that costs by itself.
      const cut = (id: string): ModelChoice => ({ id, name: id.toUpperCase(), tiers: ['standard'], capabilities: ['upscale'] })
      const call = (overrides: Partial<TaskCall> = {}) => taskCall({ task: 'upscale', ...overrides })
      /** What each place offers (one `gone` is no longer there), what a check asks in US$ by model and quality, and the card's recipe. */
      interface Moment {
        replicate?: ModelChoice[]
        fal?: ModelChoice[] | 'gone'
        local?: ModelChoice[]
        asks?: Record<string, number>
        card?: Partial<Recipe>
        /** Why each check refuses once the run's own went well. */
        refuses?: string
      }
      const both = (id: string, more: Partial<ModelChoice> = {}): ModelChoice => ({ ...cut(id), tiers: ['high', 'turbo'], ...more })
      const asEstimate = ({ cost, hourly = [] }: CallCheck): Estimate => ({ cost: cost ? [cost] : [], unpriced: [], hourly })
      const hourly = (amount: number) => ({ prices: [{ tier: 'high', per: 'hour' as const, amount, currency: 'USD' }] })

      /**
       * What becomes of the task of a run started at `then`, once all is as `now` says: the words it fails with and its
       * button's, and whether the run's own check lets it go on, at no more than it was started at.
       */
      async function goes(then: Moment, now: Moment): Promise<[string, string | undefined, boolean]> {
        const places = [
          { id: 'replicate', name: 'Replicate', plugin: 'r', version: '1.0.0' },
          { id: 'fal', name: 'fal', plugin: 'f', version: '1.0.0' },
          { id: 'local', name: '本机', plugin: 'l', version: '1.0.0' },
        ]
        let asks = then.asks ?? {}
        let refuses = then.refuses
        const backends = new Backends(
          () => ({ fields: [], values: {} }),
          () => undefined,
          requests,
        )
        const calls = {
          check: async (_backend: string, { model, tier }: GenerateRequest) => {
            if (refuses !== undefined) return { ok: false, reason: refuses }
            const amount = asks[`${model} ${tier}`]
            return { ok: true, ...(amount === undefined ? {} : { cost: { amount, currency: 'USD' } }) }
          },
          generate: async (backend: string, r: GenerateRequest) => Promise.reject(new Error(`ran on ${backend}, ${r.model} at ${r.tier}`)),
        } as unknown as BackendCalls
        const show = ({ replicate, fal, local }: Moment) => {
          if (fal === 'gone') backends.catalog('fal', null)
          backends.attach(fal === 'gone' ? places.filter((p) => p.id !== 'fal') : places, calls)
          if (replicate) backends.catalog('replicate', offers(replicate, { cloud: true }))
          if (fal && fal !== 'gone') backends.catalog('fal', offers(fal, { cloud: true }))
          if (local) backends.catalog('local', offers(local))
        }
        show({ replicate: [], fal: [], local: [], ...then })
        // As a picture in a project names it once the platforms are known.
        const card = { ...recipe, model: backends.current('model', 'm') ?? 'm', tier: 'turbo' }
        const named = await backends.quoted(backends.named(card, undefined), card, undefined)
        const before = await backends.checkTask(call({ recipe: card }))
        asks = now.asks ?? asks
        show(now)
        const { signal } = new AbortController()
        const asked = call({ named, recipe: { ...card, ...now.card } })
        const { dearer, ...after } = await backends.checkTask(asked)
        const fits = !dearer && !beyond(asEstimate(before), asEstimate(after)).past.cost.length
        refuses = now.refuses
        const failure = await backends.task(asked, '/nowhere', signal, () => {}).catch((error: Error & { retry?: Offer }) => error)
        return failure instanceof Error ? [failure.message, failure.retry && offerWords(failure.retry), fits] : ['made', undefined, fits]
      }

      const M = { fal: [both('m')], asks: { 'm high': 0.211, 'm turbo': 0.006, 'pro high': 0.134, 'pro turbo': 0.134 } }
      it.each<[string, Moment, Moment, string, string]>([
        [
          'the card is set to a dearer quality',
          M,
          { card: { tier: 'high' } },
          '重试约 US$0.211。图片的质量已改为「高」',
          '重试 · US$0.211',
        ],
        [
          'the card is given a dearer model of the platform',
          { ...M, fal: [both('m'), both('pro')] },
          { card: { model: 'pro' } },
          '重试约 US$0.134。图片的模型已改为「PRO」',
          '重试 · US$0.134',
        ],
        [
          'the card is given a dearer model of another platform',
          { ...M, replicate: [both('pro')] },
          { card: { model: 'pro' } },
          '重试将改用「Replicate」，约 US$0.134。图片的模型已改为「PRO」',
          '改用 Replicate · US$0.134',
        ],
        [
          'the card is given a local model that cannot do it, so the platform’s takes it at its own first quality',
          { ...M, local: [r] },
          { card: { model: 'r', tier: 'high' } },
          '重试约 US$0.211。图片的模型已改为「R」',
          '重试 · US$0.211',
        ],
        [
          'the platform asks more for this task, though its list says nothing of it',
          M,
          { asks: { 'm turbo': 0.012 } },
          '重试约 US$0.012。「fal」已涨价',
          '重试 · US$0.012',
        ],
        ['the platform tells its price no more', M, { asks: {} }, '重试按其价格计费。「fal」现在价格未知', '重试 · 价格未知'],
        [
          'the platform tells a price it did not tell then',
          { fal: [both('m')] },
          { asks: { 'm turbo': 0.9 } },
          '重试约 US$0.90。运行前未显示「fal」的价格',
          '重试 · US$0.90',
        ],
        [
          'the platform no longer has the model, and another of it asks more',
          M,
          { fal: [both('pro')] },
          '重试将改用「PRO」，约 US$0.134。「fal」原来的模型不能再放大图片',
          '改用 PRO · US$0.134',
        ],
        [
          'the platform is gone, and another asks more',
          { ...M, replicate: [both('pro')] },
          { fal: 'gone' },
          '重试将改用「Replicate」，约 US$0.134。「fal」不能再放大图片',
          '改用 Replicate · US$0.134',
        ],
        [
          'the card is set to another quality and no price is known',
          { fal: [both('m')] },
          { card: { tier: 'high' } },
          '重试按其价格计费。图片的质量已改为「高」',
          '重试 · 价格未知',
        ],
        [
          'a server raises its rate',
          { ...M, fal: [], local: [both('m', hourly(1))] },
          { local: [both('m', hourly(2))] },
          '重试约 US$0.006。「本机」已涨价',
          '重试 · US$0.006',
        ],
      ])('is refused where %s, with the place and the price first', async (_, then, now, words, button) => {
        expect(await goes(then, now)).toEqual([words, button, false])
      })

      it('says why its engine refuses it now, and names no price for that', async () => {
        expect(await goes(M, { refuses: '图片太大' })).toEqual(['图片太大', undefined, true])
      })

      it.each<[string, Moment, Moment, string]>([
        ['nothing changed', M, {}, 'fal, m at turbo'],
        ['the platform adds a dearer quality', M, { fal: [both('m', { tiers: ['reference', 'high', 'turbo'] })] }, 'fal, m at turbo'],
        ['the platform asks less', M, { asks: { 'm turbo': 0.004 } }, 'fal, m at turbo'],
        [
          'the card is given a model that asks no more',
          M,
          { fal: [both('m'), both('n')], asks: { 'n turbo': 0.006 }, card: { model: 'n' } },
          'fal, n at turbo',
        ],
        [
          'a platform listed before it can do the task too by now',
          M,
          { replicate: [both('x')], asks: { 'm turbo': 0.006, 'x high': 0.05 } },
          'fal, m at turbo',
        ],
        ['no price is known', { fal: [both('m')] }, {}, 'fal, m at turbo'],
        [
          'a server’s last runs took longer, so it expects to charge more at the same rate',
          { ...M, fal: [], local: [both('m', hourly(1))] },
          { asks: { 'm turbo': 0.009 } },
          'local, m at turbo',
        ],
      ])('goes on where %s', async (_, then, now, ran) => {
        expect(await goes(then, now)).toEqual([`ran on ${ran}`, undefined, true])
      })
    })

    const unfit = '该模型需要 8 GB 显存'
    it('a run of a model unfit for this machine is refused in its backend’s words', () => {
      const backends = tasks({ active: [{ ...r, capabilities: [], unfit, lacking: ['VAE'] }], local: [], cloud: [] }, {})
      expect(backends.blocked({ ...recipe, model: 'r' }, undefined)).toBe(unfit)
    })

    it.each([
      ['with why it cannot run here', [], unfit],
      ['with where to change that, when another place can do it', [cut('r')], `${unfit}：在「运行于」中换一个`],
    ])('a step on a model chosen for it that is unfit where it runs is refused %s', async (_, local, reason) => {
      const backends = tasks({ active: [{ ...r, capabilities: [], unfit }], local, cloud: [] }, {})
      backends.remember({ get: () => ({}), save: async () => undefined })
      await backends.runOn('r', 'active', OWNER)
      expect(await backends.checkTask(call({ model: 'r', account: OWNER }))).toEqual({ ok: false, reason })
    })

    it('a model unfit on one backend runs on the other that offers it, without a choice, and is listed as that one offers it', () => {
      const info = tasks({ active: [{ ...r, capabilities: [], unfit }], local: [r], cloud: [] }, {}).info(OWNER)
      expect([placeOf(info, 'r'), info.models[0]]).toEqual(['local', expect.objectContaining({ backend: 'local' })])
    })

    it('a task on a model chosen for it is refused as one to ask again while the engine that has it starts', async () => {
      const backends = tasks({ active: [r], local: [], cloud: [] }, { check: vi.fn() })
      backends.catalog('local', offers([cut('l')], { ready: false, busy: '正在启动引擎' }))
      expect(await backends.checkTask(call({ model: 'l' }))).toEqual({ ok: false, reason: '正在启动引擎', starting: true })
    })

    it('a task waits for the engine that can do it while that one is busy starting, and is told so rather than refused', async () => {
      const backends = tasks({ active: [r], local: [], cloud: [] }, { check: vi.fn() })
      const listed = { models: [cut('l')], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
      backends.catalog('local', { ...listed, ready: false, busy: '正在识别模型文件（1/2）' })
      const waits = { why: '正在等待本机启动' }
      expect(await backends.checkTask(call())).toEqual({ ok: true, waits, shown: { 'remove-background': null } })
    })

    it('an engine whose plugin stopped for good is not said to be starting', async () => {
      const backends = tasks({ active: [r], local: [], cloud: [] }, { check: vi.fn() })
      backends.catalog('local', null)
      expect(backends.info(OWNER).backends.find((b) => b.id === 'local')?.problem).toBe('引擎没有启动')
    })

    it('a task is refused as offered by none, not as still to come, once a backend that never reported has dropped out', async () => {
      const backends = tasks({ active: [r], cloud: [] }, { check: vi.fn() })
      backends.catalog('local', null)
      const reason = '没有能抠图的模型：在「引擎与平台」中安装引擎或启用平台'
      expect(await backends.checkTask(call())).toEqual({ ok: false, reason, lacks: 'uninstalled' })
    })

    it('a run of a model no backend offers fails at once, without waiting, once a backend that never reported has dropped out', async () => {
      const backends = tasks({ active: [r], cloud: [] }, {})
      backends.catalog('local', null)
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      // Waiting for the dropped backend would take START_WAIT_MS, past the test's own time limit.
      await expect(backends.runner(files).generate(job([], { model: 'z' }), hooks)).rejects.toThrow('没有能运行「z」的引擎或平台')
    })

    describe('what a call costs, while the backend it goes to starts,', () => {
      const PLATFORM = 'cloud:cloud:c'
      const pictureOf = (model: string) => ({ recipe: { ...recipe, model } })
      const picture = pictureOf(PLATFORM)
      const signal = new AbortController().signal
      afterEach(() => {
        vi.useRealTimers()
      })
      /** Whether `wait` has ended, once all that was due has run. */
      const ended = async (wait: Promise<void>) => {
        const open = Symbol()
        return (await Promise.race([wait, new Promise((resolve) => setImmediate(resolve, open))])) !== open
      }

      it.each([
        ['a picture', picture],
        ['a task', call({ model: PLATFORM })],
      ])('is waited for with %s until that backend has said what it runs', async (_, asked) => {
        const backends = tasks({ active: [r] }, {})
        const wait = backends.priceable(asked, signal)
        const before = await ended(wait)
        backends.catalog('cloud', { ...backends.reported('active')!, cloud: true, models: [cut('c')] })
        expect([before, await ended(wait)]).toEqual([false, true])
      })

      it.each<[string, Capability, string | undefined]>([
        ['with the platform that could take it at once', 'upscale', '云端'],
        ['with none for a small tool, which no platform is offered for', 'remove-background', undefined],
      ])('says what a task waits for as it waits and once that took 30 s, %s', async (_, task, to) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        const backends = tasks({ active: [r], cloud: [at(task, 'c')] }, { check: async () => ({ ok: true }) })
        const progress = vi.fn()
        const wait = backends.priceable(call({ task }), signal, progress)
        const failed = wait.catch((error: { message: string; instead?: Offer }) => [error.message, error.instead?.to])
        await vi.advanceTimersByTimeAsync(30_000)
        const said = (progress.mock.calls[0] as [RunProgress])[0].waits
        expect([said?.why, said?.instead?.to, await failed]).toEqual(['正在等待本机启动', to, ['「本机」仍在启动：稍后重试', to]])
      })

      it.each([
        ['the platform its model names, of several', PLATFORM, { active: [r] }, {}, '云端 启动中，请稍后再试'],
        ['the one the person chose, of several', 'z', { active: [r] }, { z: 'local' }, '本机 启动中，请稍后再试'],
        [
          'the only one still starting, which may not offer it',
          'z',
          { active: [r], local: [] },
          {},
          '没有能运行「z」的引擎或平台：云端 启动中，请稍后再试',
        ],
        ['none of several that nobody chose', 'z', { active: [r] }, {}, '没有能运行「z」的引擎或平台：引擎启动中，请稍后再试'],
      ])('is refused after 30 s, naming %s', async (_, model, models, choices, message) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        const backends = tasks(models, {})
        backends.remember({ get: () => choices, save: async () => undefined })
        const wait = backends.priceable(pictureOf(model), signal)
        const refused = expect(wait).rejects.toMatchObject({ code: 'unavailable', message })
        await vi.advanceTimersByTimeAsync(29_999)
        const before = await ended(wait)
        await vi.advanceTimersByTimeAsync(1)
        await refused
        expect(before).toBe(false)
      })

      it.each([
        ['the one the person chose', 'r', { r: 'local' }, '找不到运行位置「local」：在「运行于」中换一个', '找不到模型「r」'],
        [
          'the platform its model names',
          PLATFORM,
          {},
          '没有能运行「cloud:cloud:c」的引擎或平台',
          '没有能运行「cloud:cloud:c」的引擎或平台：在「模型库」中查找',
        ],
      ])(
        'is not waited for once %s is turned off, which a run says at once though another starts',
        async (_, model, choices, why, taskWhy) => {
          const backends = tasks({ active: [r] }, {})
          backends.remember({ get: () => choices, save: async () => undefined })
          backends.undeclare(model === PLATFORM ? 'cloud' : 'local')
          const asked = call({ model })
          const hooks = { signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
          // Waiting for the one that starts would take 20 s and more, past the test's own time limit.
          await Promise.all([backends.priceable(pictureOf(model), signal), backends.priceable(asked, signal)])
          await expect(backends.runner(files).generate(job([], { model }), hooks)).rejects.toMatchObject({ message: why })
          await expect(backends.task(asked, '', signal, () => {})).rejects.toMatchObject({ message: taskWhy })
          const spec = { input: { data: new Uint8Array(4), width: 1, height: 1 }, mask: null, prompt: '', seed: null }
          const edited = backends.instruct(recipe, OWNER_ACCOUNT, model, {}, spec, {} as never, signal, () => {})
          await expect(edited).rejects.toMatchObject({ message: taskWhy })
        },
      )

      it('is not waited for once every backend has said what it runs, though none offers the model', async () => {
        await expect(tasks({ active: [r], local: [], cloud: [] }, {}).priceable(picture, signal)).resolves.toBeUndefined()
      })
    })

    it.each([
      ['a platform', { cloud: [cut('c')] }, 'cloud:cloud:c', '云端'],
      [
        'an engine with a price',
        { active: [{ ...r, prices: [{ tier: 'high', per: 'hour' as const, amount: 6, currency: 'CNY' }] }] },
        'r',
        '当前',
      ],
      ['no free engine', { active: [r] }, 'r', undefined],
    ])('a picture nobody could price is named with %s', (_, models, model, platform) => {
      const unpriced = tasks(models, {}).unpriced(job([], { model }))
      expect(unpriced?.platform).toBe(platform)
    })

    it('a task gives the backend copies of its files in its plugin’s own folder, and moves what it makes into the folder it is given', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'picreation-task-'))
      try {
        await writeFile(join(dir, 'in.png'), 'picture')
        const own = (file: string | undefined) => !!file?.startsWith(join(requests.of('a'), '/'))
        let given: { copy: boolean; text: string; dir: boolean } | undefined
        const generate = vi.fn(async (_backend: string, request: GenerateRequest) => {
          const media = request.media ?? []
          given = { copy: own(media[0]), text: await readFile(media[0] ?? '', 'utf8'), dir: own(request.dir) }
          await writeFile(join(request.dir, 'cut.png'), 'cut')
          return { outputs: [{ kind: 'image' as const, file: join(request.dir, 'cut.png'), mime: 'image/png', width: 64, height: 64 }] }
        })
        const out = join(dir, 'out')
        const made = await tasks({ active: [cut('a')], local: [], cloud: [] }, { generate }).task(
          call({ media: [join(dir, 'in.png')], params: { points: [{ x: 1, y: 2, include: true }] } }),
          out,
          new AbortController().signal,
          () => {},
        )
        expect(generate.mock.calls[0]?.[1]).toMatchObject({
          task: 'remove-background',
          model: 'a',
          params: { points: [{ x: 1, y: 2, include: true }] },
        })
        expect(given).toEqual({ copy: true, text: 'picture', dir: true })
        expect([made.outputs[0]?.file, await readFile(join(out, 'cut.png'), 'utf8')]).toEqual([join(out, 'cut.png'), 'cut'])
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  })

  describe('edit steps', () => {
    /**
     * Backends whose only one is ready, offers model `m` (with `model`'s fields) for redrawing as `can` says, and the
     * control adapters `controls`, and is reached through `calls`; it reads colours alone with `plainInputs`.
     */
    function editing(
      calls: Partial<BackendCalls>,
      can: Capability[] = ['image-to-image', 'inpaint'],
      model: Partial<ModelChoice> = {},
      controls: ControlChoice[] = [],
      plainInputs = false,
      billed = false,
    ) {
      const backends = new Backends(
        () => ({ fields: [], values: { apiKey: 'k' } }),
        () => undefined,
        requests,
      )
      backends.attach([{ id: 'cloud', name: '云端', plugin: 'p', version: '1.0.0', ...(billed && { billed }) }], calls as BackendCalls)
      backends.catalog('cloud', {
        ready: true,
        models: [{ id: 'm', name: 'm', tiers: ['high'], ...model }],
        capabilities: can,
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls,
        ...(plainInputs ? { plainInputs } : {}),
      })
      return backends
    }

    const square = (n: number): Bitmap => ({ width: n, height: n, data: new Uint8Array(n * n * 4) })
    /** A mask of a picture `side` pixels square, white in an 8-pixel square in its middle. */
    const painted = (side: number) => {
      const b = square(side)
      const from = side / 2 - 4
      for (let y = from; y < from + 8; y++) b.data.fill(255, (y * side + from) * 4, (y * side + from + 8) * 4)
      return b
    }

    /**
     * Redrawing a picture `side` pixels square, all of it or through `mask`, on a model that draws at most 64×64 in one
     * call at $0.1 a call and a backend with the control adapters `controls`: what checking it says, what it made, and
     * the requests it sent.
     */
    async function redrawn(side: number, mask: Bitmap | null, controls: ControlChoice[] = []) {
      const drawn = new Map<string, number>()
      const cost = { amount: 0.1, currency: 'USD' }
      const generate = vi.fn(async (_backend: string, r: GenerateRequest) => {
        const file = join(r.dir, 'picture.png')
        drawn.set(file, r.width)
        return {
          outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: r.width, height: r.height }],
          seed: 3,
          cost,
          note: '没有使用 ControlNet',
        }
      })
      const codec: Codec = {
        read: async (path) => square(drawn.get(path) ?? side),
        encode: async () => Uint8Array.of(1),
        resize: async (_b, width, height) => ({ width, height, data: new Uint8Array(width * height * 4) }),
      }
      const limits = { pixels: { native: 64 * 64, max: 64 * 64 }, side: 64 }
      const backends = editing({ generate, check: async () => ({ ok: true, cost }) }, undefined, { limits }, controls)
      const on = { ...recipe, model: 'm' }
      const checked = await backends.checkRedraw(on, OWNER, { width: side, height: side }, mask)
      const spec = { input: square(side), mask, prompt: '灯塔', strength: 0.3, seed: 7 }
      const made = await backends.redraw(on, OWNER_ACCOUNT, {}, spec, codec, new AbortController().signal, () => {})
      return { checked, made, requests: generate.mock.calls.map((c) => c[1]) }
    }

    it('gives with a redraw what the engine said of it', async () => {
      expect((await redrawn(64, null)).made.map((m) => m.note)).toEqual(['没有使用 ControlNet'])
    })

    it.each<[string, Partial<ModelChoice>, string, string]>([
      ['reads Chinese despite its family', { promptLanguages: ['en', 'zh'] }, '灯塔', '文字'],
      ['reads Chinese according to its own sheet', { identity: 'ink-bilingual' }, '灯塔', '文字'],
      ['reads only English like its family', {}, 'a lighthouse', 'text'],
    ])('checks and draws with the right words when the step’s own model %s', async (_, model, prompt, negative) => {
      const english = [
        { of: '灯塔', text: 'a lighthouse' },
        { of: '文字', text: 'text' },
      ]
      const card = { ...recipe, model: 'other', negative: '文字', english }
      const requests: GenerateRequest[] = []
      const backends = editing(
        {
          check: async (_backend, request) => {
            requests.push(request)
            return { ok: true }
          },
          generate: async (_backend, request) => {
            requests.push(request)
            const file = join(request.dir, 'picture.png')
            await copyFile(request.init!.path, file)
            return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 64, height: 64 }] }
          },
        },
        ['inpaint'],
        { ...model, family: 'ink', limits: { pixels: { native: 64 * 64, max: 64 * 64 } } },
      )
      backends.modelFamilies(
        [{ id: 'ink', promptLanguages: ['en'] }],
        [sheet('bilingual', { identity: 'ink-bilingual' }, { steps: 12 }, ['en', 'zh'])],
      )
      const spec = { input: square(64), mask: painted(64), strength: 1, prompt: card.prompt, seed: 7 }
      await backends.checkRedraw(card, OWNER, spec.input, spec.mask, true, { model: 'm' })
      await backends.redraw(card, OWNER_ACCOUNT, { model: 'm' }, spec, codec, new AbortController().signal, () => {})
      expect(requests.map((r) => [r.model, r.prompt, r.negative])).toEqual([
        ['m', prompt, negative],
        ['m', prompt, negative],
      ])
    })

    it('lets an engine decode both planned image inputs until its masked redraw check ends', async () => {
      const files: string[] = []
      const check = async (_backend: string, r: GenerateRequest) => {
        files.push(r.init!.path, r.mask!)
        const [input, mask] = await Promise.all(files.map(pictureSize))
        expect(input).toEqual(mask)
        expect(r.width * r.height).toBeGreaterThan(0)
        return { ok: true }
      }
      await editing({ check }).checkRedraw({ ...recipe, model: 'm' }, OWNER, { width: 512, height: 512 }, painted(512))
      expect(files).toHaveLength(2)
      for (const file of files) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('gives a worker local check images and removes them even after the backend rejects', async () => {
      const check = vi.fn(async (_backend: string, r: GenerateRequest) => {
        await pictureSize(r.init!.path)
        await pictureSize(r.control!.path)
        throw new Error('cannot check')
      })
      const ask = requestFor(job([], { model: 'm' }), 0, { controls: [] }, () => null, 'check')
      ask.init = { path: 'elsewhere.png', strength: 1 }
      ask.control = { adapter: 'edge', kind: 'tile', path: 'control.png', strength: 1, start: 0, end: 1 }
      await expect(editing({ check }).checkOn('cloud', ask)).rejects.toThrow('cannot check')
      const sent = check.mock.calls[0]![1]
      await expect(readFile(sent.init!.path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(ask.init.path).toBe('elsewhere.png')
    })

    it('draws a redraw in tiles past the limits its model declares', async () => {
      // 128×128 in tiles of 64 that overlap by half: 3 by 3.
      const { requests } = await redrawn(128, null)
      expect(requests.map((r) => `${r.width}×${r.height}`)).toEqual(Array(9).fill('64×64'))
    })

    it.each([
      ['a picture past the limits', 128, null, 9],
      ['a small area of a picture past the limits', 512, painted(512), 1],
    ])('costs exactly the engine calls a redraw makes: %s', async (_, side, mask, calls) => {
      const { checked, requests } = await redrawn(side, mask)
      expect(requests).toHaveLength(calls)
      expect(checked.cost?.amount).toBeCloseTo(0.1 * calls)
    })

    it.each([
      ['with', [{ id: 'tile.safetensors', name: 't', kinds: ['tile'] }], { adapter: 'tile.safetensors', kind: 'tile', strength: 0.5 }],
      ['without', [{ id: 'depth.safetensors', name: 'd', kinds: ['depth'] }], undefined],
    ])('gives each tile its own pixels as control on a backend %s a tile adapter', async (_, controls, control) => {
      const [first] = (await redrawn(128, null, controls)).requests
      expect(first?.control).toEqual(control && { ...control, path: first?.init?.path, start: 0, end: 1 })
    })

    it('keeps the seed and what the engine call of a redraw cost', async () => {
      // The seed asked for, 7, which the backend's own answer does not replace.
      const { made } = await redrawn(32, null)
      expect(made).toEqual([expect.objectContaining({ seed: 7, cost: { amount: 0.1, currency: 'USD' } })])
    })

    it.each(['redraw', 'instruct'])('only sends and keeps seeds a model accepts on a masked %s', async (how) => {
      const spec = { input: square(64), mask: painted(64), prompt: '灯塔', strength: 1, seed: 7, count: 2 }
      const { signal } = new AbortController()
      for (const seeded of [false, true]) {
        const sent: (number | null)[] = []
        const generate = async (_backend: string, r: GenerateRequest) => {
          sent.push(r.seed)
          const file = join(r.dir, 'picture.png')
          await copyFile(r.init?.path ?? r.references![0]!, file)
          return {
            outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: r.width, height: r.height }],
            // Only the second reply names a seed. It still cannot be requested on a model that takes none.
            ...(sent.length === 2 ? { seed: r.seed ?? 42 } : {}),
          }
        }
        const backends = editing({ generate }, ['inpaint', 'instruct-edit'], {
          takes: seeded ? ['prompt', 'size', 'seed'] : ['prompt', 'size'],
          limits: { pixels: { native: 64 * 64, max: 64 * 64 } },
        })
        const made =
          how === 'redraw'
            ? await backends.redraw(recipe, OWNER_ACCOUNT, { model: 'm' }, spec, codec, signal, () => {})
            : await backends.instruct(recipe, OWNER_ACCOUNT, 'm', {}, spec, codec, signal, () => {})
        expect(sent).toEqual(seeded ? [7, 8] : [null, null])
        expect(made.map((m) => m.seed)).toEqual(seeded ? [7, 8] : [undefined, undefined])
      }
    })

    it('costs a redraw past the model’s limit per tile, and names who runs it', async () => {
      const check = vi.fn(async (_backend: string, _request: GenerateRequest) => ({ ok: true, cost: { amount: 0.1, currency: 'USD' } }))
      const limits = { pixels: { native: 64 * 64, max: 64 * 64 }, side: 64 }
      // 128×128 on a model that draws at most 64×64 goes in 3 by 3 tiles of 64, as the upscale above does.
      const result = await editing({ check }, undefined, { name: '画师', limits }).checkRedraw(
        { ...recipe, model: 'm' },
        OWNER,
        { width: 128, height: 128 },
        null,
      )
      expect(result).toMatchObject({ ok: true, runs: { model: '画师', backend: '云端' } })
      expect(result.cost?.amount).toBeCloseTo(0.9)
      expect(check).toHaveBeenCalledTimes(1)
    })

    it('takes as long as all the tiles of a redraw past the model’s limit, drawn one after another', async () => {
      const limits = { pixels: { native: 64 * 64, max: 64 * 64 }, side: 64 }
      const backends = editing({ check: async () => ({ ok: true, seconds: 2 }) }, undefined, { limits })
      // 3 by 3 tiles of 64, as above.
      const result = await backends.checkRedraw({ ...recipe, model: 'm' }, OWNER, { width: 128, height: 128 }, null)
      expect(result.seconds).toBe(18)
    })

    it.each([
      // A small region is drawn scaled up toward the model's native size, a size the person never set.
      [
        'names the size a refusal gives as the region drawn, not the picture',
        { x: 8, y: 8, width: 16, height: 16 },
        /^显存不足：重绘区域 \d+×\d+ 超过 4 MP$/,
      ],
      ['leaves a refusal of the whole picture, drawn at its own size, as it is', null, /^显存不足：128×64 超过 4 MP$/],
    ])('a redraw’s check %s', async (_, mask, reason) => {
      const check = async (_backend: string, r: GenerateRequest) => ({ ok: false, reason: `显存不足：${r.width}×${r.height} 超过 4 MP` })
      const limits = { pixels: { native: 128 * 64, max: 128 * 64 }, side: 128 }
      const size = { width: 128, height: 64 }
      const result = await editing({ check }, undefined, { limits }).checkRedraw({ ...recipe, model: 'm' }, OWNER, size, mask)
      expect(result.reason).toMatch(reason)
    })

    it('costs a redraw through the box of a mask not written yet as one through that mask', async () => {
      const check = vi.fn(async () => ({ ok: true, cost: { amount: 0.1, currency: 'USD' } }))
      const limits = { pixels: { native: 64 * 64, max: 64 * 64 }, side: 64 }
      const backends = editing({ check }, undefined, { limits })
      const [on, size] = [
        { ...recipe, model: 'm' },
        { width: 512, height: 512 },
      ]
      // The 8-pixel square in the middle that `painted` whitens, which one call draws; all of the picture would be tiles.
      const boxed = await backends.checkRedraw(on, OWNER, size, { x: 252, y: 252, width: 8, height: 8 })
      expect(boxed).toEqual(await backends.checkRedraw(on, OWNER, size, painted(512)))
      expect(boxed.cost?.amount).toBeCloseTo(0.1)
    })

    it('sends an instruction edit the picture as a reference at the model’s nearest size, and costs it as that call', async () => {
      const cost = { amount: 0.04, currency: 'USD' }
      const generate = vi.fn(async (_backend: string, r: GenerateRequest) => {
        const file = join(r.dir, 'edited.png')
        await writeFile(file, '')
        return {
          outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: r.width, height: r.height }],
          cost,
          note: '尺寸有调整',
        }
      })
      const check = vi.fn(async (_backend: string, request: GenerateRequest) => {
        await pictureSize(request.references![0]!)
        return { ok: true, cost }
      })
      const sizes = [
        { width: 1024, height: 1024 },
        { width: 1344, height: 768 },
      ]
      const backends = editing({ generate, check }, ['instruct-edit'], { name: '编辑器', limits: { sizes } })
      const picture = { width: 1600, height: 900, data: new Uint8Array(1600 * 900 * 4) }
      const codec: Codec = {
        read: async () => ({ width: 1344, height: 768, data: new Uint8Array(1344 * 768 * 4) }),
        encode: async () => Uint8Array.of(1),
        resize: async (_b, width, height) => ({ width, height, data: new Uint8Array(width * height * 4) }),
      }
      const spec = { input: picture, mask: null, prompt: '把天空换成黄昏', seed: 7 }
      const [made] = await backends.instruct(
        recipe,
        OWNER_ACCOUNT,
        undefined,
        backends.named(recipe, OWNER),
        spec,
        codec,
        new AbortController().signal,
        () => {},
      )
      const checked = await backends.checkInstruct(recipe, OWNER, undefined, picture, null)
      const sent = generate.mock.calls.map((c) => c[1])
      expect(sent.map((r) => [r.task, r.model, r.width, r.height, r.references?.length, r.prompt])).toEqual([
        ['instruct-edit', 'm', 1344, 768, 1, '把天空换成黄昏'],
      ])
      expect([made?.bitmap.width, made?.bitmap.height, made?.cost, made?.note]).toEqual([1600, 900, cost, '尺寸有调整'])
      expect(check.mock.calls[0]?.[1]).toMatchObject({ task: 'instruct-edit', width: 1344, height: 768 })
      // 1344×768 is fewer pixels than the 1600×900 it edits.
      expect(checked).toMatchObject({ ok: true, cost, runs: { model: '编辑器', backend: '云端' }, note: expect.any(String) as unknown })
    })

    it('hands an erase the picture whole with a black and white mask of its size, and gives back what it made with its cost', async () => {
      const cost = { amount: 0.01, currency: 'USD' }
      const sent: unknown[] = []
      const generate = async (_backend: string, r: GenerateRequest) => {
        const shades = [...new Set((await codec.read(r.media![1]!)).data)]
        sent.push([r.task, r.model, r.width, r.height, await Promise.all(r.media!.map(pictureSize)), shades])
        // The picture back without its transparency, which such models do not know.
        const file = join(r.dir, 'erased.png')
        await sharp(r.media![0]!).removeAlpha().toFile(file)
        return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: r.width, height: r.height }], cost }
      }
      const input = { width: 96, height: 64, data: new Uint8Array(96 * 64 * 4).fill(200) }
      const mask = { ...input, data: input.data.map((_, i) => (i < 40 ? 255 : 0)) }
      const made = await editing({ generate }, ['erase']).erase(
        recipe,
        OWNER_ACCOUNT,
        undefined,
        {},
        { input, mask },
        codec,
        new AbortController().signal,
        () => {},
      )
      const size = { width: 96, height: 64 }
      expect(sent).toEqual([['erase', 'm', 96, 64, [size, size], [255, 0]]])
      expect(made).toEqual({ bitmap: input, cost })
    })

    describe('on a model that takes no mask but is shown what to change', () => {
      const way = (words: string) => ({ as: 'fill' as const, colour: '#ff00ff', words })
      const model = {
        limits: { pixels: { native: 64 * 64, max: 64 * 64 } },
        // What makes it one that is paid for; what a call costs, its check says.
        prices: [{ tier: 'high', per: 'run' as const, amount: 0.04, currency: 'USD' }],
        selection: { redraw: way('Paint {prompt}.'), erase: way('Fill the hole.'), extend: way('Continue {prompt}.') },
      }
      const input = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(200) }
      const mask = { ...input, data: painted(64).data }
      const { signal } = new AbortController()
      const spec = { input, mask, prompt: '灯塔', strength: 0.3, seed: 7 }
      const on = { ...recipe, model: 'm' }

      /** Such a model on a platform that asks what `price` says, and what it was sent: each answer is the picture without the mark, unless it `leaves` that. */
      function shown(price = { amount: 0.04 }, leaves = false, more: Partial<ModelChoice> = {}, can: Capability[] = ['instruct-edit']) {
        const cost = () => ({ amount: price.amount, currency: 'USD' })
        const sent: GenerateRequest[] = []
        const asked: GenerateRequest[] = []
        const generate = async (_backend: string, r: GenerateRequest) => {
          sent.push(r)
          const file = join(r.dir, 'made.png')
          await (leaves ? copyFile(r.references![0]!, file) : writeFile(file, await codec.encode(input)))
          return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: r.width, height: r.height }], cost: cost() }
        }
        const check = async (_backend: string, r: GenerateRequest) => {
          asked.push(r)
          return { ok: true, cost: cost() }
        }
        return { backends: editing({ generate, check }, can, { ...model, ...more }), sent, asked, cost }
      }
      const as = (r: GenerateRequest | undefined) => [r?.task, r?.width, r?.height, r?.references?.length, r?.init, r?.mask, r?.media]
      const WORDS = ['instruct-edit', 64, 64, 1, undefined, undefined, undefined]

      it.each([
        ['a redraw', false, 'Paint 灯塔.'],
        ['the margins of a picture made wider', true, 'Continue 灯塔.'],
      ])('asks for %s as an edit from words, as its check does', async (_, extend, words) => {
        const { backends, sent, asked, cost } = shown()
        const checked = await backends.checkRedraw(on, OWNER, input, mask, true, { extend })
        const named = checked.shown as NamedPlaces
        const [made] = await backends.redraw(on, OWNER_ACCOUNT, { named, extend }, spec, codec, signal, () => {})
        expect([checked.ok, checked.cost, made?.cost]).toEqual([true, cost(), cost()])
        expect([sent.map(as), as(asked[0])]).toEqual([[WORDS], WORDS])
        expect(sent[0]?.prompt).toBe(words)
      })

      it('lists it as one that redraws a part and erases', () => {
        expect(shown().backends.info(OWNER).models[0]?.capabilities).toEqual(['instruct-edit', 'inpaint', 'erase'])
      })

      it('has it take a thing out the same way', async () => {
        const { backends, sent, cost } = shown()
        const { shown: named } = await backends.checkTask({ task: 'erase', recipe: on, account: OWNER, model: 'm', width: 64, height: 64 })
        const made = await backends.erase(on, OWNER_ACCOUNT, 'm', named as NamedPlaces, { input, mask }, codec, signal, () => {})
        expect([sent.map(as), sent[0]?.prompt, made.cost]).toEqual([[WORDS], 'Fill the hole.', cost()])
      })

      it.each<[string, Partial<ModelChoice>, number]>([
        ['a platform once, as each costs money', {}, 1],
        ['an engine that costs nothing twice', { prices: [] }, 2],
      ])('asks %s for a picture it seems to leave the mark in, and says so of the one it keeps', async (_, more, times) => {
        const { backends, sent } = shown(undefined, true, more)
        const { shown: named } = await backends.checkRedraw(on, OWNER, input, mask)
        const made = await backends.redraw(on, OWNER_ACCOUNT, { named: named as NamedPlaces }, spec, codec, signal, () => {})
        expect(made.map((m) => m.note)).toEqual(['选区里可能残留标记色，可换一个模型'])
        expect(sent.map((r) => r.seed)).toEqual([7, 8].slice(0, times))
      })

      it('gets the mask itself where it can redraw a part', async () => {
        const { backends, asked } = shown(undefined, false, {}, ['instruct-edit', 'inpaint'])
        await backends.checkRedraw(on, OWNER, input, mask)
        expect([asked[0]?.task, !!asked[0]?.mask, asked[0]?.prompt]).toEqual([undefined, true, on.prompt])
      })

      it('draws nothing for more than its check said', async () => {
        const price = { amount: 0.04 }
        const { backends, sent } = shown(price)
        const { shown: named } = await backends.checkRedraw(on, OWNER, input, mask)
        price.amount = 0.5
        const drawn = backends.redraw(on, OWNER_ACCOUNT, { named: named as NamedPlaces }, spec, codec, signal, () => {})
        await expect(drawn).rejects.toThrow('US$0.50')
        expect(sent).toEqual([])
      })

      it('draws nothing for a step that needs words of its own there, which it may tell only once it has started', async () => {
        const { backends, sent } = shown()
        const drawn = backends.redraw(on, OWNER_ACCOUNT, { lacks: '写下要画什么' }, spec, codec, signal, () => {})
        await expect(drawn).rejects.toThrow('写下要画什么')
        expect(sent).toEqual([])
      })

      it('gets no mask from a step that hands one over itself', async () => {
        const { backends, sent } = shown()
        const call = { task: 'erase', recipe: on, account: OWNER, model: 'm', width: 64, height: 64, media: ['a.png', 'b.png'] }
        const { shown: named } = await backends.checkTask(call)
        const drawn = backends.task({ ...call, named: named as NamedPlaces }, tmpdir(), signal, () => {})
        await expect(drawn).rejects.toThrow('「m」不支持选区，请换一个模型')
        expect(sent).toEqual([])
      })
    })

    it('refuses an instruction edit on a platform the run’s check did not name, with the price of the calls it would make', async () => {
      const generate = vi.fn()
      const check = async (_backend: string, r: GenerateRequest) => ({ ok: true, cost: { amount: r.width / 1000, currency: 'USD' } })
      const priced = {
        limits: { sizes: [{ width: 2000, height: 2000 }] },
        prices: [{ tier: 'high', per: 'run' as const, amount: 2, currency: 'USD' }],
      }
      const spec = { input: square(64), mask: null, prompt: '把天空换成黄昏', seed: 7, count: 4 }
      const { signal } = new AbortController()
      const edit = editing({ generate, check }, ['instruct-edit'], priced).instruct(
        recipe,
        OWNER_ACCOUNT,
        undefined,
        {},
        spec,
        {} as Codec,
        signal,
        () => {},
      )
      await expect(edit).rejects.toThrow('重试将改用「云端」，约 US$8.00。没有能指令编辑的本机模型')
      expect(generate).not.toHaveBeenCalled()
    })

    it('refuses a redraw on the card’s model once the card is set to a dearer quality, before anything is drawn', async () => {
      const generate = vi.fn()
      const check = async (_backend: string, { tier }: GenerateRequest) => ({
        ok: true,
        cost: { amount: tier === 'high' ? 0.2 : 0.01, currency: 'USD' },
      })
      const prices = [{ tier: 'high', per: 'run' as const, amount: 0.2, currency: 'USD' }]
      const backends = editing({ generate, check }, ['image-to-image', 'inpaint'], { tiers: ['turbo', 'high'], prices })
      const card = { ...recipe, model: 'm', tier: 'turbo' }
      const named = await backends.quoted(backends.named(card, OWNER), card, OWNER)
      const spec = { input: square(64), mask: painted(64), prompt: '灯塔', strength: 0.3, seed: 7 }
      const { signal } = new AbortController()
      const redraw = backends.redraw({ ...card, tier: 'high' }, OWNER_ACCOUNT, { named }, spec, {} as Codec, signal, () => {})
      await expect(redraw).rejects.toThrow('重试约 US$0.20。图片的质量已改为「高」')
      expect(generate).not.toHaveBeenCalled()
    })

    describe('a picture given to an engine that reads colours alone', () => {
      let dir = ''
      beforeAll(async () => {
        dir = await mkdtemp(join(tmpdir(), 'picreation-plain-'))
        await writeFile(join(dir, 'cutout.png'), await codec.encode(red(64)))
      })
      afterAll(() => rm(dir, { recursive: true, force: true }))

      /** A picture `side` pixels square that shows nothing, with red left where it is see-through. */
      const red = (side: number): Bitmap => ({
        ...square(side),
        data: Uint8Array.from(
          Array(side * side)
            .fill([200, 0, 0, 0])
            .flat(),
        ),
      })
      const hooks = {
        signal: new AbortController().signal,
        progress: () => {},
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      const m = { ...recipe, model: 'm' }
      const cutout = () => join(dir, 'cutout.png')
      const spec = () => ({ input: red(64), mask: painted(64), prompt: '灯塔', strength: 0.3, seed: 7 })
      const calls: [string, (b: Backends) => Promise<unknown>][] = [
        [
          'a run follows',
          (b) => b.runner(() => cutout()).generate(job([input('reference', 'cutout.png')], { model: 'm', count: 1 }), hooks),
        ],
        [
          'a task is about',
          (b) =>
            b.task(
              { task: 'image-to-image', recipe: m, width: 64, height: 64, media: [cutout()] },
              join(dir, 'out'),
              hooks.signal,
              () => {},
            ),
        ],
        ['a step redraws', (b) => b.redraw(m, OWNER_ACCOUNT, {}, spec(), codec, hooks.signal, () => {})],
        [
          'a remote machine sent',
          (b) =>
            b.run(
              'cloud',
              async () => requestFor(job([input('reference', 'x.png')], { model: 'm' }), 0, catalog, cutout, ''),
              hooks,
              async () => {},
            ),
        ],
      ]

      it('keeps a cutout transparent for an upscaler even when its backend normally needs a white background', async () => {
        const b = editing(
          {
            generate: async (_, r) => {
              const file = r.media![0]!
              const picture = await codec.read(file)
              const output = join(r.dir, 'kept.png')
              await writeFile(output, await codec.encode(picture))
              return { outputs: [{ file: output, kind: 'image', width: 64, height: 64, mime: 'image/png' }] }
            },
          },
          ['upscale'],
          { plainInputs: false },
          [],
          true,
        )
        const made = await b.task(
          { task: 'upscale', recipe: m, width: 64, height: 64, media: [cutout()] },
          join(dir, 'alpha'),
          hooks.signal,
          hooks.progress,
        )
        expect((await codec.read(made.outputs[0]!.file)).data[3]).toBe(0)
      })

      it.each(calls.flatMap(([what, send]) => [true, false].map((plain) => [what, plain, send] as const)))(
        'that %s is laid on white when the engine says so (%s)',
        async (_, plain, send) => {
          const white = async (file: string) => (await codec.read(file)).data.subarray(0, 4).every((value) => value === 255)
          const seen: boolean[] = []
          const generate = async (_backend: string, r: GenerateRequest) => {
            for (const file of [...(r.media ?? []), ...(r.references ?? []), ...(r.init ? [r.init.path] : [])]) seen.push(await white(file))
            throw new Error('seen')
          }
          const backends = editing({ generate }, ['text-to-image', 'references', 'image-to-image', 'inpaint'], {}, [], plain)
          await expect(send(backends)).rejects.toThrow('seen')
          expect(seen).toEqual([plain])
        },
      )

      it.each([
        ['a colour to change a selection of it', true, {}, false, [0, 177, 64]],
        ['white to change all of it', false, {}, false, [255, 255, 255]],
        [
          'white where the model has a price',
          true,
          { prices: [{ tier: 'high', per: 'run', amount: 1, currency: 'CNY' }] },
          false,
          [255, 255, 255],
        ],
        [
          'white on a server with a price for its GPU',
          true,
          { prices: [{ tier: 'high', per: 'hour', amount: 4, currency: 'CNY' }] },
          false,
          [255, 255, 255],
        ],
        ['white on a machine billed by the time', true, {}, true, [255, 255, 255]],
      ] satisfies [string, boolean, Partial<ModelChoice>, boolean, number[]][])(
        'goes to an engine that reads colours alone on %s',
        async (_, selected, model, billed, ground) => {
          let seen: number[] = []
          const generate = async (_backend: string, r: GenerateRequest) => {
            seen = [...(await codec.read(r.references![0]!)).data.subarray(0, 4)]
            throw new Error('seen')
          }
          const backends = editing({ generate, check: async () => ({ ok: true }) }, ['instruct-edit'], model, [], true, billed)
          backends.remember({ get: () => ({}), save: async () => undefined })
          if (billed) await backends.runOn('m', 'cloud', OWNER)
          const checked = await backends.checkTask({ task: 'instruct-edit', recipe: m, model: 'm', width: 64, height: 64, account: OWNER })
          const asked = { ...spec(), mask: selected ? painted(64) : null }
          await expect(
            backends.instruct(
              m,
              OWNER_ACCOUNT,
              'm',
              placesShown(checked.ok ? checked.shown : undefined),
              asked,
              codec,
              hooks.signal,
              () => {},
            ),
          ).rejects.toThrow('seen')
          expect(seen).toEqual([...ground, 255])
        },
      )

      it.each(
        ['redraw', 'instruct'].flatMap((how) =>
          [
            ['black', [0, 0, 0]],
            ['a dark ground', [40, 60, 50]],
            ['white', [255, 255, 255]],
          ].map(([what, under]) => [how, what, under] as const),
        ),
      )('comes back from a masked %s in the colour the model drew, with %s under what is see-through', async (how, _, under) => {
        const [side, grey, green] = [256, [128, 128, 128, 255], [20, 200, 20, 255]]
        const pixels = (at: (x: number, y: number) => number[]): Bitmap => ({
          ...square(side),
          data: Uint8Array.from(Array.from({ length: side * side }, (_v, i) => at(i % side, Math.floor(i / side))).flat()),
        })
        const within = (x: number, y: number) => x >= 64 && x < 192 && y >= 64 && y < 128
        // A grey subject, its upper half painted over with the mask, on nothing.
        const input = pixels((x, y) =>
          within(x, y) ? green : x >= 64 && x < 192 && y >= 64 && y < 192 ? grey : [...(under as number[]), 0],
        )
        const mask = pixels((x, y) => (within(x, y) ? [255, 255, 255, 255] : [0, 0, 0, 255]))
        /** Makes what is green red and leaves the rest as it was given: the best a model can do. */
        const generate = async (_backend: string, r: GenerateRequest) => {
          const seen = await codec.read(r.init?.path ?? r.references![0]!)
          for (let i = 0; i < seen.data.length; i += 4) {
            if (seen.data[i + 1]! - seen.data[i]! > 90) seen.data.set([200, 40, 40], i)
            seen.data[i + 3] = 255
          }
          const file = join(r.dir, 'picture.png')
          await writeFile(file, await codec.encode(seen))
          return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: seen.width, height: seen.height }] }
        }
        const backends = editing({ generate }, ['image-to-image', 'inpaint', 'instruct-edit'], {}, [], true)
        const spec = { input, mask, prompt: '改成红色', strength: 1, seed: 7 }
        const [made] =
          how === 'redraw'
            ? await backends.redraw(m, OWNER_ACCOUNT, {}, spec, codec, hooks.signal, () => {})
            : await backends.instruct(m, OWNER_ACCOUNT, 'm', {}, spec, codec, hooks.signal, () => {})
        const colours = [72, 96, 120].map((y) => [...made!.bitmap.data.subarray((y * side + 128) * 4, (y * side + 128) * 4 + 4)])
        const off = colours.flatMap((c) => c.map((v, i) => Math.abs(v - [200, 40, 40, 255][i]!)))
        expect(Math.max(...off)).toBeLessThanOrEqual(2)
      })
    })

    it.each([
      ['a redraw', false, '当前模型不能局部重绘'],
      ['a picture made wider', true, '当前模型不能扩图'],
    ])('says %s the model cannot do will not run, without asking the backend', async (_, extend, reason) => {
      const check = vi.fn(async () => ({ ok: true }))
      const masked = await editing({ check }, ['image-to-image']).checkRedraw(
        { ...recipe, model: 'm' },
        OWNER,
        { width: 512, height: 384 },
        null,
        true,
        { extend },
      )
      expect(masked).toEqual({ ok: false, reason })
      expect(check).not.toHaveBeenCalled()
    })
  })
})

describe('a photo stored on its side', () => {
  let photoId = ''
  const signal = new AbortController().signal
  let dir = ''
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-photo-'))
    const bytes = await photo(6).png().toBuffer()
    photoId = `${createHash('sha256').update(bytes).digest('hex')}.png`
    await writeFile(join(dir, photoId), bytes)
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  /** Backends with one engine, which has `look` see each request it gets while the files are there. */
  function engine(look: (request: GenerateRequest) => Promise<void>) {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      uprightCopies(join(dir, 'upright')),
    )
    const generate = async (_backend: string, request: GenerateRequest) => {
      await look(request)
      const file = join(request.dir, 'out.png')
      await writeFile(file, 'x')
      return { outputs: [{ kind: 'image' as const, file, mime: 'image/png', width: 8, height: 8 }] }
    }
    backends.attach([{ id: 'a', name: 'A', plugin: 'p', version: '1.0.0' }], { generate } as unknown as BackendCalls)
    const none = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const capabilities: Capability[] = ['image-to-image', 'references', 'segment']
    backends.catalog('a', { ...none, ready: true, models: [{ id: 'm', name: 'M', tiers: ['high'] }], capabilities })
    return backends
  }

  it('reaches the engine upright as the 参考 and the 底图 of a run', async () => {
    const given: unknown[] = []
    const backends = engine(async ({ init, references }) => {
      for (const file of [init?.path, ...(references ?? [])]) given.push(await lies(file ?? ''))
    })
    const hooks = { signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
    const inputs = [input('init', photoId), input('reference', photoId)]
    await backends.runner((asset) => join(dir, asset)).generate(job(inputs, { count: 1 }), hooks)
    expect(given).toEqual([UPRIGHT, UPRIGHT])
  })

  it('has an object selected at the point of what it shows', async () => {
    let under: number[] = []
    const backends = engine(async ({ media, params }) => {
      const [point] = params?.['points'] as { x: number; y: number }[]
      const area = { left: point?.x ?? 0, top: point?.y ?? 0, width: 1, height: 1 }
      under = [...(await sharp(media?.[0]).extract(area).removeAlpha().raw().toBuffer())]
    })
    // The green corner, beyond the width of the stored file.
    const call = { task: 'segment', recipe, media: [join(dir, photoId)], params: { points: [{ x: 35, y: 5, include: true }] } }
    await backends.task({ ...call, width: 40, height: 20 }, join(dir, 'mask'), signal, () => {})
    expect(under).toEqual([0, 255, 0])
  })
})

describe('agreeing to what each picture of a run costs, before it is sent', () => {
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  const catalog = (model: Partial<ModelChoice>, cloud?: true) => ({
    ready: true,
    ...(cloud ? { cloud } : {}),
    models: [{ id: 'm', name: 'M', tiers: ['high'], ...model }],
    capabilities: ['text-to-image' as const],
    vaes: [],
    loras: [],
    samplers: [],
    schedulers: [],
    controls: [],
  })
  const at = (amount: number) => catalog({ prices: [{ tier: 'high', per: 'run' as const, ...usd(amount) }] }, true)
  /**
   * What a run of `count` pictures on a backend of `catalog`, from where `from` says, is told each costs as it is to
   * agree to it, and which it sends, by index; `between` is called once the first is made, and `refuses` one of them.
   */
  const run = async (
    catalog: BackendCatalog,
    { from, between, refuses }: { from?: GenerateHooks['from']; between?: (b: Backends) => void; refuses?: number } = {},
  ) => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
    )
    const [asked, sent]: [[number, number | undefined][], number[]] = [[], []]
    const now = () => backends.info(OWNER).models[0]?.prices?.[0]
    backends.attach([{ id: 'at', name: '平台', plugin: 'p', version: '1.0.0' }], {
      check: async () => ({ ok: true, ...(now() ? { cost: usd(now()!.amount) } : {}) }),
      generate: async (_: string, request: GenerateRequest) => ({
        outputs: [{ kind: 'image', file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }],
      }),
    } as unknown as BackendCalls)
    backends.catalog('at', catalog)
    const asking = job([], { model: 'm', count: 3 })
    const ran = backends.runner(files).generate(asking, {
      signal: new AbortController().signal,
      progress: () => {},
      preview: () => {},
      submitted: () => {},
      ...(from ? { from } : {}),
      agreed: async (index, check) => {
        asked.push([index, (await check(asking.recipe)).cost?.amount])
        if (index === refuses) throw new Error('涨价')
      },
      made: async (index) => {
        sent.push(index)
        if (index === 0) between?.(backends)
      },
    })
    return { ended: await ran.then(() => 'made', String), asked, sent }
  }

  it.each<[string, Parameters<typeof run>, Omit<Awaited<ReturnType<typeof run>>, 'ended'>]>([
    [
      'each on a platform with a price',
      [at(1)],
      {
        asked: [
          [0, 1],
          [1, 1],
          [2, 1],
        ],
        sent: [0, 1, 2],
      },
    ],
    [
      'each on a platform that names no price',
      [catalog({}, true)],
      {
        asked: [
          [0, undefined],
          [1, undefined],
          [2, undefined],
        ],
        sent: [0, 1, 2],
      },
    ],
    ['none on an engine that costs nothing', [catalog({})], { asked: [], sent: [0, 1, 2] }],
    ['none for the one sent before a restart', [at(1), { from: { index: 1, state: 'j' } }], { asked: [[2, 1]], sent: [1, 2] }],
    [
      'the others at what the plugin says that stopped and came back with another price',
      [
        at(1),
        {
          between: (b) => {
            b.restarting('at')
            setTimeout(() => b.catalog('at', at(5)))
          },
        },
      ],
      {
        asked: [
          [0, 1],
          [1, 5],
          [2, 5],
        ],
        sent: [0, 1, 2],
      },
    ],
  ])('asks for %s', async (_, asked, expected) => {
    expect(await run(...asked)).toEqual({ ended: 'made', ...expected })
  })

  it('sends nothing more once one is not agreed to', async () => {
    expect(await run(at(1), { refuses: 1 })).toEqual({
      ended: 'Error: 涨价',
      asked: [
        [0, 1],
        [1, 1],
      ],
      sent: [0],
    })
  })
})

describe('the errors of a provider an agent wrote', () => {
  // With characters an address encodes, as a key sent by query shows in an error's URL.
  const KEY = 'sk/live+7f3a9='
  const REFUSED = '未通过平台安全审核：修改提示词或输入图片后重试'
  const offering = {
    ready: true,
    cloud: true,
    models: [{ id: 'm', name: 'M', tiers: ['high'] }],
    capabilities: ['text-to-image' as const],
    vaes: [],
    loras: [],
    samplers: [],
    schedulers: [],
    controls: [],
  }

  it.each([
    ['three errors in a row', ['e1', 'e2', 'e3'], true, ['e1', 'e2', 'e3']],
    ['the last three of more', ['e1', 'e2', 'e3', 'e4'], true, ['e2', 'e3', 'e4']],
    ['nothing once a request worked between them', ['e1', 'e2', 'ok', 'e3', 'e4'], true, undefined],
    ['no cancelled run', ['e1', 'e2', 'cancel'], true, undefined],
    ['nothing of the version before a new one', ['e1', 'e2', 'e3', 'update'], true, undefined],
    ['nothing for a plugin a person wrote', ['e1', 'e2', 'e3'], false, undefined],
    ['the key masked', ['e1', 'e2', `Invalid API key ${KEY}`], true, ['e1', 'e2', 'Invalid API key ••••']],
    [
      'the key masked as an address carries it',
      ['e1', 'e2', `HTTP 404 at https://api.pix.example/v1?key=${encodeURIComponent(KEY)}`],
      true,
      ['e1', 'e2', 'HTTP 404 at https://api.pix.example/v1?key=••••'],
    ],
    ['no refusal of the content', ['e1', 'e2', REFUSED], true, undefined],
    ['no request that found no connection', ['e1', 'e2', '无法连接平台：检查网络或代理后重试'], true, undefined],
    ['no request sent too often', ['e1', 'e2', '平台请求过多，稍后重试'], true, undefined],
    ['no request the platform never answered', ['e1', 'e2', '平台长时间没有回应：检查网络或代理后重试'], true, undefined],
    ['no account short of money', ['e1', 'e2', '账户余额不足，请充值后重试'], true, undefined],
    ['errors on either side of a refusal in a row', ['e1', REFUSED, 'e2', 'e3'], true, ['e1', 'e2', 'e3']],
  ])('count towards a repair: %s', async (_, outcomes, generated, failing) => {
    const health = new ProviderHealth(() => {})
    const backends = new Backends(
      () => ({ fields: [], values: { apiKey: KEY } }),
      () => {},
      requests,
      health,
    )
    let declared = { id: 'pix', name: 'Pix', plugin: 'agent.pix', version: '0.1.0', ...(generated ? { generated } : {}) }
    let next = ''
    let stop = new AbortController()
    const calls = {
      generate: async (_backend: string, request: GenerateRequest) => {
        if (next === 'cancel') stop.abort()
        if (next !== 'ok') throw new Error(next)
        return { outputs: [{ kind: 'image' as const, file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }] }
      },
    } as unknown as BackendCalls
    backends.attach([declared], calls)
    backends.catalog('pix', offering)
    for (const outcome of outcomes) {
      if (outcome === 'update') {
        declared = { ...declared, version: '0.1.1' }
        backends.attach([declared], calls)
        continue
      }
      next = outcome
      stop = new AbortController()
      const hooks = { signal: stop.signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
      await backends
        .runner(files)
        .generate(job([], { model: 'cloud:pix:m', count: 1 }), hooks)
        .catch(() => undefined)
    }
    expect(health.failing('agent.pix', declared.version)).toEqual(failing)
  })

  it('keeps no seed for a picture whose platform drew its own and told none, rather than a 0 that makes nothing again', async () => {
    const backends = new Backends(
      () => ({ fields: [], values: { apiKey: KEY } }),
      () => {},
      requests,
    )
    const out = (request: GenerateRequest) => ({
      kind: 'image' as const,
      file: join(request.dir, 'out.png'),
      mime: 'image/png',
      width: 8,
      height: 8,
    })
    const calls = {
      generate: async (_backend: string, request: GenerateRequest) => ({ outputs: [out(request)] }),
    } as unknown as BackendCalls
    backends.attach([{ id: 'pix', name: 'Pix', plugin: 'agent.pix', version: '0.1.0' }], calls)
    backends.catalog('pix', offering)
    const seeds: (number | undefined)[] = []
    const made = async (_index: number, m: { seed?: number }) => void seeds.push(m.seed)
    const hooks = { signal: new AbortController().signal, progress: () => {}, preview: () => {}, submitted: () => {}, made }
    await backends.runner(files).generate(job([], { model: 'cloud:pix:m', count: 1, seed: null }), hooks)
    expect(seeds).toEqual([undefined])
  })

  it('a run whose key the platform refuses names the place where the key is fixed', async () => {
    const backends = new Backends(
      () => ({ fields: [], values: { apiKey: KEY } }),
      () => {},
      requests,
    )
    const calls = { generate: () => Promise.reject(new Error('API 密钥无效或无权限')) } as unknown as BackendCalls
    backends.attach([{ id: 'pix', name: 'Pix', plugin: 'agent.pix', version: '0.1.0' }], calls)
    backends.catalog('pix', offering)
    const hooks = { signal: new AbortController().signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
    await expect(backends.runner(files).generate(job([], { model: 'cloud:pix:m', count: 1 }), hooks)).rejects.toThrow(
      'API 密钥无效或无权限：在「引擎与平台」中检查',
    )
  })

  it('a run its platform tells nothing of counts down from the model’s usual time, then says it is taking longer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const backends = new Backends(
        () => ({ fields: [], values: { apiKey: KEY } }),
        () => {},
        requests,
      )
      let sent = () => {}
      const asked = new Promise<void>((resolve) => (sent = resolve))
      let answer = (_: unknown) => {}
      const calls = {
        // As a platform's one call that answers with the picture: one word as it starts, then nothing until it is made.
        generate: (_backend: string, request: GenerateRequest, call: { progress(p: object): void }) => {
          call.progress({ phase: '生成中' })
          sent()
          return new Promise((resolve) => {
            answer = () =>
              resolve({ outputs: [{ kind: 'image', file: join(request.dir, 'out.png'), mime: 'image/png', width: 8, height: 8 }] })
          })
        },
      } as unknown as BackendCalls
      backends.attach([{ id: 'pix', name: 'Pix', plugin: 'agent.pix', version: '0.1.0' }], calls)
      backends.catalog('pix', { ...offering, models: [{ ...offering.models[0]!, seconds: 20 }] })
      const told: RunProgress[] = []
      const hooks = {
        signal: new AbortController().signal,
        progress: (p: RunProgress) => told.push(p),
        preview: () => {},
        submitted: () => {},
        made: async () => {},
      }
      const run = backends.runner(files).generate(job([], { model: 'cloud:pix:m', count: 1 }), hooks)
      await asked
      await vi.advanceTimersByTimeAsync(5_000)
      expect(told.at(-1)).toMatchObject({ etaSeconds: 15 })
      await vi.advanceTimersByTimeAsync(20_000)
      expect([told.at(-1)?.overdue, told.at(-1)?.etaSeconds]).toEqual([true, undefined])
      answer(undefined)
      await run.catch(() => undefined)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a run the platform never answered names the platform', async () => {
    const backends = new Backends(
      () => ({ fields: [], values: { apiKey: KEY } }),
      () => {},
      requests,
    )
    const calls = { generate: () => Promise.reject(new Error('平台长时间没有回应：检查网络或代理后重试')) } as unknown as BackendCalls
    backends.attach([{ id: 'pix', name: 'Pix', plugin: 'agent.pix', version: '0.1.0' }], calls)
    backends.catalog('pix', offering)
    const hooks = { signal: new AbortController().signal, progress: () => {}, preview: () => {}, submitted: () => {}, made: async () => {} }
    await expect(backends.runner(files).generate(job([], { model: 'cloud:pix:m', count: 1 }), hooks)).rejects.toThrow(
      /^「Pix」长时间没有回应：检查网络或代理后重试$/,
    )
  })
})

describe('each person’s keys and choices', () => {
  const offering = (cloud: boolean, models: ModelChoice[]) => ({
    ready: true,
    ...(cloud ? { cloud: true } : {}),
    models,
    capabilities: [],
    vaes: [],
    loras: [],
    samplers: [],
    schedulers: [],
    controls: [],
  })
  const hooks = () => ({
    signal: new AbortController().signal,
    progress: () => {},
    preview: () => {},
    submitted: () => {},
    made: async () => {},
  })
  const M: ModelChoice = { id: 'm', name: 'M', tiers: ['high'], capabilities: ['text-to-image'] }

  /**
   * A server's backends: a cloud one offering `models`, whose plugin holds the key each account of `keys` saved, and,
   * given `local`, one on the machine; a call that names no account is no one's. Each run's key is put in `sent`.
   */
  function server(keys: Record<string, string>, models: ModelChoice[], local?: ModelChoice[]) {
    const sent: (string | undefined)[] = []
    const backends = new Backends(
      (_plugin, account): PluginCredentials => {
        const key = account === undefined ? undefined : keys[account]
        return key ? { fields: [], values: { apiKey: key } } : { fields: [], values: {}, missing: 'API 密钥' }
      },
      () => undefined,
      requests,
      undefined,
      () => 'notify',
      null,
    )
    backends.attach(
      [
        { id: 'cloud', name: '云端', plugin: 'c', version: '1.0.0' },
        ...(local ? [{ id: 'local', name: '本机', plugin: 'l', version: '1.0.0' }] : []),
      ],
      {
        check: async () => ({ ok: true }),
        generate: async (_backend: string, _request: GenerateRequest, call: Call) => {
          sent.push(call.credentials['apiKey'])
          return { outputs: [] }
        },
      } as unknown as BackendCalls,
    )
    backends.catalog('cloud', offering(true, models))
    if (local) backends.catalog('local', offering(false, local))
    return { backends, sent }
  }

  it('runs each person’s picture with the key they saved', async () => {
    const { backends, sent } = server({ a: 'sk-a', b: 'sk-b' }, [M])
    for (const account of ['b', 'a'])
      await backends
        .runner(files)
        .generate({ ...job([]), account }, hooks())
        .catch(() => undefined)
    expect(sent).toEqual(['sk-b', 'sk-a'])
  })

  it('runs a picture for no one in particular with no key, not even the kernel’s own, refused as a missing key is', async () => {
    const { backends, sent } = server({ a: 'sk-a', [OWNER]: 'sk-own' }, [M])
    await expect(backends.runner(files).generate(job([]), hooks())).rejects.toThrow('先在「引擎与平台」中填写「云端」的API 密钥')
    expect(sent).toEqual([])
  })

  it('never sends a task to a cloud platform only another person has a key for', async () => {
    const edits: ModelChoice = { id: 'c', name: 'C', tiers: ['standard'], capabilities: ['instruct-edit'] }
    const { backends } = server({ a: 'sk-a' }, [edits], [M])
    const call = (account: string): TaskCall => ({ task: 'instruct-edit', recipe, width: 64, height: 64, account })
    const [a, b] = [await backends.checkTask(call('a')), await backends.checkTask(call('b'))]
    expect([a.ok, b.ok]).toEqual([true, false])
  })

  it('never hands a job sent to a platform to a replacement of its plugin for the same model', async () => {
    const { backends, sent } = server({ a: 'sk-a' }, [M])
    const from = { index: 0, sent: { to: { backend: 'cloud', plugin: 'previous', platform: '云端' } } }
    await expect(backends.runner(files).generate({ ...job([]), account: 'a' }, { ...hooks(), from })).rejects.toThrow(
      '「云端」插件没有在运行',
    )
    expect(sent).toEqual([])
  })

  it.each<[string, { plugin: string; key?: string }, string, unknown[][]]>([
    [
      'asks the platform’s own plugin where a job stands, with the key of whose it is',
      { plugin: 'c', key: 'sk-a' },
      'completed',
      [['cloud', { id: 'r1' }, { apiKey: 'sk-a' }]],
    ],
    ['asks no replacement of the plugin a job was sent by', { plugin: 'other', key: 'sk-a' }, 'unknown', []],
    ['asks nothing without a key', { plugin: 'c' }, 'unknown', []],
  ])('%s', async (_, { plugin, key }, status, asked) => {
    const query = vi.fn(async () => 'completed' as const)
    const { backends } = server(key ? { a: key } : {}, [M])
    backends.attach([{ id: 'cloud', name: '云端', plugin: 'c', version: '1.0.0' }], { query } as unknown as BackendCalls)
    backends.catalog('cloud', offering(true, [M]))
    expect(await backends.query({ backend: 'cloud', plugin, platform: '云端' }, { id: 'r1' }, 'a')).toBe(status)
    expect(query.mock.calls).toEqual(asked)
  })

  it.each([
    ['drops on a server’s kernel', true, {}],
    ['keeps on a single-user kernel', false, { 'workflow:/x/a.json': 'b@server' }],
  ])('%s a person’s choice of where a model runs whose id holds a path no backend knows', (_, pathFree, runsOn) => {
    const { backends } = server({}, [M])
    const saved = new Map<string, Record<string, string>>([['a', { 'workflow:/x/a.json': 'b@server' }]])
    backends.remember({
      get: (account) => saved.get(account) ?? {},
      save: async (account, choices) => void saved.set(account, choices),
      pathFree,
    })
    backends.info('a')
    backends.catalog('cloud', offering(true, [M]))
    expect([backends.info('a').runsOn, saved.get('a')]).toEqual([runsOn, runsOn])
  })

  it('keeps on a server’s kernel a person’s choice of where a model runs whose id holds a path until every backend has reported', () => {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      () => 'notify',
      undefined,
    )
    backends.attach(
      [
        { id: 'cloud', name: '云端', plugin: 'c', version: '1.0.0' },
        { id: 'local', name: '本机', plugin: 'l', version: '1.0.0' },
      ],
      {} as BackendCalls,
    )
    backends.remember({ get: () => ({ 'workflow:/x/a.json': 'local' }), save: async () => undefined, pathFree: true })
    backends.catalog('cloud', offering(true, [M]))
    const whileStarting = backends.info('a').runsOn
    backends.catalog('local', offering(false, []))
    expect([whileStarting, backends.info('a').runsOn]).toEqual([{ 'workflow:/x/a.json': 'local' }, {}])
  })

  it('keeps where one person runs a model apart from where another does', async () => {
    const { backends } = server({}, [M], [M])
    const saved = new Map<string, Record<string, string>>()
    backends.remember({ get: (account) => saved.get(account) ?? {}, save: async (account, choices) => void saved.set(account, choices) })
    await backends.runOn('m', 'local', 'a')
    expect([backends.info('a').runsOn, backends.info('b').runsOn, Object.fromEntries(saved)]).toEqual([
      { m: 'local' },
      {},
      { a: { m: 'local' } },
    ])
  })
})

describe('a workflow people brought to a server', () => {
  /**
   * A server's project kernel's backends, whose server's engine lists workflow `flow:a`, brought by alice and held back
   * by its server's owner as `approval` says, while the open project carries the files of the models `carried` holds.
   */
  function server(approval?: 'waiting' | 'declined') {
    const backends = new Backends(
      () => ({ fields: [], values: {} }),
      () => undefined,
      requests,
      undefined,
      () => 'notify',
      undefined,
    )
    const carried = new Set<string>()
    backends.carriedIn(() => carried)
    // The kernel's own plugins declare no backend.
    backends.attach([], {} as BackendCalls)
    const flow = { id: 'flow:a', name: '雨夜', tiers: ['standard'], carriedBy: ['alice'], ...(approval ? { approval } : {}) }
    backends.declare({ id: 'flows@server', name: '工作流', plugin: 'p', version: '1.0.0', machine: SERVER_MACHINE }, {} as BackendCalls, {
      ...{ capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] },
      ready: true,
      models: [flow, { id: 'm', name: 'M', tiers: ['standard'] }],
    })
    backends.library('flows@server', { items: [{ id: 'flow:a', kind: 'model', name: '雨夜', state: 'installed' }] })
    return { backends, carried }
  }

  it('is offered to someone else in a project only once the project carries its file', () => {
    const { backends, carried } = server()
    const seen = (account: string) => {
      const info = backends.info(account)
      const engine = info.backends.find((b) => b.id === 'flows@server')
      return {
        listed: info.models.some((m) => m.id === 'flow:a'),
        row: engine?.library?.items.some((i) => i.id === 'flow:a'),
        counted: engine?.modelCount,
      }
    }
    const before = { alice: seen('alice'), bob: seen('bob') }
    carried.add('flow:a')
    expect({ ...before, carried: seen('bob') }).toEqual({
      alice: { listed: true, row: true, counted: 2 },
      bob: { listed: false, row: false, counted: 1 },
      carried: { listed: true, row: true, counted: 2 },
    })
  })

  it('is still in the library rows and count of someone who runs the machine, to manage, though not offered to them', () => {
    const { backends } = server()
    const info = backends.info('owner-of-server', true)
    const engine = info.backends.find((b) => b.id === 'flows@server')
    expect({
      listed: info.models.some((m) => m.id === 'flow:a'),
      row: engine?.library?.items.some((i) => i.id === 'flow:a'),
      counted: engine?.modelCount,
      unoffered: engine?.unoffered,
    }).toEqual({ listed: false, row: true, counted: 2, unoffered: ['flow:a'] })
  })

  it.each([
    ['that waits for its owner', 'waiting', '待批准：所有者批准这个工作流后才能生成'],
    ['that its owner declined', 'declined', '无权限：所有者拒绝了这个工作流'],
  ] as const)('refuses a run of one %s before it is queued, in the words its card says', (_, approval, said) => {
    const { backends } = server(approval)
    expect(backends.blocked(job([], { model: 'flow:a' }).recipe, 'alice')).toBe(said)
  })
})
