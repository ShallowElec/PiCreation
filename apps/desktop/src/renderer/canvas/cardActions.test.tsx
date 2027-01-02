import type { BackendSummary, EnvInfo, Session } from '@picreation/kernel/shared/api'
import type { Entity } from '@picreation/kernel/shared/film'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE, readImage, settingNode } from '@picreation/kernel/shared/image'
import type { JobCheck } from '@picreation/kernel/shared/places'
import type { StepCheck } from '@picreation/kernel/shared/steps'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import type { Shell } from '../../shared/shell'
import { api } from '../bridge'
import shellCss from '../shell.css?raw'
import { mount } from '../fakeDom'
import { canDragOut, dragOut } from '../shell'
import { Store } from '../store'
import { useToasts } from '../toast'
import type { MenuEntry } from './AddPanel'
import { useAdding } from './hooks/useAdding'
import { incoming } from './incoming'
import { linOf } from '../storyboard/fakeStory'
import { VariantMenu } from './cardActions'
import { SelectionBar } from './SelectionBar'
import { CardTools } from './SelectionToolbar'
import { noteStepChecks } from './stepState'

// The page in a browser: the page's modules read the window and location at import. React checks the window for a
// focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', {
    platform: 'Linux',
    clipboard: { writeText: vi.fn(() => Promise.resolve()), write: vi.fn(() => Promise.resolve()) },
  })
  // What a page puts on the clipboard, each type as the Blob, or the promise of one, it was given.
  vi.stubGlobal(
    'ClipboardItem',
    class {
      items: Record<string, Blob | Promise<Blob>>
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items
      }
      getType(type: string) {
        return Promise.resolve(this.items[type])
      }
    },
  )
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Where a menu opens is measured against the window.
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

/** The desktop app's shell where a test sets one, the page being in a browser otherwise. */
const desktop = vi.hoisted(() => ({ shell: undefined as Shell | undefined }))
// The page as the desktop app's would be once a picture's file can be handed to the system, which a test turns on.
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  canDragOut: vi.fn(() => false),
  dragOut: vi.fn(() => Promise.resolve()),
  get shell() {
    return desktop.shell
  },
}))

const none = () => undefined
const backend = { models: [], backends: [], runsOn: {} }

/** Picture `p` alone in the project, liked, with a recipe or imported, on a page whose token holds `scopes`. */
function page(scopes: string[], recipe: boolean) {
  const params = {
    name: '灯塔',
    recipe: recipe ? defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, backend as never, '灯塔') : null,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, liked: true }],
    current: 0,
    size: 320,
  }
  return new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
      rev: 0,
      runs: [],
      backend,
      contributions: { entries: [] },
      plugins: { plugins: [] },
      models: { models: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it.each([
  ['a page that may edit and run, on a picture it can edit', ['view', 'edit', 'run'], true, true],
  ['a page that may only look', ['view'], true, true],
  ['an imported picture no step can edit', ['view', 'edit', 'run'], false, false],
])('the toolbar and the right-click menu of the one picture selected offer the same actions: %s', async (_, scopes, recipe, editable) => {
  const store = page(scopes, recipe)
  const verbs = { variant: none, same: none, reference: none, focus: none, ...(editable && { edit: none }) }
  const got: { menu?: (MenuEntry | 'line')[] } = {}
  function Menu() {
    const adding = useAdding({ store, scene: { selected: new Set(['p']) }, verbs: () => verbs } as unknown as Parameters<
      typeof useAdding
    >[0])
    got.menu = adding.cardEntries('p')
    return null
  }
  await mount(<Menu />).settle()
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  await toolbar.click('更多')
  // The toolbar names an action first, then what it does or its key; only the menu has 粘贴.
  const offered = toolbar.said().filter((name) => name !== '更多')
  const listed = (got.menu ?? []).flatMap((e) => (e === 'line' || e.label === '粘贴' ? [] : [e.label]))
  expect({ count: offered.length, all: listed.every((label) => offered.some((name) => name.startsWith(label))) }).toEqual({
    count: listed.length,
    all: true,
  })
})

const usd = (amount: number) => ({ amount, currency: 'USD' })
const fal = { task: 'remove-background', on: 'fal', model: 'birefnet', platform: 'fal' }
it.each<[string, Omit<StepCheck, 'id'>, string]>([
  ['at the price of it and its steps', { costs: [usd(0.04)] }, '重新生成 约 US$0.64'],
  ['saying so of a step whose price nobody knows', { costs: [], unpriced: [fal] }, '重新生成 约 US$0.60 + 价格未知'],
])('a picture whose run button waits for a job it lost can still be made anew from ⋯, %s', async (_, check, said) => {
  vi.useFakeTimers()
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const store = stepped('灯塔', true)
  noteStepChecks(store.state.contributions.entries, 'p', '', [{ id: 's', shown: {}, ...check }], true)
  const m = {
    id: 'm',
    backend: 'c',
    name: 'M',
    tiers: [''],
    capabilities: [],
    prices: [{ tier: '', amount: 0.3, currency: 'USD', per: 'run' }],
  }
  // The platform declares what its first size costs, and asks twice that for this one.
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.6) })
  store.set({
    backend: { models: [m], backends: [{ id: 'c', ready: true, cloud: true, name: '云平台' }], runsOn: {} } as never,
    runs: new Map([['p', { node: 'p', state: 'failed', kind: 'generate', message: '', interrupted: true, request: 'r1' }]]),
  })
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.click('更多')
  const anew = () => toolbar.said().find((name) => name.startsWith('重新生成'))
  expect(anew()).toBeUndefined()
  await toolbar.settle(() =>
    store.set({ openRequests: [{ id: 'r1', title: '生成', node: 'p', kind: 'generate', at: 1, status: 'lost', reconnects: true }] }),
  )
  expect(anew()).not.toContain('US$')
  await toolbar.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(anew()?.startsWith(said)).toBe(true)
  await toolbar.click(anew()!)
  const carried = { shown: { p: { s: { places: {}, cost: check.costs } } }, prices: { p: { cost: usd(0.6) } } }
  expect(run.mock.calls).toEqual([[['p'], { anew: true, ...carried }]])
})

it.each<[string, { cost?: ReturnType<typeof usd>; seconds?: number }, string, string]>([
  ['what it costs', { cost: usd(0.8), seconds: 32 }, '变体 约 US$0.80', '约 32 秒'],
  ['how long it takes, where it is free, only in its tip', { seconds: 32 }, '变体', '约 32 秒'],
])('变体 says %s on its button', async (_, check, label, tip) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, ...check })
  const toolbar = mount(<CardTools store={withInputs()} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const button = toolbar.tagged('button').find((b) => String(b['aria-label'] ?? b['data-tip']).startsWith('变体'))
  expect(toolbar.text()).toBe(`${label}`)
  expect(String(button?.['data-tip'])).toContain(tip)
})

function variation(store: Store) {
  const recipe = readImage(store.state.doc.nodes.p)!.recipe!
  const close = vi.fn()
  const generate = vi.fn()
  const page = mount(
    <VariantMenu
      store={store}
      id="p"
      recipe={recipe}
      from={null}
      at={{ x: 5, y: 5 }}
      current={store.operation().current}
      close={close}
      generate={generate}
    />,
  )
  return { page, close, generate }
}

it('变体 quotes the chosen batch before generating, without changing the source quantity', async () => {
  const store = withInputs()
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 4 }, store.state.backend, '灯塔')
  setParams(store, { recipe })
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.25) })
  const { page, generate } = variation(store)
  await page.click('生成 4 张')
  expect(generate).not.toHaveBeenCalled()
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain('当前 4 张')
  expect(page.text()).toContain('US$1.00')
  expect(page.saidIn('choice')).toEqual(['1 张', '2 张', '3 张', '4 张'])
  await page.click('2 张')
  expect(page.text()).toContain('US$0.50')
  expect(generate).not.toHaveBeenCalled()
  await page.click('生成 2 张')
  expect(generate.mock.calls).toEqual([[{ count: 2, said: { price: { cost: usd(0.5) }, steps: {} } }]])
  expect(readImage(store.state.doc.nodes.p)?.recipe?.count).toBe(4)
})

it.each<[string, JobCheck, string]>([
  ['an unpriced platform', { ok: true }, '价格未知'],
  ['a server rate', { ok: true, rate: usd(3) }, 'US$3.00/显卡小时'],
  ['a refused check', { ok: false, reason: '此模型不支持该尺寸' }, '此模型不支持该尺寸'],
])('变体 never describes %s as free and can be cancelled without generating', async (_, answer, expected) => {
  const store = withInputs()
  const backend = store.state.backend
  store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, cloud: true })) } })
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue(answer)
  const { page, close, generate } = variation(store)
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain(expected)
  expect(page.text()).not.toContain('免费')
  if (!answer.ok) await page.click('生成 1 张')
  await page.click('取消')
  expect(close).toHaveBeenCalledOnce()
  expect(generate).not.toHaveBeenCalled()
})

it.each<[string, (store: Store) => void]>([
  ['someone else signs in', (store) => store.set({ principal: { ...store.state.principal, account: 'other' } })],
  ['the document is replaced', (store) => store.set({ documentId: 'reopened' })],
])('变体 discards the quantity and quote when %s without changing the card id', async (_, switchTo) => {
  const store = withInputs()
  vi.useFakeTimers()
  vi.spyOn(api, 'check')
    .mockResolvedValueOnce({ ok: true, cost: usd(1) })
    .mockResolvedValue({ ok: true, cost: usd(3) })
  const { page, close, generate } = variation(store)
  await page.settle(() => vi.advanceTimersByTime(400))
  await page.click('2 张')
  expect(page.text()).toContain('US$2.00')
  await page.settle(() => switchTo(store))
  expect(page.said()).toEqual([])
  expect(close).toHaveBeenCalledOnce()
  expect(generate).not.toHaveBeenCalled()
  const next = variation(store)
  await next.page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(next.page.said()).toContain('生成 1 张')
  expect(next.page.text()).toContain('US$3.00')
})

it('变体 says in its tip that it leaves out the edit steps of the picture', () => {
  vi.spyOn(api, 'check').mockReturnValue(new Promise(() => undefined))
  const toolbar = mount(<CardTools store={stepped('灯塔', true)} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  const tips = toolbar.tagged('button').map((b) => String(b['data-tip']))
  expect(tips.filter((tip) => tip.includes('换种子重新生成'))).toEqual([expect.stringContaining('不包含 1 个编辑步骤')])
})

it('a picture whose edit steps lost a job offers to wait for that alone', async () => {
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined as never)
  const store = page(['view', 'edit', 'run'], false)
  store.set({ openRequests: [{ id: 'r1', title: '放大', node: 'p', kind: 'steps', at: 1, status: 'lost', reconnects: true }] })
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.click(toolbar.said().find((name) => name.startsWith('重新连接'))!)
  expect(reconnect.mock.calls).toEqual([['r1']])
})

function withInputs() {
  const store = page(['view', 'edit', 'run'], true)
  store.set({
    backend: {
      models: [
        { id: 'm', backend: 'b', name: 'Sketch', tiers: [''], capabilities: ['text-to-image', 'references'] },
        { id: 'v', backend: 'b', name: 'Motion', tiers: [''], capabilities: ['image-to-video'] },
      ],
      backends: [{ id: 'b', ready: true, name: '本机' }],
      runsOn: {},
    } as unknown as Session['backend'],
  })
  return store
}

it.each([
  ['no installed models', [], []],
  ['text only', ['text-to-image', 'text-to-video'], []],
  ['a base image only', ['image-to-image'], []],
  ['a reference for video only', ['text-to-video', 'references'], ['生成视频']],
  ['a video first frame', ['image-to-video'], ['生成视频']],
  ['a reference picture', ['text-to-image', 'references'], ['用作参考']],
])('the picture toolbar and menu only open compatible choices with %s', async (_, capabilities, expected) => {
  const store = page(['view', 'edit', 'run'], false)
  if (capabilities.length)
    store.set({
      backend: {
        models: [{ id: 'm', backend: 'b', capabilities }],
        backends: [{ id: 'b', ready: true, billed: true }],
        runsOn: {},
      } as unknown as Session['backend'],
    })
  const verbs = { variant: none, same: none, reference: none, imageToVideo: none }
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  const menu = await menuOf(store, ['p'], { verbs: () => verbs })
  const choices = ['生成视频', '用作参考']
  const onBar = expected.filter((name) => name === '生成视频')
  expect(choices.filter((name) => toolbar.said().some((s) => s.startsWith(name)))).toEqual(onBar)
  expect(choices.filter((name) => entry(menu, name))).toEqual(expected)
})

it('the video shortcut follows the compatible location until the user chooses another one', async () => {
  const store = withInputs()
  const backend = store.state.backend
  const clip = backend.models[1]!
  store.set({
    backend: {
      ...backend,
      models: [{ ...clip, backend: 'other', capabilities: ['text-to-video'] }, clip],
      backends: [...backend.backends, { ...backend.backends[0]!, id: 'other' }],
    },
  })
  const verbs = { variant: none, same: none, reference: none, imageToVideo: none }
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  expect(toolbar.said().some((name) => name.startsWith('生成视频'))).toBe(true)
  await toolbar.settle(() => store.set({ backend: { ...store.state.backend, runsOn: { v: 'other' } } }))
  expect(toolbar.said().some((name) => name.startsWith('生成视频'))).toBe(false)
})

/** Sets params of picture `p`. */
function setParams(store: Store, params: object) {
  const p = store.state.doc.nodes.p!
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...p, params: { ...p.params, ...params } } } } })
}

it('the toolbar holds the same buttons in the same places before, during and after the run that makes its picture', async () => {
  const store = withInputs()
  const { results } = store.state.doc.nodes.p!.params
  const imageToVideo = vi.fn()
  const verbs = { variant: none, same: none, reference: none, imageToVideo, focus: none, edit: none }
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  const shown = async (change: () => void) => {
    await toolbar.settle(change)
    const buttons = toolbar.tagged('button').map((b) => [String(b['aria-label']).split(/[： ]/)[0], b['aria-disabled'] === 'true'])
    return { buttons, words: toolbar.text() }
  }
  const names = ['编辑', '变体', '生成视频', '喜欢', '更多']
  const words = '编辑变体生成视频'
  const awaited = { buttons: names.map((name) => [name, name === '生成视频' || name === '喜欢']), words }
  expect(await shown(() => setParams(store, { results: [] }))).toEqual(awaited)
  expect(await shown(() => store.set({ runs: new Map([['p', { node: 'p', state: 'running' } as never]]) }))).toEqual(awaited)
  await toolbar.click('生成视频：生成图片后可用')
  expect(imageToVideo.mock.calls).toEqual([])
  const after = await shown(() => {
    setParams(store, { results })
    store.set({ runs: new Map() })
  })
  const made = names.map((name) => [name === '喜欢' ? '取消喜欢' : name, false])
  expect(after).toEqual({ buttons: made, words })
})

it.each([
  ['makes a picture shows them greyed, saying why', {}, ['生成图片后可用', '生成图片后可用']],
  ['makes a video has neither', { output: 'video' }, []],
])('the right-click menu of a card not run yet that %s', async (_, recipe, why) => {
  const store = withInputs()
  setParams(store, { results: [], recipe: { ...(store.state.doc.nodes.p!.params['recipe'] as object), ...recipe } })
  const menu = await menuOf(store, ['p'], { verbs: () => ({ variant: none, same: none, reference: none, imageToVideo: none }) })
  expect(['生成视频', '用作参考'].flatMap((name) => entry(menu, name)?.disabled ?? [])).toEqual(why)
})

it('生成视频 says what asked for it: its button on the toolbar, or where the right-click menu stood', async () => {
  const imageToVideo = vi.fn()
  const verbs = vi.fn((_id: string, _menu?: object) => ({ variant: none, same: none, reference: none, imageToVideo }))
  const store = withInputs()
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs('p')} />)
  await toolbar.click(toolbar.said().find((name) => name.startsWith('生成视频')) ?? '')
  expect(imageToVideo).toHaveBeenLastCalledWith(expect.objectContaining({ nodeName: 'BUTTON', textContent: '生成视频' }))
  const got: { now?: ReturnType<typeof useAdding> } = {}
  function Menu() {
    got.now = useAdding({ store, scene: { selected: new Set(['p']) }, verbs } as unknown as Parameters<typeof useAdding>[0])
    return null
  }
  const card = { closest: () => ({ getAttribute: () => 'p' }) } as unknown as Element
  await mount(<Menu />).settle(() => got.now?.context({ x: 300, y: 200 }, card))
  entry(got.now?.cardEntries('p') ?? [], '生成视频')?.run()
  expect({ menu: verbs.mock.lastCall?.[1], from: imageToVideo.mock.lastCall?.[0] }).toEqual({ menu: { x: 300, y: 200 }, from: null })
})

it('the toolbar over a picture has 编辑, 变体, 生成视频 and 喜欢, and ⋯ the other things to do with it', async () => {
  const verbs = { variant: none, same: none, reference: none, imageToVideo: none, focus: none, edit: none }
  const toolbar = mount(<CardTools store={withInputs()} id="p" verbs={verbs} />)
  const labels = () => toolbar.said().map((name) => name.split(/[： ]/)[0])
  const shown = labels()
  await toolbar.click('更多')
  expect({ shown, more: ['用作参考', '做同款', '聚焦'].filter((name) => labels().includes(name)) }).toEqual({
    shown: ['编辑', '变体', '生成视频', '取消喜欢', '更多'],
    more: ['用作参考', '做同款', '聚焦'],
  })
})

/** Picture `p` with an edit step `s`: its picture made from `made`'s prompt, the step run on it when `ran`. */
function stepped(made: string, ran: boolean) {
  const store = page(['view', 'edit', 'run'], true)
  const p = store.state.doc.nodes['p']?.params as Record<string, unknown> & { recipe: object; results: { asset: string }[] }
  const asset = p.results[0]!.asset
  const step = { id: 's', on: true, kind: 'test.steps:x', version: 1, settings: {} }
  const output = {
    asset: `${'b'.repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { input: asset, step: { kind: step.kind, version: 1, settings: {} } },
  }
  const params = {
    ...p,
    results: [{ ...p.results[0], made: { recipe: { ...p.recipe, prompt: made }, inputs: [] } }],
    steps: [step],
    outputs: ran ? { s: output } : {},
  }
  store.set({ doc: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } as never })
  return store
}

it.each([
  ['a current picture whose step has not run offers 继续, which runs that step alone', '灯塔', false, [['p']]],
  ['a picture made from another prompt does not, as its run makes the picture again first', '海', false, null],
  ['a picture whose steps are all current does not', '灯塔', true, null],
])('%s', async (_, made, ran, runs) => {
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [] }])
  const sent = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  sent.mockClear()
  const toolbar = mount(<CardTools store={stepped(made, ran)} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  // The toolbar names an action first, then what it does.
  const offered = toolbar.said().find((name) => name.startsWith('继续'))
  if (offered) await toolbar.click(offered)
  await toolbar.settle()
  expect(offered ? sent.mock.calls : null).toEqual(runs)
})

it('继续 says what the steps it runs cost together, up to the first that cannot run, and carries the price of those alone', async () => {
  vi.useFakeTimers()
  const sent = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined)
  sent.mockClear()
  const store = stepped('灯塔', false)
  const { p } = store.state.doc.nodes as unknown as Record<'p', { params: { steps: { id: string }[] } }>
  const steps = ['a', 'b', 'c', 'd'].map((id) => ({ ...p.params.steps[0], id }))
  store.set({ doc: { nodes: { p: { ...p, params: { ...p.params, steps } } }, edges: {} } as never })
  const costs = [{ amount: 0.04, currency: 'USD' }]
  vi.spyOn(api, 'checkSteps').mockResolvedValue([
    { id: 'a', costs, shown: {} },
    { id: 'b', costs, shown: {} },
    { id: 'c', costs, shown: {}, blocker: '还没有填写指令' },
    { id: 'd', costs, shown: {} },
  ])
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.settle(() => vi.advanceTimersByTime(1000))
  vi.useRealTimers()
  const offered = toolbar.said().find((name) => name.startsWith('继续'))
  await toolbar.click(offered!)
  await toolbar.settle()
  const shown = { places: {}, cost: costs }
  expect([offered, sent.mock.calls]).toEqual([
    expect.stringMatching(/^继续 约 US\$0\.08/),
    [['p', null, { shown: { a: shown, b: shown } }]],
  ])
})

it.each<[string, () => Promise<string | null>, 'given' | 'file']>([
  ['as the text the kernel’s exporters give', () => Promise.resolve('灯塔\nSteps: 30, Model: m'), 'given'],
  ['as the recipe file when no exporter gives text, as with the formats plugin off', () => Promise.resolve(null), 'file'],
  ['as the recipe file when the kernel fails to answer', () => Promise.reject(new Error('连接已断开')), 'file'],
])(
  '复制参数 in the toolbar’s ⋯ copies the picture’s settings %s, beside the recipe file a paste here takes back in',
  async (_, answer, plain) => {
    vi.mocked(navigator.clipboard.write).mockClear()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const asked = vi.spyOn(api, 'recipeText').mockImplementation(answer)
    asked.mockClear()
    const toolbar = mount(
      <CardTools store={page(['view', 'edit', 'run'], true)} id="p" verbs={{ variant: none, same: none, reference: none }} />,
    )
    await toolbar.click('更多')
    await toolbar.click(toolbar.said().find((name) => name.startsWith('复制参数')) ?? '')
    const [item] = (vi.mocked(navigator.clipboard.write).mock.calls[0]?.[0] ?? []) as ClipboardItem[]
    const read = async (type: string) => (await item?.getType(type))?.text() ?? ''
    const [text, html] = await Promise.all([read('text/plain'), read('text/html')])
    const pasted = incoming([], (type) => (type === 'text/plain' ? text : type === 'text/html' ? html : ''))
    const file = pasted?.kind === 'recipes' ? pasted.text : ''
    expect({
      asked: asked.mock.calls,
      text,
      names: (JSON.parse(file) as { pictures: { name: string }[] }).pictures.map((p) => p.name),
    }).toEqual({
      asked: [[['p']]],
      text: plain === 'given' ? '灯塔\nSteps: 30, Model: m' : file,
      names: ['灯塔'],
    })
  },
)

it('对比参数… opens the folded inspector at the grid without unfolding model comparison', async () => {
  const store = page(['view', 'edit', 'run'], true)
  store.set({ inspectorFolded: true, foldedSections: ['提示词', '对比与网格'] })
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.click('更多')
  await toolbar.click(toolbar.said().find((name) => name.startsWith('对比参数…')) ?? '')
  const { inspectorFolded, foldedSections, sweeping } = store.state
  expect({ inspectorFolded, foldedSections, sweeping }).toEqual({
    inspectorFolded: false,
    foldedSections: ['提示词', '对比与网格'],
    sweeping: 'p',
  })
})

it.each([
  ['置于顶层', 'front'],
  ['置于底层', 'back'],
])('%s in the toolbar’s ⋯ sends node.reorder to the %s for the picture', async (label, to) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: undefined, rev: 1 })
  const toolbar = mount(
    <CardTools store={page(['view', 'edit', 'run'], true)} id="p" verbs={{ variant: none, same: none, reference: none }} />,
  )
  await toolbar.click('更多')
  await toolbar.click(label)
  expect(execute.mock.calls.map(([request]) => request)).toEqual([{ command: 'node.reorder', args: { ids: ['p'], to } }])
})

/** The right-click menu of the first of `selected`, all of them selected, as the canvas lists it. */
async function menuOf(store: Store, selected: string[], extra: object = {}): Promise<(MenuEntry | 'line')[]> {
  const got: { menu?: (MenuEntry | 'line')[] } = {}
  function Menu() {
    const verbs = () => ({ variant: none, same: none, reference: none })
    const adding = useAdding({ store, scene: { selected: new Set(selected) }, verbs, ...extra } as unknown as Parameters<
      typeof useAdding
    >[0])
    got.menu = adding.cardEntries(selected[0] ?? '')
    return null
  }
  await mount(<Menu />).settle()
  return got.menu ?? []
}
const entry = (menu: (MenuEntry | 'line')[], label: string) => menu.find((e): e is MenuEntry => e !== 'line' && e.label === label)

/** The second result is selected; the card now uses another model. */
function withSeed(seed: number | undefined) {
  const store = withInputs()
  const recipe = { ...readImage(store.state.doc.nodes.p)!.recipe!, seed: 72 }
  const results = [43, seed].map((value, i) => ({
    asset: `${String(i).repeat(64)}.png`,
    width: 512,
    height: 512,
    made: { recipe, inputs: [], ...(value !== undefined && { seed: value }) },
  }))
  setParams(store, { recipe: { ...recipe, model: 'other' }, results, current: 1 })
  return store
}

it('更多 keeps 做同款 and offers 一模一样 for the selected result even with seed zero', async () => {
  const same = vi.fn()
  const toolbar = mount(<CardTools store={withSeed(0)} id="p" verbs={{ variant: none, same, reference: none }} />)
  await toolbar.click('更多')
  await toolbar.click('做同款')
  await toolbar.click('更多')
  const fixed = toolbar.said().find((label) => label.startsWith('一模一样'))
  expect(fixed).toContain('固定原图种子')
  await toolbar.click(fixed!)
  expect(same.mock.calls).toEqual([[], [1, 'fixed']])
})

it.each<[number | undefined, boolean, string]>([
  [undefined, true, '原图没有记录种子'],
  [2 ** 32, true, '原图种子超出可用范围'],
  [12, false, '模型不支持固定种子'],
])('the menu explains why a requested batch seed cannot replace an unusable result seed: %s, supported %s', async (seed, takes, why) => {
  const store = withSeed(seed)
  const backend = store.state.backend
  if (!takes) store.set({ backend: { ...backend, models: backend.models.map((m) => ({ ...m, takes: ['prompt' as const] })) } })
  const menu = await menuOf(store, ['p'])
  expect(entry(menu, '一模一样')?.disabled).toContain(why)
  expect(entry(menu, '做同款')).toBeDefined()
})

it('一模一样 becomes 用原图种子 when the same setting revision now supplies a different reference', async () => {
  const store = withInputs()
  const recipe = readImage(store.state.doc.nodes.p)!.recipe!
  const asset = `${'c'.repeat(64)}.png`
  const cast = [{ entityId: 'lin', revisionId: 'v1', pictures: [asset] }]
  const inputs = [{ node: settingNode('lin'), role: 'reference', asset }]
  const result = { asset: `${'a'.repeat(64)}.png`, width: 512, height: 512, made: { recipe, inputs, cast, seed: 43 } }
  setParams(store, { results: [result] })
  const { nodes, edges } = store.state.doc
  store.set({ doc: { nodes: { ...nodes, ...linOf(asset) }, edges } })
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />)
  await toolbar.click('更多')
  expect(toolbar.said()).toContain('一模一样固定原图种子')
  await toolbar.settle(() => store.set({ doc: { nodes: { ...nodes, ...linOf(`${'d'.repeat(64)}.png`) }, edges } }))
  expect(toolbar.said()).toContain('用原图种子输入图片已变')
  expect(toolbar.said().some((label) => label.startsWith('一模一样'))).toBe(false)
})

it('a platform seed is offered without promising an identical result', async () => {
  const store = withSeed(28)
  const backend = store.state.backend
  store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, cloud: true })) } })
  const menu = await menuOf(store, ['p'])
  expect(entry(menu, '一模一样')).toBeUndefined()
  expect(entry(menu, '用原图种子')?.hint).toBe('结果可能不同')
})

it('the right-click menu of several pictures offers 对比, 编组 and what the selection bar’s 导出 does', async () => {
  const store = page(['view', 'edit', 'run', 'own'], true)
  const p = store.state.doc.nodes.p!
  store.set({ doc: { ...store.state.doc, nodes: { p, q: { ...p, id: 'q', position: { x: 400, y: 0 } } } } })
  const compare = vi.fn()
  const menu = await menuOf(store, ['p', 'q'], { several: { compare, group: none } })
  entry(menu, '对比')?.run()
  const offered = ['对比', '编组', '导出图片', '拼图', '分享链接', '导出参数'].filter((label) => entry(menu, label))
  expect({ offered, compared: compare.mock.calls.length }).toEqual({
    offered: ['对比', '编组', '导出图片', '拼图', '分享链接', '导出参数'],
    compared: 1,
  })
})

/** Picture `p` with three results, showing the second, those of `liked` liked; clips of video when `video`. */
function threeResults(liked: number[], video = false) {
  const store = page(['view', 'edit', 'run'], true)
  const p = store.state.doc.nodes.p!
  const results = [0, 1, 2].map((i) => ({
    asset: `${String(i).repeat(64)}.${video ? 'mp4' : 'png'}`,
    width: 4,
    height: 3,
    ...(video && { kind: 'video' as const, duration: 5 }),
    ...(liked.includes(i) && { liked: true }),
  }))
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...p, params: { ...p.params, results, current: 1 } } } } })
  return store
}

it.each([
  ['some liked offers both', [0], { remove: 'offered', keep: 'offered' }],
  ['none liked greys 只保留喜欢的, saying what to do first', [], { remove: 'offered', keep: '先把要保留的结果标为喜欢' }],
])('the right-click menu of a picture with several results, %s', async (_, liked, offered) => {
  const menu = await menuOf(threeResults(liked), ['p'])
  const state = (label: string) => {
    const e = entry(menu, label)
    return e ? (e.disabled ?? 'offered') : 'missing'
  }
  expect({ remove: state('删除这张'), keep: state('只保留喜欢的') }).toEqual(offered)
})

it.each([
  ['删除这张 removes the result shown', '删除这张', [1]],
  ['只保留喜欢的 removes those not liked', '只保留喜欢的', [1, 2]],
])('%s in one command, by their files', async (_, label, files) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: undefined, rev: 1 })
  entry(await menuOf(threeResults([0]), ['p']), label)?.run()
  const assets = files.map((i) => `${String(i).repeat(64)}.png`)
  expect(execute.mock.calls.map(([request]) => request)).toEqual([{ command: 'image.removeResults', args: { id: 'p', assets } }])
})

it.each([
  ['an earlier result went removes that one still', [1, 2], [1]],
  ['that result went removes none in its stead', [0, 2], []],
])('删除这张 in a menu opened before %s', async (_, left, files) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: undefined, rev: 1 })
  const store = threeResults([])
  const menu = await menuOf(store, ['p'])
  // Another member's removal reaches the page's copy while the menu, opened on the second result, is open.
  const p = store.state.doc.nodes.p!
  const { results } = p.params as { results: object[] }
  act(() =>
    store.set({
      doc: { ...store.state.doc, nodes: { p: { ...p, params: { ...p.params, results: left.map((i) => results[i]), current: 0 } } } },
    }),
  )
  entry(menu, '删除这张')?.run()
  const sent = files.map((i) => ({ command: 'image.removeResults', args: { id: 'p', assets: [`${String(i).repeat(64)}.png`] } }))
  expect(execute.mock.calls.map(([request]) => request)).toEqual(sent)
})

it('the right-click menu of a video with several clips offers 删除这段 for the one it shows', async () => {
  expect(entry(await menuOf(threeResults([], true), ['p']), '删除这段')).toBeDefined()
})

it.each([
  ['a page that may edit turns the card’s name into a field', ['view', 'edit'], 'p'],
  ['a page that may only look has none', ['view'], null],
])('重命名 in the right-click menu of a picture: %s', async (_, scopes, renaming) => {
  const store = page(scopes, true)
  entry(await menuOf(store, ['p']), '重命名')?.run()
  expect(store.state.renameNode).toBe(renaming)
})

it('the right-click menu of a picture with one result has no 删除这张, its 删除 taking the card', async () => {
  expect(entry(await menuOf(page(['view', 'edit', 'run'], true), ['p']), '删除这张')).toBeUndefined()
})

it('the right-click menu of a picture the desktop app can hand out offers 拖出到其他应用, whose drag hands over its file', async () => {
  vi.mocked(canDragOut).mockReturnValue(true)
  const menu = await menuOf(page(['view', 'edit', 'run'], true), ['p'])
  entry(menu, '拖出到其他应用')?.drag?.()
  expect(vi.mocked(dragOut)).toHaveBeenCalledWith('/projects/sea', `${'a'.repeat(64)}.png`, '灯塔')
})

it.each([
  ['a page that owns the project', ['view', 'edit', 'run', 'own']],
  ['a page that may not share', ['view', 'edit', 'run']],
])('the selection bar’s 导出 offers what the right-click menu of the pictures does: %s', async (_, scopes) => {
  const store = page(scopes, true)
  const p = store.state.doc.nodes.p!
  store.set({ doc: { ...store.state.doc, nodes: { p, q: { ...p, id: 'q', position: { x: 400, y: 0 } } } } })
  const several = { compare: none, group: none }
  const menu = await menuOf(store, ['p', 'q'], { several })
  const items = ['p', 'q'].map((id) => ({ id, rect: { x: 0, y: 0, w: 1, h: 1 } }))
  const bar = mount(<SelectionBar store={store} ids={['p', 'q']} items={items} label="已选 2 张" several={several} onTidy={none} />)
  const before = bar.said()
  await bar.click('导出')
  // A row reads out as its label, then its key.
  const rows = bar.said().filter((name) => !before.includes(name))
  const delivered = ['导出图片', '拼图', '分享链接', '导出参数'].flatMap((label) => {
    const e = entry(menu, label)
    return e ? [`${e.label}${e.hint ?? ''}`] : []
  })
  expect(rows).toEqual(delivered)
})

it('the desktop app offers 保存参数到上次的文件夹 once settings went into a folder, which saves them there again', async () => {
  desktop.shell = { kernel: 'local' } as unknown as Shell
  try {
    const saved = vi.spyOn(api, 'saveRecipes').mockResolvedValue({ files: 1, bytes: 10, folder: '/home/阿明/参数' })
    const store = page(['view', 'edit', 'run'], true)
    const verbs = { variant: none, same: none, reference: none }
    const first = mount(<CardTools store={store} id="p" verbs={verbs} />)
    await first.click('更多')
    const before = first.said().includes('保存参数到上次的文件夹')
    // Drawn before the folder is kept, as the toolbar stays while 导出参数 saves.
    const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
    await toolbar.settle(() => store.set({ preferences: { ...store.state.preferences, exportFolder: '/home/阿明/参数' } }))
    await toolbar.click('更多')
    await toolbar.click('保存参数到上次的文件夹')
    await toolbar.settle()
    expect([before, saved.mock.calls]).toEqual([false, [[['p'], '/home/阿明/参数']]])
  } finally {
    desktop.shell = undefined
  }
})

it('one picture selected offers what 导出 holds for several, with 拼图 greyed in place, saying why', async () => {
  const menu = await menuOf(page(['view', 'edit', 'run', 'own'], true), ['p'])
  const rows = ['导出图片', '拼图', '分享链接', '导出参数'].map((label) => {
    const e = entry(menu, label)
    return [label, e ? (e.disabled ?? 'offered') : 'missing']
  })
  expect(rows).toEqual([
    ['导出图片', 'offered'],
    ['拼图', '再选一张图片才能拼图'],
    ['分享链接', 'offered'],
    ['导出参数', 'offered'],
  ])
})

/** The side shell.css puts the tip of an element of classes `classes` on: beside it where a rule naming one says so. */
function tipSide(classes: string) {
  const named = new Set(classes.split(' ').map((name) => `.${name}`))
  const rules = shellCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)
  const beside = [...rules].some(
    ([, selectors = '', body = '']) => selectors.split(',').some((s) => named.has(s.trim())) && /--tip-side:\s*right/.test(body),
  )
  return beside ? 'right' : 'above'
}

it('拼图 greyed in the toolbar’s ⋯ of one picture says what to do in a tip beside the menu, not over the row above', async () => {
  const toolbar = mount(
    <CardTools store={page(['view', 'edit', 'run', 'own'], true)} id="p" verbs={{ variant: none, same: none, reference: none }} />,
  )
  await toolbar.click('更多')
  const row = toolbar.tagged('button').find((b) => b['aria-disabled'] === 'true' && b['data-tip']?.includes('拼图'))
  expect({ tip: row?.['data-tip'], side: tipSide(row?.class ?? '') }).toEqual({ tip: '再选一张图片才能拼图', side: 'right' })
})

it('the right-click menu of a picture sets 删除 and the plugins’ entries apart by a line', async () => {
  const store = page(['view', 'edit', 'run', 'own'], true)
  const plugin = { plugin: 'test.flip', version: '1.0.0', enabled: true, builtIn: false }
  store.set({
    contributions: {
      entries: [
        { ...plugin, kind: 'commands', id: 'flip', data: { title: '水平翻转', effect: 'edit' } },
        { ...plugin, kind: 'menus', id: '0', data: { menu: 'context', command: 'flip' } },
      ],
    } as never,
  })
  const menu = await menuOf(store, ['p'])
  const before = (label: string) => menu[menu.findIndex((e) => e !== 'line' && e.label === label) - 1]
  expect([before('删除'), before('水平翻转')]).toEqual(['line', 'line'])
})

it.each([
  ['one video says 视频', ['v'], ['导出视频']],
  ['a video and a picture together say neither', ['v', 'p'], ['导出']],
])('the right-click menu’s 导出 of %s', async (_, selected, labels) => {
  const store = page(['view', 'edit', 'run'], true)
  const p = store.state.doc.nodes.p!
  const params = p.params as { results: object[] }
  const clip = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 4, height: 3 }
  const v = { ...p, id: 'v', position: { x: 400, y: 0 }, params: { ...params, results: [clip] } }
  store.set({ doc: { ...store.state.doc, nodes: { p, v } } })
  const menu = await menuOf(store, selected, { several: { compare: none, group: none } })
  const said = menu.flatMap((e) => (e === 'line' ? [] : [e.label]))
  expect(said.filter((label) => /^导出(图片|视频)?$/.test(label))).toEqual(labels)
})

it('does not offer 用作参考 on a video because videos cannot be connected as references', async () => {
  const store = withInputs()
  const p = store.state.doc.nodes.p!
  const params = p.params as { results: object[] }
  const clip = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 4, height: 3 }
  store.set({ doc: { ...store.state.doc, nodes: { p: { ...p, params: { ...params, results: [clip] } } } } })
  expect(entry(await menuOf(store, ['p']), '用作参考')).toBeUndefined()
})

it('设为参考 gives the picture to the person picked under it, and greys one who has it', async () => {
  const store = page(['view', 'edit', 'run'], true)
  const shown = `${'a'.repeat(64)}.png`
  const given = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const { nodes, edges } = store.state.doc
  store.set({ doc: { nodes: { ...nodes, ...linOf() }, edges } })
  const verbs = { variant: none, same: none, reference: none }
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  await toolbar.click('更多')
  await toolbar.click('设为设定图')
  await toolbar.click('林夏角色')
  await vi.waitFor(() => expect(given).toHaveBeenCalled())
  const { put } = (given.mock.lastCall![0] as { args: { put: { params: Entity }[] } }).args
  const references = put[0]?.params.revisions[0]?.references
  expect(references).toEqual([{ asset: shown, kind: 'image', name: '灯塔', nodeId: 'p', width: 4, height: 3 }])
  await toolbar.settle(() => store.set({ doc: { nodes: { ...nodes, ...linOf(shown) }, edges } }))
  const menu = await menuOf(store, ['p'])
  expect(entry(menu, '设为设定图')?.choices).toEqual([expect.objectContaining({ label: '林夏', disabled: '已是「林夏」的主图' })])
})

const OPEN = '在 ComfyUI 中打开'

/**
 * The toolbar's ⋯, open, of picture `p` of a ComfyUI workflow, on a page that may run: the workflow runs on a backend
 * that is `b` over one that edits, whose engine's page is on its loopback; the page is a server's with `server`; the
 * Python environments are `envs`; and the workflow is `listed`, else one a picture brought in before ComfyUI listed
 * it, and one ComfyUI's editor `opens`, else a model it does not, as a checkpoint; with `older`, the picture shows an
 * older result made from another prompt. With its 在 ComfyUI 中打开 row, what `window.open` was asked and the toasts
 * showing.
 */
async function workflowMenu(
  b: Partial<BackendSummary>,
  { server = false, envs = [] as EnvInfo[], listed = true, opens = true, older = false } = {},
) {
  const model = {
    id: 'workflow:flux',
    name: 'Flux',
    tiers: [''],
    capabilities: ['text-to-image'],
    backend: 'comfyui',
    ...(opens ? { opensInEngine: true } : {}),
  }
  const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
  const comfy = { id: 'comfyui', name: 'ComfyUI', plugin: 'picreation.comfyui', ready: true, offers, edits: true }
  const engine = { name: 'ComfyUI', version: '0.45.0', page: 'http://127.0.0.1:8188/' }
  const info = { models: listed ? [model] : [], backends: [{ ...comfy, engine, ...b }], runsOn: {} }
  const kept = { kind: 'model', name: model.id, backend: 'comfyui', title: '1a2b3c4d' }
  const recipe = { ...defaultRecipe({ model: '', tier: '', width: 512, height: 384, count: 1 }, info as never, '灯塔'), model: model.id }
  const own = { ...recipe, refs: listed ? [] : [kept] }
  const made = (prompt: string, n: number) => ({
    asset: `${String(n).repeat(64)}.png`,
    width: 4,
    height: 3,
    made: { recipe: { ...own, prompt }, inputs: [], seed: n },
  })
  const params = {
    name: '灯塔',
    recipe: own,
    results: older ? [made('雪山', 1), made(own.prompt, 2)] : [],
    current: 0,
    size: 320,
    steps: [],
    outputs: {},
  }
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
      runs: [],
      backend: info,
      envs,
      contributions: { entries: [] },
      plugins: { plugins: [] },
      models: { models: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes: ['view', 'edit', 'run'] },
      ...(server ? { server: { name: '算力机', role: 'member' } } : {}),
    } as unknown as Session,
    { state: 'idle' },
  )
  const opened = vi.fn()
  vi.stubGlobal('window', { ...window, open: opened })
  const toasts: string[][] = [[]]
  function Toasts() {
    toasts[0] = useToasts().map((t) => t.text)
    return null
  }
  const toolbar = mount(
    <>
      <CardTools store={store} id="p" verbs={{ variant: none, same: none, reference: none }} />
      <Toasts />
    </>,
  )
  await toolbar.click('更多')
  // A greyed row reads out as its label and its state's word.
  return { toolbar, row: toolbar.said().find((name) => name.startsWith(OPEN)), opened, toasts: () => toasts[0] }
}

it('在 ComfyUI 中打开 in the toolbar’s ⋯ puts the workflow in the editor and opens the engine’s page', async () => {
  desktop.shell = undefined
  const edit = vi.spyOn(api, 'engineEdit').mockResolvedValue({ url: 'http://127.0.0.1:8188/' })
  const { toolbar, row, opened, toasts } = await workflowMenu({})
  await toolbar.click(row ?? '')
  expect({ row, edited: edit.mock.calls, opened: opened.mock.calls, told: toasts() }).toEqual({
    row: OPEN,
    edited: [['p']],
    opened: [['http://127.0.0.1:8188/', '_blank', 'noopener']],
    told: expect.arrayContaining(['已在 ComfyUI 中打开']),
  })
})

const BUILT: EnvInfo[] = [{ plugin: 'picreation.comfyui', id: 'comfyui', name: 'ComfyUI', state: 'ready', previous: false }]
const LAN = { name: 'ComfyUI', version: '0.45.0', page: 'http://192.168.1.5:8188/' }

it.each<[string, Partial<BackendSummary>, Parameters<typeof workflowMenu>[1], string, Shell?]>([
  ['on a server', { machine: SERVER_MACHINE }, { server: true }, '仅本机：ComfyUI 在服务器上运行，这台设备打不开它的页面'],
  ['for a remote machine’s engine', { machine: 'm1' }, {}, '仅本机：ComfyUI 在远程机器上运行，这台设备打不开它的页面'],
  [
    'for a remote machine’s engine not running',
    { machine: 'm1', ready: false },
    {},
    '仅本机：ComfyUI 在远程机器上运行，这台设备打不开它的页面',
  ],
  ['for a picture brought in while the engine is not installed', { ready: false }, { listed: false }, '未安装：需要「ComfyUI」'],
  ['while the engine is not running', { ready: false }, { envs: BUILT }, '未启动：「ComfyUI」没有运行'],
  ['while the engine that runs lists no such workflow', {}, { listed: false }, '不支持：「ComfyUI」没有这个模型，在「运行于」中换一个'],
  ['for a plain http page on another address, in the desktop app', { engine: LAN }, {}, '不支持：只能打开本机或 https 地址', {} as Shell],
])('在 ComfyUI 中打开 %s is greyed with its state’s word and tip, and opens nothing', async (_, b, page, tip, shell) => {
  desktop.shell = shell
  const edit = vi.spyOn(api, 'engineEdit').mockResolvedValue({ url: 'http://127.0.0.1:8188/' })
  const { toolbar, row, opened } = await workflowMenu(b, page)
  await toolbar.click(row ?? '')
  const greyed = toolbar.tagged('button').find((a) => a['data-tip'] === tip)?.['aria-disabled']
  expect({ row, greyed, edited: edit.mock.calls.length, opened: opened.mock.calls.length }).toEqual({
    row: `${OPEN}${tip.slice(0, tip.indexOf('：'))}`,
    greyed: 'true',
    edited: 0,
    opened: 0,
  })
})

it.each<[string, Partial<BackendSummary>, Parameters<typeof workflowMenu>[1]]>([
  ['whose backend has no editor', { edits: undefined }, {}],
  ['whose model the engine’s editor does not open, as a checkpoint', {}, { opens: false }],
  ['that shows an older result made from other settings than it runs now', {}, { older: true }],
])('a picture %s has no 在 ComfyUI 中打开', async (_, b, page) => {
  desktop.shell = undefined
  const { row } = await workflowMenu(b, page)
  expect(row).toBeUndefined()
})

it('a failed edit shows its reason and opens nothing', async () => {
  desktop.shell = undefined
  const reason = '不支持：这个工作流是 API 格式，ComfyUI 打不开'
  vi.spyOn(api, 'engineEdit').mockRejectedValue(new Error(reason))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { toolbar, row, opened, toasts } = await workflowMenu({})
  await toolbar.click(row ?? '')
  expect({ told: toasts(), opened: opened.mock.calls.length }).toEqual({ told: expect.arrayContaining([reason]), opened: 0 })
})
