import type { RunState, Session } from '@picreation/kernel/shared/api'
import { AWAY, AWAY_SUBMITTING, type MachineInfo, type MachineState } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { CANVAS } from '../places/places'
import { Store } from '../store'
import * as act from '../actions'
import { Inspector } from './Inspector'
import { CardTiers } from './lod'
import { PictureCard } from './NodeCard'
import type { SaidCost } from './prices'
import { statusOf } from './RecipeBar'
import { RunStatus, vramLine } from './RunStatus'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const GiB = 2 ** 30
it.each<[string, RunState | undefined, string | null]>([
  [
    'a run with 80 % of the memory in use',
    { node: 'n', state: 'running', kind: 'generate', progress: 0.5, vram: { usedBytes: 12.8 * GiB, totalBytes: 16 * GiB } },
    '显存 12.8 / 16.0 GB',
  ],
  [
    'a run with less in use',
    { node: 'n', state: 'running', kind: 'generate', progress: 0.5, vram: { usedBytes: 12.7 * GiB, totalBytes: 16 * GiB } },
    null,
  ],
  ['a run at a provider, which reports none', { node: 'n', state: 'running', kind: 'generate', progress: 0.5 }, null],
  ['a picture not running', undefined, null],
])('a picture says the GPU’s memory in use only once it is 80 % full on a local run: %s', (_, run, line) => {
  expect(vramLine(run)).toBe(line)
})

const FAILED: RunState = {
  node: 'n',
  state: 'failed',
  kind: 'generate',
  message: '显存不足',
  fixes: [
    { label: '释放 ComfyUI', runs: 'left' },
    { label: '改用 768×768', runs: 'all' },
  ],
}

/** A store with picture `n`, whose run failed out of memory, for a page that may do what `scopes` allow. */
function storeWith(scopes: string[]) {
  const backend = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [], vaes: [], loras: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 1024, height: 1024, count: 1 }, backend)
  const params = { name: '海', recipe, results: [], current: 0, size: 260 }
  const session = {
    document: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [FAILED],
    backend: { ...backend, id: 'b', ready: true, runsOn: {}, backends: [] },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: { depthView: true },
    settings: { tier: '' },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ inspectorFolded: false })
  return store
}

const none = () => undefined
/** What a card and the inspector hand to the canvas, which makes a fix with the kernel. */
const actionsOn = (store: Store) => ({
  run: none,
  cancel: none,
  fix: (id: string, index: number, said?: SaidCost) => void act.applyFix(store, id, index, said),
  review: none,
  select: none,
  edit: none,
  askPrompt: none,
})

/** What each place says of the failure: the card's state badge says 失败 above the reason, the inspector's beside it. */
const SAID: Record<string, string> = { card: '显存不足', inspector: '失败显存不足' }

/** Where a picture shows its status. */
const PLACES: Record<string, (store: Store) => ReactNode> = {
  card: (store) => (
    <PictureCard
      store={store}
      id="n"
      rect={{ x: 0, y: 0, w: 320, h: 320 }}
      tier="full"
      thumb={256}
      selected
      solo
      freshness="fresh"
      drop={null}
      wired=""
      feeds={false}
      takes={null}
      away={false}
      pulse={null}
      dimmed={false}
      actions={actionsOn(store)}
    />
  ),
  inspector: (store) => (
    <Inspector
      store={store}
      inspected={{ kind: 'picture', id: 'n' }}
      tiers={new CardTiers()}
      actions={actionsOn(store)}
      picks={{}}
      setPicks={none}
      sweep={none}
    />
  ),
}

it.each(Object.keys(PLACES))(
  'the %s of a picture whose run failed offers its fixes beside the status, and a click makes one',
  async (place) => {
    const apply = vi.spyOn(api, 'applyFix').mockResolvedValue(undefined)
    const page = mount(PLACES[place]!(storeWith(['view', 'edit', 'run'])))
    expect(page.text()).toContain(SAID[place])
    expect(page.said()).toEqual(expect.arrayContaining(['释放 ComfyUI', '改用 768×768']))
    await page.click('改用 768×768')
    expect(apply).toHaveBeenCalledWith('n', 1)
  },
)

it.each(Object.keys(PLACES))(
  'on the %s a fix that runs the picture again says what its edit steps cost too, and its press carries that',
  async (place) => {
    vi.useFakeTimers()
    const apply = vi.spyOn(api, 'applyFix').mockResolvedValue(undefined)
    vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
    const cost = { amount: 0.04, currency: 'USD' }
    vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's', costs: [cost], shown: { 'instruct-edit': null } }])
    const store = storeWith(['view', 'edit', 'run'])
    const card = store.state.doc.nodes['n']!
    const steps = [{ id: 's', on: true, kind: 'test.edit:instruct', version: 1, settings: {} }]
    store.set({ doc: { ...store.state.doc, nodes: { n: { ...card, params: { ...(card.params as object), steps } } } } })
    const fixes = [...FAILED.fixes!, { label: '连接并下载' }]
    // The picture is made on this computer, for nothing.
    const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const here = {
      models: [{ id: 'm', name: 'M', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }],
      backends: [{ id: 'b', name: '本地', plugin: 'p', ready: true, offers }],
      runsOn: { m: 'b' },
    }
    store.set({ backend: { ...store.state.backend, ...here } as never, runs: new Map([['n', { ...FAILED, fixes }]]) })
    const page = mount(PLACES[place]!(store))
    await page.settle(() => vi.advanceTimersByTime(400))
    expect(page.said()).toEqual(expect.arrayContaining(['释放 ComfyUI · US$0.04', '改用 768×768 · US$0.04', '连接并下载']))
    await page.click('改用 768×768 · US$0.04')
    expect(apply).toHaveBeenCalledWith('n', 1, { steps: { s: { places: { 'instruct-edit': null }, cost: [cost] } } })
  },
)

it('a fix of a partly made set says what those left cost, and one that changes the recipe what all do, keeping those made', async () => {
  vi.useFakeTimers()
  const apply = vi.spyOn(api, 'applyFix').mockResolvedValue(undefined)
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.04) })
  const store = storeWith(['view', 'edit', 'run'])
  const card = store.state.doc.nodes['n']!
  const params = card.params as { recipe: object }
  store.set({
    doc: { ...store.state.doc, nodes: { n: { ...card, params: { ...params, recipe: { ...params.recipe, count: 4 } } } } },
    runs: new Map([['n', { ...FAILED, partial: { made: 2, of: 4 } }]]),
  })
  const page = mount(PLACES['card']!(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.said()).toEqual(expect.arrayContaining(['释放 ComfyUI · US$0.08', '改用 768×768 · US$0.16']))
  expect(page.tagged('button').flatMap((b) => (b['data-tip']?.includes('保留') ? [b['data-tip']] : []))).toEqual([
    '重新生成 4 张，已生成的 2 张保留',
  ])
  await page.click('改用 768×768 · US$0.16')
  expect(apply).toHaveBeenCalledWith('n', 1, { price: { cost: usd(0.16) }, steps: {} })
})

it.each(Object.keys(PLACES))('the %s opens what the engine said in place behind 详情, to be copied', async (place) => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const said = 'Traceback:\n  ValueError: no'
  const store = storeWith(['view'])
  store.set({ runs: new Map([['n', { ...FAILED, detail: said }]]) })
  const page = mount(PLACES[place]!(store))
  expect(page.text()).not.toContain(said)
  await page.click('详情')
  expect(page.text()).toContain(said)
  await page.click('复制')
  expect(writeText).toHaveBeenCalledWith(said)
  await page.click('详情')
  expect(page.text()).not.toContain(said)
})

it.each(Object.keys(PLACES))('the %s offers no fixes to a page that may not run', (place) => {
  const page = mount(PLACES[place]!(storeWith(['view'])))
  expect(page.text()).toContain(SAID[place])
  expect(page.said()).not.toContain('改用 768×768')
})

it('says a failure whose reason has a colon of its own with that one colon, beside a 失败 badge', () => {
  const run: RunState = { node: 'n', state: 'failed', kind: 'generate', message: '测试云：模拟的生成失败' }
  const page = mount(<RunStatus store={storeWith(['view'])} status={statusOf(run, 'fresh')} run={run} className="bar-status" />)
  const badge = page.tagged('span').some((s) => s.class?.split(' ').includes('ui-status'))
  expect({ badge, text: page.text() }).toEqual({ badge: true, text: '失败测试云：模拟的生成失败' })
})

it.each([
  ['names who sent it to anyone else', '由 小红 提交', { account: 'red', name: '小红' }],
  ['says nothing of it to who sent it', '', { account: 'me', name: '我' }],
])('a run lost at its platform, whose job only the person who sent it can fetch, %s', (_, said, startedBy) => {
  const lost: RunState = { node: 'n', state: 'failed', kind: 'generate', message: '连接中断', interrupted: true, request: 'r1' }
  const store = storeWith(['view', 'run'])
  const card = store.state.doc.nodes['n']!
  store.set({
    server: { name: '工作室' } as never,
    principal: { ...store.state.principal, account: 'me' },
    doc: { ...store.state.doc, nodes: { n: { ...card, params: { ...(card.params as object), startedBy } } } },
  })
  const page = mount(<RunStatus store={store} status={{ text: lost.message, bad: true }} run={lost} className="bar-status" />)
  expect(page.text()).toBe(`连接中断${said}`)
})

it('takes the page to the cap of a machine whose cap refused the run, instead of asking the kernel to fix it', async () => {
  const fix = vi.fn()
  const store = storeWith(['view', 'edit', 'run', 'own', 'admin'])
  const capped: RunState = {
    node: 'n',
    state: 'failed',
    kind: 'generate',
    message: '机房 已到花费上限（¥30.00）',
    fixes: [{ label: '提高上限', machine: 'm-aaaaaaaaaa' }],
  }
  const page = mount(
    <RunStatus store={store} status={{ text: capped.message, bad: true }} run={capped} className="bar-status" onFix={fix} />,
  )
  await page.click('提高上限')
  expect(fix).not.toHaveBeenCalled()
  expect(store.state.place).toEqual({ place: 'engines', section: 'engine', setting: 'm-aaaaaaaaaa.cap', from: CANVAS })
})

it('opens the address of a fix the person makes there in their browser, instead of asking the kernel to fix it', async () => {
  const [fix, open] = [vi.fn(), vi.fn()]
  vi.stubGlobal('window', { ...window, open })
  const url = 'https://colab.research.google.com/'
  const message = '请先在浏览器中打开 Colab 并接受条款'
  const refused: RunState = { node: 'n', state: 'failed', kind: 'generate', message, fixes: [{ label: '打开 Colab', url }] }
  const status = { text: message, bad: true }
  const page = mount(<RunStatus store={storeWith(['view', 'run'])} status={status} run={refused} className="bar-status" onFix={fix} />)
  await page.click('打开 Colab')
  expect([open.mock.calls, fix.mock.calls]).toEqual([[[url, '_blank', 'noopener']], []])
})

const NOW = 1_000_000

afterEach(() => {
  vi.useRealTimers()
})

/** The status of a run 40 % through on remote machine 机房, which is in `state` and billed or not, in `phase`. */
function shown(state: MachineState, billed: boolean, phase = AWAY) {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  const machine: MachineInfo = {
    id: 'm-aaaaaaaaaa',
    name: '机房',
    transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
    billed,
    state,
    engines: [],
    models: 0,
  }
  const session = { runs: [], backend: { backends: [] }, contributions: { entries: [] }, principal: { scopes: ['view', 'own', 'admin'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ machines: { keyProtection: 'keychain', machines: [machine] } })
  const run: RunState = { node: 'n', state: 'running', kind: 'generate', progress: 0.4, phase, machine: machine.id }
  return mount(<RunStatus store={store} status={{ text: '生成中 40%', bad: false }} run={run} className="bar-status" />).text()
}

it.each<[string, MachineState, boolean, string[], string[], string?]>([
  ['connected shows how far it is', { state: 'connected' }, true, ['生成中 40%'], ['已断开', '计费中']],
  [
    'lost says the job goes on there, how often and when it is tried again',
    { state: 'lost', retries: 2, retryAt: NOW + 8000 },
    false,
    [AWAY, '已重试2 次', '下次8 秒后', '机房'],
    ['生成中 40%', '结果留在远程', '计费中'],
  ],
  [
    'lost and billed by the time says too that its results wait there and the time is still paid for',
    { state: 'lost', retries: 0, retryAt: NOW + 1000 },
    true,
    [AWAY, '下次1 秒后', '结果留在远程', '计费中'],
    ['已重试'],
  ],
  ['disconnected by the person says the job goes on there', { state: 'disconnected' }, false, [AWAY], ['已重试']],
  [
    'lost before its submit was answered says it is submitted once the machine is back, and that the time is still paid for',
    { state: 'lost', retries: 0, retryAt: NOW + 1000 },
    true,
    [AWAY_SUBMITTING, '计费中'],
    [AWAY, '结果留在远程'],
    AWAY_SUBMITTING,
  ],
])('a run on a remote machine that is %s', (_, state, billed, says, not, phase) => {
  const text = shown(state, billed, phase)
  for (const words of says) expect(text).toContain(words)
  for (const words of not) expect(text).not.toContain(words)
})

it('a run under way shows its progress as a bar, with the time left and its cost beside it rather than in its words', () => {
  const session = { runs: [], backend: { backends: [] }, contributions: { entries: [] }, principal: { scopes: ['view'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const run: RunState = {
    node: 'n',
    state: 'running',
    kind: 'generate',
    progress: 0.23,
    phase: '采样',
    etaSeconds: 13.2,
    cost: { amount: 0.3, currency: 'CNY' },
  }
  const page = mount(<RunStatus store={store} status={statusOf(run, 'fresh')} run={run} className="bar-status" />)
  const bar = page.tagged('span').find((a) => a.role === 'progressbar')
  expect({ bar: bar && [bar['aria-label'], bar['aria-valuenow']], text: page.text() }).toEqual({
    bar: ['采样', 23],
    text: '采样23%剩余约 14 秒约 ¥0.30',
  })
})

it('a run held after a restart says beside the price it knows that nobody knows the rest', () => {
  const run: RunState = {
    node: 'n',
    state: 'queued',
    kind: 'generate',
    paused: true,
    cost: { amount: 1.2, currency: 'USD' },
    unpriced: true,
  }
  const page = mount(<RunStatus store={storeWith(['view'])} status={statusOf(run, 'fresh')} run={run} className="bar-status" />)
  expect(page.text()).toContain('约 US$1.20价格未知')
})

it('a run waiting in the queue shows its place in words and when it starts, each as a value of its own', () => {
  const session = { runs: [], backend: { backends: [] }, contributions: { entries: [] }, principal: { scopes: ['view'] } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const run: RunState = { node: 'n', state: 'queued', kind: 'generate' }
  const page = mount(
    <RunStatus store={store} status={statusOf(run, 'fresh', { position: 2, startsIn: 39.4 })} run={run} className="bar-status" />,
  )
  const badges = page.tagged('span').filter((s) => s.class?.startsWith('ui-count'))
  expect({ text: page.text(), badges }).toEqual({ text: '排队中位置第 2 位开始约 40 秒后', badges: [] })
})
