import {
  previewUrl,
  thumbUrl,
  type EnvInfo,
  type OpenRequest,
  type PluginInfo,
  type RunState,
  type Session,
} from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { COLAB_LANE } from '@picreation/kernel/shared/calls/colab'
import { likedPicks, resolvePick } from '@picreation/kernel/shared/delivery'
import { defaultRecipe, IMAGE, readImage, type Freshness, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { workload } from '@picreation/kernel/shared/performance'
import type { JobCheck, NamedPlace, Offer } from '@picreation/kernel/shared/places'
import { callOf, type StepCheck } from '@picreation/kernel/shared/steps'
import { NOTE, TEXT, textBox, TEXT_WORDS, type TextMode } from '@picreation/kernel/shared/text'
import { act as react, createRef, type ComponentProps } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as act from '../actions'
import { marksOf } from '../agent/marks'
import { api } from '../bridge'
import { machineCard } from '../chrome/settings/MachineBilling'
import { commandsOf, mount } from '../fakeDom'
import { videoFromShot } from '../pages'
import { CANVAS, placeAt } from '../places/places'
import { Store } from '../store'
import { linOf, storyOf } from '../storyboard/fakeStory'
import { endsInEdit } from '../unsaved'
import { DraftCard, OtherCard, PictureCard, TextCard } from './NodeCard'
import { drawnCost } from './prices'
import { inputPort } from './wires'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

// A plugin's page module, which draws its `box` nodes and counts how often it has, imported already: React reads a
// settled promise's value at once.
const drawn = { boxes: 0 }
const module = {
  box: ({ id, params }: { id: string; params: { text: string } }) => {
    drawn.boxes++
    return <p>{`${id}：${params.text}`}</p>
  },
}
const notes = Object.assign(Promise.resolve(module), { status: 'fulfilled', value: module })
vi.mock(import('../plugins/load'), async (original) => ({ ...(await original()), loadPluginModule: () => notes }))

const ASSET = `${'a'.repeat(64)}.png`
const offers = { models: [], capabilities: {}, samplers: [], schedulers: [], controls: [] }
const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, offers as never, '海边的灯塔')
const made = (cost?: { amount: number; currency: string }) => ({ recipe, inputs: [], seed: 1, ...(cost && { cost }) })
const result = { asset: ASSET, width: 512, height: 384, made: made() }

/** Picture `n1` with `params` over a fresh, made picture of a lighthouse. */
const picture = (params: Partial<ImageParams> = {}) => ({
  id: 'n1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '黄昏灯塔', recipe, results: [result], current: 0, size: 320, steps: [], outputs: {}, ...params },
})

/** What model `m` can do: make a picture, from references and over another, but follow no layout. */
const backend = {
  models: [{ id: 'm', name: 'SDXL', backend: 'b', tiers: [''], capabilities: ['text-to-image', 'image-to-image', 'references'] }],
  backends: [{ id: 'b', name: '本机', ready: true, offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] } }],
  runsOn: {},
}

const storeWith = (node = picture(), runs: RunState[] = [], scopes: Scope[] = ['view', 'edit', 'run'], info: object = backend) =>
  new Store(
    {
      document: { nodes: { n1: node }, edges: {} },
      project: { dir: '/projects/sea' },
      rev: 0,
      history: {},
      runs,
      backend: info,
      settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
      principal: { scopes },
      contributions: { entries: [] },
      models: { models: [] },
      plugins: { plugins: [], problems: [] },
      envs: [],
      preferences: { agent: { provider: null, model: null } },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    } as unknown as Session,
    { state: 'idle' },
  )

/** What the canvas does when a card asks it to run, cancel, fix or review a picture. */
const actions = { run: vi.fn(), cancel: vi.fn(), fix: vi.fn(), review: vi.fn(), select: vi.fn(), edit: vi.fn(), askPrompt: vi.fn() }

const card = (store: Store, props: Partial<ComponentProps<typeof PictureCard>> = {}) => (
  <PictureCard
    store={store}
    id="n1"
    rect={{ x: 0, y: 0, w: 320, h: 240 }}
    tier="full"
    thumb={256}
    selected={false}
    solo={false}
    freshness="fresh"
    drop={null}
    wired=""
    feeds={false}
    takes={null}
    away={false}
    pulse={null}
    dimmed={false}
    actions={actions}
    {...props}
  />
)

it('says on the card of a shot what the shot shows, and its number only on the badge, also as the storyboard changes', async () => {
  const store = storeWith(picture({ name: '镜头 3', shotId: 's1' }))
  const says = (action: string) => ({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...storyOf('s1', action) } } })
  store.set(says('渡轮离岸'))
  const page = mount(card(store))
  expect([page.text(), page.tagged('img')[0]?.alt]).toEqual([expect.stringMatching(/^渡轮离岸分镜 1/), '渡轮离岸'])
  await page.settle(() => store.set(says('雨夜的码头')))
  expect(page.text()).toMatch(/^雨夜的码头分镜 1/)
  expect(page.text()).not.toContain('镜头 3')
})

it('plays a recording on its card without sending the file to image decoding or a picture port', () => {
  const sound = { kind: 'audio' as const, asset: `${'b'.repeat(64)}.wav`, duration: 1.75, width: 1024, height: 256 }
  const store = storeWith(picture({ recipe: null, results: [sound], name: '脚步' }))
  const page = mount(card(store))
  expect(page.tagged('audio')).toMatchObject([{ 'aria-label': '脚步', src: expect.stringContaining(sound.asset) }])
  expect(page.tagged('img')).toEqual([])
  expect(page.tagged('span').some((s) => 'data-port' in s)).toBe(false)
  expect(page.said()).toContain('创作工具箱')
})

/** All a card says: its text, and what its badges and icons are read out as or explain on hover. */
const said = (page: ReturnType<typeof mount>) =>
  [page.text(), ...page.tagged('span').flatMap((a) => [a['data-tip'] ?? '', a['aria-label'] ?? ''])].join(' ')

const step = (id: string) => ({ id, on: true, kind: 'picreation.step-background:remove-background', version: 1, settings: {} })

it.each<[string, Partial<ImageParams>, Freshness, string]>([
  ['what its current result cost', { results: [{ ...result, made: made({ amount: 0.12, currency: 'CNY' }) }] }, 'fresh', '¥0.12'],
  ['that it was imported', { recipe: null, results: [{ asset: ASSET, width: 1600, height: 1200 }] }, 'fresh', '导入'],
  ['how many edit steps it has', { steps: [step('s1'), step('s2')] }, 'fresh', '2 个编辑步骤'],
  ['that its recipe changed since its picture was made', {}, 'stale-recipe', '已改动'],
  ['that its current result is liked', { results: [{ ...result, liked: true }] }, 'fresh', '喜欢'],
])('a selected card’s title row says %s', async (_, params, freshness, says) => {
  const page = mount(card(storeWith(picture(params)), { selected: true, freshness }))
  await page.settle()
  expect(said(page)).toContain(says)
})

it('a card says under its picture what the result shown did not follow, and nothing of another result', async () => {
  const note = 'ControlNet 没有生效：它可能不适用于这个模型'
  const results = [{ ...result, made: { ...made(), note } }, result]
  const told = async (current: number) => {
    const page = mount(card(storeWith(picture({ results, current }))))
    await page.settle()
    return page.text().includes(note)
  }
  expect([await told(0), await told(1)]).toEqual([true, false])
})

it('a card says under its picture what is wrong with an edit of it, also through the edits after that one', async () => {
  const note = '选区里可能残留标记色，可重试或换一个模型'
  const [first, second] = [step('s1'), step('s2')]
  const edited = (from: string, { kind, version, settings }: typeof first, more = {}) => ({
    ...result,
    asset: from === ASSET ? `${'c'.repeat(64)}.png` : `${'d'.repeat(64)}.png`,
    made: { input: from, step: { kind, version, settings }, ...more },
  })
  const s1 = edited(ASSET, first, { note })
  const outputs = { s1, s2: edited(s1.asset, second) }
  const told = async (on: boolean) => {
    const page = mount(card(storeWith(picture({ steps: [{ ...first, on }, second], outputs }))))
    await page.settle()
    return page.text().includes(note)
  }
  expect([await told(true), await told(false)]).toEqual([true, false])
})

it.each<[Freshness, string]>([
  ['stale-recipe', '提示词或参数已更改'],
  ['stale-inputs', '输入图片已更改'],
  ['stale-both', '提示词、参数和输入已更改'],
])('a selected card %s says why on its 已改动 badge', async (freshness, why) => {
  const page = mount(card(storeWith(picture()), { selected: true, freshness }))
  await page.settle()
  expect(page.tagged('span').find((a) => a.class === 'card2d-tag warn')?.['data-tip']).toBe(why)
})

it('a selected fresh picture made for nothing has only its name in its title row', async () => {
  const page = mount(card(storeWith(), { selected: true }))
  await page.settle()
  expect(page.tagged('span').filter((a) => a.class?.startsWith('card2d-tag') || a.class === 'card2d-liked')).toEqual([])
})

it.each<[string, RunState, string]>([
  ['waits in the queue', { node: 'n1', state: 'queued', kind: 'generate' }, '排队中'],
  ['runs', { node: 'n1', state: 'running', kind: 'generate', progress: 0.4, phase: '加载模型', etaSeconds: 5.2 }, '加载模型40%约 6 秒'],
  ['failed', { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' }, '失败'],
])('a card whose run %s says so on its picture', async (_, run, says) => {
  const page = mount(card(storeWith(picture(), [run])))
  await page.settle()
  expect(page.text()).toContain(says)
})

it('a queued picture held at compact, too narrow for its name to read, shows its progress bar without the words', async () => {
  const page = mount(card(storeWith(picture(), [{ node: 'n1', state: 'queued', kind: 'generate' }]), { tier: 'compact', titled: false }))
  await page.settle()
  const classes = page.tagged('span').map((a) => a.class?.split(' ')[0])
  expect({ bar: classes.includes('card2d-progress'), words: classes.includes('card2d-state') }).toEqual({ bar: true, words: false })
})

it('keeps a zoomed-out card’s title visible while its menu renames it', async () => {
  const store = storeWith()
  store.set({ renameNode: 'n1' })
  const page = mount(card(store, { tier: 'compact', titled: false }))
  await page.settle()
  expect(page.tagged('div').find((a) => a.class === 'card2d-title untitled')).toBeUndefined()
  expect(page.tagged('input').some((a) => a.class === 'rename')).toBe(true)
})

const waits: RunState = { node: 'n1', state: 'queued', kind: 'generate' }
const asks: RunState = { node: 'n2', state: 'running', kind: 'generate', progress: 0, phase: '等待确认', asking: true }

it.each<[string, RunState, string, RunState?]>([
  ['waits', waits, '排队中：第 1 位'],
  ['waits behind one that asks the person, which holds up none,', waits, '排队中：第 1 位', asks],
  ['asks the person', { ...asks, node: 'n1' }, '等待确认'],
  ['runs', { node: 'n1', state: 'running', kind: 'generate', progress: 0.9, phase: '采样' }, '采样 90%'],
])('a card at compact whose run %s shows a dot saying so in its tip, as its words would be a few px tall', async (_, run, says, first) => {
  const page = mount(card(storeWith(picture(), [...(first ? [first] : []), run]), { tier: 'compact' }))
  await page.settle()
  const badge = page.tagged('span').find((a) => a.class?.startsWith('card2d-state'))
  expect({ tip: badge?.['data-tip'], words: page.text().includes(says) }).toEqual({ tip: says, words: false })
})

const interrupted: RunState = { node: 'n1', state: 'failed', kind: 'generate', message: '已中断：应用关闭时还在生成', interrupted: true }
const paused: RunState = { node: 'n1', state: 'queued', kind: 'generate', paused: true }

it.each<[string, RunState, ComponentProps<typeof PictureCard>['tier'], string]>([
  ['the app was closed on, in full', interrupted, 'full', 'interrupted'],
  ['the app was closed on, as a dot at compact', interrupted, 'compact', 'interrupted'],
  ['was held after a restart, in full', paused, 'full', 'paused'],
  ['was held after a restart, as a dot at compact', paused, 'compact', 'paused'],
])('a card whose run %s wears the neutral look, not a failure’s or a run’s', async (_, run, tier, look) => {
  const page = mount(card(storeWith(picture(), [run]), { tier }))
  await page.settle()
  const cardClasses =
    page
      .tagged('div')
      .find((a) => a['data-node'] === 'n1')
      ?.class?.split(' ') ?? []
  const dot = page.tagged('span').find((a) => a.class?.startsWith('card2d-state dot'))?.class
  expect({
    card: cardClasses.filter((c) => ['failed', 'queued', 'running', look].includes(c)),
    dot: tier === 'compact' ? dot : undefined,
  }).toEqual({ card: [look], dot: tier === 'compact' ? `card2d-state dot ${look}` : undefined })
})

it('a card whose run was held after a restart says 已暂停 and has no place in the queue', async () => {
  const page = mount(card(storeWith(picture(), [paused])))
  await page.settle()
  expect({ paused: page.text().includes('已暂停'), place: page.text().includes('第 1 位') }).toEqual({ paused: true, place: false })
})

it.each<[string, object, string]>([
  ['what that costs', { cost: { amount: 1.2, currency: 'USD' } }, 'US$1.20'],
  ['that nobody knows what it costs', { unpriced: true }, '价格未知'],
  ['what of that is known', { cost: { amount: 1.2, currency: 'USD' }, unpriced: true }, 'US$1.20 + 价格未知'],
])('a card with the rest of a run held after a restart says on 继续 %s', async (_, costs, says) => {
  const rest = { ...paused, partial: { made: 1, of: 3 }, ...costs }
  const page = mount(soloCard(storeWith(picture(), [rest])))
  await page.settle()
  const go = page.tagged('button').find((b) => b.class === 'card2d-run')
  expect([page.text().includes(`继续${says}`), go?.['data-tip']]).toEqual([true, `继续，预计${says}`])
})

it('a card shows a change to its own node from the store, without the canvas drawing it again', async () => {
  const store = storeWith()
  const page = mount(card(store))
  await page.settle(() => store.set({ doc: { nodes: { n1: picture({ name: '夜景灯塔' }) }, edges: {} } }))
  expect(page.text()).toContain('夜景灯塔')
})

it.each<[ComponentProps<typeof PictureCard>['tier'], { title: boolean; prompt: boolean; picture: boolean }]>([
  ['full', { title: true, prompt: true, picture: true }],
  ['compact', { title: true, prompt: false, picture: true }],
  ['block', { title: false, prompt: false, picture: true }],
  ['dot', { title: false, prompt: false, picture: false }],
])('a selected card at the %s tier shows only what reads at that size', async (tier, shows) => {
  const page = mount(card(storeWith(), { selected: true, tier }))
  await page.settle()
  expect({
    title: page.text().includes('黄昏灯塔'),
    prompt: page.text().includes('海边的灯塔'),
    picture: page.tagged('img').length > 0,
  }).toEqual(shows)
})

it('a compact video poster keeps its clip count instead of becoming a still', () => {
  const clip = { ...result, kind: 'video' as const, asset: `${'b'.repeat(64)}.mp4`, poster: ASSET, duration: 4 }
  const page = mount(card(storeWith(picture({ recipe: null, results: [clip, clip] })), { tier: 'compact' }))
  expect(page.tagged('img')).toMatchObject([{ src: thumbUrl(ASSET, 256) }])
  expect(page.text()).toContain('导入2')
})

it('a card keeps showing its thumbnail until the larger one it steps up to has decoded', async () => {
  const decoded = Promise.withResolvers<void>()
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => decoded.promise
    },
  )
  const store = storeWith()
  const page = mount(card(store))
  await page.settle()
  await page.settle(() => page.show(card(store, { thumb: 512 })))
  expect(page.tagged('img').map((a) => a.src)).toEqual([thumbUrl(ASSET, 256)])
  await page.settle(() => decoded.resolve())
  expect(page.tagged('img').map((a) => a.src)).toEqual([thumbUrl(ASSET, 512)])
})

it('the card of a picture just brought in shows it as the page has it until its thumbnail has decoded', async () => {
  const decoded = Promise.withResolvers<void>()
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => decoded.promise
    },
  )
  const local = vi.spyOn(act, 'inMemory').mockReturnValue('blob:1')
  onTestFinished(() => void local.mockRestore())
  const page = mount(card(storeWith()))
  await page.settle()
  const first = page.tagged('img').map((a) => a.src)
  await page.settle(() => decoded.resolve())
  expect([first, page.tagged('img').map((a) => a.src)]).toEqual([['blob:1'], [thumbUrl(ASSET, 256)]])
})

/** Each connected input anchor of a card: its class, edge end, optional port-in and aria-label. */
const ports = (page: ReturnType<typeof mount>) =>
  [...page.tagged('button'), ...page.tagged('span')]
    .filter((a) => a.class?.split(' ')[0] === 'port2d')
    .map((a) => ({
      class: a.class,
      end: a['data-edge-end'],
      in: a['data-port-in'],
      says: a['aria-label'] ?? a['data-edge-end'],
    }))

it.each<[string, Partial<ImageParams>]>([
  ['a picture card', {}],
  ['a video card', { recipe: { ...recipe, output: 'video' } }],
  ['an imported picture', { recipe: null }],
])('%s hangs no empty port circles at rest', async (_, params) => {
  const page = mount(card(storeWith(picture(params))))
  await page.settle()
  expect(ports(page)).toEqual([])
})

it('a block marks each connected role once at its wire end without exposing interactive ports or text', () => {
  const store = storeWith()
  const rect = { x: 640, y: 420, w: 300, h: 180 }
  const page = mount(card(store, { tier: 'block', rect, wired: 'reference:e1 reference:e2 init:e3' }))
  const arrows = () => page.tagged('span').filter((a) => a.class === 'card2d-in-arrow')
  const port = inputPort({ ...rect, x: 0, y: 0 }, 'reference')
  expect(page.styleOf('card2d-in-arrow')).toMatchObject({ left: `${port.x}px`, top: `${port.y}px` })
  expect(arrows().map((a) => String(a['aria-hidden']))).toEqual(['true', 'true'])
  expect(ports(page)).toEqual([])
  expect(page.text()).toBe('')
  page.show(card(store, { tier: 'block', rect }))
  expect(arrows()).toEqual([])
})

it('a connected anchor picks up its last line, counts its lines, and flags unsupported wired inputs as invalid', async () => {
  const page = mount(card(storeWith(), { wired: 'reference:e1 reference:e2 control:e3' }))
  await page.settle()
  expect(ports(page)).toEqual([
    { class: 'port2d connected', end: 'e2', in: 'reference', says: '参考图：已连接 2' },
    { class: 'port2d connected invalid', end: 'e3', in: undefined, says: '构图：当前模型没有可用的 ControlNet' },
  ])
  expect(page.tagged('sup')).toHaveLength(1)
  expect(page.text()).toContain('当前模型没有可用的 ControlNet')
})

it('a finished still keeps an empty input warning until its source has a picture, without losing the anchor', async () => {
  const store = storeWith()
  const linked = (results: ImageParams['results']) => ({
    nodes: { n1: picture(), s1: { ...picture({ name: '海岸', results }), id: 's1' } },
    edges: { e1: { id: 'e1', from: { node: 's1', port: 'out' }, to: { node: 'n1', port: 'init' } } },
  })
  store.set({ doc: linked([]) })
  const page = mount(card(store, { wired: 'init:e1' }))
  expect(page.text()).toContain('无图')
  expect(page.said()).toContain('断开「海岸」')
  await page.settle(() => store.set({ doc: linked([result]) }))
  expect(page.said()).toEqual([])
  expect(ports(page)).toMatchObject([{ end: 'e1', says: '底图：已连接 1' }])
})

it('while dragging a wire or file, a card reveals pills, named drop zones with an untagged center on multi-use cards, or refusal', async () => {
  const blockers = { reference: null, init: null, control: '不支持构图', first: null, last: null, prompt: '只有文本能接到这里' }
  const dragging = mount(card(storeWith(), { takes: 'reference init' }))
  await dragging.settle()
  expect(
    dragging
      .tagged('span')
      .filter((a) => a.class?.startsWith('drop-pill'))
      .map((a) => a['data-port-in']),
  ).toEqual(['reference', 'init'])

  const multi = mount(card(storeWith(), { takes: 'reference init', drop: { zone: 'init', blockers } }))
  await multi.settle()
  const zones = multi.tagged('div').filter((a) => a.class?.startsWith('drop-zone'))
  expect(zones.map((z) => ({ cls: z.class, port: z['data-port-in'] }))).toEqual([
    { cls: 'drop-zone-row', port: undefined },
    { cls: 'drop-zone', port: 'reference' },
    { cls: 'drop-zone-ask', port: undefined },
    { cls: 'drop-zone-row', port: undefined },
    { cls: 'drop-zone target', port: 'init' },
  ])

  const refused = mount(card(storeWith(), { takes: '', drop: { zone: 'init', blockers: { ...blockers, init: '已经有一张重绘的图' } } }))
  await refused.settle()
  expect(
    refused
      .tagged('div')
      .filter((a) => a.class === 'drop-zone-refused')
      .map((z) => z['data-port-in']),
  ).toEqual([undefined])
  expect(refused.text()).toContain('已经有一张重绘的图')
})

const NOTES: PluginInfo = {
  id: 'someone.notes',
  name: '便签本',
  version: '1.0.0',
  dir: '/plugins/notes',
  builtIn: false,
  enabled: true,
  state: 'active',
  settings: [],
  credentials: [],
  processes: [],
  ui: { entry: '/plugins/someone.notes@1.0.0/ui/index.js' },
}

/** The card of note `b1` of plugin NOTES as the canvas draws it, with a new rect and view each time. */
function noteCard() {
  const node = { id: 'b1', type: 'someone.notes/box', position: { x: 0, y: 0 }, params: { text: '记得买牛奶' } }
  const store = new Store(
    { document: { nodes: { b1: node }, edges: {} }, rev: 0, runs: [], plugins: { plugins: [NOTES], problems: [] } } as unknown as Session,
    { state: 'idle' },
  )
  return () => (
    <OtherCard
      store={store}
      id="b1"
      rect={{ x: 0, y: 0, w: 240, h: 160 }}
      tier="full"
      selected={false}
      view={{ kind: 'undrawn', title: '便签', name: '便签本' }}
    />
  )
}

it('a plugin’s node is drawn in its card by what the plugin’s page module exports under the type’s id', async () => {
  const page = mount(noteCard()())
  await page.settle()
  expect(page.text()).toContain('b1：记得买牛奶')
})

it('a plugin’s card the canvas draws again with the same values does not draw the plugin’s component again', async () => {
  const card = noteCard()
  const page = mount(card())
  await page.settle()
  const before = drawn.boxes
  await page.settle(() => page.show(card()))
  expect(drawn.boxes).toBe(before)
})

/** The card of `n1` drawn in full on `store` as the one picture selected. */
const soloCard = (store: Store, props: Partial<ComponentProps<typeof PictureCard>> = {}) =>
  card(store, { selected: true, solo: true, ...props })

/** Opens a closed card at its line, as a person does, and presses Enter in its prompt. */
const writesAndEnters = async (page: ReturnType<typeof mount>) => {
  await page.fire('click', 'card2d-prompt')
  await page.settle()
  return page.press('描述你想要的画面，回车生成', 'Enter')
}

/** The same card, opened for its prompt and controls. */
const opened = (store: Store, props: Partial<ComponentProps<typeof PictureCard>> = {}) => {
  store.set({ openCard: props.id ?? 'n1' })
  return soloCard(store, props)
}

const MADE = { results: [result] }
const EMPTY = { results: [] }

it.each<
  [string, Partial<ImageParams>, boolean, Partial<ComponentProps<typeof PictureCard>>, { field: boolean; row: boolean; run: boolean }]
>([
  ['a made picture, the one selected', MADE, false, { selected: true, solo: true }, { field: false, row: false, run: true }],
  ['a made picture, the one selected, opened', MADE, true, { selected: true, solo: true }, { field: true, row: true, run: true }],
  ['a picture not made yet, the one selected', EMPTY, false, { selected: true, solo: true }, { field: true, row: true, run: true }],
  ['a picture selected with others', MADE, false, { selected: true }, { field: false, row: false, run: false }],
  ['a picture not selected', MADE, false, {}, { field: false, row: false, run: false }],
])('%s shows its prompt field, its controls and its run button only as it should', async (_, params, open, props, shows) => {
  const store = storeWith(picture(params))
  if (open) store.set({ openCard: 'n1' })
  const page = mount(card(store, props))
  await page.settle()
  expect({
    field: page.tagged('textarea').length === 1,
    row: page.tagged('button').some((b) => String(b['data-tip']).startsWith('模型：')),
    run: page.tagged('button').some((b) => b.class === 'card2d-run'),
  }).toEqual(shows)
})

it('a click on the line of a made picture opens its card with the keys in its prompt, and 收起 closes it again', async () => {
  const store = storeWith()
  const page = mount(soloCard(store))
  await page.settle()
  await page.fire('click', 'card2d-prompt')
  await page.settle()
  const open = { writing: page.valueOf('描述你想要的画面，回车生成'), kept: store.state.openCard }
  await page.click(page.said().find((b) => b.startsWith('收起')) ?? '')
  await page.settle()
  expect({ open, fields: page.tagged('textarea').length, kept: store.state.openCard }).toEqual({
    open: { writing: '海边的灯塔', kept: 'n1' },
    fields: 0,
    kept: null,
  })
})

it('a run that asks where it runs opens the card, which stays open once that is chosen', async () => {
  const store = storeWith()
  const page = mount(soloCard(store))
  await page.settle(() => store.set({ choosingPlace: 'n1' }))
  await page.settle(() => store.set({ choosingPlace: null }))
  expect(page.tagged('textarea')).toHaveLength(1)
})

it.each([
  ['someone else begins, their words as they were', false, '夜里的灯塔', 'n1'],
  ['they begin, as what they wrote is being made', true, null, null],
])('a picture being written keeps its field open through a run only where %s', async (_, own, words, openCard) => {
  // A field leaving with unsent words saves them, even when it leaves as the test ends.
  vi.spyOn(api, 'execute').mockResolvedValueOnce({ ok: true, rev: 0, result: null })
  const store = storeWith(picture({ results: [] }))
  const page = mount(soloCard(store))
  await page.settle()
  await page.type('描述你想要的画面，回车生成', '夜里的灯塔')
  const run: RunState = { node: 'n1', state: 'queued', kind: 'generate' }
  await page.settle(() => store.set({ runs: new Map([['n1', run]]), ordered: own ? ['n1'] : [] }))
  await page.settle()
  const field = page.tagged('textarea').length ? page.valueOf('描述你想要的画面，回车生成') : null
  expect({ field, openCard: store.state.openCard }).toEqual({ field: words, openCard })
  await page.settle(() => page.show(null))
})

it('after a refusal before queueing, a collaborator starting the corrected picture leaves the prompt being written open', async () => {
  vi.spyOn(api, 'execute').mockResolvedValueOnce({ ok: true, rev: 0, result: null })
  const store = storeWith(picture({ results: [] }))
  const refused: RunState = { node: 'n1', state: 'failed', kind: 'generate', message: '参考图还没有结果' }
  store.set({ ordered: ['n1'] })
  store.pushed({ runs: new Map([['n1', refused]]) })
  // Correcting the input dismisses the failure.
  store.pushed({ runs: new Map() })
  const page = mount(soloCard(store))
  await page.settle()
  const field = '描述你想要的画面，回车生成'
  await page.type(field, '雾中的渡轮')
  await page.settle(() => store.pushed({ runs: new Map([['n1', waits]]) }))
  expect(page.valueOf(field)).toBe('雾中的渡轮')
  await page.settle(() => page.show(null))
})

it.each<[string, Partial<Recipe>, string, string[], RunState?]>([
  ['as a new picture starts', {}, '', []],
  ['at another 质量', { tier: 'high' }, '', ['质量']],
  // 再来 2 张 says the 数量 while nothing has changed; 重新生成 does not.
  ['of two pictures', { count: 2 }, '', []],
  ['of two pictures, changed since', { count: 2, prompt: '海' }, 'stale-recipe', ['数量']],
  // 重试 2 张 says it too.
  ['of two pictures that failed', { count: 2 }, '', [], { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' }],
])(
  'the closed card of a picture set %s has a tag for each of 质量 and 数量 that differs and is not said',
  async (_, change, stale, tags, run) => {
    const info = { ...backend, models: [{ ...backend.models[0], tiers: ['fast', 'high'] }] }
    const store = storeWith(picture({ recipe: { ...recipe, tier: 'fast', ...change } }), run ? [run] : [], undefined, info)
    store.set({ settings: { ...store.state.settings, tier: 'fast' } })
    const page = mount(soloCard(store, stale ? { freshness: 'stale-recipe' } : {}))
    await page.settle()
    expect(page.tagged('span').flatMap((a) => (a.class === 'card2d-tag' ? [a['data-tip']] : []))).toEqual(tags)
  },
)

it.each<[string, object, string | null]>([
  ['what a platform charges', { cost: { amount: 0.4, currency: 'USD' } }, 'US$0.40'],
  ['no time of a run that costs nothing', { seconds: 20 }, null],
])('a closed card says beside its run button %s', async (_, answer, said) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, ...answer })
  const info = said ? { ...backend, backends: [{ ...backend.backends[0], cloud: true }] } : backend
  const page = mount(soloCard(storeWith(picture(), [], undefined, info)))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(/US\$0\.40|约 \d+ 秒/.exec(page.text())?.[0] ?? null).toBe(said)
})

it.each<[string, Scope[], string[]]>([
  ['a page that may only look greys its run button in place, saying why', ['view'], ['仅查看']],
  ['a page that may run has none greyed', ['view', 'edit', 'run'], []],
])('the one picture selected on %s', async (_, scopes, greyed) => {
  const page = mount(soloCard(storeWith(picture(), [], scopes)))
  await page.settle()
  const run = page.tagged('button').filter((b) => b.class === 'card2d-run unavailable' && b['aria-disabled'] === 'true')
  expect(run.map((b) => b['data-tip'])).toEqual(greyed)
})

it('a card times the copies on the chosen engine, and drops the measured estimate when its history is cleared', async () => {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const device = { index: 0, name: 'GPU A', totalBytes: 8 * 2 ** 30 }
  const work = workload(recipe, [])
  const sample = { at: 1, model: 'm', name: 'SDXL', build: 'build', gpu: device.name, totalBytes: device.totalBytes, work, seconds: 7 }
  const engine = { ...backend.backends[0], name: '引擎 A', local: true, build: sample.build }
  const info = { ...backend, backends: [{ ...engine, history: [sample] }] }
  const store = storeWith(picture({ recipe: { ...recipe, count: 2 } }), [], undefined, info)
  store.set({ gpu: { ...store.state.gpu, devices: [device] } })
  vi.spyOn(api, 'check').mockResolvedValueOnce({ ok: true, seconds: 7 }).mockResolvedValue({ ok: true, seconds: 30 })
  const page = mount(opened(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  const tip = () => page.tagged('button').find((b) => b.class === 'card2d-run')?.['data-tip']
  expect(page.text()).toContain('约 14 秒')
  expect(tip()).toContain('引擎 A · 本机实测 · 1 次')
  const current = store.state.backend.backends[0]!
  await page.settle(() => store.set({ backend: { ...store.state.backend, backends: [{ ...current, history: [] }] } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(tip()).toContain('约 60 秒')
  expect(page.text()).not.toContain('约 14 秒')
})

it('a card’s controls show their tips in the app’s style, none in the browser’s', async () => {
  const page = mount(opened(storeWith()))
  await page.settle()
  const controls = page.tagged('button')
  expect(controls.filter((a) => a.title !== undefined)).toEqual([])
  expect(controls.map((a) => a['data-tip'])).toEqual(
    expect.arrayContaining([expect.stringMatching(/^模型：/), expect.stringMatching(/^尺寸 /)]),
  )
})

it.each<[string, RunState[], () => (page: ReturnType<typeof mount>) => Promise<unknown>]>([
  ['its run button', [], () => (page) => page.fire('click', 'card2d-run')],
  ['Enter in its prompt', [], () => writesAndEnters],
  // A failed generation's 重试 is the run button of the one card selected.
  ['重试', [{ node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' }], () => (page) => page.fire('click', 'card2d-run')],
])('a model offered in two places and not told where it runs opens the 运行于 chooser from %s instead of running', async (_, runs, how) => {
  actions.run.mockClear()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  // An open menu fits itself into the window and closes on Escape.
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 900)
  const two = {
    ...backend,
    models: [...backend.models, { ...backend.models[0], backend: 'c' }],
    backends: [...backend.backends, { ...backend.backends[0], id: 'c', name: '机房' }],
  }
  const page = mount(soloCard(storeWith(picture(), runs, undefined, two)))
  await page.settle()
  await how()(page)
  await page.settle()
  const chooser = page.tagged('button').find((b) => String(b['aria-expanded']) === 'true')
  expect({ chooser: chooser?.['data-tip'], ran: actions.run.mock.calls }).toEqual({ chooser: '未选择运行位置', ran: [] })
})

const failed: RunState[] = [{ node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' }]
it.each<[string, RunState[], Partial<ComponentProps<typeof PictureCard>>, () => (page: ReturnType<typeof mount>) => Promise<unknown>]>([
  ['its run button', [], { selected: true, solo: true }, () => (page) => page.fire('click', 'card2d-run')],
  ['Enter in its prompt', [], { selected: true, solo: true }, () => writesAndEnters],
  ['重试, its run button', failed, { selected: true, solo: true }, () => (page) => page.fire('click', 'card2d-run')],
  // Its run button and the menu with it show only on the one card selected, which 重试 does not make it.
  ['重试 on a card selected with others', failed, { selected: true }, () => (page) => page.fire('click', 'card2d-retry')],
])('a picture whose model nothing here offers opens its 缺 1 项 menu from %s instead of running', async (_, runs, props, how) => {
  actions.run.mockClear()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 900)
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, model: 'gone' } }), runs), props))
  await page.settle()
  await how()(page)
  await page.settle()
  const menu = page.tagged('button').find((b) => String(b['aria-expanded']) === 'true')
  expect({ menu: menu?.['data-tip'], ran: actions.run.mock.calls }).toEqual({ menu: '缺少的模型和插件', ran: [] })
})

/** `backend` with its one engine not running, so nothing at all can run. */
const nothingRuns = { ...backend, backends: [{ ...backend.backends[0], plugin: 'p', ready: false }] }

it('a picture whose engine is not there while nothing can run opens the ways to start from its run button, sending the person nowhere', async () => {
  actions.run.mockClear()
  vi.spyOn(api, 'firstRun').mockReturnValue(new Promise(() => undefined))
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  const store = storeWith(picture(), [], undefined, nothingRuns)
  // The ways read the machine's runtimes and downloads.
  store.set({ envs: [], downloads: { downloads: [] } as never })
  const page = mount(soloCard(store))
  await page.settle()
  const place = store.state.place
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect({
    ways: ['这台电脑', '云端平台'].map((w) => page.headings().includes(w)),
    place: store.state.place,
    ran: actions.run.mock.calls,
  }).toEqual({
    ways: [true, true],
    place,
    ran: [],
  })
})

it('a card of the sample board says nothing of what it lacks while nothing can run, until it is run, which opens its 缺 1 项 menu', async () => {
  actions.run.mockClear()
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  const store = storeWith(picture({ recipe: { ...recipe, model: 'gone' } }), [], undefined, nothingRuns)
  store.set({ quietSample: true })
  const page = mount(soloCard(store))
  await page.settle()
  const before = page.text().includes('缺 1 项')
  await page.fire('click', 'card2d-run')
  await page.settle()
  const menu = page.tagged('button').find((b) => String(b['aria-expanded']) === 'true')
  expect({ before, menu: menu?.['data-tip'], quiet: store.state.quietSample, ran: actions.run.mock.calls }).toEqual({
    before: false,
    menu: '缺少的模型和插件',
    quiet: false,
    ran: [],
  })
})

it('a picture at a 质量 its model has none of says so on its run button, which offers the highest the model has instead of running', async () => {
  // An open menu fits itself into the window and closes on Escape.
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  actions.run.mockClear()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  // A bf16 MOSS model saved at 高, opened on a card that runs it at 最高 alone; another backend, which it does not run
  // on, lists it at 极速.
  const listed = (at: string, tier: string) => ({ ...backend.models[0], backend: at, tiers: [tier] })
  const alone = { ...backend, models: [listed('b', 'reference'), listed('c', 'turbo')], runsOn: { m: 'b' } }
  const store = storeWith(picture({ recipe: { ...recipe, tier: 'high' } }), [], undefined, alone)
  const page = mount(soloCard(store))
  await page.settle()
  const tip = '不支持：SDXL 没有质量「高」'
  const said = page.tagged('button').flatMap((b) => (b['data-tip'] === tip ? [b.class] : []))
  await page.fire('click', 'card2d-run')
  await page.settle()
  const clicked = execute.mock.calls.length
  const ways = page.text().match(/改为.{1,2}质量/g)
  await page.click('改为最高质量')
  expect({ said, clicked, ways, chosen: store.state.choosingModel, ran: actions.run.mock.calls, sent: commandsOf(execute) }).toEqual({
    said: ['card2d-run'],
    clicked: 0,
    ways: ['改为最高质量'],
    chosen: null,
    ran: [],
    sent: [{ command: 'image.setRecipe', args: { id: 'n1', recipe: { tier: 'reference' } } }],
  })
})

it.each<[string, () => (page: ReturnType<typeof mount>) => Promise<unknown>]>([
  ['its run button', () => (page) => page.fire('click', 'card2d-run')],
  ['Enter in its prompt', () => writesAndEnters],
])('a picture with no prompt asks for one from %s and queues no run', async (_, how) => {
  actions.run.mockClear()
  actions.askPrompt.mockClear()
  const page = mount(opened(storeWith(picture({ recipe: { ...recipe, prompt: ' ' } }))))
  await page.settle()
  await how()(page)
  await page.settle()
  expect({ asked: actions.askPrompt.mock.calls, ran: actions.run.mock.calls }).toEqual({ asked: [['n1']], ran: [] })
})

/** What model `m` takes as a workflow that marks no prompt does: only a size. */
const sizeOnly = { ...backend, models: [{ ...backend.models[0], takes: ['size'] }] }

it.each<[string, Partial<ComponentProps<typeof PictureCard>>]>([
  ['selected alone', { selected: true, solo: true }],
  ['not selected', {}],
])('a picture whose model takes no prompt shows none, %s', async (_, props) => {
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, prompt: '' } }), [], undefined, sizeOnly), props))
  await page.settle()
  expect({ field: page.tagged('textarea').length, none: page.text().includes('无提示词') }).toEqual({ field: 0, none: false })
})

it('a picture whose model takes no prompt runs from its run button without asking for one', async () => {
  actions.run.mockClear()
  actions.askPrompt.mockClear()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, prompt: '' } }), [], undefined, sizeOnly)))
  await page.settle()
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect({ asked: actions.askPrompt.mock.calls, ran: actions.run.mock.calls }).toEqual({ asked: [], ran: [['n1']] })
})

it('a check that fails while the engines start reads as that, and leaves the picture to be run, which waits for them', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockRejectedValue(new Error('正在启动引擎'))
  actions.run.mockClear()
  const page = mount(
    soloCard(storeWith(picture({ recipe: { ...recipe, prompt: '海边的灯塔' } }), [], undefined, { ...backend, starting: true })),
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.tagged('button').find((a) => a.class === 'card2d-run')?.['data-tip']).toBe('未启动：正在启动引擎')
  await page.fire('click', 'card2d-run')
  expect(actions.run).toHaveBeenCalledWith('n1')
})

it.each([
  ['the kernel’s own words where it has some', '插件「云平台」已停用', '未能预检：插件「云平台」已停用'],
  ['no raw exception', 'ECONNRESET /private/file', '未能完成生成前检查，请检查引擎或平台连接。仍可尝试生成。'],
])('tells a lost check apart from a refusal and leaves generation on, with %s', async (_, message, tip) => {
  actions.run.mockClear()
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockRejectedValue(new Error(message))
  const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, prompt: '海边的灯塔' } }))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  expect(page.text()).toContain('未能预检')
  expect(page.text()).not.toContain('无法生成')
  expect(run?.['data-tip']).toBe(tip)
  await page.fire('click', 'card2d-run')
  expect(actions.run).toHaveBeenCalledWith('n1')
})

const refusal = { ok: false, reason: '输入「海」还没有图片' }
const refused = { warned: true, tip: '无法生成：输入「海」还没有图片' }
it.each<[string, string, JobCheck, { warned: boolean; tip: string }]>([
  ['with no prompt is no refusal: it asks for one once pressed', ' ', { ok: true }, { warned: false, tip: '再来一张' }],
  ['a backend refuses says 无法生成, and why in its tip', '海边的灯塔', refusal, refused],
  ['a backend refuses says so before it has a prompt', ' ', refusal, refused],
])('the run button of a picture %s', async (_, prompt, answer, said) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue(answer)
  const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, prompt } }))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  expect({ warned: page.text().includes('无法生成'), tip: String(run?.['data-tip']).split('，')[0]?.trim() }).toEqual(said)
})

it.each<[string, Partial<OpenRequest>, string, string[]]>([
  [
    'lost waits for that again, whatever keeps it from running now',
    { status: 'lost', reconnects: true },
    '重新连接：继续等待已提交的任务，不会再次计费 ',
    ['r1'],
  ],
  [
    'lost says that it makes what the picture asked for then, once that changed',
    { status: 'lost', reconnects: true, outdated: true },
    '重新连接：继续等待已提交的任务，不会再次计费，结果按提交时的提示词生成 ',
    ['r1'],
  ],
  ['may never have got orders another, once it can run', { status: 'unknown' }, '', []],
])('the run button of a picture whose last run ended on a job its platform %s', async (_, request, tip, waited) => {
  actions.run.mockClear()
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined as never)
  reconnect.mockClear()
  const ended: RunState = { node: 'n1', state: 'failed', kind: 'generate', message: '连接中断', interrupted: true, request: 'r1' }
  const store = storeWith(picture({ recipe: { ...recipe, model: 'gone' } }), [ended])
  store.set({ openRequests: [{ id: 'r1', title: '生成', node: 'n1', kind: 'generate', at: 1, status: 'lost', ...request }] })
  const page = mount(soloCard(store))
  await page.settle()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  await page.fire('click', 'card2d-run')
  expect(page.text()).toContain(waited.length ? '重新连接' : '重新生成')
  expect(run?.['data-tip']).toContain(tip)
  expect({ waited: reconnect.mock.calls.flat(), ran: actions.run.mock.calls }).toEqual({ waited, ran: [] })
})

it('the run button of a picture whose last run made three of its four makes the one left, at the price of one', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: { amount: 0.1, currency: 'CNY' } })
  const message = '已生成 3 张，第 4 张未生成'
  const ended: RunState = { node: 'n1', state: 'failed', kind: 'generate', message, interrupted: true, partial: { made: 3, of: 4 } }
  const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, prompt: '海边的灯塔', count: 4 } }), [ended])))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  expect(run?.['data-tip']).toMatch(/^重试 1 张：只生成剩余的 1 张/)
  expect(page.text()).toContain('¥0.10')
})

it('the run button of a picture whose platform charged for a result it no longer has makes it anew, and says that costs again', async () => {
  const message = '任务已完成并计费，但结果已过期，无法取回'
  const page = mount(soloCard(storeWith(picture(), [{ node: 'n1', state: 'failed', kind: 'generate', code: 'expired', message }])))
  await page.settle()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  expect(run?.['data-tip']).toMatch(/^重新生成：提交新的任务，会再次计费/)
})

it.each<[string, RunState[], boolean]>([
  ['not made yet is written in the picture’s place', [], true],
  ['waiting shows its place in the queue there instead', [{ node: 'n1', state: 'queued', kind: 'generate' }], false],
  [
    'under way shows its progress there instead',
    [{ node: 'n1', state: 'running', kind: 'generate', progress: 0.07, phase: '采样' }],
    false,
  ],
])('a picture %s', async (_, runs, empty) => {
  const page = mount(soloCard(storeWith(picture({ results: [] }), runs)))
  await page.settle()
  expect(page.tagged('div').some((s) => s.class === 'card2d-body in-place')).toBe(empty)
})

it.each([
  ['adding up their prices', true, '¥0.20'],
  ['saying 价格未知 for one that tells none', false, '¥0.10 + 价格未知'],
])(
  'a card’s run button estimates its run with the other models its bar picked, as its run makes it with them too, %s',
  async (_, told, said) => {
    vi.useFakeTimers()
    const cost = { amount: 0.1, currency: 'CNY' }
    vi.spyOn(api, 'check').mockImplementation(async (_id, other) => ({ ok: true, ...((told || !other) && { cost }) }))
    const both = {
      ...backend,
      models: [...backend.models, { ...backend.models[0], id: 'm2', name: 'Flux' }],
      backends: [{ ...backend.backends[0], cloud: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } }],
    }
    const page = mount(soloCard(storeWith(picture(), [], undefined, both), { also: [{ model: 'm2', tier: '' }] }))
    await page.settle(() => vi.advanceTimersByTime(400))
    vi.useRealTimers()
    expect(page.text()).toContain(said)
  },
)

it('a card’s run button adds what its edit steps that are on cost up to the first that cannot run, as its run runs them after', async () => {
  vi.useFakeTimers()
  const yuan = (amount: number) => ({ amount, currency: 'CNY' })
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: yuan(0.1) })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([
    { id: 's1', costs: [yuan(0.5)] },
    { id: 'off', costs: [yuan(0.3)] },
    { id: 's2', costs: [yuan(0.7)], blocker: '尚未涂抹需要重绘的区域' },
    { id: 's3', costs: [yuan(0.9)] },
  ])
  const steps = [step('s1'), { ...step('off'), on: false }, step('s2'), step('s3')]
  const page = mount(soloCard(storeWith(picture({ steps }))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain('¥0.60')
})

it.each<[string, StepCheck['costs'][number] | undefined, boolean, string]>([
  ['alone beside a picture made for nothing', undefined, true, '价格未知'],
  ['beside what the picture costs', { amount: 0.1, currency: 'CNY' }, true, '¥0.10 + 价格未知'],
  ['not at all when the step is off', { amount: 0.1, currency: 'CNY' }, false, '¥0.10'],
])('a card’s run button says 价格未知 for an edit step on a platform that tells no price, %s', async (_, cost, on, said) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 20, ...(cost && { cost }) })
  const unpriced = [{ task: 'remove-background', on: 'fal', model: 'birefnet', platform: 'fal' }]
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [], unpriced }])
  const page = mount(soloCard(storeWith(picture({ steps: [{ ...step('s1'), on }] }))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  expect({
    face: page.tagged('span').some((a) => a.class === 'card2d-estimate') && page.text().includes(said),
    tip: String(run?.['data-tip']).trim(),
  }).toEqual({ face: true, tip: `再来一张${on ? '：包含 1 个编辑步骤' : ''}，预计约 20 秒，${said}` })
})

it.each<[string, Partial<ImageParams>]>([
  ['a card', { recipe: { ...recipe, count: 2 } }],
  ['a new card', { results: [] }],
])('%s as wide as a new one shows beside its run button what a platform charges', async (_, params) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: { amount: 0.4, currency: 'USD' } })
  const cloud = { ...backend, backends: [{ ...backend.backends[0], cloud: true }] }
  const page = mount(opened(storeWith(picture(params), [], undefined, cloud), { rect: { x: 0, y: 0, w: 320, h: 240 } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain(params.results ? 'US$0.40' : 'US$0.80')
})

it('a card whose edit steps changed the shape of its picture says the shape it shows', async () => {
  const cropped = {
    asset: `${'b'.repeat(64)}.png`,
    width: 512,
    height: 512,
    made: { input: ASSET, step: { kind: step('s1').kind, version: 1, settings: {} } },
  }
  const page = mount(
    opened(storeWith(picture({ steps: [step('s1')], outputs: { s1: cropped }, results: [{ ...result, width: 912, height: 512 }] })), {
      rect: { x: 0, y: 0, w: 480, h: 480 },
    }),
  )
  await page.settle()
  expect(page.text()).toContain('1:1')
  expect(page.tagged('button').map((b) => b['data-tip'])).toContainEqual(expect.stringContaining('编辑后 1:1，生成尺寸 512 × 512'))
})

it('a card made larger prices its edit steps on the picture its run button makes, and a card that was not on the one it has', async () => {
  vi.useFakeTimers()
  const usd = (amount: number) => [{ amount, currency: 'USD' }]
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  vi.spyOn(api, 'checkSteps').mockImplementation(async (_, options) => [{ id: 's1', costs: usd(options?.anew ? 0.16 : 0.04) }])
  const made = { ...result, made: { recipe, inputs: [], seed: 1 } } as never
  const said = async (width: number) => {
    const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, width }, results: [made], steps: [step('s1')] }))))
    await page.settle(() => vi.advanceTimersByTime(400))
    return /US\$[\d.]+/.exec(page.text())?.[0]
  }
  const prices = [await said(recipe.width), await said(recipe.width * 2)]
  vi.useRealTimers()
  expect(prices).toEqual(['US$0.04', 'US$0.16'])
})

it.each<[string, object, string]>([
  ['adds its time to the picture’s', {}, '再来一张：包含 1 个编辑步骤，预计约 40 秒'],
  [
    'names it where the run stops, timing the picture alone, when it cannot run',
    { blocker: '显存不足：1792×2304 超过 4 MP', cause: 'refused' },
    '再来一张：包含 1 个编辑步骤，预计约 20 秒；「放大」不支持：显存不足，1792×2304 超过 4 MP',
  ],
])('a card’s run tip, with an edit step of 20 seconds on, %s', async (_, blocked, tip) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 20 })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [], seconds: 20, ...blocked }])
  const store = storeWith(picture({ steps: [{ ...step('s1'), kind: 'test.steps:upscale' }] }))
  const upscale = { kind: 'editSteps', plugin: 'test.steps', id: 'upscale', enabled: true, data: { name: '放大' } }
  store.set({ contributions: { entries: [upscale] } as unknown as Session['contributions'] })
  const page = mount(soloCard(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(String(page.tagged('button').find((a) => a.class === 'card2d-run')?.['data-tip']).trim()).toBe(tip)
})

it.each<[string, number | null, string]>([
  [
    'a new seed for every run times its edit step too, which the new picture puts out of date',
    null,
    '再来一张：包含 1 个编辑步骤，预计约 40 秒',
  ],
  ['a fixed seed, which makes the same picture again, times only the picture, as its step stays current', 314, '再来一张，预计约 20 秒'],
])('a card whose edit step is current, with %s', async (_, seed, tip) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 20 })
  // On the picture it has, the steps after it are checked on what it made, which a new picture has it make again.
  vi.spyOn(api, 'checkSteps').mockImplementation(async (_, options) => [{ id: 's1', costs: [], seconds: options?.anew ? 20 : 5 }])
  const fixed = { ...recipe, seed }
  const removed = step('s1')
  const output = { asset: `${'b'.repeat(64)}.png`, width: 512, height: 384, made: { input: ASSET, step: callOf(removed), seed: 1 } }
  const made = { ...result, made: { recipe: fixed, inputs: [], seed: 314 } }
  const node = picture({ recipe: fixed, results: [made], steps: [removed], outputs: { s1: output } } as unknown as Partial<ImageParams>)
  const page = mount(soloCard(storeWith(node)))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(String(page.tagged('button').find((a) => a.class === 'card2d-run')?.['data-tip']).trim()).toBe(tip)
})

it('重新生成 with a fixed seed agrees to pay only for the edit steps its button counts, not for a current one', async () => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  const shown = { 'instruct-edit': fal }
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost })
  vi.spyOn(api, 'checkSteps').mockResolvedValue(['s1', 's2'].map((id) => ({ id, costs: [cost], shown })))
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const fixed = { ...recipe, seed: 314 }
  const steps = [step('s1'), step('s2')]
  const output = { asset: `${'b'.repeat(64)}.png`, width: 512, height: 384, made: { input: ASSET, step: callOf(step('s1')), seed: 1 } }
  const made = { ...result, made: { recipe: fixed, inputs: [], seed: 314 } }
  const node = picture({ recipe: fixed, results: [made], steps, outputs: { s1: output } } as unknown as Partial<ImageParams>)
  const store = caughtUp(storeWith(node))
  const page = mount(soloCard(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  await react(() => act.run(store, ['n1']))
  const agreed = started.mock.calls.map(([, options]) => options?.shown?.['n1'])
  expect({ said: page.text().includes('US$0.08'), agreed }).toEqual({ said: true, agreed: [{ s2: { places: shown, cost: [cost] } }] })
})

it('Enter in the prompt agrees to the price its run button said, not to a higher one that comes in while a mask is stored', async () => {
  vi.useFakeTimers()
  const usd = (amount: number) => ({ amount, currency: 'USD' })
  const paid = (amount: number) => [{ id: 's1', costs: [usd(amount)], shown: { 'instruct-edit': fal } }]
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost: usd(0.04) })
  const checked = vi.spyOn(api, 'checkSteps').mockResolvedValue(paid(0.04))
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const stored = Promise.withResolvers<void>()
  void endsInEdit({ name: '局部重绘', card: 'n1', place: 'x', store: () => stored.promise })
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const store = caughtUp(storeWith(picture({ results: [], steps: [step('s1')] })))
  const page = mount(soloCard(store, { actions: { ...actions, run: (id) => void act.run(store, [id]) } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  await page.type('描述你想要的画面，回车生成', '江上的渡轮')
  await page.press('描述你想要的画面，回车生成', 'Enter')
  checked.mockResolvedValue(paid(0.16))
  const models = store.state.backend.models.map((m) => ({ ...m, prices: [{ ...usd(1), tier: '', per: 'hour' as const }] }))
  await page.settle(() => store.set({ backend: { ...store.state.backend, models } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.text().includes('US$0.20')
  await page.settle(() => stored.resolve())
  await page.settle()
  const agreed = started.mock.calls.map(([, options]) => options?.shown?.['n1']?.['s1']?.cost)
  expect({ said, agreed }).toEqual({ said: true, agreed: [[usd(0.04)]] })
})

it('a card’s run button agrees to no price of an edit step after one that cannot run, though that one is turned off before the press', async () => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  const shown = { 'instruct-edit': fal }
  const checks = ['s1', 's2', 's3'].map((id) => ({ id, costs: [cost], shown }))
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost })
  vi.spyOn(api, 'checkSteps').mockResolvedValue(checks.map((c) => (c.id === 's2' ? { ...c, blocker: '显存不足' } : c)))
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const at = (on: boolean) => picture({ results: [], steps: [step('s1'), { ...step('s2'), on }, step('s3')] })
  const store = caughtUp(storeWith(at(true)))
  const page = mount(soloCard(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.text().includes('US$0.08')
  await react(() => act.run(store, ['n1']))
  await page.settle(() => store.set({ doc: { ...store.state.doc, nodes: { n1: at(false) } } }))
  await react(() => act.run(store, ['n1']))
  const agreed = started.mock.calls.map(([, options]) => Object.keys(options?.shown?.['n1'] ?? {}))
  expect({ said, agreed }).toEqual({ said: true, agreed: [['s1'], []] })
})

const never = <T,>() => new Promise<T>(() => undefined)
it.each<[string, { check?: () => Promise<JobCheck>; steps?: () => Promise<StepCheck[]> }]>([
  ['the picture’s own check has not answered, though its steps’ have', { check: never }],
  ['its steps’ checks have not answered, though the picture’s own has', { steps: never }],
  ['its check could not be made', { check: async () => Promise.reject(new Error('fetch failed')) }],
])('a card’s run button names no price, and a press of it carries none, while %s', async (_, { check, steps }) => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  vi.spyOn(api, 'check').mockImplementation(check ?? (async () => ({ ok: true, cost })))
  vi.spyOn(api, 'checkSteps').mockImplementation(steps ?? (async () => [{ id: 's1', costs: [cost], shown: { 'instruct-edit': fal } }]))
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const store = caughtUp(storeWith(picture({ results: [], steps: [step('s1')] })))
  const page = mount(soloCard(store, { actions: { ...actions, run: (id) => void act.run(store, [id]) } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.text().includes('US$')
  await page.press('描述你想要的画面，回车生成', 'Enter')
  await page.settle()
  expect({ said, started: started.mock.calls }).toEqual({ said: false, started: [[['n1'], undefined]] })
})

it('an existing card warns before Enter, hides the old translation and still lets the person run the new original', async () => {
  const execute = vi.spyOn(api, 'execute').mockClear().mockResolvedValue({ ok: true, rev: 1, result: null })
  const info = { ...backend, models: backend.models.map((m) => ({ ...m, promptLanguages: ['en'] })) }
  const english = [{ of: '灯塔', text: 'a lighthouse' }]
  const store = storeWith(picture({ results: [], recipe: { ...recipe, prompt: '灯塔', english } }), [], undefined, info)
  const run = vi.fn()
  const page = mount(soloCard(store, { actions: { ...actions, run } }))
  expect(page.text()).toContain('a lighthouse')
  const field = '描述你想要的画面，回车生成'
  await page.type(field, 'a pier')
  expect(page.text()).not.toContain('看不懂中文提示词')
  await page.type(field, '码头')
  expect(page.text()).toContain('SDXL 看不懂中文提示词')
  expect(page.text()).not.toContain('a lighthouse')
  expect(execute).not.toHaveBeenCalled()
  await page.press(field, 'Enter')
  expect(run).toHaveBeenCalledExactlyOnceWith('n1')
  expect(commandsOf(execute)).toMatchObject([{ command: 'image.setRecipe', args: { recipe: { prompt: '码头' } } }])
})

it('a card with no words yet names its price, so typing them and Enter makes it at that', async () => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost })
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const store = caughtUp(storeWith(picture({ recipe: { ...recipe, prompt: '' }, results: [] })))
  const page = mount(soloCard(store, { actions: { ...actions, run: (id) => void act.run(store, [id]) } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const said = page.text().includes('US$0.04')
  await page.type('描述你想要的画面，回车生成', '江上的渡轮')
  await page.press('描述你想要的画面，回车生成', 'Enter')
  await page.settle()
  expect({ said, started: started.mock.calls }).toEqual({ said: true, started: [[['n1'], { prices: { n1: { cost } } }]] })
})

it.each<[string, number | null, boolean, string]>([
  ['a new seed for every run counts its edit step in its passes and its time', null, true, '30'],
  ['a fixed seed counts only the picture, as its step stays current and does not run', 314, false, '10'],
])('a card making its picture again, whose edit step is current, with %s', async (_, seed, passes, eta) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [], seconds: 20 }])
  const fixed = { ...recipe, seed }
  const removed = step('s1')
  const output = { asset: `${'b'.repeat(64)}.png`, width: 512, height: 384, made: { input: ASSET, step: callOf(removed), seed: 1 } }
  const made = { ...result, made: { recipe: fixed, inputs: [], seed: 314 } }
  const node = picture({ recipe: fixed, results: [made], steps: [removed], outputs: { s1: output } } as unknown as Partial<ImageParams>)
  const run: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.5, phase: '采样', etaSeconds: 10 }
  const page = mount(card(storeWith(node, [run])))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect({ passes: page.text().includes('采样 1/2'), eta: /约 (\d+) 秒/.exec(page.text())?.[1] }).toEqual({ passes, eta })
})

it('the card of the picture selected that stopped for several offers to go on with all, each at its price, beside its own run button', async () => {
  const usd = (amount: number) => ({ cost: { amount, currency: 'USD' } })
  const started = vi.spyOn(api, 'run').mockResolvedValue({})
  const [one, other] = [picture({ results: [] }), { ...picture({ results: [] }), id: 'n2' }]
  const retry = { ...usd(1.6), places: {}, all: { n1: usd(0.16), n2: usd(1.44) } }
  const message = '3 张未生成，共约 US$1.60。运行前显示的是 US$0.48'
  const store = caughtUp(storeWith(one, [{ node: 'n1', state: 'failed', kind: 'generate', message, retry }]))
  store.set({ doc: { ...store.state.doc, nodes: { n1: one, n2: other } } })
  const page = mount(soloCard(store))
  await page.settle()
  await page.click('全部重试 · US$1.60')
  await page.settle()
  expect(started.mock.calls).toEqual([[['n1', 'n2'], { prices: { n1: usd(0.16), n2: usd(1.44) } }]])
})

it('a card making 3 pictures that an edit step comes after says ×3 while it makes them', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [] }])
  const run: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.33 }
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, count: 3 }, steps: [step('s1')] }), [run])))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(/生成中 1\/2(×\d)?33%/.exec(page.text())?.[1] ?? null).toBe('×3')
})

it('a card’s run button estimates the time of every picture its run makes, one after another, in its tip as well', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, seconds: 20 })
  const page = mount(opened(storeWith(picture({ recipe: { ...recipe, count: 3 } }))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  const run = page.tagged('button').find((a) => a.class === 'card2d-run')
  // A tight row hides the estimate on the button, which the tip still says.
  expect({ shown: page.text().includes('约 60 秒'), tip: String(run?.['data-tip']).startsWith('再来 3 张，预计约 60 秒') }).toEqual({
    shown: true,
    tip: true,
  })
})

it.each<[string, Partial<Recipe>, string]>([
  ['1 picture', { count: 1 }, '再来一张'],
  ['3 pictures', { count: 3 }, '再来 3 张'],
  ['2 clips of video', { count: 2, output: 'video' }, '再来 2 段'],
  ['a recording', { count: 1, output: 'audio' }, '再来一段'],
])('a card whose result matches its recipe, which makes %s a run, says it adds that many on its run button', async (_, change, label) => {
  const own = { ...recipe, ...change }
  const clip =
    own.output === 'image' ? {} : { kind: own.output, asset: `${'c'.repeat(64)}.${own.output === 'video' ? 'mp4' : 'wav'}`, duration: 5 }
  const page = mount(soloCard(storeWith(picture({ recipe: own, results: [{ ...result, ...clip, made: { ...made(), recipe: own } }] }))))
  await page.settle()
  expect(page.said().some((b) => b.startsWith(label))).toBe(true)
})

it.each<[string, RunState[], string, string | null]>([
  [
    'behind a run that says its time left',
    [{ node: 'n0', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 12.2 }],
    '2',
    '约 13 秒后开始',
  ],
  [
    'behind a run that says no time left, of a model with no usual time',
    [{ node: 'n0', state: 'running', kind: 'generate', progress: 0.5 }],
    '2',
    null,
  ],
  ['first in line', [], '1', '即将开始'],
])('a card waiting %s says its place in the queue, and when it starts where that is known', async (_, ahead, place, starts) => {
  const page = mount(card(storeWith(picture(), [...ahead, { node: 'n1', state: 'queued', kind: 'generate' }])))
  await page.settle()
  expect({
    place: page.text().includes(`排队中第 ${place} 位`),
    // A round badge reads as a count, the ×N of a run that makes several.
    counted: page.tagged('span').some((a) => a.class?.startsWith('ui-count')),
    starts: /约 \d+ 秒后开始|即将开始/.exec(page.text())?.[0] ?? null,
  }).toEqual({ place: true, counted: false, starts })
})

it.each([
  [3, '×3'],
  [1, null],
])('a card whose run of %i pictures is under way says how many beside what it does: %s', async (count, times) => {
  const run: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.33 }
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, count } }), [run])))
  await page.settle()
  expect(/生成中(×\d)?33%/.exec(page.text())?.[1] ?? null).toBe(times)
})

it.each<[string, RunState]>([
  ['on its first step', { node: 'n1', state: 'running', kind: 'steps', progress: 0.33, step: { id: 's1', index: 0, count: 1 } }],
  ['before it says which step it is on', { node: 'n1', state: 'running', kind: 'steps', progress: 0.33 }],
])('a card running its edit steps, of a recipe that makes 3, says no ×3 %s, as the steps make no pictures', async (_, run) => {
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, count: 3 }, steps: [step('s1')] }), [run])))
  await page.settle()
  expect({ running: page.text().includes('33%'), times: page.text().includes('×3') }).toEqual({ running: true, times: false })
})

it.each<[string, RunState, string]>([
  ['under way offers to stop it', { node: 'n1', state: 'running', kind: 'generate', progress: 0.2 }, '停止生成'],
  ['waiting offers to take it out of the queue', { node: 'n1', state: 'queued', kind: 'generate' }, '取消排队'],
])('a card whose run is %s, by name, in place of its run button', async (_, run, label) => {
  actions.cancel.mockClear()
  const page = mount(soloCard(storeWith(picture(), [run])))
  await page.settle()
  await page.click(label)
  expect({ run: page.said().some((b) => b.startsWith('再来')), cancelled: actions.cancel.mock.calls }).toEqual({
    run: false,
    cancelled: [['n1']],
  })
})

it('a card’s stop is its run button, worded, in that place, which says 已停止 once the stop has ended the run', async () => {
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const store = storeWith(picture(), [{ node: 'n1', state: 'running', kind: 'generate', progress: 0.9 }])
  const page = mount(soloCard(store, { actions: { ...actions, cancel: (id: string) => act.stopRun(store, id) } }))
  await page.settle()
  const inPlace = () => page.tagged('button').filter((b) => b.class === 'card2d-run').length
  const running = { inPlace: inPlace(), stop: page.said().filter((b) => b === '停止生成').length }
  await page.click('停止生成')
  await page.settle(() => store.set({ runs: new Map() }))
  expect({ running, said: page.text().includes('已停止'), run: page.said().some((b) => b.startsWith('再来')) }).toEqual({
    running: { inPlace: 1, stop: 1 },
    said: true,
    run: false,
  })
})

it('a card whose run is stopping says so, with nothing more to press', async () => {
  const page = mount(soloCard(storeWith(picture(), [{ node: 'n1', state: 'running', kind: 'generate', progress: 0.5, stopping: true }])))
  await page.settle()
  const run = page.tagged('button').filter((b) => b.class === 'card2d-run')
  expect({ said: page.text().includes('正在停止'), pressable: run.some((b) => b.disabled === undefined) }).toEqual({
    said: true,
    pressable: false,
  })
})

it('a card whose engine does not answer the stop says so and restarts the engine at a press', async () => {
  const restarted = vi.spyOn(api, 'restartEngine').mockResolvedValue(undefined)
  const run: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.5, stopping: true, unanswered: true }
  const page = mount(soloCard(storeWith(picture(), [run])))
  await page.settle()
  expect(page.text()).toContain('引擎还没有停止')
  await page.click('重新启动引擎')
  expect(restarted).toHaveBeenCalledOnce()
})

it('cards whose runs the person stopped one after the other each say so in their run button’s place', async () => {
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const store = storeWith(picture(), [
    { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 },
    { node: 'n2', state: 'queued', kind: 'generate' },
  ])
  store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, n2: { ...picture(), id: 'n2' } } } })
  const page = mount(
    <>
      {soloCard(store)}
      {soloCard(store, { id: 'n2' })}
    </>,
  )
  // As each card's stop does.
  act.stopRun(store, 'n1')
  act.stopRun(store, 'n2')
  await page.settle()
  await page.settle(() => store.set({ runs: new Map() }))
  expect(page.text().match(/已停止|已取消/g)).toEqual(['已停止', '已取消'])
})

it('a card whose run has not ended 30 s after its stop shows the run as it is from then on, as the page looks no longer', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const store = storeWith(picture(), [{ node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }])
  const page = mount(soloCard(store, { actions: { ...actions, cancel: (id: string) => act.stopRun(store, id) } }))
  await page.settle()
  await page.click('停止生成')
  await page.settle(() => vi.advanceTimersByTime(30_000))
  await page.settle(() => store.set({ runs: new Map() }))
  vi.useRealTimers()
  expect({ said: page.text().includes('已停止'), run: page.said().some((b) => b.startsWith('再来')) }).toEqual({ said: false, run: true })
})

/** An imported picture, which has no recipe and so no control row, with an edit step to run. */
const imported = { recipe: null, results: [{ asset: ASSET, width: 1600, height: 1200 }], steps: [step('s1')] }
const runningSteps: RunState = { node: 'n1', state: 'running', kind: 'steps', progress: 0.5 }
const generating: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.5 }

it.each<[string, Partial<ImageParams>, RunState, Partial<ComponentProps<typeof PictureCard>>, boolean]>([
  ['an imported picture running its edit steps, the one selected', imported, runningSteps, { selected: true, solo: true }, false],
  ['an imported picture running its edit steps, under the pointer', imported, runningSteps, {}, true],
  ['a picture selected with others, under the pointer', {}, generating, { selected: true }, true],
])('%s, shows no control row but keeps its stop, which says 已停止 once it has ended the run', async (_, params, run, props, hovered) => {
  vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  const store = storeWith(picture(params), [run])
  const page = mount(card(store, { ...props, actions: { ...actions, cancel: (id: string) => act.stopRun(store, id) } }))
  await page.settle()
  if (hovered) await page.fire('pointerover', 'card2d-stack')
  await page.click('停止生成')
  await page.settle(() => store.set({ runs: new Map() }))
  expect(page.text()).toContain('已停止')
})

it.each([
  ['继续 lets it go', '继续', [[['n1']]], []],
  ['取消 cancels it', '取消', [], [['n1']]],
])('a card whose run was held after a restart offers 继续 and 取消: %s', async (_, label, continued, cancelled) => {
  actions.cancel.mockClear()
  const going = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const page = mount(soloCard(storeWith(picture(), [paused])))
  await page.settle()
  await page.click(label)
  expect({ continued: going.mock.calls, cancelled: actions.cancel.mock.calls }).toEqual({ continued, cancelled })
})

it('继续 on a card says what the run costs, which its press and the run key carry where nothing held the run to a price', async () => {
  const going = vi.spyOn(api, 'continueRuns').mockResolvedValue(undefined)
  const price = { cost: { amount: 0.04, currency: 'USD' } }
  const steps = { s: { places: {}, cost: [{ amount: 0.1, currency: 'USD' }] } }
  const store = storeWith(picture(), [{ ...paused, cost: { amount: 0.14, currency: 'USD' }, asks: { price, steps } } as RunState])
  const page = mount(soloCard(store))
  await page.settle()
  expect({ says: page.said().includes('继续US$0.14'), key: drawnCost(store, 'n1') }).toEqual({ says: true, key: { price, steps } })
  await page.click('继续US$0.14')
  expect(going.mock.calls).toEqual([[['n1'], { prices: { n1: price }, shown: { n1: steps } }]])
})

it('a card not selected whose run the app was closed on offers 重新生成 under the pointer', async () => {
  const page = mount(card(storeWith(picture(), [interrupted])))
  await page.settle()
  const offers = () => page.said().includes('重新生成')
  const before = offers()
  await page.fire('pointerover', 'card2d-stack')
  expect([before, offers()]).toEqual([false, true])
})

it.each([
  ['all four', undefined, '重试 4 张'],
  ['the two its last run left', { made: 2, of: 4 }, '重试 2 张'],
])('重试 that makes %s says how many', async (_, partial, says) => {
  const run: RunState = { node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', ...(partial && { partial }) }
  const page = mount(soloCard(storeWith(picture({ recipe: { ...recipe, count: 4 } }), [run])))
  await page.settle()
  expect(page.tagged('button').find((b) => b.class === 'card2d-run')?.['aria-label'] ?? page.text()).toContain(says)
})

it('a failed card, selected or not, says why with 重试 and the kernel’s fixes, each of which it hands to the canvas', async () => {
  actions.run.mockClear()
  actions.fix.mockClear()
  const page = mount(
    card(storeWith(picture(), [{ node: 'n1', state: 'failed', kind: 'generate', message: '显存不足', fixes: [{ label: '降低尺寸' }] }])),
  )
  await page.settle()
  await page.click('重试')
  await page.click('降低尺寸')
  expect({ why: page.text().includes('显存不足'), run: actions.run.mock.calls, fix: actions.fix.mock.calls }).toEqual({
    why: true,
    run: [['n1']],
    fix: [['n1', 0, undefined]],
  })
})

/** `store` with the changes in that the tests before it sent, which a press on edit steps waits for. */
const caughtUp = (store: Store): Store => {
  store.set({ rev: 1 })
  return store
}

const failedAs = (kind: 'generate' | 'steps', until?: string): RunState[] => [
  { node: 'n1', state: 'failed', kind, message: '显存不足', ...(until && { until }) },
]

it.each<[string, RunState[], { steps: string[][]; run: string[][] }]>([
  ['the edit steps alone, never a new picture', failedAs('steps'), { steps: [['n1']], run: [] }],
  ['the edit steps up to the one it was asked to go up to', failedAs('steps', 's1'), { steps: [['n1', 's1']], run: [] }],
  ['the picture, as its run button does', failedAs('generate'), { steps: [], run: [['n1']] }],
])('重试 of a failed run makes again what failed: %s', async (_, failed, made) => {
  actions.run.mockClear()
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined as never)
  const page = mount(card(caughtUp(storeWith(picture(), failed))))
  await page.settle()
  await page.click('重试')
  await page.settle()
  expect({ steps: runSteps.mock.calls, run: actions.run.mock.calls }).toEqual(made)
})

it('重试 of a failed generation on a card not selected names what the picture and the edit steps after it cost', async () => {
  vi.useFakeTimers()
  const cost = { amount: 0.04, currency: 'USD' }
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true, cost })
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's1', costs: [cost] }])
  const page = mount(card(storeWith(picture({ steps: [step('s1')] }), failedAs('generate'))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.said()).toContain('重试 · US$0.08')
})

it('重试 on a card not selected whose generation stopped on its price pays that and no more', async () => {
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const cost = { amount: 2.4, currency: 'USD' }
  const failed = { ...failedAs('generate')[0]!, retry: { cost, places: {} } } as RunState
  const page = mount(card(caughtUp(storeWith(picture(), [failed]))))
  await page.settle()
  await page.click('重试 · US$2.40')
  await page.settle()
  expect(run.mock.calls).toEqual([[['n1'], { prices: { n1: { cost } } }]])
})

const fal: NamedPlace = {
  backend: 'fal',
  name: 'fal',
  model: 'm',
  tier: 'high',
  card: { output: 'image', model: 'm', tier: '', width: 512, height: 512, duration: 5 },
  paid: { cost: { amount: 0.04, currency: 'USD' } },
}
/** An instruction edit on fal, for the person to press. */
const onFal: Offer = { to: 'fal', cost: { amount: 0.04, currency: 'USD' }, places: { 'instruct-edit': fal } }

it.each<[string, { retry: Offer } | { instead: Offer }, boolean]>([
  ['in place of 重试, which would stop on its price again', { retry: onFal }, false],
  ['beside 重试, which waits again for the engine that did not start', { instead: onFal }, true],
])('a failed card offers the paid place of the step it stopped on, for that step alone, %s', async (_, offers, plain) => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined as never)
  const failed = { ...failedAs('steps')[0]!, step: { id: 's1', input: 'a', call: callOf(step('s1')) }, ...offers } as RunState
  const page = mount(card(caughtUp(storeWith(picture({ steps: [step('s1'), step('s2')] }), [failed]))))
  await page.settle()
  await page.click('改用 fal · US$0.04')
  await page.settle()
  expect({ steps: runSteps.mock.calls, plain: page.said().includes('重试') }).toEqual({
    steps: [['n1', 's1', { shown: { s1: { places: onFal.places, cost: [onFal.cost] } } }]],
    plain,
  })
})

it.each<[string, Scope[], unknown[][]]>([
  [
    'offers the paid place with its price, which runs that step there and none after it',
    ['view', 'edit', 'run'],
    [['n1', 's1', { shown: { s1: { places: onFal.places, cost: [onFal.cost] } } }]],
  ],
  ['offers nothing to press on a page that may not run', ['view', 'edit'], []],
])('a card whose step waits for an engine says which, and %s', async (_, scopes, ran) => {
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined as never)
  const waits = { why: '正在等待 stable-diffusion.cpp 启动', instead: onFal }
  const run: RunState = { node: 'n1', state: 'running', kind: 'steps', progress: 0, step: { id: 's1', index: 0, count: 2 }, waits }
  const page = mount(card(caughtUp(storeWith(picture({ steps: [step('s1'), step('s2')] }), [run], scopes))))
  await page.settle()
  if (page.said().includes('改用 fal · US$0.04')) await page.click('改用 fal · US$0.04')
  await page.settle()
  expect({ why: page.text().includes(waits.why), percent: page.text().includes('0%'), ran: runSteps.mock.calls }).toEqual({
    why: true,
    percent: false,
    ran,
  })
})

it.each<'generate' | 'steps'>(['generate', 'steps'])(
  'a failed card with an earlier job lost offers to wait for that in place of 重试, before its fixes: %s',
  async (kind) => {
    const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined as never)
    reconnect.mockClear()
    const store = storeWith(picture(), [{ node: 'n1', state: 'failed', kind, message: '显存不足', fixes: [{ label: '降低尺寸' }] }])
    store.set({ openRequests: [{ id: 'r1', title: '生成', node: 'n1', kind, at: 1, status: 'lost', reconnects: true }] })
    const page = mount(card(store))
    await page.settle()
    expect(page.said().filter((b) => ['重试', '重新连接', '降低尺寸'].includes(b))).toEqual(['重新连接', '降低尺寸'])
    await page.click('重新连接')
    expect(reconnect.mock.calls).toEqual([['r1']])
  },
)

it('重试 on a failed card whose platform may have charged for its edit step says that it is paid for again', async () => {
  const page = mount(card(storeWith(picture(), [{ node: 'n1', state: 'failed', kind: 'steps', message: '连接中断', request: 'r1' }])))
  await page.settle()
  expect(page.tagged('button').find((b) => b.class === 'chip card2d-retry')?.['data-tip']).toBe('提交新的任务，会再次计费')
})

it.each<[string, Partial<ComponentProps<typeof PictureCard>>, Partial<ImageParams>, 'generate' | 'steps', number]>([
  ['the one selected whose generation failed, on its run button only', { selected: true, solo: true }, {}, 'generate', 1],
  ['the one selected whose steps failed, beside a run button that makes it anew', { selected: true, solo: true }, {}, 'steps', 1],
  ['one not selected whose generation failed', {}, {}, 'generate', 1],
  ['an imported picture, none for a generation it has no recipe to redo', {}, { recipe: null }, 'generate', 0],
  ['an imported picture, one for its edit steps', {}, { recipe: null }, 'steps', 1],
])('a failed card offers 重试 as often as it can redo it: %s', async (_, props, params, kind, retries) => {
  const page = mount(card(storeWith(picture(params), failedAs(kind)), props))
  await page.settle()
  expect(page.said().filter((b) => b === '重试').length).toBe(retries)
})

it.each<[string, Partial<ComponentProps<typeof PictureCard>>]>([
  ['selected', { selected: true, solo: true }],
  ['not selected', {}],
])('a card whose task on Google Colab failed offers no 重试, which would run its own recipe: %s', async (_, props) => {
  const failed: RunState[] = [{ node: 'n1', state: 'failed', kind: 'generate', message: '网络已断开，请重试', lane: COLAB_LANE }]
  const page = mount(card(storeWith(picture(), failed), props))
  await page.settle()
  expect(page.said()).not.toContain('重试')
})

it('a card whose run the app was closed on says 已中断 rather than 失败, and offers 重新生成 rather than 重试', async () => {
  const run: RunState = { node: 'n1', state: 'failed', kind: 'generate', message: '已中断：应用关闭时还在生成', interrupted: true }
  const page = mount(card(storeWith(picture(), [run]), { selected: true, solo: true }))
  await page.settle()
  const said = page.said()
  expect({
    badge: page.text().includes('已中断'),
    failed: page.text().includes('失败'),
    again: said.includes('重新生成'),
    retry: said.includes('重试'),
  }).toEqual({
    badge: true,
    failed: false,
    again: true,
    retry: false,
  })
})

it.each<[string, string | undefined, (page: ReturnType<typeof mount>) => Promise<void>]>([
  ['详情 of a failed run whose engine said nothing', undefined, (page) => page.click('详情')],
  ['the line of a failed run, whose 详情 opens what its engine said', 'CUDA out of memory', (page) => page.fire('click', 'card2d-reason')],
])('%s selects its card and opens the inspector at 状态', async (_, said, press) => {
  actions.select.mockClear()
  const store = storeWith(
    picture(),
    failedAs('generate').map((run) => ({ ...run, ...(said && { detail: said }) })),
  )
  store.set({ inspectorFolded: true, foldedSections: ['状态', '模型'] })
  const page = mount(card(store))
  await page.settle()
  await press(page)
  expect({ selected: actions.select.mock.calls, folded: store.state.inspectorFolded, sections: store.state.foldedSections }).toEqual({
    selected: [['n1']],
    folded: false,
    sections: ['模型'],
  })
})

it.each<['generate' | 'steps', (string | undefined)[][]]>([
  // A failure that names no step it stopped on opens the editor on none.
  ['steps', [['n1', undefined]]],
  ['generate', []],
])('a failed run of kind %s offers 编辑, which opens the picture in the editor, only for its edit steps', async (kind, edited) => {
  actions.edit.mockClear()
  const page = mount(card(storeWith(picture(), failedAs(kind))))
  await page.settle()
  if (page.said().includes('编辑')) await page.click('编辑')
  expect(actions.edit.mock.calls).toEqual(edited)
})

/**
 * Picture `n1` whose run of its edit step `s2`, 放大, failed with `message`, which its check now says is `blocker`, or
 * can run, with none.
 */
async function failedOnUpscale(message: string, blocker?: string) {
  vi.useFakeTimers()
  const upscale = { ...step('s2'), kind: 'test.steps:upscale' }
  const call = { kind: upscale.kind, version: 1, settings: {} }
  const run: RunState = { node: 'n1', state: 'failed', kind: 'steps', message, step: { id: 's2', input: ASSET, call } }
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's2', costs: [], ...(blocker && { blocker, cause: 'refused' as const }) }])
  const store = storeWith(picture({ steps: [upscale] }), [run])
  const named = { kind: 'editSteps', plugin: 'test.steps', id: 'upscale', enabled: true, data: { name: '放大' } }
  store.set({ contributions: { entries: [named] } as unknown as Session['contributions'] })
  const page = mount(card(store))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  return page
}

it.each<[string, string | undefined, string, boolean]>([
  ['still cannot run as it is, offers 编辑 and no 重试', '显存不足', '「放大」不支持：显存不足', false],
  ['cannot run now for another reason, offers 编辑 and no 重试', '超时', '「放大」不支持：显存不足', false],
  ['can run now, offers 重试', undefined, '「放大」：显存不足', true],
])('a failure of the edit steps names the step it stopped on, and when the step %s', async (_, blocker, line, retried) => {
  actions.edit.mockClear()
  const page = await failedOnUpscale('显存不足', blocker)
  const strip = page.text()
  const retry = page.said().includes('重试')
  await page.click('编辑')
  expect({ named: strip.includes(line), retry, edited: actions.edit.mock.calls }).toEqual({
    named: true,
    retry: retried,
    edited: [['n1', 's2']],
  })
})

it('a failure of the edit steps offers 重试 only once the check of the step it stopped on says it can run', async () => {
  vi.useFakeTimers()
  const upscale = { ...step('s2'), kind: 'test.steps:upscale' }
  const call = { kind: upscale.kind, version: 1, settings: {} }
  const run: RunState = { node: 'n1', state: 'failed', kind: 'steps', message: '显存不足', step: { id: 's2', input: ASSET, call } }
  vi.spyOn(api, 'checkSteps').mockResolvedValue([{ id: 's2', costs: [] }])
  const page = mount(card(storeWith(picture({ steps: [upscale] }), [run])))
  await page.settle()
  const before = page.said().includes('重试')
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect({ before, after: page.said().includes('重试') }).toEqual({ before: false, after: true })
})

it('重试 of failed edit steps names what they cost together up to the one pressed, with a step added before it since', async () => {
  vi.useFakeTimers()
  const runSteps = vi.spyOn(api, 'runSteps').mockResolvedValue(undefined as never)
  const cost = [{ amount: 0.04, currency: 'USD' }]
  vi.spyOn(api, 'checkSteps').mockResolvedValue(['added', 's1', 's2'].map((id) => ({ id, costs: cost, shown: onFal.places })))
  const failed = { ...failedAs('steps', 's1')[0]!, step: { id: 's1', input: ASSET, call: callOf(step('s1')) } } as RunState
  const page = mount(card(caughtUp(storeWith(picture({ steps: [step('added'), step('s1'), step('s2')] }), [failed]))))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  await page.click('重试 · US$0.08')
  await page.settle()
  const shown = { places: onFal.places, cost }
  expect(runSteps.mock.calls).toEqual([['n1', 's1', { shown: { added: shown, s1: shown } }]])
})

it.each<[string, Partial<Store['state']>, boolean]>([
  ['open at 状态 shows it, offers no 详情', { inspectorFolded: false, foldedSections: [] }, false],
  ['folded offers 详情', { inspectorFolded: true, foldedSections: [] }, true],
  ['with 状态 folded offers 详情', { inspectorFolded: false, foldedSections: ['状态'] }, true],
])('the one selected whose run failed, with the inspector %s', async (_, inspector, details) => {
  const store = storeWith(picture(), failedAs('generate'))
  store.set(inspector)
  const page = mount(soloCard(store))
  await page.settle()
  expect(page.said().includes('详情')).toBe(details)
})

it('a finished still keeps its picture and output alone on hover, revealing its prompt, results and run only while selected', async () => {
  const store = storeWith(picture({ recipe: { ...recipe, model: 'gone' }, results: [result, result] }))
  const props = { feeds: true, freshness: 'stale-recipe' } as const
  const page = mount(card(store, props))
  await page.settle()
  const browsing = () => {
    expect(page.tagged('img')).toMatchObject([{ alt: '黄昏灯塔', src: thumbUrl(ASSET, 256) }])
    expect(page.tagged('span').some((a) => a['data-port'] === 'n1')).toBe(true)
    expect(page.said()).toEqual([])
    expect(page.text()).not.toMatch(/海边的灯塔|缺 1 项|已改动/)
    expect(page.tagged('button').some((a) => a.class === 'card2d-count')).toBe(false)
  }
  browsing()
  await page.fire('pointerover', 'card2d-stack')
  browsing()
  await page.settle(() => page.show(soloCard(store, props)))
  expect(page.text()).toContain('海边的灯塔')
  expect(page.said()).toEqual(expect.arrayContaining(['浏览全部 2 个结果', '缺 1 项']))
  // Its toolbar has it, and once is enough.
  expect(page.said().some((b) => b.startsWith('喜欢'))).toBe(false)
  expect(page.text()).toContain('已改动')
  await page.settle(() => page.show(card(store, props)))
  browsing()
})

it('an agent marking a resting still reveals its card only as long as the mark is present', async () => {
  const store = storeWith()
  const page = mount(card(store))
  const marks = marksOf(store)
  await page.settle(() => marks.ask('小派', undefined, new Map([['n1', '修改图片']]), store.state.doc))
  expect(page.text()).toContain('小派 修改图片')
  expect(page.text()).toContain('海边的灯塔')
  await page.settle(() => marks.ask('小派', undefined, new Map(), store.state.doc))
  expect(page.text()).not.toMatch(/小派|海边的灯塔/)
})

it('a failed card shows its heart while the pointer is on it, also where what the pointer was on is gone', async () => {
  const around = createRef<HTMLDivElement>()
  const page = mount(<div ref={around}>{card(storeWith(picture(), failed))}</div>)
  await page.settle()
  const shown = () => page.said().filter((b) => b.startsWith('喜欢')).length
  // From a dot zoomed in to the card: with it gone, the browser says the pointer came from what held them both.
  await page.fire('pointerover', 'card2d-stack', { relatedTarget: around.current })
  const under = shown()
  // The pointer comes onto something else. What it was on is gone, so no `pointerout`, by which React tells of a leave.
  await page.tell('pointerover', {})
  expect({ under, left: shown() }).toEqual({ under: 1, left: 0 })
})

it('the one selected, on a page that may only view, says its line opens it to look at, and greys its 模型 chip', async () => {
  const store = storeWith(picture(), [], ['view'])
  const page = mount(soloCard(store))
  await page.settle()
  const line = page.tagged('button').find((b) => b.class?.includes('card2d-prompt'))?.['data-tip']
  await page.settle(() => store.set({ openCard: 'n1' }))
  await page.click('SDXL')
  expect({ line, model: page.tagged('button').find((b) => b['data-tip'] === '模型：SDXL')?.['aria-expanded'] }).toEqual({
    line: expect.stringMatching(/^查看提示词和参数/),
    model: false,
  })
})

it.each([
  [240, 3],
  [320, 5],
  [400, 6],
])('the results strip of a card %i px wide shows the %i newest of 8 results, 全部 still inside it', async (w, shown) => {
  const page = mount(
    opened(storeWith(picture({ size: w, results: Array.from({ length: 8 }, () => result) })), { rect: { x: 0, y: 0, w, h: 240 } }),
  )
  await page.settle()
  expect(page.said().filter((b) => b.startsWith('第 ')).length).toBe(shown)
})

it.each([
  ['32:9', 90],
  ['16:9', 180],
])('the one %s picture selected whose run failed keeps the reason on its media, its strip giving way to a count', async (_, h) => {
  const page = mount(
    soloCard(storeWith(picture({ results: [result, result, result] }), failedAs('generate')), { rect: { x: 0, y: 0, w: 320, h } }),
  )
  await page.settle()
  expect({
    reason: page.text().includes('显存不足'),
    strip: page.said().filter((b) => b.startsWith('第 ')).length,
    count: page.tagged('button').some((a) => a.class === 'card2d-count'),
  }).toEqual({ reason: true, strip: 0, count: true })
})

it('a picture not selected whose run failed still shows how many results it has', async () => {
  const page = mount(card(storeWith(picture({ results: [result, result] }), failedAs('generate'))))
  await page.settle()
  expect(page.tagged('button').filter((a) => a.class === 'card2d-count').length).toBe(1)
})

it.each<[string, JobCheck, string]>([
  ['¥0.50', { ok: true, seconds: 12, cost: { amount: 0.5, currency: 'CNY' } }, '¥0.50'],
  ['¥128.00', { ok: true, cost: { amount: 128, currency: 'CNY' } }, '¥128.00'],
  ['nobody knows how much', { ok: true, seconds: 12 }, '价格未知'],
])('a card that costs %s says so without a tip, open or closed', async (_, answer, price) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'check').mockResolvedValue(answer)
  const cloud = {
    ...backend,
    models: [{ ...backend.models[0], tiers: ['low', 'high', 'reference'] }],
    backends: [{ ...backend.backends[0], name: 'Replicate', cloud: true }],
  }
  const silent: string[] = []
  for (const freshness of ['fresh', 'stale-recipe'] as const)
    for (const show of [soloCard, opened]) {
      const page = mount(show(storeWith(picture({ recipe: { ...recipe, tier: 'reference' } }), [], undefined, cloud), { freshness }))
      await page.settle(() => vi.advanceTimersByTime(400))
      if (!page.text().includes(price)) silent.push(`${show.name} ${freshness}`)
    }
  vi.useRealTimers()
  expect(silent).toEqual([])
})

it('a run under way says what it costs where its card says how far it is', async () => {
  const run = { node: 'n1', state: 'running', kind: 'generate', progress: 0.42, cost: { amount: 0.5, currency: 'CNY' } } as const
  const page = mount(card(storeWith(picture(), [run])))
  await page.settle()
  expect(page.text()).toMatch(/42%约 ¥0\.50/)
})

it.each<[string, Partial<ComponentProps<typeof PictureCard>>, boolean, Scope[]]>([
  ['not yet made and hovered', {}, true, ['view', 'edit', 'run']],
  ['not yet made and not hovered', {}, false, ['view', 'edit', 'run']],
  ['selected with another', { selected: true }, false, ['view', 'edit', 'run']],
  ['selected with another and hovered', { selected: true }, true, ['view', 'edit', 'run']],
  ['the one selected on a page that may only view', { selected: true, solo: true }, false, ['view']],
])('a picture that lacks its model, %s, says 缺 1 项', async (_, props, hovered, scopes) => {
  const node = picture({ recipe: { ...recipe, model: 'gone' }, ...(!props.selected && { results: [] }) })
  const page = mount(card(storeWith(node, [], scopes), props))
  await page.settle()
  if (hovered) await page.fire('pointerover', 'card2d-stack')
  expect(page.text()).toContain('缺 1 项')
})

it('at compact a card’s title row keeps its room: 已改动 is a dot and the edit steps lose their count, each saying it in its tip', async () => {
  const page = mount(card(storeWith(picture({ steps: [step('s1')] })), { tier: 'compact', freshness: 'stale-recipe' }))
  await page.settle()
  const tags = page.tagged('span').filter((a) => a.class?.startsWith('card2d-tag'))
  // Neither the word nor the count is drawn, only told in the tips.
  expect({ drawn: page.text().match(/已改动|\d/g), tips: tags.map((a) => a['data-tip']) }).toEqual({
    drawn: null,
    tips: ['待更新：1 个编辑步骤', '已改动：提示词或参数已更改'],
  })
})

/** The warnings by a card's title: what each says in its tip, and whether one is drawn as or read out as `word`. */
const warnings = (page: ReturnType<typeof mount>, word: string) => {
  const tags = page.tagged('span').filter((a) => a.class?.startsWith('card2d-tag warn'))
  return { tips: tags.map((a) => a['data-tip']), word: page.text().includes(word) || tags.some((a) => a['aria-label'] === word) }
}

it.each<[string, Partial<ComponentProps<typeof PictureCard>>, boolean, string[]]>([
  ['at rest', {}, false, ['不支持：SDXL 没有质量「极速」']],
  ['hovered', {}, true, ['不支持：SDXL 没有质量「极速」']],
  ['at compact', { tier: 'compact' }, false, ['不支持：SDXL 没有质量「极速」']],
  ['as the one selected, whose run button says it instead', { selected: true, solo: true }, false, []],
])('a picture not made yet whose model has no 极速 says 不支持 by its title %s', async (_, props, hovered, tips) => {
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const page = mount(card(storeWith(picture({ recipe: { ...recipe, tier: 'turbo' }, results: [] })), props))
  await page.settle()
  if (hovered) await page.fire('pointerover', 'card2d-stack')
  expect(warnings(page, '不支持')).toEqual({ tips, word: true })
})

/** Model `m` held back by its server's owner as `approval` says, beside model `n`, which runs. */
const heldBack = (approval: 'waiting' | 'declined') => ({
  ...backend,
  models: [
    { ...backend.models[0], approval },
    { ...backend.models[0], id: 'n', name: 'Flux' },
  ],
})

it.each<[string, 'waiting' | 'declined', string, string, string | undefined]>([
  [
    'waits for its owner says 待批准, and its run button does nothing',
    'waiting',
    '待批准',
    '待批准：所有者批准这个工作流后才能生成',
    undefined,
  ],
  [
    'its owner declined says 无权限, and its run button offers 换成默认模型, which alone puts the default model in',
    'declined',
    '无权限',
    '无权限：所有者拒绝了这个工作流',
    'n',
  ],
])('a picture whose workflow on a server %s', async (_, approval, word, tip, swapped) => {
  // An open menu fits itself into the window and closes on Escape.
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  actions.run.mockClear()
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const scopes: Scope[] = ['view', 'edit', 'run']
  const rest = mount(card(storeWith(picture(), [], scopes, heldBack(approval))))
  await rest.settle()
  const page = mount(soloCard(storeWith(picture(), [], scopes, heldBack(approval))))
  await page.settle()
  const run = [page.tagged('button').find((b) => b.class === 'card2d-run')?.['data-tip'], page.text().includes(word)]
  await page.fire('click', 'card2d-run')
  await page.settle()
  const offered = page.said().includes('换成默认模型')
  const clicked = execute.mock.calls.length
  if (offered) await page.click('换成默认模型')
  const sent = execute.mock.calls.map(([{ args }]) => (args as { recipe: { model?: string } }).recipe.model)
  expect({
    title: warnings(rest, word),
    run,
    ran: actions.run.mock.calls,
    offered,
    clicked,
    sent,
  }).toEqual({
    title: { tips: [tip], word: true },
    run: [tip, true],
    ran: [],
    offered: swapped !== undefined,
    clicked: 0,
    sent: swapped ? [swapped] : [],
  })
})

/** A ComfyUI workflow dropped on the canvas, which only ComfyUI runs, while ComfyUI does not run here. */
const workflow = picture({
  recipe: { ...recipe, model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui', title: '工作流' }] },
})
const noComfy = {
  models: [],
  runsOn: {},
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
}
const comfyPlugin = (saved: boolean) =>
  ({
    id: 'picreation.comfyui',
    name: 'ComfyUI',
    settings: [],
    credentials: [{ plugin: 'picreation.comfyui', key: 'url', type: 'text', title: 'ComfyUI 地址', optional: true, saved }],
  }) as unknown as PluginInfo

it.each<[string, boolean, string]>([
  ['with the address of a ComfyUI of the person’s own says 未连接', true, '未连接'],
  ['not installed says 未安装', false, '未安装'],
])(
  'a ComfyUI workflow while ComfyUI does not run here %s, naming ComfyUI, and its run button opens ComfyUI’s card',
  async (_, saved, word) => {
    Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
    actions.run.mockClear()
    vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
    const tip = `${word}：这个工作流需要 ComfyUI`
    const withComfy = () => {
      const store = storeWith(workflow, [], ['view', 'edit', 'run', 'own', 'admin'], noComfy)
      store.set({ plugins: { plugins: [comfyPlugin(saved)], problems: [], allowsUnlisted: false } })
      return store
    }
    const rest = mount(card(withComfy()))
    await rest.settle()
    const store = withComfy()
    const page = mount(soloCard(store))
    await page.settle()
    const run = page.tagged('button').find((b) => b.class === 'card2d-run')
    await page.fire('click', 'card2d-run')
    await page.settle()
    expect({
      title: warnings(rest, word),
      run: run?.['data-tip'],
      lacks: said(rest).includes('缺 1 项'),
      place: store.state.place,
    }).toEqual({
      title: { tips: [tip], word: true },
      run: tip,
      lacks: false,
      place: { ...placeAt('engine', 'picreation.comfyui'), from: CANVAS },
    })
  },
)

it.each<[string, boolean, object, string]>([
  ['with the address of a ComfyUI of the person’s own', true, noComfy.backends[0]!.library, '未连接：这个工作流需要 ComfyUI，请所有者连接'],
  ['not installed', false, noComfy.backends[0]!.library, '未安装：这个工作流需要 ComfyUI，请所有者安装'],
  [
    'installed and not running',
    false,
    { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'installed' }] },
    '未启动：这个工作流需要 ComfyUI，请所有者启动',
  ],
])(
  'a ComfyUI workflow on a page that does not manage the engines, ComfyUI %s, asks the owner, and its run button goes nowhere',
  async (_, saved, library, tip) => {
    Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
    actions.run.mockClear()
    vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
    const withComfy = () => {
      const store = storeWith(workflow, [], ['view', 'edit', 'run', 'own'], { ...noComfy, backends: [{ ...noComfy.backends[0], library }] })
      store.set({ plugins: { plugins: [comfyPlugin(saved)], problems: [], allowsUnlisted: false } })
      return store
    }
    const rest = mount(card(withComfy()))
    await rest.settle()
    const store = withComfy()
    const page = mount(soloCard(store))
    await page.settle()
    const run = page.tagged('button').find((b) => b.class === 'card2d-run')
    const before = store.state.place
    await page.fire('click', 'card2d-run')
    await page.settle()
    expect({
      title: warnings(rest, tip.slice(0, 3)),
      run: run?.['data-tip'],
      ran: actions.run.mock.calls.length,
      moved: store.state.place !== before,
    }).toEqual({ title: { tips: [tip], word: true }, run: tip, ran: 0, moved: false })
  },
)

it('a ComfyUI workflow made on a remote machine’s ComfyUI says 未启动, naming the machine, and its run button opens the machine’s card', async () => {
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const remote = picture({
    recipe: { ...recipe, model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui@m1', title: '工作流' }] },
  })
  const onMachine = {
    ...noComfy,
    backends: [{ ...noComfy.backends[0], id: 'comfyui@m1', name: 'ComfyUI（工作站）', ownName: 'ComfyUI', machine: 'm1' }],
  }
  const withComfy = () => {
    const store = storeWith(remote, [], ['view', 'edit', 'run', 'own', 'admin'], onMachine)
    store.set({ plugins: { plugins: [comfyPlugin(false)], problems: [], allowsUnlisted: false } })
    return store
  }
  const tip = '未启动：这个工作流需要 ComfyUI（工作站）'
  const rest = mount(card(withComfy()))
  await rest.settle()
  const store = withComfy()
  const page = mount(soloCard(store))
  await page.settle()
  const run = page.tagged('button').find((b) => b.class === 'card2d-run')
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect({ title: warnings(rest, '未启动'), run: run?.['data-tip'], place: store.state.place }).toEqual({
    title: { tips: [tip], word: true },
    run: tip,
    place: { ...machineCard('m1'), from: CANVAS },
  })
})

it('a ComfyUI workflow on a disconnected remote machine says 未连接 and opens that machine’s card', async () => {
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const remote = picture({
    recipe: { ...recipe, model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui@m1', title: '工作流' }] },
  })
  const onMachine = {
    ...noComfy,
    backends: [
      {
        ...noComfy.backends[0],
        id: 'comfyui@m1',
        name: 'ComfyUI（工作站）',
        ownName: 'ComfyUI',
        machine: 'm1',
        ready: false,
        machineOffline: true,
        problem: '连接中断，正在重连',
        busy: '正在启动引擎',
      },
    ],
  }
  const store = storeWith(remote, [], ['view', 'edit', 'run', 'own', 'admin'], onMachine)
  store.set({ plugins: { plugins: [comfyPlugin(false)], problems: [], allowsUnlisted: false } })
  const page = mount(soloCard(store))
  await page.settle()
  const run = page.tagged('button').find((b) => b.class === 'card2d-run')
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect({ run: run?.['data-tip'], place: store.state.place }).toEqual({
    run: '未连接：「ComfyUI（工作站）」，连接中断，正在重连',
    place: { ...machineCard('m1'), from: CANVAS },
  })
})

it('a ComfyUI workflow while ComfyUI starts its engine says 未启动, ComfyUI starting, by its title and on its run button', async () => {
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.spyOn(api, 'check').mockResolvedValue({ ok: true })
  const installed = { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'installed' }] }
  const starting = { ...noComfy, backends: [{ ...noComfy.backends[0], library: installed, busy: '正在启动引擎' }] }
  const withComfy = () => {
    const store = storeWith(workflow, [], undefined, starting)
    store.set({ plugins: { plugins: [comfyPlugin(false)], problems: [], allowsUnlisted: false } })
    return store
  }
  const rest = mount(card(withComfy()))
  await rest.settle()
  const page = mount(soloCard(withComfy()))
  await page.settle()
  const run = page.tagged('button').find((b) => b.class === 'card2d-run')
  expect({ title: warnings(rest, '未启动'), run: run?.['data-tip'], lacks: said(rest).includes('缺 1 项') }).toEqual({
    title: { tips: ['未启动：「ComfyUI」正在启动'], word: true },
    run: '未启动：「ComfyUI」正在启动',
    lacks: false,
  })
})

it.each<[string, object, EnvInfo[]]>([
  ['its engine downloads', { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'downloading' }] }, []],
  [
    'a Python environment it is built on installs',
    noComfy.backends[0]!.library,
    [{ plugin: 'picreation.comfyui', id: 'comfyui', name: 'ComfyUI', state: 'installing', previous: false }],
  ],
])('a ComfyUI workflow while %s says 未安装, ComfyUI installing, by its title', async (_, library, envs) => {
  const store = storeWith(workflow, [], undefined, { ...noComfy, backends: [{ ...noComfy.backends[0], library }] })
  store.set({ plugins: { plugins: [comfyPlugin(false)], problems: [], allowsUnlisted: false }, envs })
  const page = mount(card(store))
  await page.settle()
  expect(warnings(page, '未安装')).toEqual({ tips: ['未安装：「ComfyUI」正在安装'], word: true })
})

it('a ComfyUI workflow made on a remote machine’s ComfyUI while a build of it downloads there says 未启动, it installing', async () => {
  const remote = picture({
    recipe: { ...recipe, model: 'workflow:x', refs: [{ kind: 'model', name: 'workflow:x', backend: 'comfyui@m1', title: '工作流' }] },
  })
  const library = { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'downloading' }] }
  const comfy = { ...noComfy.backends[0], id: 'comfyui@m1', name: 'ComfyUI（工作站）', ownName: 'ComfyUI', machine: 'm1', library }
  const store = storeWith(remote, [], ['view', 'edit', 'run', 'own', 'admin'], { ...noComfy, backends: [comfy] })
  store.set({ plugins: { plugins: [comfyPlugin(false)], problems: [], allowsUnlisted: false } })
  const page = mount(card(store))
  await page.settle()
  expect(warnings(page, '未启动')).toEqual({ tips: ['未启动：「ComfyUI（工作站）」正在安装'], word: true })
})

it.each<[string, object[], string, string]>([
  ['out of date says 待更新', [], '待更新：1 个编辑步骤', '1'],
  [
    'its model refuses says 不支持, and why',
    [{ id: 's1', blocker: '显存不足：1792×2304 超过 4 MP', cause: 'refused', costs: [] }],
    '不支持：显存不足，1792×2304 超过 4 MP',
    '不支持',
  ],
])('a picture whose one edit step %s on its ✎ badge', async (_, checks, tip, word) => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue(checks as never)
  const page = mount(card(storeWith(picture({ steps: [step('s1')] }))))
  // The steps are checked a moment after the picture last changed.
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect(warnings(page, word)).toEqual({ tips: [tip], word: true })
})

it('a picture whose second of two edit steps is out of date draws 1 on its ✎ badge, as its tip counts', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkSteps').mockResolvedValue([])
  const page = mount(card(storeWith(picture({ steps: [{ ...step('s1'), on: false }, step('s2')] }))))
  await page.settle(() => vi.advanceTimersByTime(200))
  vi.useRealTimers()
  expect({ ...warnings(page, '1'), drawn: page.text().match(/\d+/g) }).toEqual({ tips: ['待更新：1 个编辑步骤'], word: true, drawn: ['1'] })
})

it.each<[string, RunState]>([
  ['queued', { node: 'n1', state: 'queued', kind: 'generate' }],
  ['running', { node: 'n1', state: 'running', kind: 'generate', progress: 0.4 }],
])('a picture %s to be made again draws its out-of-date ✎ badge plain, not as 待更新', async (_, run) => {
  const page = mount(card(storeWith(picture({ steps: [step('s1')] }), [run])))
  await page.settle()
  const tags = page.tagged('span').filter((a) => a.class?.startsWith('card2d-tag'))
  expect(tags.map((a) => [a.class, a['data-tip']])).toContainEqual(['card2d-tag', '1 个编辑步骤'])
  expect(warnings(page, '待更新').tips).toEqual([])
})

it('the one picture selected lists its results under its picture, one to show on a click and all to review', async () => {
  actions.review.mockClear()
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(opened(storeWith(picture({ results: [result, { ...result, liked: true }, result], current: 0 }))))
  await page.settle()
  await page.click('第 3 张')
  await page.click('浏览全部 3 个结果')
  expect({
    strip: page.said().filter((b) => b.startsWith('第 ')),
    shown: execute.mock.calls.at(-1)?.[0],
    reviewed: actions.review.mock.calls,
  }).toEqual({
    strip: ['第 1 张', '第 2 张，喜欢', '第 3 张'],
    shown: { command: 'image.setCurrent', args: { id: 'n1', index: 2 } },
    reviewed: [['n1']],
  })
})

/** Three results of the picture, each its own file, as a run lists them. */
const three = [1, 2, 3].map((n) => ({ ...result, asset: `${String(n).repeat(64)}.png` }))

const paint = { ...step('s1'), kind: 'test.steps:inpaint', settings: { mask: `${'b'.repeat(64)}.png` } }
const painted = { ...result, asset: `${'c'.repeat(64)}.png`, made: { input: ASSET, step: callOf(paint) } }
const cut = { ...step('s2'), settings: { background: 'transparent' } }
const cutOut = { ...result, asset: `${'d'.repeat(64)}.png`, width: 256, made: { input: painted.asset, step: callOf(cut) } }
const editedPicture = {
  results: [three[0]!, { ...result, liked: true }],
  current: 1,
  steps: [paint, cut],
  outputs: { s1: painted, s2: cutOut },
}

it.each<[string, typeof card]>([
  ['at rest', card],
  ['selected', soloCard],
  ['open', opened],
])('an edited card %s likes the whole result and exports the finished picture even while previewing the original', async (_, draw) => {
  const store = storeWith(picture(editedPicture))
  const execute = vi.spyOn(api, 'execute').mockClear().mockRejectedValue(new Error('Unexpected edit'))
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const steps = vi.spyOn(api, 'runSteps').mockClear().mockRejectedValue(new Error('Unexpected run'))
  actions.run.mockClear()
  const page = mount(draw(store))
  await page.settle()
  const image = (name: string) => page.tagged('img').find((i) => i.alt === name)?.src
  const original = () => page.tagged('button').find((b) => b['aria-label'] === '查看原图')
  expect([image('原图'), image('成图'), image('黄昏灯塔')]).toEqual([thumbUrl(ASSET), thumbUrl(cutOut.asset), thumbUrl(cutOut.asset)])
  expect(original()?.['aria-description']).toContain('喜欢标记属于整条结果，导出当前结果时使用成图')
  expect(page.tagged('img').some((i) => i.src?.includes(paint.settings.mask))).toBe(false)
  expect(page.said().includes('第 2 张，喜欢')).toBe(draw === opened)

  await page.click('查看原图')
  expect(image('黄昏灯塔（原图）')).toBe(thumbUrl(ASSET))
  expect(String(original()?.['aria-pressed'])).toBe('true')
  expect(said(page)).toContain('已喜欢此结果')
  const { doc } = store.state
  const [pick] = likedPicks(doc)
  const current = readImage(doc.nodes['n1'])
  expect(current && pick && resolvePick(current, pick)?.file.asset).toBe(cutOut.asset)
  expect(page.tagged('div').some((d) => d.class?.includes('see-through'))).toBe(false)
  await page.fire('keydown', '查看原图', { key: 'Escape' })
  expect(image('黄昏灯塔')).toBe(thumbUrl(cutOut.asset))
  await page.click('查看原图')
  await page.click('查看成图')
  expect(image('黄昏灯塔')).toBe(thumbUrl(cutOut.asset))
  expect(page.tagged('div').some((d) => d.class?.includes('see-through'))).toBe(true)
  expect(store.state.doc.nodes['n1']?.params).toMatchObject({ current: 1, results: [{}, { asset: ASSET, liked: true }] })
  expect([commandsOf(execute), actions.run.mock.calls, run.mock.calls, steps.mock.calls]).toEqual([[], [], [], []])
})

it('shows the original thumbnail immediately while the full original decodes', async () => {
  const decoded = Promise.withResolvers<void>()
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => decoded.promise
    },
  )
  const page = mount(soloCard(storeWith(picture(editedPicture)), { thumb: 1024 }))
  await page.click('查看原图')
  const preview = () => page.tagged('img').find((i) => i.alt === '黄昏灯塔（原图）')?.src
  expect(preview()).toBe(thumbUrl(ASSET))
  await page.settle(() => decoded.resolve())
  expect(preview()).toBe(thumbUrl(ASSET, 1024))
})

it('previewing an imported original as a viewer leaves the edited picture at the other end of its wire', async () => {
  const source = picture({ ...editedPicture, recipe: null, results: [{ asset: ASSET, width: 512, height: 384 }], current: 0 })
  const store = storeWith(source, [], ['view'])
  store.set({
    doc: {
      nodes: { n1: source, n2: { ...picture({ name: '海岸' }), id: 'n2' } },
      edges: { e1: { id: 'e1', from: { node: 'n1', port: 'out' }, to: { node: 'n2', port: 'init' } } },
    },
  })
  const page = mount(
    <>
      {card(store, { feeds: true })}
      {opened(store, { id: 'n2', wired: 'init:e1' })}
    </>,
  )
  await page.click('查看原图')
  expect(page.tagged('img')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ alt: '黄昏灯塔（原图）', src: thumbUrl(ASSET) }),
      expect.objectContaining({ alt: '黄昏灯塔', src: thumbUrl(cutOut.asset) }),
    ]),
  )
  await page.fire('focusout', '查看原图')
  expect(page.tagged('img').some((i) => i.alt === '黄昏灯塔（原图）')).toBe(false)
})

it.each<[string, Partial<ImageParams>]>([
  ['a step that has not run', { steps: [paint] }],
  ['a disabled step', { steps: [{ ...paint, on: false }], outputs: { s1: painted } }],
  ['an output made from a different result', { ...editedPicture, current: 0 }],
  ['a step that returned its input', { steps: [paint], outputs: { s1: { ...painted, asset: ASSET } } }],
  ['a picture with no original', { ...editedPicture, results: [], current: 0 }],
])('offers no original comparison for %s', async (_, params) => {
  const page = mount(soloCard(storeWith(picture(params))))
  await page.settle()
  expect(page.said()).not.toContain('查看原图')
  expect(page.tagged('img').some((i) => i.src?.includes(paint.settings.mask))).toBe(false)
})

it('a live preview takes over from the original, and a newly chosen edit comes back as the card picture', async () => {
  const store = storeWith(picture(editedPicture))
  const page = mount(soloCard(store))
  await page.click('查看原图')
  const run: RunState = { node: 'n1', state: 'running', kind: 'steps', progress: 0.5, preview: 2 }
  await page.settle(() => store.set({ runs: new Map([['n1', run]]) }))
  expect(page.said()).not.toContain('查看原图')
  expect(page.tagged('img').map((i) => i.src)).toEqual([thumbUrl(cutOut.asset), previewUrl('n1', 2)])
  await page.settle(() => store.set({ runs: new Map() }))
  expect(page.tagged('img').find((i) => i.alt === '黄昏灯塔')?.src).toBe(thumbUrl(cutOut.asset))
  await page.click('查看原图')
  const next = picture({ ...editedPicture, steps: [paint, { ...cut, on: false }] })
  await page.settle(() => store.set({ doc: { nodes: { n1: next }, edges: {} } }))
  expect(page.tagged('img').find((i) => i.alt === '黄昏灯塔')?.src).toBe(thumbUrl(painted.asset))
})

it('the strip shows the result shown as its edit steps made it, as the card shows it, and the others as made', async () => {
  const edited = `${'e'.repeat(64)}.png`
  const output = {
    asset: edited,
    width: 512,
    height: 384,
    made: { input: three[1]!.asset, step: { kind: step('s1').kind, version: 1, settings: {} } },
  }
  const page = mount(opened(storeWith(picture({ results: three, current: 1, steps: [step('s1')], outputs: { s1: output } }))))
  await page.settle()
  // The strip's thumbnails are the pictures with no words of their own; the card's picture is named.
  const strip = page.tagged('img').flatMap((a) => (a.alt === '' ? [a.src?.split('/').at(-1)?.[0]] : []))
  expect(strip).toEqual(['1', 'e', '3'])
})

it.each<[string, Scope[], string[]]>([
  [
    'a page that may edit offers removing each result alone from its strip',
    ['view', 'edit', 'run'],
    ['删除第 1 张', '删除第 2 张', '删除第 3 张'],
  ],
  ['a page that may only view offers none', ['view'], []],
])('the one picture selected with three results: %s', async (_, scopes, offered) => {
  const page = mount(opened(storeWith(picture({ results: three }), [], scopes)))
  await page.settle()
  expect(page.said().filter((b) => b.startsWith('删除第'))).toEqual(offered)
})

it('the × on a result in the strip removes that result alone, by its file, in one command', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(opened(storeWith(picture({ results: three }))))
  await page.settle()
  await page.click('删除第 2 张')
  expect(execute.mock.calls.map(([request]) => request)).toEqual([
    { command: 'image.removeResults', args: { id: 'n1', assets: [three[1]?.asset] } },
  ])
})

/**
 * Picture `n1` making `count` at a run, with `results` of its own, the first shown, on a page of `scopes`; `then`, it as
 * the run leaves it.
 */
function making(count: number, results = [result], scopes?: Scope[]) {
  const run: RunState = { node: 'n1', state: 'running', kind: 'generate', progress: 0.9 }
  const store = storeWith(picture({ recipe: { ...recipe, count }, results }), [run], scopes)
  const made = Array.from({ length: count }, (_, i) => ({ ...result, asset: `${String(i + 1).repeat(64)}.png` }))
  const then = picture({ recipe: { ...recipe, count }, results: [...results, ...made], current: results.length })
  return { store, done: () => store.set({ runs: new Map(), doc: { nodes: { n1: then }, edges: {} } }) }
}

/** The results a card shows two by two, by what each is read out as. */
const overview = (page: ReturnType<typeof mount>) =>
  page.tagged('button').flatMap((b) => (b['data-tip'] === '设为当前' && b['aria-label'] ? [b['aria-label']] : []))

it.each([
  ['four shows them two by two in its picture’s place', 4, ['第 2 张', '第 3 张', '第 4 张', '第 5 张']],
  ['one shows its picture', 1, []],
])('a card whose run of %s once it is done', async (_, count, shown) => {
  const { store, done } = making(count)
  const page = mount(soloCard(store))
  await page.settle()
  await page.settle(done)
  expect(overview(page)).toEqual(shown)
})

it('describes the current one of the two by two of a shot by what the shot shows', async () => {
  const { store, done } = making(4)
  const page = mount(soloCard(store))
  await page.settle()
  await page.settle(() => {
    done()
    const { n1 } = store.state.doc.nodes
    const unnamed = { ...n1!, params: { ...n1!.params, name: '未命名', shotId: 's1' } }
    store.set({ doc: { nodes: { n1: unnamed, ...storyOf('s1', '渡轮离岸') }, edges: {} } })
  })
  expect(overview(page)).toHaveLength(4)
  expect(page.tagged('img').map(({ alt }) => alt)).toEqual(['渡轮离岸', '', '', ''])
})

it('a result picked from the two by two is the one the picture shows, and its picture takes the place of the four', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { store, done } = making(4)
  const page = mount(soloCard(store))
  await page.settle()
  await page.settle(done)
  await page.click('第 4 张')
  expect({ shown: execute.mock.calls.at(-1)?.[0], overview: overview(page) }).toEqual({
    shown: { command: 'image.setCurrent', args: { id: 'n1', index: 3 } },
    overview: [],
  })
})

it('a click on the two by two on a page that may only view ends it and selects the card, sending nothing', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { store, done } = making(4, [result], ['view'])
  const page = mount(card(store))
  await page.settle()
  await page.settle(done)
  const cells = () => page.said().filter((b) => /^第 \d 张$/.test(b))
  const shown = cells()
  await page.click('第 3 张')
  expect({ shown, left: cells(), selects: actions.select.mock.calls, sent: execute.mock.calls }).toEqual({
    shown: ['第 2 张', '第 3 张', '第 4 张', '第 5 张'],
    left: [],
    selects: [['n1']],
    sent: [],
  })
})

it.each([
  ['selects it, as a click on its picture would', false, [['n1']]],
  ['keeps the selection it is in', true, []],
])('a result picked from the two by two of a card %s', async (_, selected, selects) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  actions.select.mockClear()
  const { store, done } = making(4)
  const page = mount(card(store, { selected }))
  await page.settle()
  await page.settle(done)
  await page.click('第 2 张')
  expect(actions.select.mock.calls).toEqual(selects)
})

it('a card left once its run of four is done shows its picture again', async () => {
  const { store, done } = making(4)
  const page = mount(soloCard(store))
  await page.settle()
  await page.settle(done)
  page.show(soloCard(store, { selected: false, solo: false }))
  expect(overview(page)).toEqual([])
})

/**
 * Text `t1`, which feeds picture `n1`'s prompt along line `e1`, its words, `text`, joining the picture's own by
 * `textMode`; none is a line drawn before lines joined, whose words take the place of the picture's own.
 */
const words = { id: 't1', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } }
const fed = (textMode?: TextMode, text = words.params.text) => {
  const store = storeWith()
  store.set({
    doc: {
      nodes: { n1: picture(textMode && { textMode }), t1: { ...words, params: { ...words.params, text } } },
      edges: { e1: { id: 'e1', from: { node: 't1', port: 'text' }, to: { node: 'n1', port: 'prompt' } } },
    },
  })
  return store
}

it.each<[string, TextMode | undefined, string, boolean]>([
  ['its own prompt, then the text’s name, its words going after', 'after', '海边的灯塔文本 1', true],
  ['the text’s name, then its own prompt, its words going before', 'before', '文本 1海边的灯塔', true],
  ['the text’s name and words in place of its own prompt, by a line drawn before lines joined', undefined, '文本 1雪中灯塔', false],
])('a picture selected with others that a text feeds shows %s', async (_, textMode, shown, own) => {
  const page = mount(card(fed(textMode), { selected: true, wired: 'prompt:e1' }))
  await page.settle()
  expect({ shown: page.text().includes(shown), own: page.text().includes('海边的灯塔') }).toEqual({ shown: true, own })
})

const wrapped = { shown: '文本 1{}海边的灯塔', marked: true, own: true, tip: '一幅海边的灯塔的水彩画' }
it.each<[string, TextMode | undefined, typeof wrapped]>([
  ['a line that joins after, shows first, marked, with the prompt they make in its tip', 'after', wrapped],
  ['a line that joins before, shows first, marked, with the prompt they make in its tip', 'before', wrapped],
  ['a line that joins in place, shows first, marked, with the prompt they make in its tip', 'replace', wrapped],
  [
    'an old line, shows its words as written in place of the picture’s own prompt, unmarked, with them in its tip',
    undefined,
    { shown: '文本 1一幅{prompt}的水彩画', marked: false, own: false, tip: '一幅{prompt}的水彩画' },
  ],
])('a text with {prompt} in its words on a picture selected with others, on %s', async (_, textMode, look) => {
  const page = mount(card(fed(textMode, '一幅{prompt}的水彩画'), { selected: true, wired: 'prompt:e1' }))
  await page.settle()
  const spans = page.tagged('span')
  expect({
    shown: page.text().includes(look.shown),
    marked: spans.some((a) => a.class === 'prompt-snippet-wraps'),
    own: page.text().includes('海边的灯塔'),
    tip: spans.find((a) => a.class === 'prompt-snippet-name')?.['data-tip'],
  }).toEqual({ ...look, shown: true })
})

it.each<[string, TextMode | undefined, number]>([
  ['adds to keeps a field to write its own prompt in', 'after', 1],
  ['takes the words of in place of its own has no field, as its own would not be used', undefined, 0],
])('the one picture selected that a text %s', async (_, textMode, fields) => {
  const page = mount(opened(fed(textMode), { wired: 'prompt:e1' }))
  await page.settle()
  expect(page.tagged('textarea').length).toBe(fields)
})

it('a resting still keeps a linked text’s anchor, and selection reveals the prompt and the way to disconnect it', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const store = fed('after')
  const page = mount(card(store, { wired: 'prompt:e1' }))
  await page.fire('pointerover', 'card2d-stack')
  expect(ports(page)).toMatchObject([{ end: 'e1', says: '文本：已连接 1' }])
  expect(page.said()).not.toContain('断开')
  await page.settle(() => page.show(opened(store, { wired: 'prompt:e1' })))
  expect(page.text()).toContain('海边的灯塔，雪中灯塔')
  await page.click('断开')
  expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({ command: 'edge.disconnect', args: { id: 'e1' } })
})

it.each([
  ['a text’s card has a port to draw a line from', TEXT, true],
  ['a note’s card has none, as its words feed nothing', NOTE, false],
])('%s', async (_, type, port) => {
  const store = fed()
  store.set({ doc: { nodes: { t1: { ...words, type } }, edges: {} } })
  const page = mount(
    <TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="full" selected={false} feeds={false} dimmed={false} />,
  )
  await page.settle()
  expect(page.tagged('span').some((a) => a['data-port'] === 't1')).toBe(port)
})

it('a text’s card shows its words, and sends what is written in it once the card is left', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const store = fed()
  const text = (selected: boolean) => (
    <TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="full" selected={selected} feeds dimmed={false} />
  )
  const page = mount(text(false))
  await page.settle()
  const shown = page.text().includes('雪中灯塔')
  await page.settle(() => page.show(text(true)))
  await page.type('写下可复用的提示词', '雨中灯塔')
  await page.settle(() => page.show(text(false)))
  expect({ shown, sent: commandsOf(execute).at(-1) }).toEqual({
    shown: true,
    sent: { command: 'node.setParams', args: { id: 't1', params: { text: '雨中灯塔' } } },
  })
})

it('a linked snippet previews its live words in the language notice as well as the joined prompt', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const store = fed('after', 'at night')
  const { doc, backend } = store.state
  const english = [{ of: '灯塔，日出', text: 'a lighthouse at sunrise' }]
  const n1 = picture({ textMode: 'after', recipe: { ...recipe, prompt: '灯塔', english } })
  store.set({
    backend: { ...backend, models: backend.models.map((m) => ({ ...m, promptLanguages: ['en'] })) },
    doc: { ...doc, nodes: { ...doc.nodes, n1 } },
  })
  const page = mount(
    <>
      <TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="full" selected feeds dimmed={false} />
      {soloCard(store, { wired: 'prompt:e1' })}
    </>,
  )
  await page.type('写下可复用的提示词', '日出')
  expect(page.text()).toContain('灯塔，日出')
  expect(page.text()).toContain('a lighthouse at sunrise')
  expect(page.text()).not.toContain('看不懂中文提示词')
  await page.type('写下可复用的提示词', '日落')
  expect(page.text()).toContain('灯塔，日落')
  expect(page.text()).toContain('SDXL 看不懂中文提示词')
  expect(page.text()).not.toContain('a lighthouse at sunrise')
})

it('a picture runs on the words just written in the text it takes them from, before the document shows them', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  actions.run.mockClear()
  actions.askPrompt.mockClear()
  const store = storeWith()
  store.set({
    doc: {
      nodes: { n1: picture(), t2: { ...words, id: 't2', params: { name: '文本 2', text: '' } } },
      edges: { e2: { id: 'e2', from: { node: 't2', port: 'text' }, to: { node: 'n1', port: 'prompt' } } },
    },
  })
  const both = (writing: boolean) => (
    <>
      <TextCard store={store} id="t2" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="full" selected={writing} feeds dimmed={false} />
      {soloCard(store, { wired: 'prompt:e2' })}
    </>
  )
  const page = mount(both(true))
  await page.settle()
  await page.type('写下可复用的提示词', '雨中灯塔')
  await page.settle(() => page.show(both(false)))
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect({ ran: actions.run.mock.calls, asked: actions.askPrompt.mock.calls }).toEqual({ ran: [['n1']], asked: [] })
})

it('a text’s card too far to read, at block, shows what it is in place of its words', async () => {
  const page = mount(
    <TextCard store={fed()} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="block" selected={false} feeds dimmed={false} />,
  )
  await page.settle()
  expect(page.tagged('span').some((a) => a.role === 'img' && a['aria-label'] === '文本 1')).toBe(true)
})

it('a text’s card at compact shows its words, so texts tell apart zoomed out', async () => {
  const page = mount(
    <TextCard store={fed()} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier="compact" selected={false} feeds dimmed={false} />,
  )
  await page.settle()
  expect(page.text()).toContain('雪中灯塔')
})

it('a text’s card at compact boxes its field to the whole lines it holds, so no part of one shows as it scrolls', async () => {
  const store = fed()
  const seven = '一\n二\n三\n四\n五\n六\n七'
  store.set({ doc: { nodes: { t1: { ...words, params: { ...words.params, text: seven } } }, edges: {} } })
  const page = mount(
    <TextCard store={store} id="t1" rect={{ x: -400, y: 0, ...textBox(seven) }} tier="compact" selected feeds dimmed={false} />,
  )
  await page.settle()
  // Seven lines of 20 px hold three whole lines of 40 px, with the words' padding and margins.
  expect({ fields: page.tagged('textarea').length, height: page.styleOf('card2d-words')?.height }).toEqual({
    fields: 1,
    height: `${TEXT_WORDS.inset + 3 * 40}px`,
  })
})

it.each(['full', 'compact'] as const)('a text just added at %s shows its field, which takes the keys as asked', async (tier) => {
  const store = fed()
  store.set({ writeText: 't1' })
  const page = mount(<TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier={tier} selected feeds dimmed={false} />)
  await page.settle()
  // The ask is let go of once a field has taken the keys; one left asking would focus a field selected later.
  expect({ fields: page.tagged('textarea').length, asking: store.state.writeText }).toEqual({ fields: 1, asking: null })
})

it('a text the kernel did not make keeps its words, says why, and can be written on, asked for again or closed', async () => {
  const store = fed()
  const retry = vi.fn()
  const node = { id: 'k', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 2', text: '雾中灯塔' } }
  store.set({
    added: [{ key: 'k', asks: { command: 'node.create', args: node, id: 'r' }, node, notMade: { message: '磁盘空间不足', retry } }],
  })
  const page = mount(
    <TextCard store={store} id="k" rect={{ x: 0, y: 0, ...textBox('') }} tier="full" selected={false} feeds={false} dimmed={false} />,
  )
  await page.settle()
  expect([page.valueOf('写下可复用的提示词'), page.text().includes('磁盘空间不足')]).toEqual(['雾中灯塔', true])
  await page.type('写下可复用的提示词', '雾中的灯塔')
  await page.fire('focusout', 'card2d-field')
  expect(store.state.added[0]?.node?.params.text).toBe('雾中的灯塔')
  await page.click('重试')
  await page.click('关闭')
  expect([retry.mock.calls.length, store.state.added]).toEqual([1, []])
})

it('a card whose run waits for the words of a text says 排队中, with why in the tip, over what its last run came to', async () => {
  const store = storeWith(picture(), [{ node: 'n1', state: 'failed', kind: 'generate', message: '显存不足' }])
  store.set({ starting: new Map([['n1', '提示词片段 1 正在保存']]) })
  const page = mount(card(store))
  await page.settle()
  const badges = page.tagged('span').filter((s) => s.class?.split(' ').includes('card2d-state'))
  expect(badges.map((b) => b['data-tip'])).toEqual(['排队中：提示词片段 1 正在保存'])
  expect(page.text()).toContain('排队中')
})

it('a text the kernel takes long to make can be closed', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const store = fed()
  const node = { id: 'k', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 2', text: '' } }
  store.set({ added: [{ key: 'k', asks: { command: 'node.create', args: node, id: 'r' }, node }] })
  const page = mount(
    <TextCard store={store} id="k" rect={{ x: 0, y: 0, ...textBox('') }} tier="full" selected feeds={false} dimmed={false} />,
  )
  await page.settle()
  const early = page.said().includes('关闭')
  await page.settle(() => vi.advanceTimersByTime(300))
  const late = page.text().includes('提示词片段 2')
  await page.click('关闭')
  expect([early, late, page.text()]).toEqual([false, true, ''])
})

it('what is typed on a text not made yet as someone else signs in goes with the text, unsent', async () => {
  const store = fed()
  const node = { id: 'k', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 2', text: '' } }
  store.set({ added: [{ key: 'k', asks: { command: 'node.create', args: node, id: 'r' }, node }] })
  let leave: () => void = () => undefined
  vi.spyOn(store, 'beforeHandover').mockImplementation((call) => {
    leave = call
    return () => undefined
  })
  const page = mount(
    <TextCard store={store} id="k" rect={{ x: 0, y: 0, ...textBox('') }} tier="full" selected feeds={false} dimmed={false} />,
  )
  await page.settle()
  await page.type('写下可复用的提示词', '雾中灯塔')
  await page.settle(() => leave())
  expect(store.state.added[0]?.node?.params.text).toBe('雾中灯塔')
})

it('a text’s card grows with the lines written in it before they are sent, and only the page knows of them', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const store = fed()
  const page = mount(<TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 76 }} tier="full" selected feeds dimmed={false} />)
  await page.settle()
  await page.type('写下可复用的提示词', '一\n二\n三\n四\n五')
  expect({ growing: store.state.growing, sent: execute.mock.calls }).toEqual({ growing: { id: 't1', h: 36 + 5 * 20 }, sent: [] })
})

it('a text’s card whose words were refused as its field was left is as tall as its words again', async () => {
  // The kernel answers a refusal at the revision it is at, which the page's copy already shows.
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code: 'forbidden', message: '仅查看', rev: 9 } as never)
  const store = fed()
  store.set({ rev: 9 })
  const text = (selected: boolean) => (
    <TextCard store={store} id="t1" rect={{ x: -400, y: 0, w: 320, h: 76 }} tier="full" selected={selected} feeds dimmed={false} />
  )
  const page = mount(text(true))
  await page.settle()
  await page.type('写下可复用的提示词', '一\n二\n三\n四\n五')
  await page.settle(() => page.show(text(false)))
  expect({ growing: store.state.growing, words: store.state.doc.nodes.t1?.params }).toEqual({ growing: null, words: words.params })
})

it.each([
  ['full', true],
  ['compact', true],
  ['block', false],
  ['dot', false],
] as const)('a text’s card at %s draws the port to drag its line from: %s', async (tier, port) => {
  const page = mount(
    <TextCard store={fed()} id="t1" rect={{ x: -400, y: 0, w: 320, h: 160 }} tier={tier} selected={false} feeds dimmed={false} />,
  )
  await page.settle()
  expect(page.tagged('span').some((a) => a['data-port'] === 't1')).toBe(port)
})

it('a picture’s description is not marked by the spelling checker', () => {
  const page = mount(opened(storeWith()))
  expect(page.tagged('textarea').map((a) => a.spellCheck)).toEqual([false])
})

it('the model picker lists the model a picture was made with once, under 最近', async () => {
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [] } as never)
  // An open menu fits itself into the window and closes on Escape.
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('innerHeight', 900)
  const offered = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
  const info = { ...backend, backends: [{ id: 'b', name: '本机', ready: true, offers: offered }] }
  const page = mount(opened(storeWith(picture(), [], undefined, info)))
  await page.settle()
  await page.click('SDXL')
  await page.settle()
  expect(page.tagged('button').filter((b) => b.role === 'menuitemradio' && b['aria-label'] === 'SDXL')).toHaveLength(1)
})

it.each<[string, object, Partial<Recipe>, { solo: boolean; wired?: string }, string[], boolean]>([
  ['pure text-to-image shows no media add button when selected', { capabilities: ['text-to-image'] }, {}, { solo: true }, [], false],
  [
    'pure text-to-video shows no media add button when selected',
    { capabilities: ['text-to-video'] },
    { output: 'video' },
    { solo: true },
    [],
    false,
  ],
  [
    'single-use reference model hides optional add when unselected',
    { capabilities: ['text-to-image', 'references'], imageInputs: { mode: 'references', maxImages: 4 } },
    {},
    { solo: false },
    [],
    false,
  ],
  [
    'single-use reference model exposes a direct data-port-in button when opened',
    { capabilities: ['text-to-image', 'references'], imageInputs: { mode: 'references', maxImages: 4 } },
    {},
    { solo: true },
    ['reference'],
    false,
  ],
  [
    'image-to-video model shows a required first-frame placeholder even unselected',
    { capabilities: ['image-to-video'] },
    { output: 'video' },
    { solo: false },
    ['first'],
    true,
  ],
  [
    'single-source edit model shows a required source placeholder even unselected',
    { capabilities: ['image-to-image'], imageInputs: { mode: 'source', maxImages: 1 } },
    {},
    { solo: false },
    ['init'],
    true,
  ],
  [
    'a video wired with a last frame requires a first frame placeholder',
    { capabilities: ['text-to-video', 'image-to-video', 'last-frame'] },
    { output: 'video' },
    { solo: false, wired: 'last:e1' },
    ['first'],
    true,
  ],
])('card media input controls: %s', async (_, modelExtra, recipePatch, opts, portsIn, required) => {
  const info = { ...backend, models: [{ ...backend.models[0], ...modelExtra }] }
  const node = picture({ recipe: { ...recipe, ...recipePatch } })
  const store = storeWith(node, [], undefined, info)
  if (opts.wired === 'last:e1') {
    store.set({
      doc: {
        nodes: { n1: node, s1: picture({ name: '尾帧图', recipe: null }) },
        edges: { e1: { id: 'e1', from: { node: 's1', port: 'out' }, to: { node: 'n1', port: 'last' } } },
      },
    })
  }
  if (opts.solo) store.set({ openCard: 'n1' })
  const page = mount(card(store, { selected: opts.solo, solo: opts.solo, ...(opts.wired ? { wired: opts.wired } : {}) }))
  await page.settle()
  const addButtons = page.tagged('button').filter((b) => b.class?.startsWith('card2d-input-add'))
  expect({
    ports: addButtons.map((b) => b['data-port-in']),
    required: addButtons.some((b) => b.class?.includes('required')),
  }).toEqual({ ports: portsIn, required })
})

it.each<[string, object, Partial<Recipe>, string, string]>([
  ['missing source image', { capabilities: ['image-to-image'], imageInputs: { mode: 'source', maxImages: 1 } }, {}, '缺原图', '请添加原图'],
  [
    'missing required reference image',
    { capabilities: ['image-to-image', 'references'], imageInputs: { mode: 'references', references: 2 } },
    {},
    '缺参考图',
    '需要 2 张参考图',
  ],
  ['missing first frame', { capabilities: ['image-to-video'] }, { output: 'video' }, '缺首帧', '请添加首帧'],
])(
  'a card run button replaces 生成 with a single short label for %s while keeping full details in its tip',
  async (_, modelExtra, patch, short, tip) => {
    const info = { ...backend, models: [{ ...backend.models[0], ...modelExtra }] }
    const page = mount(opened(storeWith(picture({ recipe: { ...recipe, ...patch } }), [], undefined, info)))
    await page.settle()
    const btn = page.tagged('button').find((b) => b.class === 'card2d-run')
    expect({ said: page.said().includes(short), noDouble: !page.said().some((s) => s.includes('生成')), tip: btn?.['data-tip'] }).toEqual({
      said: true,
      noDouble: true,
      tip,
    })
  },
)

it('添加输入 stands among the chips while nothing goes in, and with what goes in, over them, once something does', async () => {
  const store = storeWith()
  const page = mount(opened(store))
  const order = () => {
    const said = page.said()
    return said.indexOf('添加输入') < said.findIndex((b) => b.includes('SDXL')) ? 'over' : 'among'
  }
  await page.settle()
  const none = order()
  await page.settle(() => {
    store.set({
      doc: {
        nodes: { n1: picture(), s1: { ...picture({ name: '海岸' }), id: 's1' } },
        edges: { e1: { id: 'e1', from: { node: 's1', port: 'out' }, to: { node: 'n1', port: 'reference' } } },
      },
    })
    page.show(soloCard(store, { wired: 'reference:e1' }))
  })
  expect([none, order()]).toEqual(['among', 'over'])
})

it('a multi-use selected card expands an in-card menu of data-port-in options', async () => {
  const page = mount(opened(storeWith()))
  await page.settle()
  expect(page.said()).toContain('添加输入')
  await page.click('添加输入')
  const items = page.tagged('button').filter((b) => b.class === 'card2d-input-option')
  expect(items.map((b) => b['data-port-in'])).toEqual(['reference', 'init'])
})

it('connected inputs keep order, count legacy aliases toward the declared slot, flag overflow, and offer model swap or unlink', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const info = {
    ...backend,
    models: [{ ...backend.models[0], capabilities: ['image-to-image', 'references'], imageInputs: { mode: 'source', maxImages: 1 } }],
  }
  const s1 = picture({ name: '主角正面', recipe: null })
  const s2 = picture({ name: '主角侧面', recipe: null })
  const store = storeWith(picture(), [], undefined, info)
  store.set({
    doc: {
      nodes: { n1: picture(), s1, s2 },
      edges: {
        e1: { id: 'e1', from: { node: 's1', port: 'out' }, to: { node: 'n1', port: 'reference' } },
        e2: { id: 'e2', from: { node: 's2', port: 'out' }, to: { node: 'n1', port: 'init' } },
      },
    },
  })
  const page = mount(soloCard(store, { wired: 'reference:e1 init:e2' }))
  await page.settle()
  const thumbs = page.tagged('img').filter((i) => i.class === 'card2d-input-thumb')
  expect(thumbs.map((i) => i.alt)).toEqual(['主角正面', '主角侧面'])
  const runBtn = page.tagged('button').find((b) => b.class === 'card2d-run')
  expect({
    overflow: page.text().includes('超上限'),
    banner: page.text().includes('最多添加 1 张'),
    shortLabel: page.said().includes('检查输入'),
    noDouble: !page.text().includes('无法生成'),
    tip: runBtn?.['data-tip'],
  }).toEqual({ overflow: true, banner: true, shortLabel: true, noDouble: true, tip: '最多添加 1 张原图' })
  await page.click('换模型')
  expect(store.state.choosingModel).toBe('n1')
  await page.click('断开「主角侧面」')
  expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({ command: 'edge.disconnect', args: { id: 'e2' } })
})

it('a card says 超上限 of the fifth reference on a model that takes four, not of the picture it starts from', async () => {
  const able = { capabilities: ['text-to-image', 'image-to-image', 'references'], imageInputs: { maxReferences: 4 } }
  const store = storeWith(picture(), [], undefined, { ...backend, models: [{ ...backend.models[0], ...able }] })
  const roles = ['reference', 'reference', 'reference', 'reference', 'init', 'reference']
  const nodes = Object.fromEntries(roles.map((_, i) => [`s${i}`, picture({ name: `图${i}`, recipe: null })]))
  const edges = Object.fromEntries(
    roles.map((port, i) => [`e${i}`, { id: `e${i}`, from: { node: `s${i}`, port: 'out' }, to: { node: 'n1', port } }]),
  )
  store.set({ doc: { nodes: { n1: picture(), ...nodes }, edges } })
  const page = mount(soloCard(store, { wired: 'reference:e0 reference:e1 reference:e2 reference:e3 init:e4 reference:e5' }))
  await page.settle()
  expect(page.tagged('span').filter((s) => s.class?.startsWith('card2d-input-chip') && s.class.includes('warn'))).toHaveLength(1)
  expect(page.text().match(/超上限/g)).toHaveLength(1)
  expect(page.text()).toContain('最多添加 4 张参考图')
})

it.each<[TextMode | undefined, string, string, string]>([
  ['after', '有雾', '加在后面', '海边的灯塔，有雾'],
  ['before', '有雾', '加在前面', '有雾，海边的灯塔'],
  ['replace', '有雾', '替换', '有雾'],
  ['replace', '远景，{prompt}，有雾', '按 {prompt} 插入', '远景，海边的灯塔，有雾'],
  [undefined, '远景，{prompt}', '替换', '远景，{prompt}'],
])('the selected card immediately shows what will be sent for %s with %s', async (mode, text, label, final) => {
  const page = mount(opened(fed(mode, text), { wired: 'prompt:e1' }))
  await page.settle()
  expect(page.text()).toContain(label)
  expect(page.text()).toContain(final)
  expect(page.tagged('div').filter((d) => d['aria-label'] === '完整提示词')).toHaveLength(1)
  expect(page.text().includes('海边的灯塔')).toBe(label !== '替换')
  expect(page.text().includes('原提示词已保留')).toBe(label === '替换')
})

it.each<[TextMode | undefined, string, boolean]>([
  ['replace', '有雾', false],
  [undefined, '远景，{prompt}', false],
  ['replace', '远景，{prompt}', true],
])('a card fed by %s with %s focuses only its own field and closes again', async (mode, text, own) => {
  const page = mount(soloCard(fed(mode, text), { wired: 'prompt:e1' }))
  await page.fire('click', 'card2d-prompt')
  expect(page.said()).toContain('完整提示词')
  expect(page.focused() !== undefined).toBe(own)
  await page.click(page.said().find((b) => b.startsWith('收起')) ?? '')
  expect(page.said()).not.toContain('完整提示词')
})

it('typing updates the full prompt before blur without sending a project edit', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const page = mount(opened(fed('after', '阴天'), { wired: 'prompt:e1' }))
  await page.type('描述你想要的画面，回车生成', '江上的渡轮')
  expect(page.text()).toContain('江上的渡轮，阴天')
  expect(page.text()).not.toContain('海边的灯塔，阴天')
  expect(execute).not.toHaveBeenCalled()
})

it('a refused edit leaves the next run’s full prompt at the saved wording', async () => {
  const store = fed('after', '阴天')
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code: 'failed', message: '找不到这张图', rev: 0 })
  const page = mount(opened(store, { wired: 'prompt:e1' }))
  await page.type('描述你想要的画面，回车生成', '江上的渡轮')
  expect(page.text()).toContain('江上的渡轮，阴天')
  await page.fire('focusout', 'card2d-field')
  expect(page.text()).toContain('海边的灯塔，阴天')
})

it('a card of a shot says what the shot does, until it is written in, and again once 恢复为分镜文字 or an empty field takes that back', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const field = '描述你想要的画面，回车生成'
  const saying = (prompt: string) => {
    const store = storeWith()
    const n2 = { ...picture({ shotId: 's1', recipe: { ...recipe, prompt } }), id: 'n2' }
    store.set({ doc: { nodes: { n2, ...storyOf('s1', '船靠岸') }, edges: {} } })
    return mount(opened(store, { id: 'n2' }))
  }
  const follows = saying('')
  expect([follows.valueOf(field), follows.said().includes('恢复为分镜文字')]).toEqual(['船靠岸', false])
  await follows.type(field, '')
  await follows.fire('focusout', 'card2d-field')
  expect([follows.valueOf(field), execute.mock.calls]).toEqual(['船靠岸', []])
  await follows.type(field, '雾中的码头')
  await follows.fire('focusout', 'card2d-field')
  const own = saying('雾中的码头')
  await own.click('恢复为分镜文字')
  expect(execute.mock.calls.map(([{ args }]) => args)).toEqual([
    { id: 'n2', recipe: { prompt: '雾中的码头' } },
    { id: 'n2', recipe: { prompt: '' } },
  ])
})

it('copying a long prompt includes the original lines and the entire snippet', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  const words = '水面有薄雾\n'.repeat(20) + '远处有一艘渡轮'
  const page = mount(opened(fed('after', words), { wired: 'prompt:e1' }))
  await page.click('复制完整提示词')
  expect(writeText).toHaveBeenCalledWith('海边的灯塔，' + words)
})

it('the card can change the join without editing its own prompt or the shared snippet', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const page = mount(opened(fed('after'), { wired: 'prompt:e1' }))
  await page.click('加在后面')
  await page.click('加在前面')
  expect(commandsOf(execute)).toEqual([{ command: 'node.setParams', args: { id: 'n1', params: { textMode: 'before' } } }])
})

it('a card offers an on-demand prompt snippet button, expands 完整提示词 only when linked, and flags legacy prompts on promptless workflows', async () => {
  const plain = mount(opened(storeWith()))
  await plain.settle()
  expect({
    addSnippet: plain.tagged('button').some((b) => b.class?.includes('card2d-snippet-add') && b['data-port-in'] === 'prompt'),
    fullToggle: plain.said().includes('完整提示词'),
  }).toEqual({ addSnippet: true, fullToggle: false })

  const linked = mount(opened(fed('after'), { wired: 'prompt:e1' }))
  await linked.settle()
  expect(linked.tagged('button').some((b) => b.class?.includes('card2d-snippet-add'))).toBe(false)
  expect(linked.text()).toContain('海边的灯塔，雪中灯塔')
  await linked.click('完整提示词')
  expect(linked.tagged('div').some((d) => d.class === 'prompt-full-preview')).toBe(false)
  await linked.click('完整提示词')
  expect(linked.tagged('div').some((d) => d.class === 'prompt-full-preview' && d['aria-label'] === '完整提示词')).toBe(true)
  expect(linked.text()).toContain('海边的灯塔')
  expect(linked.text()).toContain('雪中灯塔')

  const noPromptInfo = { ...backend, models: [{ ...backend.models[0], takes: ['size'] }] }
  const noPrompt = storeWith(picture(), [], undefined, noPromptInfo)
  noPrompt.set({
    doc: {
      nodes: { n1: picture(), t1: words },
      edges: { e1: { id: 'e1', from: { node: 't1', port: 'text' }, to: { node: 'n1', port: 'prompt' } } },
    },
  })
  const legacy = mount(opened(noPrompt, { wired: 'prompt:e1' }))
  await legacy.settle()
  expect({
    textarea: legacy.tagged('textarea').length,
    warning: legacy.text().includes('当前工作流不接收提示词'),
    unlink: legacy.said().includes('断开'),
  }).toEqual({ textarea: 0, warning: true, unlink: true })
})

it('a draft card mirrors formal input controls, drop zones, required blocking, and honest pricing labels', async () => {
  const cloudBackend = (prices?: { tier: string; per: 'run'; amount: number; currency: string }[]) => ({
    models: [
      {
        id: 'vid',
        name: 'CloudVid',
        backend: 'cloud',
        tiers: [''],
        capabilities: ['image-to-video'],
        ...(prices ? { prices } : {}),
      },
    ],
    backends: [
      {
        id: 'cloud',
        name: '云端平台',
        cloud: true,
        ready: true,
        offers: { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] },
      },
    ],
    runsOn: {},
  })
  const vidRecipe = { ...recipe, model: 'vid', output: 'video' as const }
  const source = picture({ name: '起手图', recipe: null })
  const create = vi.fn()

  // Missing required first frame: blocks create and shows required placeholder + drop zone passthrough.
  const storeMissing = storeWith(source, [], undefined, cloudBackend())
  const missing = mount(
    <DraftCard
      store={storeMissing}
      draft={{ at: { x: 0, y: 0 }, recipe: vidRecipe, inputs: [] }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      takes="first"
      drop={{ zone: 'first', blockers: { reference: null, init: null, control: null, first: null, last: null, prompt: null } }}
      change={() => undefined}
      create={create}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  await missing.settle()
  const missingRun = missing.tagged('button').find((b) => b.class === 'card2d-run')
  expect({
    reqPort: missing.tagged('button').some((b) => b.class === 'card2d-input-add required' && b['data-port-in'] === 'first'),
    dropZone: missing.tagged('div').some((d) => d.class === 'drop-zone target' && d['data-port-in'] === 'first'),
    shortLabel: missing.text().includes('缺首帧'),
    noDouble: !missing.text().includes('生成'),
    tip: missingRun?.['data-tip'],
  }).toEqual({ reqPort: true, dropZone: true, shortLabel: true, noDouble: true, tip: '请添加首帧' })
  await missing.fire('click', 'card2d-run')
  expect(create).not.toHaveBeenCalled()

  // Wired first frame on unpriced cloud shows 价格未知; explicit zero price shows 免费.
  vi.useFakeTimers()
  const asked = vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true })
  const wired = mount(
    <DraftCard
      store={storeMissing}
      draft={{ at: { x: 0, y: 0 }, recipe: vidRecipe, inputs: [{ from: 'n1', role: 'first' }] }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      change={() => undefined}
      create={create}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  await wired.settle(() => vi.advanceTimersByTime(400))
  expect({
    thumb: wired.tagged('img').some((i) => i.class === 'card2d-input-thumb' && i.alt === '起手图'),
    unknown: wired.text().includes('价格未知'),
  }).toEqual({ thumb: true, unknown: true })

  const freeStore = storeWith(source, [], undefined, cloudBackend([{ tier: '', per: 'run', amount: 0, currency: 'USD' }]))
  const freeDraft = mount(
    <DraftCard
      store={freeStore}
      draft={{ at: { x: 0, y: 0 }, recipe: vidRecipe, inputs: [{ from: 'n1', role: 'first' }] }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      change={() => undefined}
      create={create}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  asked.mockResolvedValue({ ok: true, cost: { amount: 0, currency: 'USD' } })
  await freeDraft.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(asked.mock.lastCall?.[1]).toEqual([{ node: 'n1', role: 'first' }])
  expect({ free: freeDraft.text().includes('免费'), unknown: freeDraft.text().includes('价格未知') }).toEqual({
    free: true,
    unknown: false,
  })
})

it('a new video shows its price beside its button', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true, seconds: 40, cost: { amount: 0.8, currency: 'USD' } })
  const cloud = {
    ...backend,
    models: [{ id: 'vid', name: 'CloudVid', backend: 'b', tiers: [''], capabilities: ['text-to-video'] }],
    backends: [{ ...backend.backends[0], cloud: true }],
  }
  const page = mount(
    <DraftCard
      store={storeWith(picture(), [], undefined, cloud)}
      draft={{ at: { x: 0, y: 0 }, recipe: { ...recipe, model: 'vid', output: 'video' }, inputs: [] }}
      rect={{ x: 0, y: 0, w: 320, h: 240 }}
      change={() => undefined}
      create={() => undefined}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect(page.text()).toContain('US$0.80')
})

it('a draft that comes back with its words has the caret after them', async () => {
  const page = mount(
    <DraftCard
      store={storeWith(picture({ recipe }))}
      draft={{ at: { x: 0, y: 0 }, recipe: { ...recipe, prompt: '雾中灯塔' }, inputs: [] }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      change={() => undefined}
      create={() => undefined}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  await page.settle()
  expect(page.caret()).toBe('雾中灯塔'.length)
})

const drafted = (store: Store, props: Partial<ComponentProps<typeof DraftCard>>) => (
  <DraftCard
    store={store}
    draft={{ at: { x: 0, y: 0 }, recipe: { ...recipe, prompt: '雾中灯塔' }, inputs: [] }}
    rect={{ x: 0, y: 0, w: 360, h: 240 }}
    change={() => undefined}
    create={() => undefined}
    cancel={() => undefined}
    leave={() => undefined}
    {...props}
  />
)

it.each(['card', 'closed card', 'draft'])('a %s offers one paid platform without choosing or generating on mount', async (kind) => {
  const info = {
    ...backend,
    models: [
      ...backend.models,
      { ...backend.models[0], backend: 'web', prices: [{ tier: '', amount: 0.12, currency: 'USD', per: 'run' }] },
    ],
    backends: [
      { ...backend.backends[0], ready: false },
      { ...backend.backends[0], id: 'web', name: '画室', cloud: true },
    ],
  }
  const store = storeWith(picture(), [], undefined, info)
  const create = vi.fn()
  actions.run.mockClear()
  const runOn = vi.spyOn(api, 'runOn').mockImplementation(async (id, where) => {
    store.set({ backend: { ...store.state.backend, runsOn: { [id]: where } } })
  })
  onTestFinished(() => runOn.mockRestore())
  const page = mount(kind === 'draft' ? drafted(store, { create }) : kind === 'card' ? opened(store) : soloCard(store))
  await page.settle()
  expect(page.text()).toMatch(/选用 画室.*云端 US\$0\.12\/次/)
  expect(runOn).not.toHaveBeenCalled()
  await page.click('选用云端「画室」，US$0.12/次')
  expect(runOn.mock.calls).toEqual([['m', 'web']])
  expect(page.tagged('textarea').length > 0).toBe(kind !== 'closed card')
  if (kind === 'closed card') {
    await page.fire('click', 'card2d-prompt')
    await page.settle()
  }
  expect(page.said()).toContain('画室')
  expect(create).not.toHaveBeenCalled()
  expect(actions.run).not.toHaveBeenCalled()
})

it('keeps the key repair action when no location is usable, without running or saving a location', async () => {
  const info = {
    ...backend,
    models: [...backend.models, { ...backend.models[0], backend: 'web' }],
    backends: [
      { ...backend.backends[0], plugin: 'p', ready: false },
      { ...backend.backends[0], id: 'web', name: '画室', plugin: 'q', cloud: true, key: { state: 'invalid', reason: '401' } },
    ],
  }
  const store = storeWith(picture(), [], undefined, info)
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  onTestFinished(() => runOn.mockRestore())
  actions.run.mockClear()
  const page = mount(soloCard(store))
  await page.click('在哪里运行')
  expect(page.said()).toContain('更换密钥')
  await page.click('更换密钥')
  expect(store.state.place).toEqual({ ...placeAt('engine', 'q'), from: CANVAS })
  expect(runOn).not.toHaveBeenCalled()
  expect(actions.run).not.toHaveBeenCalled()
})

it('the draft run key opens the location choices without accepting the only paid location', async () => {
  const info = {
    ...backend,
    backends: [{ ...backend.backends[0], name: '远程引擎', machine: 'gpu', billed: true }],
  }
  const store = storeWith(picture(), [], undefined, info)
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  onTestFinished(() => runOn.mockRestore())
  const create = vi.fn()
  const runKey = { current: null as (() => void) | null }
  const page = mount(drafted(store, { create, runKey }))
  expect(page.said()).toContain('选用远程「远程引擎」，价格未知')
  await page.settle(() => runKey.current?.())
  expect(page.text()).toContain('「SDXL」在哪里运行')
  expect(runOn).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it('a draft cannot select a place that rejects its connected first frame', async () => {
  const info = {
    ...backend,
    models: [
      { ...backend.models[0], capabilities: ['text-to-video'] },
      { ...backend.models[0], backend: 'web', capabilities: ['image-to-video'] },
    ],
    backends: [...backend.backends, { ...backend.backends[0], id: 'web', name: '影棚', cloud: true }],
  }
  const store = storeWith(picture(), [], undefined, info)
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  onTestFinished(() => runOn.mockRestore())
  const create = vi.fn()
  const draft = { at: { x: 0, y: 0 }, recipe: { ...recipe, output: 'video' as const }, inputs: [{ from: 'n1', role: 'first' as const }] }
  const page = mount(drafted(store, { draft, create }))
  await page.click('选用云端「影棚」，价格未知')
  expect(runOn.mock.calls).toEqual([['m', 'web']])
  expect(create).not.toHaveBeenCalled()
})

it.each<[string, boolean, number | null | undefined, number, boolean, 'button'?]>([
  ['a paid draft with the button partly covered', true, 0.4, 999, true],
  ['native activation of a covered draft button', true, 0.4, 900, true, 'button'],
  ['native activation of a button beside a covered price', false, 0.4, 750, true, 'button'],
  ['native activation of a free button', false, 0, 900, false, 'button'],
  ['a made picture with just the price covered', false, 0.4, 750, true],
  ['a platform with no known price', true, null, 900, true],
  ['a free local draft', true, undefined, 900, false],
  ['an explicit zero price', false, 0, 900, false],
  ['a paid picture clear of the conversation', false, 0.4, 1000, false],
])('a press reveals a covered price before starting a paid run: %s', async (_, draft, amount, left, defer, activate) => {
  vi.useFakeTimers()
  const check: JobCheck = { ok: true, ...(typeof amount === 'number' && { cost: { amount, currency: 'USD' } }) }
  vi.spyOn(api, 'check').mockResolvedValue(check)
  vi.spyOn(api, 'checkNew').mockResolvedValue(check)
  const sent = vi.spyOn(api, 'execute').mockClear().mockResolvedValue({ ok: true, rev: 1, result: null })
  const info = amount === undefined ? backend : { ...backend, backends: [{ ...backend.backends[0], cloud: true }] }
  const store = caughtUp(storeWith(picture(), [], undefined, info))
  store.set({ agentLine: true })
  const run = vi.fn()
  const change = vi.fn()
  const page = mount(draft ? drafted(store, { create: run, change }) : opened(store, { actions: { ...actions, run } }))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  // The fake DOM has no layout. Give the rendered button and the estimate before it separate places.
  const at = (x: number) => ({
    getBoundingClientRect: () => ({ left: x, right: x + 100, width: 100, top: 200, bottom: 228, height: 28 }),
  })
  const button = {
    ...at(900),
    hasAttribute: (name: string) => page.tagged('button').some((b) => b.class === 'card2d-run' && name in b),
    closest: () => ({ querySelector: () => at(700) }),
  }
  Object.assign(document, {
    querySelector: (selector: string) => (selector === '.ask-panel' ? at(left) : selector.includes('.card2d-run') ? button : null),
  })
  const field = '描述你想要的画面，回车生成'
  const press = () => (activate ? page.fire('click', 'card2d-run', { detail: 0 }, button) : page.press(field, 'Enter'))
  await page.type(field, '海上的雾')
  await press()
  expect(store.state.agentLine).toBe(!defer)
  expect(run).toHaveBeenCalledTimes(defer ? 0 : 1)
  if (!defer) return
  expect(page.valueOf(field)).toBe('海上的雾')
  expect(sent).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
  await press()
  expect(store.state.agentLine).toBe(false)
  expect(run).toHaveBeenCalledOnce()
})

const boardVideoBackend = { ...backend, models: [{ ...backend.models[0], capabilities: ['image-to-video'] }] }
it.each<[string, Scope[], Partial<ImageParams>]>([
  ['the viewer is read-only', ['view'], {}],
  ['there is no picture yet', ['view', 'edit'], { results: [] }],
  [
    'the shot already shows a video',
    ['view', 'edit'],
    { results: [{ ...result, kind: 'video', asset: `${'c'.repeat(64)}.mp4`, poster: ASSET, duration: 4 }] },
  ],
])('the storyboard keeps its selection instead of opening a video draft when %s', (_, scopes, params) => {
  const store = storeWith(picture({ shotId: 's1', ...params }), [], scopes, boardVideoBackend)
  const nodes = { ...store.state.doc.nodes, ...storyOf('s1', '船靠岸') }
  store.set({ workspace: 'board', focusShot: 's1', doc: { nodes, edges: {} } })
  videoFromShot(store, 'n1')
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 's1', draftVideo: null })
})

it('keeps the video model chosen on the storyboard when it disappears instead of substituting another in the draft', async () => {
  const store = storeWith(picture({ shotId: 's1' }), [], undefined, boardVideoBackend)
  const draft: act.Draft = {
    at: { x: 0, y: 0 },
    recipe: { ...recipe, output: 'video' },
    inputs: [{ from: 'n1', role: 'first' }],
    moves: 'n1',
    boardChoice: true,
  }
  const change = vi.fn()
  const create = vi.fn()
  const page = mount(drafted(store, { draft, change, create }))
  const { backend } = store.state
  await page.settle(() => store.set({ backend: { ...backend, models: backend.models.map((model) => ({ ...model, id: 'other' })) } }))
  expect(page.said()).toContainEqual(expect.stringContaining('找不到所选模型'))
  expect(change).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it('a video draft has a way back to the shot it follows without asking to run', async () => {
  const store = storeWith(picture({ shotId: 's1' }), [], undefined, boardVideoBackend)
  store.set({ doc: { nodes: { ...store.state.doc.nodes, ...storyOf('s1', '船靠岸') }, edges: {} } })
  const create = vi.fn()
  const draft: act.Draft = {
    at: { x: 0, y: 0 },
    recipe: { ...recipe, output: 'video' },
    inputs: [{ from: 'n1', role: 'first' }],
    moves: 'n1',
  }
  const page = mount(drafted(store, { draft, create }))
  await page.click('在分镜中查看镜头 1')
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 's1' })
  expect(create).not.toHaveBeenCalled()
})

it('creative tools title an unnamed wordless card from visible lettering without replacing a custom name', () => {
  const own: Recipe = {
    ...recipe,
    prompt: '',
    creation: {
      regions: [
        { label: 'object', caption: '隐藏的草稿', bbox: [0, 0, 1, 1], hidden: true },
        { label: 'text', text: '风起归航', caption: '白色粗体', bbox: [0.1, 0.1, 0.9, 0.4] },
      ],
    },
  }
  const shown = (name: string) => card(storeWith(picture({ name, recipe: own, results: [] })))
  const page = mount(shown('未命名'))
  expect(page.text()).toContain('风起归航')
  expect(page.text()).not.toContain('隐藏的草稿')
  page.show(shown('我的海报'))
  expect(page.text()).toContain('我的海报')
  expect(page.text()).not.toContain('风起归航')
})

it('creative tools compose on an unrelated model and a boxes-only edit preserves its unsupported settings', async () => {
  const model = {
    ...backend.models[0],
    name: '组合模型',
    capabilities: ['text-to-image', 'control'],
    creative: {
      layout: { modes: ['generate'] },
      transparent: true,
      drawing: { kinds: ['pose'], fullRange: false },
    },
  }
  const store = storeWith(picture(), [], undefined, {
    ...backend,
    models: [model],
    backends: [
      { ...backend.backends[0], offers: { ...backend.backends[0]!.offers, controls: [{ id: 'pose', name: '姿势', kinds: ['pose'] }] } },
    ],
  })
  const design: NonNullable<Recipe['creation']> = {
    regions: [
      { label: 'object', caption: '灯塔', bbox: [0.1, 0, 1, 1], palette: ['#112233'] },
      { label: 'text', caption: '', bbox: [0, 0, 0.5, 0.5], hidden: true },
    ],
    style: { lighting: '夕阳', palette: ['#FFDB87'] },
    transparent: true,
  }
  let draft: act.Draft = { at: { x: 0, y: 0 }, recipe: { ...recipe, creation: design }, inputs: [] }
  const page = mount(
    drafted(store, {
      draft,
      change: (update) => {
        draft = update(draft)
      },
    }),
  )
  expect(page.said()).toEqual(expect.arrayContaining(['布局 1', '构图', '透明', '创作设置提示']))
  await page.click('创作设置提示')
  expect(page.text()).toContain('区域配色')
  expect(page.text()).toContain('全图配色')
  expect(page.text()).toContain('设置已保留')
  await page.click('创作设置提示')
  await page.click('布局 1')
  expect(page.said()).toContain('显示区域 2')
  expect(page.text()).not.toMatch(/调色板|背景与风格/)
  await page.type('物体的外形、材质和颜色', '港口灯塔')
  await page.click('应用布局')
  expect(draft.recipe.creation).toEqual({ ...design, regions: [{ ...design.regions![0], caption: '港口灯塔' }, design.regions![1]] })
})

it('creative tools keep an oversized saved palette editable and enforce distinct global and region caps', async () => {
  const model = { ...backend.models[0], creative: { layout: { modes: ['generate'], palette: { global: 1, region: 2 } } } }
  const store = storeWith(picture(), [], undefined, { ...backend, models: [model] })
  const design: NonNullable<Recipe['creation']> = {
    regions: [{ label: 'object', caption: '灯塔', bbox: [0, 0, 1, 1], palette: ['#123456'] }],
    style: { palette: ['#0099FF', '#FFCCAA'], lighting: '晨光' },
  }
  let draft: act.Draft = { at: { x: 0, y: 0 }, recipe: { ...recipe, creation: design }, inputs: [] }
  const create = vi.fn()
  const page = mount(
    drafted(store, {
      draft,
      create,
      change: (update) => {
        draft = update(draft)
      },
    }),
  )
  expect(page.tagged('button').find((b) => b.class === 'card2d-run')?.['data-tip']).toContain('全图最多使用 1 种颜色')
  await page.fire('click', 'card2d-run')
  expect(create).not.toHaveBeenCalled()
  await page.click('布局 1')
  expect(page.text()).toContain('已保留原配色')
  expect(page.said()).toEqual(expect.arrayContaining(['删除全图颜色 #0099FF', '删除全图颜色 #FFCCAA']))
  await page.click('删除全图颜色 #FFCCAA')
  await page.click('套用全图色 #0099FF')
  for (const scope of ['全图', '区域']) {
    expect(page.tagged('input').find((i) => i['aria-label'] === scope + ' HEX')).toHaveProperty('disabled')
    expect(page.tagged('button').find((b) => b['aria-label'] === '为' + scope + '取色')).toHaveProperty('disabled')
  }
  await page.click('应用布局')
  expect(draft.recipe.creation).toMatchObject({
    regions: [{ palette: ['#123456', '#0099FF'] }],
    style: { lighting: '晨光', palette: ['#0099FF'] },
  })
})

it('creative tools follow the real role, keeping a background choice when that input becomes a redraw', async () => {
  const model = { ...backend.models[0], creative: { layout: { modes: ['redraw'] }, background: { matchFirst: true }, transparent: true } }
  const store = storeWith(picture({ recipe: null, results: [{ ...result, height: recipe.height }] }), [], undefined, {
    ...backend,
    models: [model],
  })
  let draft: act.Draft = {
    at: { x: 0, y: 0 },
    recipe: { ...recipe, creation: { transparent: true } },
    inputs: [{ from: 'n1', role: 'reference' }],
  }
  const page = mount(
    drafted(store, {
      draft,
      change: (update) => {
        draft = update(draft)
      },
    }),
  )
  expect(page.said()).not.toContain('布局 0')
  await page.click('背景处理')
  await page.click('保留背景')
  expect(draft.recipe.creation).toEqual({ transparent: true, snapback: 'on' })
  page.show(drafted(store, { draft: { ...draft, inputs: [{ from: 'n1', role: 'init' }] } }))
  expect(page.said()).toContain('布局 0')
  expect(page.said()).not.toContain('背景处理')
  await page.click('创作设置提示')
  expect(page.text()).toMatch(/底图重绘.*背景处理.*已保留/)
})

it.each([false, true])(
  'creative tools reopen an editable control at the new size and save with the right adapter (full range: %s)',
  async (fullRange) => {
    const controls = [
      { id: 'tiles', name: '放大', kinds: ['tile-upscale'] },
      { id: 'ink', name: '线稿', kinds: ['lineart'], matchSize: true },
      { id: 'body', name: '姿势', kinds: ['pose'] },
      { id: 'other', family: 'other', name: '其他模型的深度图', kinds: ['depth'] },
    ]
    const model = {
      ...backend.models[0],
      family: 'paper',
      capabilities: ['text-to-image', 'control'],
      creative: { drawing: { kinds: ['pose', 'lineart', 'depth'], fullRange } },
    }
    const target = picture({ recipe: { ...recipe, control: { adapter: 'ink', kind: 'lineart', strength: 0.7, start: 0.2, end: 0.8 } } })
    const store = storeWith(target, [], undefined, {
      ...backend,
      models: [model],
      backends: [{ ...backend.backends[0], offers: { ...backend.backends[0]!.offers, controls } }],
    })
    const drawing = { kind: 'lineart' as const, strokes: [{ points: [{ x: 0.1, y: 0.2 }], diameter: 0.1, erase: false }] }
    const src = { ...picture({ recipe: null, results: [{ asset: ASSET, width: 128, height: 128, drawing }] }), id: 'ink' }
    const edge = { id: 'e', from: { node: 'ink', port: 'image' }, to: { node: 'n1', port: 'control' } }
    store.set({ rev: 1, doc: { nodes: { n1: target, ink: src }, edges: { e: edge } } })
    const asset = 'b'.repeat(64) + '.png'
    vi.spyOn(api, 'importImage').mockResolvedValue(asset)
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['new'] } })
    execute.mockClear()
    const page = mount(opened(store, { wired: 'control:e' }))
    expect(page.said().includes('创作设置提示')).toBe(fullRange)
    await page.click('构图')
    expect(page.said()).toEqual(expect.arrayContaining(['线稿', '姿势', '应用控制图']))
    expect(page.said()).not.toContain('深度图')
    expect(page.tagged('button')[page.said().indexOf('应用控制图')]).not.toHaveProperty('disabled')
    await page.click('姿势')
    await page.click('添加人物')
    await page.fire('load', '制作控制图', {}, { open: true })
    await page.fire('load', '控制图画板', {}, { toBlob: (ready: BlobCallback) => ready(new Blob(['pose'])) })
    await page.click('应用控制图')
    const applied = commandsOf(execute).find((call) => call.command === 'canvas.paste')
    expect(applied?.args).toMatchObject({
      nodes: [
        {
          params: {
            results: [{ asset, width: 512, height: 512, drawing: { kind: 'pose', people: [expect.any(Array), expect.any(Array)] } }],
          },
        },
      ],
      edges: [
        { replace: 'e', control: { adapter: 'body', kind: 'pose', strength: 0.7, start: fullRange ? 0 : 0.2, end: fullRange ? 1 : 0.8 } },
      ],
    })
  },
)

it('creative tools preview the composed video prompt with motion and use only the incoming first frame as the trace', async () => {
  const model = { ...backend.models[0], capabilities: ['image-to-video'], creative: { motion: { mode: 'prompt' } } }
  const clip: Recipe = {
    ...recipe,
    output: 'video',
    duration: 4,
    creation: {
      motion: {
        subject: '海鸥',
        points: [
          { x: 0, y: 0.25, t: 0 },
          { x: 1, y: 0.25, t: 1 },
        ],
      },
    },
  }
  const video = picture({
    recipe: clip,
    results: [{ ...result, kind: 'video', asset: 'c'.repeat(64) + '.mp4', poster: 'd'.repeat(64) + '.png', duration: 4 }],
  })
  const store = storeWith(video, [], undefined, { ...backend, models: [model] })
  const source = { ...picture({ recipe: null }), id: 'frame' }
  const frame = { id: 'f', from: { node: 'frame', port: 'out' }, to: { node: 'n1', port: 'first' } }
  store.set({ doc: { nodes: { n1: video, frame: source, t1: words }, edges: { f: frame } } })
  const page = mount(
    drafted(store, {
      draft: {
        at: { x: 0, y: 0 },
        recipe: clip,
        inputs: [
          { from: 'frame', role: 'first' },
          { from: 't1', role: 'prompt' },
        ],
        textMode: 'after',
      },
    }),
  )
  await page.click('更多设置')
  await page.click('提交内容')
  expect(page.text()).toContain('海边的灯塔，雪中灯塔\n运动提示：海鸥')
  expect(page.text()).toContain('0–4 秒向右移动')
  page.show(opened(store, { wired: 'first:f' }))
  await page.click('运动提示 2')
  expect(page.tagged('img').find((i) => i.alt === '运动底板')?.src).toBe(thumbUrl(ASSET, 1024))
})

it('a new picture being made keeps its words, out of reach, and says so once that takes a while', async () => {
  vi.useFakeTimers()
  try {
    const page = mount(drafted(storeWith(picture({ recipe })), { making: true }))
    await page.settle(() => vi.advanceTimersByTime(299))
    const early = page.text().includes('正在新建')
    await page.settle(() => vi.advanceTimersByTime(1))
    expect({
      early,
      late: page.text().includes('正在新建'),
      words: page.valueOf('描述你想要的画面，回车生成'),
      reached: page.focused(),
      inert: page.tagged('div').find((d) => d.class === 'card2d-box')?.inert !== undefined,
      closes: page.said().includes('关闭'),
    }).toEqual({ early: false, late: true, words: '雾中灯塔', reached: undefined, inert: true, closes: false })
  } finally {
    vi.useRealTimers()
  }
})

it('the run key leaves a draft while it is being made and returns to it after a refusal', async () => {
  const store = storeWith()
  const runKey = createRef<() => void>()
  const create = vi.fn()
  const retry = vi.fn()
  const page = mount(drafted(store, { runKey, create }))
  await page.settle()
  runKey.current?.()
  await page.settle(() => page.show(drafted(store, { making: true })))
  runKey.current?.()
  expect(create).toHaveBeenCalledOnce()

  const notMade = { message: '操作未完成，请重试' }
  await page.settle(() => page.show(drafted(store, { runKey, create: retry, notMade })))
  runKey.current?.()
  expect(retry).toHaveBeenCalledOnce()
})

it('a new picture being made leaves the start asked for to the one written beside it', async () => {
  const store = storeWith(picture({ recipe }))
  store.set({ awaitingStart: { ask: 1, call: 'taken' } })
  const page = mount(drafted(store, { making: true }))
  await page.settle()
  expect(store.state.awaitingStart).not.toBeNull()
})

it('a new picture keeps the start asked for while the connection is lost, and is made of it once that is back', async () => {
  const [store, create] = [storeWith(picture({ recipe })), vi.fn()]
  store.set({ online: false, awaitingStart: { ask: 1, call: 'taken' } })
  const page = mount(drafted(store, { create }))
  await page.settle()
  const meanwhile = [store.state.awaitingStart?.ask, create.mock.calls.length]
  await page.settle(() => store.set({ online: true }))
  expect([meanwhile, store.state.awaitingStart, create.mock.calls]).toEqual([[1, 0], null, [[true, []]]])
})

it('a new picture whose source is deleted says so on its card, with 断开', async () => {
  const disconnect = vi.fn()
  const page = mount(drafted(storeWith(picture({ recipe })), { notMade: { message: '参考「海边」已删除', disconnect } }))
  await page.settle()
  await page.click('断开')
  expect(disconnect).toHaveBeenCalledOnce()
})

it('a new picture the kernel did not make says why on its card, with 重试', async () => {
  const retry = vi.fn()
  const page = mount(
    drafted(storeWith(picture({ recipe })), { notMade: { message: '操作未完成，请重试', detail: 'Failed to fetch', retry } }),
  )
  await page.settle()
  expect(page.tagged('span').find((s) => s.class === 'card2d-reason')?.['data-tip']).toBe('操作未完成，请重试')
  expect(page.text()).not.toContain('Failed to fetch')
  await page.click('详情')
  expect(page.text()).toContain('Failed to fetch')
  await page.click('重试')
  expect(retry).toHaveBeenCalledOnce()
})

it.each([
  ['takes the keys back', null, true],
  ['leaves them to another field being typed in by then', 'TEXTAREA', false],
])('a new picture the kernel did not make %s', async (_, tagName, takes) => {
  const store = storeWith(picture({ recipe }))
  const page = mount(drafted(store, { making: true }))
  await page.settle()
  Object.assign(document, { activeElement: tagName && Object.assign(new HTMLElement(), { tagName, matches: () => false }) })
  page.show(drafted(store, { notMade: { message: '操作未完成，请重试' } }))
  await page.settle()
  expect(page.focused() !== undefined).toBe(takes)
})

it('a draft card folds its submission preview inside 更多设置 without repeating unlinked prompts on the card face', async () => {
  Object.assign(window, { innerWidth: 1600, innerHeight: 900, addEventListener: () => undefined, removeEventListener: () => undefined })
  const info = {
    ...backend,
    models: [
      {
        ...backend.models[0],
        id: 'edit',
        name: 'Kontext',
        capabilities: ['image-to-image'],
        imageInputs: { mode: 'source', maxImages: 1, strength: false },
      },
    ],
  }
  const source = picture({ name: '角色原图', recipe: null })
  const store = storeWith(source, [], undefined, info)
  store.set({ doc: { nodes: { n1: source, t1: words }, edges: {} } })
  const editRecipe = { ...recipe, model: 'edit', prompt: '换成雨夜灯光' }

  const unlinked = mount(
    <DraftCard
      store={store}
      draft={{ at: { x: 0, y: 0 }, recipe: editRecipe, inputs: [{ from: 'n1', role: 'init' }] }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      change={() => undefined}
      create={() => undefined}
      cancel={() => undefined}
      leave={() => undefined}
    />,
  )
  await unlinked.settle()
  expect({ fullToggle: unlinked.said().includes('完整提示词'), repeated: unlinked.text().includes('换成雨夜灯光') }).toEqual({
    fullToggle: false,
    repeated: false,
  })

  const linkedDraft = (promptText: string) => (
    <DraftCard
      store={store}
      draft={{
        at: { x: 0, y: 0 },
        recipe: { ...editRecipe, prompt: promptText },
        inputs: [
          { from: 'n1', role: 'init' },
          { from: 't1', role: 'prompt' },
        ],
        textMode: 'after',
      }}
      rect={{ x: 0, y: 0, w: 360, h: 240 }}
      change={() => undefined}
      create={() => undefined}
      cancel={() => undefined}
      leave={() => undefined}
    />
  )
  const linked = mount(linkedDraft('换成雨夜灯光'))
  await linked.settle()
  expect(linked.text()).toContain('换成雨夜灯光，雪中灯塔')
  await linked.click('更多设置')
  expect(linked.tagged('div').some((d) => d.class === 'draft-submit-body')).toBe(false)
  await linked.click('提交内容')
  const preview = linked.text()
  expect({
    region: linked.tagged('div').some((d) => d.class === 'draft-submit-body' && d['aria-label'] === '提交内容'),
    scrolled: linked.scrolled().some((s) => s.attrs.class === 'draft-submit-body' && s.times === 1),
    prompt: preview.includes('换成雨夜灯光') && preview.includes('雪中灯塔'),
    modelAndPlace: preview.includes('Kontext') && preview.includes('本机'),
    inputAndRole: preview.includes('原图：角色原图'),
    size: preview.includes('512 × 512'),
    noStrength: !preview.includes('重绘幅度'),
    notSentClaim: !preview.includes('已发'),
  }).toEqual({
    region: true,
    scrolled: true,
    prompt: true,
    modelAndPlace: true,
    inputAndRole: true,
    size: true,
    noStrength: true,
    notSentClaim: true,
  })
  // Subsequent draft updates keep the submission preview open without collapsing or re-scrolling.
  await linked.settle(() => linked.show(linkedDraft('换成晨雾灯光')))
  expect({
    stillOpen: linked.tagged('div').some((d) => d.class === 'draft-submit-body'),
    updatedPrompt: linked.text().includes('换成晨雾灯光'),
    scrollCount: linked.scrolled().find((s) => s.attrs.class === 'draft-submit-body')?.times,
  }).toEqual({ stillOpen: true, updatedPrompt: true, scrollCount: 1 })
})

/** Card `n2` of a shot with 林夏, on a model that takes references where `able` says so. */
const withLin = (able: string[], p: Partial<ImageParams> = {}) => {
  const store = storeWith(picture(), [], undefined, { ...backend, models: [{ ...backend.models[0], capabilities: able }] })
  const n2 = { ...picture({ shotId: 's1', results: [], ...p }), id: 'n2' }
  store.set({ doc: { nodes: { n2, ...storyOf('s1', '船靠岸'), ...linOf(ASSET, 's1') }, edges: {} } })
  return store
}

it.each(['card', 'draft'])('creative tools treat a cast picture as a reference of unknown size on a %s', async (where) => {
  const store = withLin(['text-to-image', 'references'])
  const models = store.state.backend.models.map((m) => ({ ...m, creative: { background: { matchFirst: true as const } } }))
  store.set({ backend: { ...store.state.backend, models } })
  const draft: act.Draft = { at: { x: 0, y: 0 }, recipe, inputs: [], cast: [{ entityId: 'lin', revisionId: 'v1' }] }
  const page = mount(where === 'card' ? soloCard(store, { id: 'n2' }) : drafted(store, { draft }))
  await page.click('背景处理')
  const disabled = page.tagged('button').filter((b) => b.role === 'menuitemradio' && b['aria-disabled'] === 'true')
  expect(disabled.map((b) => b['aria-description'])).toEqual([expect.stringContaining('首张参考图尺寸未知')])
})

it('a card of a shot shows who comes along from it, and 去掉 leaves her out of this card alone', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const page = mount(soloCard(withLin(['text-to-image', 'references']), { id: 'n2' }))
  expect(page.text()).toContain('林夏角色')
  await page.click('去掉「林夏」')
  expect(commandsOf(execute)).toEqual([{ command: 'image.takeSettingOff', args: { id: 'n2', entityId: 'lin' } }])
})

it('a card says 生成中 in its run button’s place while a comparison of it is being ordered', async () => {
  const store = storeWith(picture())
  const page = mount(soloCard(store))
  const runs = () => page.tagged('button').filter((b) => b.class === 'card2d-run').length
  expect(runs()).toBe(1)
  await page.settle(() => store.set({ starting: new Map([[act.comparisonOf('n1'), '生成中']]) }))
  expect([runs(), page.text().includes('生成中')]).toEqual([0, true])
})

it('a card with room for one of her two pictures says 1/2, and no 超上限', () => {
  const store = withLin(['text-to-image', 'references'])
  const models = store.state.backend.models.map((m) => ({ ...m, imageInputs: { mode: 'references', maxImages: 1 } }))
  const { nodes } = store.state.doc
  const more = [ASSET, `${'e'.repeat(64)}.png`].map((asset) => ({ asset, kind: 'image', name: '林夏' }))
  const lin = Object.values(nodes).find(({ type }) => type === 'entity')!
  const revisions = (lin.params['revisions'] as object[]).map((r) => ({ ...r, references: more }))
  store.set({
    backend: { ...store.state.backend, models } as never,
    doc: { nodes: { ...nodes, [lin.id]: { ...lin, params: { ...lin.params, revisions } } }, edges: {} },
  })
  const page = mount(soloCard(store, { id: 'n2' }))
  expect(page.text()).toContain('林夏角色1/2')
  expect(page.text()).not.toContain('超上限')
})

it('a card whose lines fill its model says whose picture stays behind, and how many it takes', () => {
  const store = withLin(['text-to-image', 'references'])
  const models = store.state.backend.models.map((m) => ({ ...m, imageInputs: { mode: 'references', maxImages: 1 } }))
  const { nodes } = store.state.doc
  const pic = { ...picture({ results: [{ asset: `${'e'.repeat(64)}.png`, width: 8, height: 8 }] }), id: 'pic' }
  const line = { id: 'e', from: { node: 'pic', port: 'out' }, to: { node: 'n2', port: 'reference' } }
  store.set({ backend: { ...store.state.backend, models } as never, doc: { nodes: { ...nodes, pic }, edges: { e: line } } })
  const page = mount(soloCard(store, { id: 'n2' }))
  expect(page.tagged('span').map((span) => span['data-tip'])).toContain('超上限：不带林夏的图，参考图最多 1 张')
})

it.each<[string, Partial<ImageParams>, object]>([
  ['its shot', {}, { command: 'film.save', args: { put: [{ params: { references: [{ entityId: 'lin', revisionId: 'v2' }] } }] } }],
  [
    'itself alone, when it has its own',
    { cast: [{ entityId: 'lin', revisionId: 'v1' }] },
    { command: 'image.updateSetting', args: { id: 'n2', entityId: 'lin' } },
  ],
])('a card on an older version of her says 旧版, which updates %s', async (_, p, want) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null } as never)
  const store = withLin(['text-to-image', 'references'], p)
  const { nodes } = store.state.doc
  const lin = Object.values(nodes).find(({ type }) => type === 'entity')!
  const revisions = lin.params['revisions'] as object[]
  const params = { ...lin.params, current: 'v2', revisions: [...revisions, { ...revisions[0], id: 'v2' }] }
  store.set({ doc: { nodes: { ...nodes, [lin.id]: { ...lin, params } }, edges: {} } })
  const page = mount(soloCard(store, { id: 'n2' }))
  expect(page.text()).toContain('旧版')
  execute.mockClear()
  await page.click('更新「林夏」')
  await vi.waitFor(() => {
    const updates = commandsOf(execute).filter(({ command }) => command === 'film.save' || command === 'image.updateSetting')
    expect(updates).toMatchObject([want])
  })
})

it('a card whose model takes no reference says that of her, with the way to another model', async () => {
  const store = withLin(['text-to-image'])
  const page = mount(soloCard(store, { id: 'n2' }))
  expect(page.text()).toMatch(/林夏角色不支持.*这个模型不支持参考图/)
  await page.click('换模型')
  expect(store.state.choosingModel).toBe('n2')
})

it.each([
  ['who she is', {}, '角色：林夏'],
  ['that its model leaves out what she is to be without', { takes: ['prompt'] }, '不支持反向提示词：不带「林夏」的避免项'],
])('a card says of her %s', (_, more, tip) => {
  const store = withLin(['text-to-image', 'references'])
  store.set({ backend: { ...store.state.backend, models: store.state.backend.models.map((m) => ({ ...m, ...more })) } as never })
  const page = mount(soloCard(store, { id: 'n2' }))
  expect(page.tagged('span').flatMap((span) => (span.class?.includes('cast') ? [span['data-tip']] : []))).toEqual([tip])
})

it('a new picture that has her asks for its price with her, and 去掉 leaves her out of it', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const asked = vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true })
  const store = withLin(['text-to-image', 'references'])
  store.set({ backend: { ...store.state.backend, backends: store.state.backend.backends.map((b) => ({ ...b, cloud: true })) } as never })
  const cast = [{ entityId: 'lin', revisionId: 'v1' }]
  const draft = { at: { x: 0, y: 0 }, recipe, inputs: [], cast }
  const change = vi.fn((update: (d: typeof draft) => unknown) => update(draft))
  const none = () => undefined
  const page = mount(
    <DraftCard
      store={store}
      draft={draft}
      rect={{ x: 0, y: 0, w: 320, h: 240 }}
      change={change as never}
      create={none}
      cancel={none}
      leave={none}
    />,
  )
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(asked.mock.lastCall?.[2]).toEqual({ cast })
  await page.click('去掉「林夏」')
  expect(change.mock.results.at(-1)?.value).toEqual({ ...draft, cast: [] })
})

it('her picture fills the reference that a model cannot do without', () => {
  const missing = [undefined, ['lin']].map((castOut) => {
    const store = withLin(['references'], castOut && { castOut })
    const models = store.state.backend.models.map((m) => ({ ...m, imageInputs: { mode: 'references' } }))
    store.set({ backend: { ...store.state.backend, models } as never })
    return mount(soloCard(store, { id: 'n2' }))
      .tagged('button')
      .some((b) => b['data-tip'] === '必选：请添加参考图')
  })
  expect(missing).toEqual([false, true])
})
