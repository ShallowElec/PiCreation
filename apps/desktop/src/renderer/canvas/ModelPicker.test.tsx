import type { BackendInfo, BackendSummary, EnvInfo, Session } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE, PROMPT, type Socket } from '@picreation/kernel/shared/image'
import type { LibraryModel } from '@picreation/kernel/shared/models'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { machineCard } from '../chrome/settings/MachineBilling'
import { ModelTile } from '../chrome/settings/Models'
import { mount } from '../fakeDom'
import { CANVAS } from '../places/places'
import { Store } from '../store'
import { placeStop, runOrFix, startsFrom } from './CardControls'
import { ModelMenu, PlaceChooser, recipeRows, runBlocker } from './ModelPicker'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

/** Model `m`, offered by backend `b` alone, which is as `b` says. */
const offeredBy = (b: Partial<BackendSummary>): BackendInfo =>
  ({
    models: [{ id: 'm', name: 'M', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }],
    backends: [{ id: 'b', name: '引擎', plugin: 'p', ready: true, offers, ...b }],
    runsOn: {},
  }) as unknown as BackendInfo

const disconnectedRemote = (): BackendInfo =>
  offeredBy({ ready: false, machine: 'm1', machineOffline: true, problem: '连接中断，正在重连' })

const build = (state: 'available' | 'installed') => ({ items: [{ id: 'e', kind: 'engine', name: 'E', state }] })

/** A page of a project holding `nodes`, on backends `backend`, with the Python environments `envs`. */
const storeOf = (backend: BackendInfo, nodes: object = {}, envs: EnvInfo[] = []) =>
  new Store(
    {
      document: { nodes, edges: {} },
      envs,
      rev: 0,
      runs: [],
      backend,
      settings: { model: '', tier: '', width: 512, height: 512, count: 1 },
      principal: { scopes: ['view', 'edit', 'run'] },
      contributions: { entries: [] },
      models: { models: [] },
      plugins: { plugins: [], problems: [] },
      preferences: {},
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    } as unknown as Session,
    { state: 'idle' },
  )

it.each<[string, string, Partial<BackendSummary>]>([
  ['an engine whose build is not installed', '未安装', { ready: false, library: build('available') } as Partial<BackendSummary>],
  ['an engine installed but not running', '未启动', { ready: false, library: build('installed') } as Partial<BackendSummary>],
  ['a platform with no key', '需密钥', { cloud: true, missing: 'API 密钥' }],
  ['a platform that refused its key', '密钥无效', { cloud: true, key: { state: 'invalid', reason: '401' } }],
])('a model on %s cannot run, and says %s', (_, label, backend) => {
  const blocked = runBlocker(offeredBy(backend), 'm')
  expect({ label: blocked?.label, said: blocked?.reason.startsWith(`${label}：`) }).toEqual({ label, said: true })
})

it('a model on a platform that refused its key says 密钥无效 once, with who refused it', () => {
  const blocked = runBlocker(offeredBy({ cloud: true, key: { state: 'invalid', reason: '401' } }), 'm')
  expect({ times: blocked?.reason.match(/密钥无效/g)?.length, who: blocked?.reason.includes('拒绝了这个密钥') }).toEqual({
    times: 1,
    who: true,
  })
})

it.each([
  [
    'leads to another model, when no other place runs it',
    undefined,
    { label: '不支持', reason: '不支持：该模型需要 8 GB 显存', fix: 'model' },
  ],
  [
    'leads to 运行于, when another place runs it',
    'gpu',
    { label: '选择位置', reason: '该模型需要 8 GB 显存：在「运行于」中换一个', fix: 'choose' },
  ],
])('a model that does not fit where it was chosen to run %s', (_, other, blocked) => {
  const info = offeredBy({})
  const model = info.models[0]!
  info.models = [{ ...model, unfit: '该模型需要 8 GB 显存', capabilities: [] }, ...(other ? [{ ...model, backend: other }] : [])]
  expect(runBlocker({ ...info, runsOn: { m: 'b' } }, 'm')).toEqual(blocked)
})

it('a model on a disconnected remote machine says 未连接 and leads to that machine', () => {
  const blocked = runBlocker(disconnectedRemote(), 'm')
  expect(blocked).toMatchObject({ label: '未连接', reason: '未连接：「引擎」，连接中断，正在重连', fix: 'engine', machine: 'm1' })
})

it('a model on a platform the last check did not reach still runs, and its place says 未连接 where it is chosen', () => {
  const info = offeredBy({ cloud: true, key: { state: 'unknown', offline: true } })
  const page = mount(
    <PlaceChooser
      store={storeOf(info)}
      info={info}
      doc={{ nodes: {}, edges: {} }}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      model="m"
      tier=""
      ask
      choose={() => undefined}
      onKeys={() => undefined}
    />,
  )
  expect({ blocked: runBlocker(info, 'm'), said: page.text().includes('未连接：上次检查连不上「引擎」') }).toEqual({
    blocked: null,
    said: true,
  })
})

const HASH = 'd'.repeat(64)

it('the chooser of where a model runs names one nothing here offers as its recipe records it, never by its hash', () => {
  const page = mount(
    <PlaceChooser
      store={storeOf(offeredBy({}))}
      info={offeredBy({})}
      doc={{ nodes: {}, edges: {} }}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      model={`sha256:${HASH}`}
      refs={[{ kind: 'model', name: 'SDXL base', sha256: HASH }]}
      tier=""
      ask
      choose={() => undefined}
      onKeys={() => undefined}
    />,
  )
  expect({ named: page.text().includes('选择「SDXL base」的运行位置'), hashed: page.text().includes('sha256:') }).toEqual({
    named: true,
    hashed: false,
  })
})

it('running a picture whose model nothing here offers opens what it lacks, though a place was once chosen for that model', () => {
  const info = { ...offeredBy({}), runsOn: { gone: 'b' } }
  const recipe = { ...defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, info), model: 'gone' }
  const params = { name: '海', recipe, results: [], current: 0, size: 320 }
  const store = storeOf(info, { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } })
  const went: string[] = []
  const actions = { run: () => went.push('run'), askPrompt: () => went.push('prompt') }
  runOrFix(store, 'n', actions, { choose: () => went.push('choose'), lacking: () => went.push('lacking') })
  expect(went).toEqual(['lacking'])
})

it('running a picture whose only remote engine is disconnected opens that machine, not the starter menu', () => {
  const info = disconnectedRemote()
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, info)
  const params = { name: '海', recipe, results: [], current: 0, size: 320 }
  const store = storeOf(info, { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } })
  const went: string[] = []
  const actions = { run: () => went.push('run'), askPrompt: () => went.push('prompt') }
  const blocked = runBlocker(info, 'm')
  runOrFix(store, 'n', actions, { choose: () => went.push('choose'), lacking: () => went.push('lacking') })
  expect({ starts: startsFrom(info, blocked), place: store.state.place, went }).toEqual({
    starts: false,
    place: { ...machineCard('m1'), from: CANVAS },
    went: [],
  })
})

/**
 * The 模型 menu of a new picture on `info`, with `picked` its model, on a page whose Python environments are `envs`, or
 * on page `store`; `onKeys` hears where it sends the person to fix what keeps a model from running.
 */
function modelMenu(
  info: BackendInfo,
  picked: string,
  envs: EnvInfo[] = [],
  onKeys: (plugin: string) => void = () => undefined,
  store = storeOf(info, {}, envs),
  roles: Socket[] = [],
) {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as unknown as Awaited<ReturnType<typeof api.queryModels>>)
  const recipe = defaultRecipe({ model: picked, tier: '', width: 512, height: 512, count: 1 }, info)
  return mount(
    <ModelMenu
      store={store}
      doc={{ nodes: {}, edges: {} }}
      info={info}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      listed={recipeRows(info, recipe, roles)}
      picked={picked}
      tier=""
      pick={() => undefined}
      close={() => undefined}
      onKeys={onKeys}
    />,
  )
}

it('a model menu with none that can run says so, with 去引擎与平台 its one way on', async () => {
  const went: string[] = []
  const page = modelMenu(offeredBy({ ready: false, library: build('available') } as Partial<BackendSummary>), '', [], (plugin) =>
    went.push(plugin),
  )
  await page.click('去引擎与平台')
  expect({ said: page.text().includes('还没有能生成的模型'), more: page.text().includes('显示不可用'), went }).toEqual({
    said: true,
    more: false,
    went: [''],
  })
})

it('a model menu opens the disconnected remote machine that blocks its selected model', async () => {
  const info = disconnectedRemote()
  const store = storeOf(info)
  const page = modelMenu(info, 'm', [], () => undefined, store)
  await page.click('去引擎与平台')
  expect(store.state.place).toEqual({ ...machineCard('m1'), from: CANVAS })
})

it('a model that cannot run shows its state as a badge, and why only in its tip', () => {
  const page = modelMenu(offeredBy({ ready: false }), 'm', [
    { plugin: 'p', id: 'python', name: 'Python', state: 'absent', previous: false },
  ])
  const badge = page.tagged('span').find((a) => a.class === 'unavailable-badge')
  expect({ tip: badge?.['data-tip'], said: page.text().includes('需要「引擎」') }).toEqual({ tip: '未安装：需要「引擎」', said: false })
})

it('a model that can run says what its engine notes of it in its tip', () => {
  const info = offeredBy({})
  const klein = { ...info.models[0]!, note: 'Flux.2 · 2.3 GB · 按 klein 4B 运行' }
  const row = modelMenu({ ...info, models: [klein] }, 'm')
    .tagged('button')
    .find((b) => b['aria-label'] === 'M')
  expect(row?.['data-tip']).toBe(klein.note)
})

it('a model its engine lists as lacking things is folded away, counting them, with the first as why', async () => {
  const info = offeredBy({})
  const lacking = ['节点包 ComfyUI-KJNodes', '模型文件 umt5_xxl_fp8.safetensors']
  const flow = { id: 'f', name: '雨夜', backend: 'b', tiers: [''], capabilities: ['text-to-image'], lacking }
  const page = modelMenu({ ...info, models: [...info.models, flow] } as BackendInfo, 'm')
  const folded = !page.text().includes('雨夜')
  await page.click('显示不可用的 1 个')
  const row = page.tagged('button').find((b) => b['aria-label'] === '雨夜')
  expect({ folded, tip: row?.['data-tip'], greyed: row?.['aria-disabled'], counted: page.text().includes('缺 2 项') }).toEqual({
    folded: true,
    tip: '缺少：节点包 ComfyUI-KJNodes',
    greyed: 'true',
    counted: true,
  })
})

it('a model file that lacks parts says all of them and where to get them, with no link to its engine', async () => {
  const info = offeredBy({})
  const note = '缺少 Qwen3 4B：在「模型库」中下载或导入'
  const klein = {
    id: 'k',
    name: 'klein',
    backend: 'b',
    tiers: [''],
    capabilities: ['text-to-image'],
    file: '/k',
    note,
    lacking: ['Qwen3 4B'],
  }
  const page = modelMenu({ ...info, models: [...info.models, klein] } as BackendInfo, 'm')
  await page.click('显示不可用的 1 个')
  const row = page.tagged('button').find((b) => b['aria-label'] === 'klein')
  expect({ tip: row?.['data-tip'], linked: page.said().includes('去引擎与平台') }).toEqual({ tip: note, linked: false })
})

it('a search finds a model that cannot run, greyed with its state, not 没有找到', async () => {
  const info = offeredBy({ cloud: true, missing: 'API 密钥' })
  const second = { id: 'n', name: 'Nimbus', backend: 'c', tiers: [''], capabilities: ['text-to-image'] }
  const page = modelMenu(
    {
      ...info,
      models: [...info.models, second],
      backends: [...info.backends, { ...info.backends[0]!, id: 'c', missing: undefined }],
    } as BackendInfo,
    'n',
  )
  await page.type('搜索模型', 'M')
  const text = page.text()
  expect({ found: text.includes('需密钥'), none: text.includes('没有找到') }).toEqual({ found: true, none: false })
})

it('a model that needs a different input stays selectable and names the repair', async () => {
  const info = offeredBy({})
  const next = { id: 'next', name: 'Next', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }
  const page = modelMenu({ ...info, models: [...info.models, next] } as BackendInfo, 'm', [], () => undefined, undefined, ['reference'])
  const row = page.tagged('button').find((button) => button['aria-label'] === 'Next')
  expect({ disabled: row?.['aria-disabled'], warning: page.text().includes('输入需调整') }).toEqual({ disabled: undefined, warning: true })
})

it('a model that rejects a shared prompt stays selectable and names the repair', () => {
  const info = offeredBy({})
  const next = { id: 'next', name: 'Next', backend: 'b', tiers: [''], capabilities: ['text-to-image'], takes: ['size'] }
  const page = modelMenu({ ...info, models: [...info.models, next] } as BackendInfo, 'm', [], () => undefined, undefined, [PROMPT])
  const row = page.tagged('button').find((button) => button['aria-label'] === 'Next')
  expect({ disabled: row?.['aria-disabled'], warning: page.text().includes('输入需调整') }).toEqual({ disabled: undefined, warning: true })
})

/** The engine's Python environment, in `state`. */
const python = (state: EnvInfo['state']) => ({ plugin: 'p', id: 'python', name: 'Python', state, previous: false }) as EnvInfo

// Its owner installs a server's engines and their environments as this computer's, and the owner's page hears them.
it.each<[string, Partial<BackendSummary>, EnvInfo[], string]>([
  [
    'whose Python environment is being built',
    { library: build('installed') } as Partial<BackendSummary>,
    [python('installing')],
    '「引擎」正在安装',
  ],
  ['not installed', { library: build('available') } as Partial<BackendSummary>, [], '需要「引擎」'],
])(
  'on its owner’s page, a model on a server’s engine %s reads 未安装 in the picker, on its card and in the 模型库',
  (_, how, envs, why) => {
    const info = offeredBy({ machine: SERVER_MACHINE, ready: false, ...how })
    const store = storeOf(info, {}, envs)
    store.set({
      server: { name: '机房', role: 'owner' },
      principal: { scopes: ['view', 'edit', 'run', 'own', 'admin'] } as Session['principal'],
    })
    const badge = modelMenu(info, 'm', envs, undefined, store)
      .tagged('span')
      .find((a) => a.class === 'unavailable-badge')
    const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, info)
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
    const names = { backends: new Map([['b', '引擎']]), families: new Map(), machines: new Map(), info, envs, server: true }
    const tile = renderToStaticMarkup(
      <ModelTile model={model} names={names} selected={false} onSelect={() => undefined} onEngines={() => undefined} />,
    )
    expect({
      picker: badge?.['data-tip'],
      card: placeStop(store.state, recipe)?.reason,
      library: [...tile.matchAll(/ui-status[^>]*><span[^>]*><\/span>([^<]+)</g)].map((m) => m[1]),
    }).toEqual({ picker: `未安装：${why}`, card: `未安装：${why}`, library: ['未安装'] })
  },
)

it('a model on a server’s engine says it runs on 服务器, not 本机', () => {
  const text = modelMenu(offeredBy({ machine: 'server' }), 'm').text()
  expect({ server: text.includes('服务器'), here: text.includes('本机') }).toEqual({ server: true, here: false })
})

it('the model picked, and it alone, carries ✓', () => {
  const info = offeredBy({})
  const second = { id: 'n', name: 'Nimbus', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }
  const text = modelMenu({ ...info, models: [...info.models, second] }, 'n').text()
  expect({ checks: text.split('✓').length - 1, after: text.indexOf('✓') > text.indexOf('Nimbus') }).toEqual({ checks: 1, after: true })
})

/** Model `m` on platform `b`, whose key is `key`, and on platform `c`, which is as `c` says. */
const onTwo = (key: BackendSummary['key'], c: Partial<BackendSummary>): BackendInfo => {
  const info = offeredBy({ cloud: true, key })
  return {
    ...info,
    models: [...info.models, { ...info.models[0]!, backend: 'c' }],
    backends: [...info.backends, { id: 'c', name: '平台', plugin: 'q', ready: true, offers, cloud: true, ...c }],
  }
}

it.each<[string, string, Partial<BackendSummary>]>([
  ['not reached by the last check', '未连接', { key: { state: 'unknown', offline: true } }],
  ['ready', '云端', {}],
])('a model whose other platform refused its key and whose one left is %s says %s, never 2 个位置', (_, says, c) => {
  const text = modelMenu(onTwo({ state: 'invalid', reason: '401' }, c), '').text()
  expect({ says: text.includes(says), counted: text.includes('2 个位置') }).toEqual({ says: true, counted: false })
})

it('a model whose platform refused its key reads 密钥无效 in the picker, as the platform’s card does, not 需密钥', () => {
  const text = modelMenu(offeredBy({ cloud: true, key: { state: 'invalid', reason: '401' } }), 'm').text()
  expect({ refused: text.includes('密钥无效'), none: text.includes('需密钥') }).toEqual({ refused: true, none: false })
})

it.each<[string, () => ReturnType<typeof mount>]>([
  ['the model picker', () => modelMenu(offeredBy({ cloud: true, key: { state: 'invalid', reason: '401' } }), 'm')],
  [
    'the chooser of where it runs',
    () => {
      const info = onTwo({ state: 'invalid', reason: '401' }, {})
      return mount(
        <PlaceChooser
          store={storeOf(info)}
          info={info}
          doc={{ nodes: {}, edges: {} }}
          library={[]}
          gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
          model="m"
          tier=""
          ask
          choose={() => undefined}
          onKeys={() => undefined}
        />,
      )
    },
  ],
])('a key the platform refused is changed, not filled in, from %s', (_, page) => {
  const said = page().said()
  expect({ change: said.includes('更换密钥'), fill: said.includes('填写密钥') }).toEqual({ change: true, fill: false })
})

it('a platform’s models, which name no family, are listed under 云端, never 其他', () => {
  const info = offeredBy({})
  const cloud = { id: 'p', name: 'Platform', plugin: 'p', ready: true, offers, cloud: true, key: { state: 'valid' } }
  const models = [
    { ...info.models[0]!, family: 'sdxl' },
    ...['Kontext', 'Seedream'].map((name) => ({ id: name, name, backend: 'p', tiers: [''], capabilities: ['text-to-image'] })),
  ]
  const text = modelMenu({ ...info, models, backends: [...info.backends, cloud] } as BackendInfo, '').text()
  expect({ cloud: text.indexOf('云端') < text.indexOf('Kontext'), other: text.includes('其他') }).toEqual({ cloud: true, other: false })
})

it('a model that a plugin has a name of its own for, and no family, is listed under 其他', () => {
  const info = offeredBy({})
  const models = ['sdxl', 'lama-onnx'].map((family) => ({ ...info.models[0]!, id: `/${family}`, name: `m-${family.length}`, family }))
  const text = modelMenu({ ...info, models } as BackendInfo, '').text()
  expect(['SDXL', '其他', 'lama-onnx'].map((group) => text.includes(group))).toEqual([true, true, false])
})

/** The chooser of where picture `n`, of model `m` making `count` a run, runs, once its check there says `seconds` a picture. */
async function timedChooser(seconds: number, count: number) {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds })
  const info = { ...offeredBy({}), runsOn: { m: 'b' } }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count }, info)
  const store = storeOf(info, {
    n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '海', recipe, results: [], current: 0, size: 320 } },
  })
  const page = mount(
    <PlaceChooser
      store={store}
      info={info}
      doc={store.state.doc}
      library={[]}
      gpu={{ devices: [], holders: [], others: [], pressure: 'ok' }}
      model="m"
      node="n"
      tier=""
      ask={false}
      choose={() => undefined}
      onKeys={() => undefined}
    />,
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  return page.text()
}

it('the chooser of where a picture runs tells the time its check says there, and marks that place with ✓', async () => {
  const text = await timedChooser(40, 1)
  expect({ time: text.includes('约 40 秒'), checked: text.indexOf('✓') > text.indexOf('引擎') }).toEqual({ time: true, checked: true })
})

it('the chooser of where a picture runs tells the time of all the pictures its run makes', async () => {
  expect(await timedChooser(20, 2)).toContain('约 40 秒')
})

it('a model on a platform the last check did not reach stays a choice, and says 未连接 where it says 云端', () => {
  const page = modelMenu(offeredBy({ cloud: true, key: { state: 'unknown', offline: true } }), '')
  const row = page.tagged('button').find((a) => a['aria-label'] === 'M')
  expect({ greyed: row?.['aria-disabled'], says: page.text().includes('未连接'), cloud: page.text().includes('云端') }).toEqual({
    greyed: undefined,
    says: true,
    cloud: false,
  })
})
