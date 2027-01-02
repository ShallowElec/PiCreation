import type { NodeRecord } from '@picreation/core'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { BackendInfo, BackendSummary, Contribution, RunState, Session } from '@picreation/kernel/shared/api'
import type { MachineInfo, MachineState } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE, PROMPT, readImage, type Recipe } from '@picreation/kernel/shared/image'
import type { DownloadGroup, LibraryEntry } from '@picreation/kernel/shared/models'
import type { JobCheck, ShownPrice } from '@picreation/kernel/shared/places'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { chain } from '@picreation/kernel/shared/steps'
import { TEXT, type TextMode } from '@picreation/kernel/shared/text'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { machineCard } from '../chrome/settings/MachineBilling'
import { OFFERED } from '../chrome/settings/Models'
import { commandsOf, mount } from '../fakeDom'
import { signedInAgent } from '../fakeProject'
import { awaitStart } from '../firstRun/start'
import type { StartAsk } from '../firstRun/paths'
import { Store, type State } from '../store'
import { storyOf } from '../storyboard/fakeStory'
import { CANVAS, placeAt } from '../places/places'
import { useDraft, type DraftState } from './hooks/useDraft'
import { NOTHING } from './hooks/useScene'
import { DraftCard, PictureCard } from './NodeCard'
import { CompareMenu, RemovePart, shapeOf, SizeItems, statusOf, TierItems, useQueuePlace } from './RecipeBar'
import { noteStepChecks, runStepOf, stepChecksKey } from './stepState'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. An open menu listens
// for Escape on the window and fits itself to the window. Making a new picture blurs the focused element, which it
// tells from other things on the page by `HTMLElement`.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('innerHeight', 900)
  vi.stubGlobal('innerWidth', 1600)
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLElement', class {})
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

const offered = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: ['high'], capabilities: ['text-to-image'] })

/** The backend `local` before it has reported, which offers nothing yet. */
const starting = {
  models: [],
  backends: [{ id: 'local', name: '本地', plugin: 'p', ready: false, offers: offered }],
  runsOn: {},
  starting: true,
} as unknown as BackendInfo

/** `local` once it has reported: ready with `sketch` when `ready`, beside a platform whose key is missing. */
const reported = (ready: boolean) =>
  ({
    ...starting,
    starting: undefined,
    models: [...(ready ? [model('sketch', 'local')] : []), model('cloud-a', 'cloud')],
    backends: [
      { id: 'local', name: '本地', plugin: 'p', ready, offers: offered },
      { id: 'cloud', name: '云端', plugin: 'q', ready: true, missing: 'API 密钥', offers: offered },
    ],
  }) as unknown as BackendInfo

/** A first run's page: no model saved as the default yet, as none was offered when the settings were made. */
function firstRun() {
  const session = {
    project: { dir: '/projects/sea', name: '海' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    envs: [],
    backend: starting,
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: { depthView: true, agent: { provider: null, model: null } },
    gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/**
 * A new picture's card, opened as the page opens one, from `recipe` if given; `seen` holds its draft as it is now.
 * `create` makes it and `cancel` drops it.
 */
function drafting(
  store: Store,
  {
    recipe,
    inputs = [],
    moves,
    also,
    sameSeed,
    create = () => undefined,
    cancel = () => undefined,
    leave = () => undefined,
    runKey,
  }: {
    recipe?: act.Draft['recipe']
    inputs?: act.Draft['inputs']
    moves?: string
    also?: act.ModelPick[]
    sameSeed?: number
    create?: () => void
    cancel?: () => void
    leave?: () => void
    runKey?: { current: (() => void) | null }
  } = {},
) {
  const seen = { draft: null as act.Draft | null, change: (_: (d: act.Draft) => act.Draft) => undefined as void }
  const Drafting = () => {
    const [draft, setDraft] = useState<act.Draft>(() => ({
      at: { x: 0, y: 0 },
      recipe: recipe ?? act.newRecipe(store),
      inputs,
      ...(also && { also }),
      ...(moves && { moves }),
      ...(sameSeed !== undefined && { sameSeed }),
    }))
    seen.draft = draft
    seen.change = setDraft
    return (
      <DraftCard
        store={store}
        draft={draft}
        rect={{ x: 0, y: 0, w: 320, h: 320 }}
        change={setDraft}
        create={create}
        cancel={cancel}
        leave={leave}
        runKey={runKey}
      />
    )
  }
  return { page: mount(<Drafting />), seen }
}

const NO_MODEL = '未安装：没有能运行的模型'

it.each([
  ['关闭 drops it', (page: ReturnType<typeof mount>) => page.click('关闭'), { cancel: 1, leave: 0 }],
  [
    'Esc in its description leaves it, as a press away does',
    (page: ReturnType<typeof mount>) => page.press('描述你想要的画面，回车生成', 'Escape'),
    { cancel: 0, leave: 1 },
  ],
])('on a new picture, %s', async (_, press, called) => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const cancel = vi.fn()
  const leave = vi.fn()
  const { page } = drafting(store, { cancel, leave })
  await press(page)
  expect({ cancel: cancel.mock.calls.length, leave: leave.mock.calls.length }).toEqual(called)
})

it.each<[string, number, string[] | undefined]>([
  ['takes one', 1, undefined],
  ['takes none, as a workflow that marks none', 0, ['size']],
])('a new picture whose model %s has %i prompt fields', async (_, fields, takes) => {
  const store = firstRun()
  const info = reported(true)
  store.set({ backend: { ...info, models: info.models.map((m) => (takes ? { ...m, takes } : m)) } as BackendInfo })
  const { page } = drafting(store)
  await page.settle()
  expect(page.tagged('textarea').length).toBe(fields)
})

it('a new picture hands the run key what its 生成 button does', async () => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const create = vi.fn()
  const runKey = { current: null as (() => void) | null }
  const { page } = drafting(store, { create, runKey })
  await page.type('描述你想要的画面，回车生成', '雾中灯塔')
  runKey.current?.()
  expect(create).toHaveBeenCalledOnce()
})

it('Enter in a new picture’s description makes it with what was typed', async () => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const create = vi.fn()
  const { page, seen } = drafting(store, { create })
  await page.type('描述你想要的画面，回车生成', '雾中灯塔')
  await page.press('描述你想要的画面，回车生成', 'Enter')
  expect(create).toHaveBeenCalledOnce()
  expect(seen.draft?.recipe.prompt).toBe('雾中灯塔')
})

const SETTINGS = '更多设置'

it.each<[string, (page: ReturnType<typeof mount>) => Promise<void>, Partial<act.Draft['recipe']>]>([
  [
    'what must not appear',
    async (page) => {
      await page.type('例如：文字、水印', '文字')
      // Closing the menu sends what was written, as leaving the field does.
      await page.click(SETTINGS)
    },
    { negative: '文字' },
  ],
  ['a fixed seed', (page) => page.click('固定'), { seed: 0 }],
])('a new picture is made with %s set in its ⚙ menu', async (_, set, made) => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const create = vi.fn()
  const { page, seen } = drafting(store, { create })
  await page.click(SETTINGS)
  await set(page)
  await page.click('生成')
  expect(create).toHaveBeenCalledOnce()
  expect(seen.draft?.recipe).toMatchObject(made)
})

function englishOnly() {
  const info = reported(true)
  return { ...info, models: info.models.map((m) => ({ ...m, promptLanguages: ['en'] })) }
}

it('keeps Enter from sending a draft mid-translation and previews both prompts as they will be sent', async () => {
  const store = firstRun()
  store.set({ backend: englishOnly(), agent: signedInAgent })
  const create = vi.fn()
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const recipe = { ...act.newRecipe(store, '灯塔'), negative: '水印' }
  const { page, seen } = drafting(store, { recipe, create })
  await page.click('翻译成英文（2 段）')
  await page.press('描述你想要的画面，回车生成', 'Enter')
  expect(create).not.toHaveBeenCalled()
  await page.settle(() => answer.resolve(['a lighthouse', 'watermark']))
  await page.click(SETTINGS)
  await page.click('提交内容')
  expect(page.text().split('提交内容').at(-1)).toContain('提示词a lighthouse反向提示词watermark')
  await page.click(SETTINGS)
  await page.press('描述你想要的画面，回车生成', 'Enter')
  expect(create).toHaveBeenCalledOnce()
  expect(seen.draft?.recipe).toMatchObject({
    prompt: '灯塔',
    negative: '水印',
    english: [
      { of: '灯塔', text: 'a lighthouse' },
      { of: '水印', text: 'watermark' },
    ],
  })
})

it('discards the old translation when a draft is edited and still permits generation with the new original', async () => {
  const store = firstRun()
  store.set({ backend: englishOnly(), agent: signedInAgent })
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const create = vi.fn()
  const { page, seen } = drafting(store, { create, recipe: act.newRecipe(store, '灯塔') })
  await page.click('翻译成英文')
  await page.type('描述你想要的画面，回车生成', '码头')
  await page.settle(() => answer.resolve(['a lighthouse']))
  await page.click('生成')
  expect(create).toHaveBeenCalledOnce()
  expect(seen.draft?.recipe.prompt).toBe('码头')
  expect(seen.draft?.recipe.english).toBeUndefined()
})

it('a draft learns that a newly installed model cannot read its words before an automatic run but can run as written', async () => {
  const store = firstRun()
  store.set({ backend: reported(false), agent: signedInAgent })
  const create = vi.fn()
  const { page } = drafting(store, { create, recipe: act.newRecipe(store, '灯塔') })
  await page.settle(() => awaitStart(store, { call: Promise.resolve() }))
  await page.settle(() => store.set({ backend: englishOnly() }))
  expect(create).not.toHaveBeenCalled()
  expect(page.text()).toContain('sketch 看不懂中文提示词')
  await page.click('生成')
  expect(create).toHaveBeenCalledOnce()
})

it('a draft waiting for installation can translate before the model arrives and starts with that English only once', async () => {
  const store = firstRun()
  store.set({ backend: reported(false), agent: signedInAgent })
  const create = vi.fn()
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const { page, seen } = drafting(store, { create, recipe: act.newRecipe(store, '灯塔') })
  await page.settle(() => awaitStart(store, { call: Promise.resolve(), unreadBy: 'SD 1.5' }))
  expect(page.text()).toContain('SD 1.5 看不懂中文提示词')
  await page.click('翻译成英文')
  await page.settle(() => store.set({ backend: englishOnly() }))
  expect(create).not.toHaveBeenCalled()
  await page.settle(() => answer.resolve(['a lighthouse']))
  expect(seen.draft?.recipe).toMatchObject({ model: 'sketch', prompt: '灯塔', english: [{ of: '灯塔', text: 'a lighthouse' }] })
  expect(create.mock.calls).toEqual([[true, []]])
})

it('a new picture made the same as another takes its seed in one press of its ⚙ menu', async () => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const { page, seen } = drafting(store, { sameSeed: 1942 })
  await page.click(SETTINGS)
  await page.click('用原图的种子')
  expect(seen.draft?.recipe.seed).toBe(1942)
})

it('a copy with a missing model opens the model picker instead of submitting until a replacement is chosen', async () => {
  noFavourites()
  const store = firstRun()
  const recipe = { ...act.newRecipe(store), model: 'original', prompt: '灯塔', seed: 0 }
  const create = vi.fn()
  const { page, seen } = drafting(store, { recipe, sameSeed: 0, create })
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(seen.draft?.recipe).toEqual(recipe)
  await page.press('描述你想要的画面，回车生成', 'Enter')
  expect(create).not.toHaveBeenCalled()
  await page.fire('click', 'sketch')
  expect(seen.draft?.recipe).toMatchObject({ model: 'sketch', prompt: '灯塔', seed: 0 })
  expect(create).not.toHaveBeenCalled()
  await page.click('生成')
  expect(create).toHaveBeenCalledOnce()
})

it('a new picture’s input is disconnected from its ⚙ menu', async () => {
  const store = firstRun()
  const source = { name: '灯塔', recipe: null, results: [], current: 0, size: 320 }
  store.set({
    backend: reported(true),
    doc: { nodes: { src: { id: 'src', type: IMAGE, position: { x: 0, y: 0 }, params: source } }, edges: {} },
  })
  const { page, seen } = drafting(store, { inputs: [{ from: 'src', role: 'reference' }] })
  await page.click(SETTINGS)
  await page.click('断开「灯塔」')
  expect(seen.draft?.inputs).toEqual([])
})

it.each<[string, TextMode | null, boolean]>([
  ['on a line that joins them', 'after', true],
  ['not on a line whose words take their place', 'replace', false],
  ['not on a line drawn before lines chose', null, false],
])('a new picture fed a text shows the trigger words of its LoRAs only while it shows its own words: %s', async (_, mode, shown) => {
  const store = firstRun()
  const info = reported(true)
  const lora = { id: 'chibi', name: 'Chibi', sha256: 'c'.repeat(64) }
  const entry = {
    id: `sha256:${lora.sha256}`,
    sha256: lora.sha256,
    copies: [],
    source: {},
    card: { name: 'Chibi', triggerWords: ['chibi'] },
  }
  store.set({
    backend: { ...info, backends: info.backends.map((b) => ({ ...b, offers: { ...offered, loras: [lora] } })) } as BackendInfo,
    models: { ...store.state.models, models: [entry as unknown as LibraryEntry] },
    doc: { nodes: { t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } } }, edges: {} },
  })
  const recipe = { ...act.newRecipe(store, '猫'), model: 'sketch', loras: [{ id: lora.id, strength: 1 }] }
  const { page, seen } = drafting(store, { recipe, inputs: [{ from: 't', role: PROMPT }] })
  await page.settle(() => seen.change((d) => ({ ...d, textMode: mode })))
  expect(page.text().includes('触发词')).toBe(shown)
})

it('a new picture opened while the backend is starting gets a model that can run once the backend reports', async () => {
  const store = firstRun()
  const { page, seen } = drafting(store)
  expect(seen.draft?.recipe.model).toBe('')
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(seen.draft?.recipe).toMatchObject({ model: 'sketch', tier: 'high' })
  expect(page.said()).toContain('生成')
})

it('a new picture keeps the model the person picked while the backend was starting', async () => {
  const store = firstRun()
  const { page, seen } = drafting(store)
  await page.settle(() => seen.change((d) => ({ ...d, recipe: { ...d.recipe, model: 'cloud-a' } })))
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(seen.draft?.recipe.model).toBe('cloud-a')
})

/** `reported(true)` with `sdxl-base` listed by a local engine that cannot run yet, as one whose Python is missing. */
const unready = () => {
  const info = reported(true)
  return {
    ...info,
    models: [...info.models, model('sdxl-base', 'engine')],
    backends: [...info.backends, { id: 'engine', name: '引擎', plugin: 'e', ready: false, offers: offered }],
  } as unknown as BackendInfo
}

const ref = { kind: 'model' as const, name: 'sdxl-base' }

it.each<[string, BackendInfo, (store: Store) => act.Draft['recipe']]>([
  ['nothing here lists', reported(true), (store) => ({ ...act.newRecipe(store), model: 'sdxl-base', refs: [ref] })],
  ['a backend lists but cannot run yet', unready(), (store) => act.modelRecipe(store, { ref, model: 'sdxl-base' })],
])('a new picture keeps a model dragged from the 模型库 that %s', async (_, backend, recipe) => {
  const store = firstRun()
  store.set({ backend })
  const { page, seen } = drafting(store, { recipe: recipe(store) })
  await page.settle()
  expect(seen.draft?.recipe.model).toBe('sdxl-base')
})

it('a new picture from a disconnected remote model opens that machine’s card', async () => {
  const info = unready()
  const remote = {
    ...info,
    backends: info.backends.map((b) =>
      b.id === 'engine' ? { ...b, machine: 'm1', machineOffline: true as const, problem: '连接中断，正在重连' } : b,
    ),
  }
  const store = firstRun()
  store.set({ backend: remote })
  const { page } = drafting(store, { recipe: act.modelRecipe(store, { ref, model: 'sdxl-base' }) })
  await page.settle()
  await page.fire('click', 'card2d-run')
  await page.settle()
  expect(store.state.place).toEqual({ ...machineCard('m1'), from: CANVAS })
})

it.each([
  ['not while the backend is starting', starting, false],
  ['once the backend has reported that none can run', reported(false), true],
])('a new picture says no model is installed, as none can run, %s', async (_, backend, said) => {
  const store = firstRun()
  const { page } = drafting(store)
  await page.settle(() => store.set({ backend }))
  expect(page.text().includes('未安装')).toBe(said)
  expect(page.said().includes(NO_MODEL)).toBe(said)
})

it('a new picture with no model that can run opens the ways to start on its card, neither made nor sent to 引擎与平台', async () => {
  vi.spyOn(api, 'firstRun').mockReturnValue(new Promise(() => undefined))
  const store = firstRun()
  const create = vi.fn()
  const { page } = drafting(store, { create })
  await page.settle(() => store.set({ backend: reported(false) }))
  const place = store.state.place
  await page.click(NO_MODEL)
  expect({
    made: create.mock.calls.length,
    place: store.state.place,
    ways: ['这台电脑', '云端平台'].map((w) => page.headings().includes(w)),
  }).toEqual({
    made: 0,
    place,
    ways: [true, true],
  })
})

it('a new picture waiting on the start asked from its card shows it come in, and runs once, by itself, when a model can run', async () => {
  const store = firstRun()
  const create = vi.fn()
  const { page } = drafting(store, { create })
  await page.settle(() => {
    store.set({ backend: reported(false) })
    awaitStart(store, { call: new Promise(() => undefined) })
  })
  const waiting = page.text().includes('下载中')
  await page.settle(() => store.set({ backend: reported(true) }))
  await page.settle(() => store.set({ backend: { ...reported(true) } }))
  expect({ waiting, made: create.mock.calls, after: store.state.awaitingStart }).toEqual({
    waiting: true,
    made: [[true, []]],
    after: null,
  })
})

it.each<[string, () => StartAsk, Partial<State>, string]>([
  [
    '安装失败 once the Python environment its engine builds fails',
    () => ({ call: Promise.resolve(), plan: 'p/sdxl', env: { plugin: 'p', id: 'torch' } }),
    { envs: [{ plugin: 'p', id: 'torch', name: '运行环境', state: 'failed', previous: false }] },
    '安装失败',
  ],
  [
    '下载失败 once the kernel refused it with nothing queued',
    () => ({ call: Promise.reject(new Error('读不到模型网站')) }),
    {},
    '下载失败读不到模型网站',
  ],
])('a new picture waiting on a start says %s', async (_, ask, state, said) => {
  const store = firstRun()
  const { page } = drafting(store)
  await page.settle(() => {
    store.set({ backend: reported(false), ...state })
    awaitStart(store, ask())
  })
  await page.settle()
  expect(page.text()).toContain(said)
})

/** `reported(true)` with `sketch` offered by a second backend too, ready and keyed, and `runsOn` saved. */
const twice = (runsOn: Record<string, string> = {}) => {
  const info = reported(true)
  return {
    ...info,
    runsOn,
    models: [...info.models, model('sketch', 'other')],
    backends: [...info.backends, { id: 'other', name: '另一处', plugin: 'r', ready: true, offers: offered }],
  } as unknown as BackendInfo
}

const noFavourites = () =>
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0, facets: {} as never, disk: { kinds: {}, folders: {} } })

it.each([
  ['runs where the one backend that offers its model is, without asking', reported(true), '生成', '本地'],
  ['asks where its model runs when several backends offer it', twice(), '在哪里运行', '未选运行位置'],
  ['runs where the person chose for its model', twice({ sketch: 'other' }), '生成', '另一处'],
])('a new picture %s', async (_, backend, run, chip) => {
  noFavourites()
  const store = firstRun()
  const create = vi.fn()
  const { page } = drafting(store, { create })
  await page.settle(() => store.set({ backend }))
  expect(page.said()).toContain(chip)
  await page.click(run)
  expect(create).toHaveBeenCalledTimes(run === '生成' ? 1 : 0)
  // Not made, it opens what fixes it: the chooser of where its model runs.
  expect(page.text().includes('「sketch」在哪里运行')).toBe(run !== '生成')
})

it('a new picture whose model is kept on a backend that cannot run it is not made, says why and offers the fix', async () => {
  const store = firstRun()
  const create = vi.fn()
  const { page } = drafting(store, { create })
  const info = reported(true)
  const pinned = { ...info, runsOn: { sketch: 'cloud' }, models: [...info.models, model('sketch', 'cloud')] } as unknown as BackendInfo
  await page.settle(() => store.set({ backend: pinned }))
  const reason = '需密钥：「云端」未填写密钥'
  expect(page.said()).toContain(reason)
  expect(page.text()).toContain('需密钥')
  await page.click(reason)
  expect(create).not.toHaveBeenCalled()
  expect(store.state.place).toEqual({ ...placeAt('engine', 'q'), from: CANVAS })
})

it('the model picker lists a model several backends offer once, saying how many places can run it', async () => {
  noFavourites()
  const store = firstRun()
  const { page } = drafting(store)
  await page.settle(() => store.set({ backend: twice() }))
  await page.click('sketch')
  expect(page.tagged('button').filter((b) => b['aria-label'] === 'sketch')).toHaveLength(1)
  expect(page.text()).toContain('2 个位置')
})

/**
 * A new picture's card on `backend`, with the model picker opened from its 模型 chip and `sketch` picked in it: the
 * chip is named by the model it shows, the picker's row by `aria-label`.
 */
async function picking(backend: BackendInfo) {
  noFavourites()
  const store = firstRun()
  const { page } = drafting(store)
  await page.settle(() => store.set({ backend }))
  await page.click('sketch')
  await page.fire('click', 'sketch')
  return page
}

it.each([
  ['goes back to the recipe for a model one backend offers', reported(true), false],
  ['asks where a model several backends offer runs', twice(), true],
])('picking a model %s', async (_, backend, asks) => {
  const page = await picking(backend)
  expect(page.text().includes('「sketch」在哪里运行')).toBe(asks)
})

it('keeps where a model runs once it is chosen', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = await picking(twice())
  await page.click('另一处')
  expect(runOn).toHaveBeenCalledWith('sketch', 'other')
})

const ROOM = 'm-aaaaaaaaaa'

/**
 * `sketch` here and on remote machine 机房 in `state`, which is billed at a rate and connected or not, with the chooser
 * of where it runs open.
 */
async function remotely(state: MachineState) {
  noFavourites()
  const store = firstRun()
  const machine: MachineInfo = {
    id: ROOM,
    name: '机房',
    transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
    billed: true,
    rate: { amount: 2.6, currency: 'CNY' },
    state,
    engines: [{ id: `gpu@${ROOM}`, name: '演示后端', ready: state.state === 'connected' }],
    models: 1,
  }
  store.set({ machines: { keyProtection: 'keychain', machines: [machine] } })
  const info = reported(true)
  const backend = {
    ...info,
    models: [...info.models, model('sketch', `gpu@${ROOM}`)],
    backends: [
      ...info.backends,
      {
        id: `gpu@${ROOM}`,
        name: '演示后端（机房）',
        plugin: 'r',
        machine: ROOM,
        billed: true,
        ready: state.state === 'connected',
        offers: offered,
      },
    ],
  } as unknown as BackendInfo
  const { page } = drafting(store)
  await page.settle(() => store.set({ backend }))
  await page.click('未选运行位置')
  return page
}

it('a remote machine’s place says which machine, with its rate, and runs there once chosen', async () => {
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const page = await remotely({ state: 'connected' })
  expect(page.text()).toContain('演示后端机房¥2.60/时')
  await page.click('演示后端（机房）')
  expect(runOn).toHaveBeenCalledWith('sketch', `gpu@${ROOM}`)
})

it.each<[string, MachineState, string, string]>([
  ['disconnected', { state: 'disconnected' }, '已断开', '连接'],
  ['failed to connect', { state: 'failed', reason: '主机密钥变了' }, '连接失败：主机密钥变了', '重试连接'],
])('a remote machine’s place cannot be chosen while it is %s, says why and connects it', async (_, state, why, connect) => {
  const runOn = vi.spyOn(api, 'runOn').mockClear()
  const connecting = vi.spyOn(api, 'machinesConnect').mockResolvedValue(undefined)
  const page = await remotely(state)
  expect(page.text()).toContain(why)
  expect(page.tagged('button').find((b) => b['aria-label'] === '演示后端（机房）')).toMatchObject({
    'aria-disabled': 'true',
    'data-tip': why,
  })
  await page.click('演示后端（机房）')
  expect(runOn).not.toHaveBeenCalled()
  await page.click(connect)
  expect(connecting).toHaveBeenCalledWith(ROOM)
})

it('the chooser of where a model runs shows no time where it has none to go by', async () => {
  const page = await picking(twice())
  expect(page.text()).toContain('「sketch」在哪里运行')
  expect(page.text()).not.toContain('约')
})

it('picking another model drops the ref of a model dragged from the 模型库', async () => {
  noFavourites()
  const store = firstRun()
  store.set({ backend: unready() })
  const { page, seen } = drafting(store, { recipe: act.modelRecipe(store, { ref, model: 'sdxl-base' }) })
  await page.settle()
  await page.click('sdxl-base')
  await page.fire('click', 'sketch')
  expect(seen.draft?.recipe).toMatchObject({ model: 'sketch', refs: [] })
})

it('a new picture given another model drops the file its workflow was brought in by, which the kernel refuses with that model', async () => {
  noFavourites()
  const store = firstRun()
  store.set({ backend: { ...reported(true), models: [model('sketch', 'local'), model('flow', 'local')] } as unknown as BackendInfo })
  const source = { model: 'flow', plugin: 'p', asset: `${'a'.repeat(64)}.json` }
  const { page, seen } = drafting(store, { recipe: { ...act.newRecipe(store, '灯塔'), model: 'flow', source } })
  await page.settle()
  await page.click('flow')
  await page.fire('click', 'sketch')
  expect([seen.draft?.recipe.model, seen.draft?.recipe.source]).toEqual(['sketch', undefined])
})

const film = (id: string) => ({ ...model(id, 'local'), capabilities: ['image-to-video'] })

/** A new video of a shot of 6 s, as 图生视频 begins one on `sketch`, but for what somebody `picked`, where `models` run. */
function shotVideo(store: Store, models: object[], picked: Partial<Recipe> = {}) {
  const params = { name: '镜头 1', shotId: 's1', recipe: null, results: [], current: 0, size: 320 }
  const nodes = {
    p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params },
    ...storyOf('s1', '船靠岸', { duration: '6s', held: true }),
  }
  store.set({ backend: { ...reported(true), models } as unknown as BackendInfo, doc: { nodes, edges: {} } })
  const recipe = { ...act.newRecipe(store), model: 'sketch', output: 'video' as const, duration: 6, ...picked }
  return drafting(store, { recipe, inputs: [{ from: 'p', role: 'first' }], moves: 'p' })
}

it('a new video of a shot begun before any model could run covers the shot on the one it is given', async () => {
  const store = firstRun()
  const { page, seen } = shotVideo(store, [])
  await page.settle()
  const models = [{ ...film('other'), limits: { durations: [5, 10] } }]
  const settings = { ...store.state.settings, model: 'other' }
  await page.settle(() => store.set({ settings, backend: { ...reported(true), models } as unknown as BackendInfo }))
  expect(seen.draft?.recipe).toMatchObject({ model: 'other', output: 'video', duration: 10 })
})

it.each<[string, object, Partial<Recipe>, Partial<Recipe>]>([
  ['which makes only 5 or 10 s, covers the shot', { limits: { durations: [5, 10] } }, {}, { duration: 10 }],
  ['which makes any length, covers the shot', {}, {}, { duration: 6 }],
  ['keeps the length somebody picked', {}, { duration: 8 }, { duration: 8 }],
  ['keeps the size somebody picked', {}, { width: 512, height: 512 }, { width: 512, height: 512, duration: 6 }],
])('a new video of a shot of 6 s given another model %s', async (_, limits, picked, expected) => {
  noFavourites()
  const { page, seen } = shotVideo(firstRun(), [film('sketch'), { ...film('other'), ...limits }], picked)
  await page.settle()
  await page.click('sketch')
  await page.fire('click', 'other')
  expect(seen.draft?.recipe).toMatchObject({ model: 'other', ...expected })
})

const HELD = 'c'.repeat(64)

/**
 * Picture `n`, whose recipe names a model by its hash that only remote machine 机房 holds, offered there by a backend
 * for each of `engines`, with its card's list of what it lacks open, on a page whose token holds `scopes`, beside a
 * backend `local` that runs `sketch` when `ready`.
 */
async function heldRemotely(engines: string[], scopes: Scope[] = ['view', 'edit', 'run', 'own', 'admin'], ready = true) {
  const store = firstRun()
  const machine: MachineInfo = {
    id: ROOM,
    name: '机房',
    transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
    billed: false,
    state: { state: 'connected' },
    engines: engines.map((e) => ({ id: `${e}@${ROOM}`, name: e, ready: true })),
    models: 1,
  }
  const info = reported(ready)
  const backend = {
    ...info,
    models: [...info.models, ...engines.map((e) => ({ ...model(`sha256:${HELD}`, `${e}@${ROOM}`), sha256: HELD }))],
    backends: [
      ...info.backends,
      ...engines.map((e) => ({ id: `${e}@${ROOM}`, name: `${e}（机房）`, plugin: e, machine: ROOM, ready: true, offers: offered })),
    ],
  } as unknown as BackendInfo
  const recipe = {
    ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, backend),
    model: 'held',
    refs: [{ kind: 'model' as const, name: '远程模型', sha256: HELD }],
  }
  const params = { name: '海', recipe, results: [], current: 0, size: 260 }
  const held = {
    id: `sha256:${HELD}`,
    format: 'safetensors',
    sha256: HELD,
    copies: [],
    source: {},
    card: { name: '远程模型' },
    machines: { [ROOM]: { present: true, checkedAt: 1 } },
  } as unknown as LibraryEntry
  store.set({
    backend,
    models: { ...store.state.models, models: [held] },
    machines: { keyProtection: 'keychain', machines: [machine] },
    doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    principal: { ...store.state.principal, scopes },
  })
  return { page: await lacksOpen(store), store }
}

/** Picture `n`'s card on `store`'s page, selected alone and drawn in full. */
function pictureCard(store: Store) {
  const none = () => undefined
  return mount(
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
      actions={{ run: none, cancel: none, fix: none, review: none, select: none, edit: none, askPrompt: none }}
    />,
  )
}

/** Picture `n`'s card on `store`'s page, with its list of what it lacks open. */
async function lacksOpen(store: Store, lacks = 1) {
  const page = pictureCard(store)
  await page.settle()
  await page.click(`缺 ${lacks} 项`)
  return page
}

it('a picture kept from a new picture waiting on a start shows that start come in, in place of its empty picture', async () => {
  const store = firstRun()
  const recipe = { ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, reported(false)), prompt: '雾中灯塔' }
  const params = { name: '雾中灯塔', recipe, results: [], current: 0, size: 260 }
  store.set({
    backend: reported(false),
    doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    awaitingStart: { ask: 1, call: 'asking', picture: 'n' },
  })
  const page = pictureCard(store)
  await page.settle()
  expect(page.text()).toContain('下载中')
})

/** Picture `n` waiting on a start (`AwaitedStart`) on `store`, its card on the page, with its states' dots and tips. */
async function startCard(store: Store, start: Omit<State['awaitingStart'] & object, 'ask' | 'picture'>) {
  const recipe = { ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, reported(false)), prompt: '雾中灯塔' }
  const params = { name: '雾中灯塔', recipe, results: [], current: 0, size: 260 }
  store.set({
    doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    awaitingStart: { ask: 1, picture: 'n', ...start },
  })
  const page = pictureCard(store)
  await page.settle()
  const spans = page.tagged('span')
  return {
    page,
    text: page.text(),
    tones: spans.flatMap((a) => /^ui-dot ui-(\w+)$/.exec(a.class ?? '')?.slice(1) ?? []),
    tips: spans.flatMap((a) => (a.class?.includes('ui-status') && a['data-tip']) || []),
  }
}

it('a start whose download was cancelled in 下载 says 已取消 in the neutral tone 下载 gives it', async () => {
  const store = firstRun()
  const cancelled = { id: 'd', name: 'SDXL Turbo', state: 'cancelled', parts: [], bytes: 0, starter: 'diffusers/sdxl-turbo' }
  store.set({ backend: reported(false), downloads: { ...store.state.downloads, downloads: [cancelled] } as State['downloads'] })
  const { page, text, tones } = await startCard(store, { call: 'taken', plan: 'diffusers/sdxl-turbo' })
  expect({ said: text.includes('已取消'), tones }).toEqual({ said: true, tones: ['neutral'] })
  const other = { ...cancelled, id: 'next', state: 'running' as const, etaSeconds: 20 }
  await page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads: [other] } }))
  expect(page.text()).toContain('已取消')
  expect(page.text()).not.toMatch(/剩余|重新下载|下载中/)
})

/** `store` with the download of the plan `p/sdxl` as `d` has it. */
const fetching = (d: Partial<DownloadGroup>) => {
  const store = firstRun()
  const group = { id: 'd', name: 'SDXL Turbo', parts: [], bytes: 0, starter: 'p/sdxl', ...d }
  store.set({ backend: reported(false), components: [], downloads: { ...store.state.downloads, downloads: [group] } as State['downloads'] })
  return store
}

it.each([false, true])('a cancelled draft needs a new explicit request to run (asked again: %s)', async (again) => {
  const store = fetching({ state: 'running' })
  const create = vi.fn()
  const { page } = drafting(store, { create })
  const ask = () => awaitStart(store, { call: Promise.resolve(), plan: 'p/sdxl' })
  await page.settle(ask)
  const group = store.state.downloads.downloads[0]!
  await page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads: [{ ...group, state: 'cancelled' }] } }))
  expect(page.text()).toContain('已取消')
  if (again) await page.settle(ask)
  await page.settle(() => store.set({ downloads: { ...store.state.downloads, downloads: [{ ...group, id: 'new' }] } }))
  expect(page.text()).toContain(again ? '下载中' : '已取消')
  await page.settle(() => store.set({ backend: reported(true) }))
  expect(create.mock.calls).toEqual(again ? [[true, []]] : [])
})

it('replacing a cancelled folder one file at a time does not cancel the new picture, but a new cancellation does', async () => {
  const old = { id: 'd', name: 'config', state: 'cancelled' as const, bytes: 0 }
  const last = { ...old, id: 'last', name: 'weights' }
  const store = fetching({ state: 'cancelled', parts: [old, last] })
  const { page } = drafting(store)
  const { downloads } = store.state
  const group = downloads.downloads[0]!
  const ask = Promise.withResolvers<void>()
  await page.settle(() => awaitStart(store, { call: ask.promise, plan: 'p/sdxl' }))
  const part = { ...old, id: 'replacement', state: 'queued' as const }
  const replacing = { ...group, state: 'queued' as const, id: last.id, parts: [last, part] }
  await page.settle(() => store.set({ downloads: { ...downloads, downloads: [replacing] } }))
  expect(page.text()).toContain('下载中')
  await page.settle(() => ask.resolve())
  const stopped = { ...group, id: part.id, parts: [{ ...part, state: 'cancelled' as const }] }
  await page.settle(() => store.set({ downloads: { ...downloads, downloads: [stopped] } }))
  expect(page.text()).toContain('已取消')
})

it('a start whose download runs says how long it still takes and how fast it comes', async () => {
  const store = fetching({ state: 'running', bytes: 2 ** 30, size: 4 * 2 ** 30, bytesPerSecond: 8 * 2 ** 20, etaSeconds: 384 })
  const { text } = await startCard(store, { call: 'taken', plan: 'p/sdxl' })
  expect(text).toMatch(/25%.*剩余约 6 分 24 秒.*速度8\S* MB\/s/)
})

it('a start whose download failed says why, and 重试 on its card resumes just that download for the same picture', async () => {
  const startStarter = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const resume = vi.spyOn(api, 'resumeDownload').mockReturnValue(new Promise(() => undefined))
  const store = fetching({ state: 'failed', problem: '无法连接下载源：检查网络或代理后重试' })
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const { page, text } = await startCard(store, { call: 'taken', plan: 'p/sdxl', backend: 'local' })
  expect(text).toContain('下载失败无法连接下载源：检查网络或代理后重试')
  await page.click('重试')
  expect(resume).toHaveBeenCalledExactlyOnceWith('d', { starter: 'p/sdxl' })
  expect(startStarter).not.toHaveBeenCalled()
  expect(page.text()).toContain('下载中')
  expect(store.state.awaitingStart).toMatchObject({ call: 'asking', plan: 'p/sdxl', backend: 'local', picture: 'n' })
})

it('a saved picture on a page without permission to install still shows why the download failed, but not a retry', async () => {
  const store = fetching({ state: 'failed', problem: '无法连接下载源' })
  const { page, text } = await startCard(store, { call: 'taken', plan: 'p/sdxl' })
  expect(text).toContain('下载失败无法连接下载源')
  expect(page.said()).not.toContain('重试')
})

it('a download paused while the retry checks space stays paused and shows no stale speed or time', async () => {
  const disk = Promise.withResolvers<{ free: number; total: number }>()
  vi.spyOn(api, 'libraryDisk').mockReturnValueOnce(disk.promise)
  const resume = vi.spyOn(api, 'resumeDownload').mockClear().mockResolvedValue(undefined)
  const store = fetching({ state: 'failed', size: 1000 })
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const { page } = await startCard(store, { call: 'taken', plan: 'p/sdxl' })
  await page.click('重试')
  const before = store.state.downloads
  const paused = { ...before.downloads[0]!, state: 'paused' as const, etaSeconds: 180, bytesPerSecond: 100 }
  await page.settle(() => store.set({ downloads: { ...before, downloads: [paused] } }))
  await page.settle(() => disk.resolve({ free: 2000, total: 5000 }))
  expect(page.text()).toContain('已暂停')
  expect(page.text()).not.toMatch(/剩余|速度/)
  expect(page.said()).not.toContain('重试')
  expect(resume).not.toHaveBeenCalled()
})

it('a request refused before anything queued retries the original plan, not a different download', async () => {
  const start = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const store = firstRun()
  store.set({ backend: reported(false), components: [], principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const { page } = await startCard(store, { call: 'failed', plan: 'p/sdxl', refused: { message: '读不到模型网站' } })
  await page.click('重试')
  expect(start).toHaveBeenCalledExactlyOnceWith('p/sdxl')
})

it('a start that failed has no 重试 once the engine that offered it is gone', async () => {
  const store = firstRun()
  store.set({ backend: reported(false), components: [], principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const { page, text } = await startCard(store, { call: 'failed', refused: { message: '读不到模型网站' } })
  expect(text).toContain('下载失败读不到模型网站')
  expect(page.said()).not.toContain('重试')
})

it('重试 on the card of a recommended start fetches again what of it is not there', async () => {
  const call = vi.spyOn(api, 'libraryCall').mockClear().mockResolvedValue(undefined)
  const info = installed({})
  const [engine, model] = info.backends[0]!.library!.items
  model!.state = 'failed'
  model!.problem = '磁盘空间不足'
  const store = firstRun()
  store.set({ backend: info, components: [], principal: { ...store.state.principal, scopes: ['view', 'edit', 'run', 'admin'] } })
  const { page, text } = await startCard(store, { call: 'taken', backend: 'local' })
  expect(text).toContain('下载失败磁盘空间不足')
  await page.click('重试')
  expect({ calls: call.mock.calls, engine: engine!.state }).toEqual({ calls: [['download', ['model'], 'local']], engine: 'installed' })
})

/** `local` with its recommended engine and model installed and no model it runs, telling what `told` says of why. */
const installed = (told: Pick<BackendSummary, 'problem' | 'busy'>) => {
  const items = [
    { id: 'engine', kind: 'engine', name: '引擎', state: 'installed', recommended: true },
    { id: 'model', kind: 'model', name: 'SD 1.5', state: 'installed', recommended: true },
  ]
  const info = reported(false)
  return { ...info, backends: [{ ...info.backends[0], ...told, library: { items } }, info.backends[1]] } as unknown as BackendInfo
}

it.each<[string, Pick<BackendSummary, 'problem' | 'busy'>, State['components'], string, string[]]>([
  [
    'failed to start says 安装失败, with why as its tip',
    { problem: '引擎无法启动：缺少 libvulkan.so.1' },
    [],
    '安装失败',
    ['安装失败：引擎无法启动，缺少 libvulkan.so.1'],
  ],
  [
    'fetches a runtime it needs says 安装中, though it tells that as its problem',
    { problem: '正在下载 CUDA 运行库：进度见「引擎与平台」' },
    [{ id: 'cuda-12', owner: 'p', name: 'CUDA 12', purpose: '', state: 'downloading' }] as unknown as State['components'],
    '安装中',
    [],
  ],
  ['is busy starting says 安装中', { busy: '正在启动引擎' }, [], '安装中', []],
  ['identifies the model that came, telling no problem, says 安装中', {}, [], '安装中', []],
])('a start with nothing left to come whose engine %s', async (_, told, components, word, tips) => {
  const store = firstRun()
  store.set({ backend: installed(told), components })
  const shown = await startCard(store, { call: 'taken', backend: 'local' })
  expect({ said: shown.text.includes(word), tips: shown.tips }).toEqual({ said: true, tips })
})

/** The ways a model nothing here offers once had, none of which it has now. */
const GONE = ['下载', '请求下载', '使用本机文件', '在模型库查找']

it.each<[string, string[], string[]]>([
  ['by the machine’s name where one backend there offers it', ['gpu'], ['改到 机房 运行', '换成默认模型']],
  [
    'by each backend’s name where two on that machine offer it',
    ['gpu', 'cpu'],
    ['改到 gpu（机房） 运行', '改到 cpu（机房） 运行', '换成默认模型'],
  ],
])(
  'a picture whose model only a remote machine holds offers to run there %s before 换成默认模型, and runs there once chosen',
  async (_, engines, offers) => {
    const runOn = vi.spyOn(api, 'runOn').mockClear().mockResolvedValue(undefined)
    const execute = vi
      .spyOn(api, 'execute')
      .mockClear()
      .mockResolvedValue({ ok: true, rev: 1 } as never)
    const { page } = await heldRemotely(engines)
    expect(page.said().filter((s) => GONE.includes(s) || s.startsWith('改到') || s === '换成默认模型')).toEqual(offers)
    await page.click(offers.at(-2)!)
    expect(runOn).toHaveBeenCalledExactlyOnceWith(`sha256:${HELD}`, `${engines.at(-1)}@${ROOM}`)
    expect(commandsOf(execute)).toEqual([
      { command: 'image.setRecipe', args: { id: 'n', recipe: expect.objectContaining({ model: `sha256:${HELD}` }) } },
    ])
  },
)

it('a picture whose model only a site may have offers only 换成默认模型, which puts the default model in its recipe in one step', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { page } = await heldRemotely([])
  expect(page.said().filter((s) => GONE.includes(s) || s.startsWith('改到'))).toEqual([])
  await page.click('换成默认模型')
  const swapped = { id: 'n', recipe: expect.objectContaining({ model: 'sketch' }) }
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipe', args: swapped }])
})

it('a picture whose model is missing where no model can run greys 换成默认模型 as 未安装 and leads to the 引擎与平台', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const { page, store } = await heldRemotely([], undefined, false)
  const greyed = page.tagged('button').some((b) => b['aria-disabled'] === 'true' && b['data-tip'] === '未安装：还没有能生成的模型')
  const gone = page.said().filter((s) => GONE.includes(s))
  await page.click('换成默认模型未安装')
  await page.click('去引擎与平台')
  expect({ greyed, gone, sent: execute.mock.calls, place: store.state.place }).toEqual({
    greyed: true,
    gone: [],
    sent: [],
    place: { ...placeAt('engine'), from: CANVAS },
  })
})

it('a card whose dropped workflow its engine does not list yet names it by its file and offers only 去引擎与平台, which opens that engine', async () => {
  const store = firstRun()
  const backend = reported(true)
  const id = `workflow:${'e3b0c442'.repeat(8)}`
  const recipe = {
    ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, backend),
    model: id,
    refs: [{ kind: 'model' as const, name: id, backend: 'local', title: '雨夜' }],
  }
  const params = { name: '雨夜', recipe, results: [], current: 0, size: 260 }
  store.set({ backend, doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const page = await lacksOpen(store)
  const tips = page.tagged('span').map((s) => s['data-tip'])
  const words = page.text()
  const ways = page.said().filter((s) => [...GONE, '换成默认模型', '去引擎与平台'].includes(s) || s.startsWith('改到'))
  await page.click('去引擎与平台')
  expect({
    named: words.includes('工作流「雨夜」'),
    id: words.includes(id),
    tip: tips.includes('缺少：工作流需要的节点包或模型文件'),
    ways,
    place: store.state.place,
  }).toEqual({
    named: true,
    id: false,
    tip: true,
    ways: ['去引擎与平台'],
    place: { ...placeAt('engine', 'p'), from: CANVAS },
  })
})

it('a card on a model its engine lists as lacking two things counts both, names each, and offers only 去引擎与平台', async () => {
  const store = firstRun()
  const backend = reported(true)
  const lacking = ['节点包 ComfyUI-KJNodes', '模型文件 umt5_xxl_fp8.safetensors']
  const flow = { ...model('flow', 'local'), name: '雨夜', lacking }
  const listed = { ...backend, models: [...backend.models, flow] } as BackendInfo
  const recipe = { ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, listed), model: 'flow' }
  const params = { name: '雨夜', recipe, results: [], current: 0, size: 260 }
  store.set({ backend: listed, doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const page = await lacksOpen(store, 2)
  const words = page.text()
  const ways = page.said().filter((s) => [...GONE, '换成默认模型', '去引擎与平台'].includes(s) || s.startsWith('改到'))
  await page.click('去引擎与平台')
  expect({
    rows: lacking.map((what) => words.includes(`缺少：${what}`)),
    ways,
    place: store.state.place,
  }).toEqual({ rows: [true, true], ways: ['去引擎与平台', '去引擎与平台'], place: { ...placeAt('engine', 'p'), from: CANVAS } })
})

it('a card on a model file that lacks a part leads to where the 模型库 gets it', async () => {
  const store = firstRun()
  const backend = reported(true)
  const klein = { ...model('klein', 'local'), file: '/models/klein.gguf', lacking: ['Qwen3 4B'] }
  const listed = { ...backend, models: [...backend.models, klein] } as BackendInfo
  const recipe = { ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, listed), model: 'klein' }
  const params = { name: '雨夜', recipe, results: [], current: 0, size: 260 }
  store.set({ backend: listed, doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const page = await lacksOpen(store)
  expect(page.text()).toContain('缺少：Qwen3 4B')
  await page.click('去模型库')
  expect(store.state.place).toEqual({ ...OFFERED, from: CANVAS })
})

it('a row of what a model lacks shows the model’s note on hover, as on a ComfyUI of the user’s own', async () => {
  const store = firstRun()
  const backend = reported(true)
  const note = '缺少节点：SetNode — 在 http://192.168.1.5:8188 上的 ComfyUI 中安装'
  const flow = { ...model('flow', 'local'), name: '雨夜', note, lacking: ['节点包 ComfyUI-KJNodes'] }
  const listed = { ...backend, models: [...backend.models, flow] } as BackendInfo
  const recipe = { ...defaultRecipe({ model: '', tier: 'high', width: 1024, height: 1024, count: 1 }, listed), model: 'flow' }
  const params = { name: '雨夜', recipe, results: [], current: 0, size: 260 }
  store.set({ backend: listed, doc: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  const page = await lacksOpen(store)
  const tips = page.tagged('span').flatMap((a) => (a['data-tip'] ? [a['data-tip']] : []))
  expect({ row: page.text().includes('缺少：节点包 ComfyUI-KJNodes'), tip: tips.includes(note) }).toEqual({ row: true, tip: true })
})

it.each<[string, string[], boolean]>([
  ['换成默认模型', [], true],
  ['去引擎与平台', [], false],
  ['改到 机房 运行', ['gpu'], true],
])('%s in a card’s 缺 1 项 menu closes the menu as it acts', async (way, engines, ready) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const { page } = await heldRemotely(engines, undefined, ready)
  await page.click(way)
  expect(page.tagged('button').some((b) => String(b['aria-expanded']) === 'true')).toBe(false)
})

/**
 * Picture `n` of `sketch`, which runs here, with a LoRA or VAE nothing here offers, named by its hash beside a LoRA it
 * has, and its list of what it lacks open, on a page whose token holds `scopes`.
 */
async function partLacking(kind: 'lora' | 'vae', scopes: Scope[]) {
  const store = firstRun()
  const backend = reported(true)
  const recipe = {
    ...defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 1 }, backend),
    loras: [{ id: 'kept', strength: 0.5 }],
    vae: kind === 'vae' ? '旧 VAE' : '',
    refs: [{ kind, name: kind === 'vae' ? '旧 VAE' : '旧 LoRA', sha256: HELD }],
  }
  store.set({
    backend,
    doc: {
      nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '海', recipe, results: [], current: 0, size: 320 } } },
      edges: {},
    },
    principal: { ...store.state.principal, scopes },
  })
  return lacksOpen(store)
}

const REMOVE = { lora: '移除这个 LoRA', vae: '移除这个 VAE' }

it.each([
  ['LoRA', 'lora', {}],
  ['VAE, leaving the model’s own', 'vae', { vae: '' }],
] as const)('a missing %s offers only to be removed, which takes it out of the recipe in one step', async (_, kind, cleared) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = await partLacking(kind, ['view', 'edit', 'run', 'own'])
  const ways = page.said().filter((s) => [...GONE, ...Object.values(REMOVE)].includes(s))
  await page.click(REMOVE[kind])
  expect(ways).toEqual([REMOVE[kind]])
  // Only the fields that change are sent: the LoRA the recipe has stays.
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipe', args: { id: 'n', recipe: { refs: [], ...cleared } } }])
})

it('移除 on a page that may only view is greyed as 仅查看, and changes nothing', async () => {
  const execute = vi.spyOn(api, 'execute').mockClear()
  const store = firstRun()
  store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
  const page = mount(<RemovePart store={store} ids={['n']} part={{ kind: 'lora', id: 'gone' }} />)
  await page.click(REMOVE.lora)
  const [remove] = page.tagged('button')
  expect({ greyed: remove?.['aria-disabled'], tip: remove?.['data-tip'], sent: execute.mock.calls }).toEqual({
    greyed: 'true',
    tip: '仅查看：不能修改参数',
    sent: [],
  })
})

it.each([
  ['waits, as a platform that queues it says, shows no share done', '排队中', { text: '排队中', bad: false }],
  ['makes shows how far it has got', '采样', { text: '采样', bad: false, progress: 0.08 }],
  ['asks the person says so, with no share done', '等待确认', { text: '等待确认', bad: false }, { asking: true as const }],
])('a run under way that %s', (_, phase, line, asks: { asking?: true } = {}) => {
  expect(statusOf({ node: 'n1', state: 'running', kind: 'generate', progress: 0.08, phase, ...asks }, 'fresh')).toEqual(line)
})

it('a run held after a restart says about what the rest of it costs', () => {
  const cost = { amount: 1.2, currency: 'USD' }
  expect(statusOf({ node: 'n1', state: 'queued', kind: 'generate', paused: true, cost }, 'fresh')).toMatchObject({ cost, bad: false })
})

it.each([
  ['generate', '生成中'],
  ['steps', '编辑中'],
] as const)('a %s run under way whose backend reports no phase reads %s', (kind, text) => {
  expect(statusOf({ node: 'n1', state: 'running', kind, progress: 0.5 }, 'fresh')?.text).toBe(text)
})

/** A first run's page whose one model `sketch` runs on a platform that declares 0.13 for a picture of its first size. */
function onPlatform() {
  const store = firstRun()
  const prices = [{ tier: 'high', per: 'run', amount: 0.13, currency: 'USD' }]
  const backends = [{ id: 'local', name: '云端', plugin: 'p', ready: true, cloud: true, offers: offered }]
  store.set({ backend: { ...reported(true), models: [{ ...model('sketch', 'local'), prices }], backends } as unknown as BackendInfo })
  return store
}
const large = { model: 'sketch', tier: 'high', width: 2048, height: 2048, count: 2 }

it.each<[string, JobCheck, string]>([
  ['what its platform asks for one of its size, as its card’s will', { ok: true, cost: { amount: 0.23, currency: 'USD' } }, 'US$0.46'],
  ['that the price is not known where its platform names none', { ok: true }, '价格未知'],
])('a new picture’s run button says %s, once asked', async (_, answer, says) => {
  vi.useFakeTimers()
  const store = onPlatform()
  const asked = vi.spyOn(api, 'checkNew').mockClear().mockResolvedValue(answer)
  const { page, seen } = drafting(store, { recipe: { ...act.newRecipe(store, '猫'), ...large } })
  await page.settle()
  const before = page.text().includes('US$') || page.text().includes('价格未知')
  await page.settle(() => vi.advanceTimersByTime(400))
  // Its words decide no price, so more of them ask nothing anew and leave the price there.
  await page.settle(() => seen.change((d) => ({ ...d, recipe: { ...d.recipe, prompt: '雾中的猫' } })))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect({ before, says: page.text().includes(says), asked: asked.mock.calls.map(([r]) => [r.width, r.count]) }).toEqual({
    before: false,
    says: true,
    asked: [[2048, 2]],
  })
})

it('a new picture’s run button drops its price as the size changes, until that size has its own', async () => {
  vi.useFakeTimers()
  const store = onPlatform()
  const asks = async (r: Recipe) => ({ ok: true, cost: { amount: r.width === 2048 ? 0.23 : 0.13, currency: 'USD' } })
  vi.spyOn(api, 'checkNew').mockImplementation(asks as typeof api.checkNew)
  const { page, seen } = drafting(store, { recipe: { ...act.newRecipe(store, '猫'), ...large, count: 1 } })
  const says: (string | undefined)[] = []
  const see = () => says.push(page.text().match(/US\$[\d.]+/)?.[0])
  await page.settle(() => vi.advanceTimersByTime(400))
  see()
  await page.settle(() => seen.change((d) => ({ ...d, recipe: { ...d.recipe, width: 1024, height: 1024 } })))
  see()
  await page.settle(() => vi.advanceTimersByTime(400))
  see()
  vi.useRealTimers()
  expect(says).toEqual(['US$0.23', undefined, 'US$0.13'])
})

it('a new picture’s run button names its price once the picture that feeds it is made', async () => {
  vi.useFakeTimers()
  const store = onPlatform()
  const feeds = (results: object[]) => {
    const params = { name: '海', recipe: null, results, current: 0, size: 260 }
    store.set({ doc: { nodes: { q: { id: 'q', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } })
  }
  feeds([])
  const { backend } = store.state
  store.set({ backend: { ...backend, models: backend.models.map((m) => ({ ...m, capabilities: ['text-to-image', 'references'] })) } })
  const asked = vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: false, reason: '需要参考图' })
  const { page } = drafting(store, {
    recipe: { ...act.newRecipe(store, '猫'), ...large },
    inputs: [{ from: 'q', role: 'reference' }],
  })
  await page.settle(() => vi.advanceTimersByTime(400))
  const before = page.text().includes('US$')
  asked.mockResolvedValue({ ok: true, cost: { amount: 0.23, currency: 'USD' } })
  await page.settle(() => feeds([{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }]))
  await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  expect([before, page.text().includes('US$0.46')]).toEqual([false, true])
})

it('a new picture’s run button names its price once a check that failed can be made, asked less often each time', async () => {
  vi.useFakeTimers()
  const asked = vi.spyOn(api, 'checkNew').mockClear().mockRejectedValue(new Error('fetch failed'))
  const { page } = drafting(onPlatform(), { recipe: { ...act.newRecipe(onPlatform(), '猫'), ...large } })
  const calls: number[] = []
  for (const ms of [400, 800, 1600, 1600]) {
    await page.settle(() => vi.advanceTimersByTime(ms))
    calls.push(asked.mock.calls.length)
  }
  asked.mockResolvedValue({ ok: true, cost: { amount: 0.23, currency: 'USD' } })
  await page.settle(() => vi.advanceTimersByTime(1600))
  const said = page.text().includes('US$0.46')
  await page.settle(() => vi.advanceTimersByTime(60_000))
  vi.useRealTimers()
  expect({ calls, said, after: asked.mock.calls.length }).toEqual({ calls: [1, 2, 3, 3], said: true, after: 4 })
})

it('a new picture compared with another model names no price while only one of the two could be checked', async () => {
  vi.useFakeTimers()
  const store = onPlatform()
  const { backend } = store.state
  store.set({ backend: { ...backend, models: backend.models.flatMap((m) => [m, { ...m, id: 'other', name: 'other' }]) } })
  const asks = async (r: Recipe) => {
    if (r.model === 'other') throw new Error('fetch failed')
    return { ok: true, cost: { amount: 0.23, currency: 'USD' } }
  }
  const asked = vi.spyOn(api, 'checkNew').mockImplementation(asks as typeof api.checkNew)
  const recipe = { ...act.newRecipe(store, '猫'), ...large, count: 1 }
  const { page } = drafting(store, { recipe, also: [{ model: 'other', tier: 'high' }] })
  await page.settle(() => vi.advanceTimersByTime(400))
  const half = page.text().includes('US$')
  asked.mockResolvedValue({ ok: true, cost: { amount: 0.23, currency: 'USD' } })
  await page.settle(() => vi.advanceTimersByTime(800))
  vi.useRealTimers()
  expect([half, page.text().includes('US$0.46')]).toEqual([false, true])
})

it('a new picture on this computer is ready to press at once, no price asked for', async () => {
  const store = firstRun()
  store.set({ backend: reported(true) })
  const asked = vi.spyOn(api, 'checkNew').mockClear()
  const create = vi.fn()
  const { page } = drafting(store, { recipe: { ...act.newRecipe(store, '猫'), model: 'sketch', tier: 'high' }, create })
  await page.settle()
  await page.click('生成')
  expect([create.mock.calls.length, asked.mock.calls.length]).toEqual([1, 0])
})

/** A picture's edit steps `ids`, none run yet, each a 局部重绘, and how they are named. */
const inpaints = (ids: string[]) => ({
  links: chain(
    'a.png',
    ids.map((id) => ({ id, on: true, kind: 'test.edit:inpaint', version: 1, settings: {} })),
    {},
  ),
  kinds: new Map([['test.edit:inpaint', { data: { name: '局部重绘' } } as unknown as Contribution<'editSteps'>]]),
})

it.each([
  ['采样', 1, '局部重绘'],
  // Nothing moves then, and the step's name would read as a hang.
  ['启动引擎', 1, '启动引擎'],
  ['加载模型', 1, '加载模型'],
  ['换底色重画', 1, '换底色重画'],
  ['连接中断，正在重连', 2, '连接中断，正在重连 1/2'],
])('a run of edit steps whose engine says %s, of %i, reads %s', (phase, count, text) => {
  const { links, kinds } = inpaints(['s1', 's2'].slice(0, count))
  const run = { node: 'n1', state: 'running', kind: 'steps', progress: 0.3, phase, step: { id: 's1', index: 0, count } } as const
  expect(statusOf(run, 'fresh', null, undefined, runStepOf(links, run, kinds, new Map(), false))?.text).toBe(text)
})

it('a run of edit steps under way names its place and has the time left of this step and those after it', () => {
  const { links, kinds } = inpaints(['s1', 's2'])
  const run = {
    node: 'n1',
    state: 'running',
    kind: 'steps',
    progress: 0.2,
    etaSeconds: 10,
    step: { id: 's1', index: 0, count: 2 },
  } as const
  const line = statusOf(run, 'fresh', null, undefined, runStepOf(links, run, kinds, new Map([['s2', { seconds: 20 }]]), false))
  expect({ text: line?.text, eta: line?.eta }).toEqual({ text: '局部重绘 1/2', eta: 30 })
})

it('a run of edit steps after the picture it made counts that picture as its first pass', () => {
  const { links, kinds } = inpaints(['s1', 's2'])
  const run = { node: 'n1', state: 'running', kind: 'steps', progress: 0.2, step: { id: 's1', index: 0, count: 2, base: true } } as const
  expect(statusOf(run, 'fresh', null, undefined, runStepOf(links, run, kinds, new Map(), false))?.text).toBe('局部重绘 2/3')
})

it('a run making a picture its edit steps come after names its pass and has the time left of the whole chain', () => {
  const { links, kinds } = inpaints(['s1', 's2'])
  const run = { node: 'n1', state: 'running', kind: 'generate', progress: 0.5, phase: '采样', etaSeconds: 10 } as const
  const checks = new Map([
    ['s1', { seconds: 20 }],
    ['s2', { seconds: 20 }],
  ])
  const line = statusOf(run, 'fresh', null, undefined, runStepOf(links, run, kinds, checks, false))
  expect({ text: line?.text, eta: line?.eta }).toEqual({ text: '采样 1/3', eta: 50 })
})

it('a run past its model’s usual time says it is taking longer than estimated, not how long is left', () => {
  const run = { node: 'n1', state: 'running', kind: 'generate', progress: 0.95, overdue: true } as const
  const line = statusOf(run, 'fresh')
  expect({ late: line?.late, eta: line?.eta }).toEqual({ late: true, eta: undefined })
})

it('comparison checks every model’s required inputs and still lets an incompatible selection be removed', async () => {
  const backend = reported(true)
  backend.models.push(
    { ...model('original', 'local'), capabilities: ['image-to-image'], imageInputs: { mode: 'source', maxImages: 1 } },
    { ...model('wordless', 'local'), capabilities: ['text-to-image'], takes: ['size'] },
  )
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 64, height: 64, count: 1 }, backend)
  const pick = { model: 'wordless', tier: 'high' }
  const toggle = vi.fn()
  const menu = (also: (typeof pick)[]) =>
    mount(<CompareMenu backend={backend} envs={[]} recipe={recipe} roles={[PROMPT]} also={also} toggle={toggle} />)
  const page = menu([])
  const blocked = page
    .tagged('button')
    .filter((b) => b['aria-disabled'] === 'true')
    .map((b) => b['aria-description'])
  expect(blocked).toEqual(expect.arrayContaining(['请添加原图', '当前工作流不接收提示词']))
  await menu([pick]).click('同时用 wordless 生成')
  expect(toggle).toHaveBeenCalledWith(pick)
})

/** A canvas of new pictures alone, which hands `see` what is written on it at each render. */
function Drafts({ store, see }: { store: Store; see(now: DraftState): void }) {
  const [selection, setSelection] = useState(NOTHING)
  const drafting = useDraft({
    store,
    byId: new Map(),
    selection,
    setSelection,
    elsewhere: false,
    compare: () => undefined,
    pulse: () => undefined,
  })
  see(drafting)
  const { draft, ghost } = drafting
  return draft && ghost ? (
    <DraftCard
      store={store}
      draft={draft}
      rect={ghost}
      change={drafting.changeDraft}
      create={(start, others, cost) => void drafting.finishDraft(start, others, cost)}
      cancel={drafting.cancelDraft}
      leave={() => void drafting.leaveDraft()}
    />
  ) : null
}

it('leaving a translating draft saves its English on the picture it becomes, not on the next draft', async () => {
  const store = firstRun()
  store.set({ rev: 1, agent: signedInAgent, backend: englishOnly() })
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  let drafting = {} as DraftState
  const page = mount(<Drafts store={store} see={(now) => (drafting = now)} />)
  await page.settle(() => drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '灯塔')))
  await page.click('翻译成英文')
  await page.settle(() => {
    void drafting.finishDraft(false)
    drafting.startDraft({ x: 400, y: 0 }, [], act.newRecipe(store, '灯塔'))
  })
  await page.settle(() => answer.resolve(['a lighthouse']))
  expect(commandsOf(execute)).toMatchObject([
    { command: 'node.create', args: { params: { recipe: { prompt: '灯塔', english: [{ of: '灯塔', text: 'a lighthouse' }] } } } },
  ])
  expect(drafting.draft?.recipe.english).toBeUndefined()
  expect(run).not.toHaveBeenCalled()
})

it.each<[string, boolean]>([
  ['before the preceding draft fails', false],
  ['after the preceding draft fails and the canvas reopens', true],
])('a paid translation follows a queued draft back to its field when it arrives %s', async (_, reopen) => {
  const store = firstRun()
  store.set({ agent: signedInAgent, backend: englishOnly() })
  const first = Promise.withResolvers<never>()
  const execute = vi.spyOn(api, 'execute').mockClear().mockReturnValue(first.promise)
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  let drafting = {} as DraftState
  const canvas = () => <Drafts store={store} see={(now) => (drafting = now)} />
  const page = mount(canvas())
  await page.settle(() => drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, 'the sea')))
  await page.settle(() => void drafting.finishDraft(false))
  await page.settle(() => drafting.startDraft({ x: 500, y: 0 }, [], act.newRecipe(store, '灯塔')))
  await page.click('翻译成英文')
  await page.settle(() => void drafting.finishDraft(false))
  if (reopen) page.show(null)
  else await page.settle(() => answer.resolve(['a lighthouse']))
  await page.settle(() => first.reject(new KernelError('unavailable', '未连接')))
  if (reopen) {
    page.show(canvas())
    await page.settle(() => answer.resolve(['a lighthouse']))
  }
  expect(execute).toHaveBeenCalledOnce()
  expect(drafting.draft?.recipe).toMatchObject({ prompt: '灯塔', english: [{ of: '灯塔', text: 'a lighthouse' }] })
  expect(page.text()).toContain('a lighthouse')
})

it.each<[string, 'early' | 'late' | 'left' | 'away', boolean, string[][]]>([
  ['before translation finishes', 'late', false, [['a']]],
  ['after translation finishes', 'early', false, [['a']]],
  ['but the English cannot be saved', 'late', true, []],
  ['after the draft was left on the canvas', 'left', false, []],
  ['after the draft was left, with no canvas open', 'away', false, []],
])('a lost creation reply recovered %s waits for the same card to have the saved translation', async (_, timing, refuse, runs) => {
  const store = firstRun()
  store.set({ documentId: 'open', rev: 1, agent: signedInAgent, backend: englishOnly() })
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  const save = Promise.withResolvers<void>()
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockImplementation(async ({ command, args }) => {
      if (command === 'node.create') throw new TypeError('Failed to fetch')
      await save.promise
      if (refuse) throw new KernelError('invalid', '未保存')
      const node = store.state.doc.nodes.a!
      const patch = (args as { recipe: Partial<Recipe> }).recipe
      const recipe = { ...readImage(node)!.recipe!, ...patch }
      const after = { ...node, params: { ...node.params, recipe } }
      const changes = [{ table: 'nodes' as const, id: 'a', after }]
      store.update({ broadcast: { rev: 2, command, actor: 'user', changes }, history: {} })
      return { ok: true, result: null, rev: 2 }
    })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  let drafting = {} as DraftState
  const page = mount(<Drafts store={store} see={(now) => (drafting = now)} />)
  await page.settle(() => drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '灯塔')))
  await page.settle(() => void drafting.finishDraft(true))
  const { position, params } = execute.mock.calls[0]![0].args as NodeRecord
  const a = { id: 'a', type: IMAGE, position, params }
  await page.click('翻译成英文')
  if (timing === 'early') await page.settle(() => answer.resolve(['a lighthouse']))
  const left = timing === 'left' || timing === 'away'
  if (left) await page.settle(() => void drafting.finishDraft(false))
  if (timing === 'away') page.show(null)
  await page.settle(() => store.set({ doc: { nodes: { a }, edges: {} } }))
  if (left) await page.settle(() => void act.run(store, ['a']))
  expect(run).not.toHaveBeenCalled()
  if (timing !== 'early') await page.settle(() => answer.resolve(['a lighthouse']))
  expect(run).not.toHaveBeenCalled()
  expect(commandsOf(execute).at(-1)).toMatchObject({
    command: 'image.setRecipe',
    args: { id: 'a', recipe: { english: [{ of: '灯塔', text: 'a lighthouse' }] } },
  })
  await page.settle(() => save.resolve())
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(runs)
  // Leaving the draft did not request a run, but a new press once the translation is saved is valid.
  if (left) await page.settle(() => void act.run(store, ['a']))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(refuse ? [] : [['a']])
})

const yuan = (amount: number): ShownPrice => ({ cost: { amount, currency: 'CNY' } })
const other = { model: 'other', tier: 'high' }
it.each<[string, 'once' | 'early' | false, act.ModelPick[], Record<string, ShownPrice>, (ShownPrice | undefined)[]?]>([
  ['pressed carries the price its button said', 'once', [], { a: yuan(1) }],
  ['compared with another model carries what its button said of each', 'once', [other], { a: yuan(1) }, [yuan(0.4)]],
  ['pressed before its button says a price carries none', 'early', [other], {}, [undefined]],
  ['started by itself, as a model can run at last, carries none, which nobody agreed to', false, [], {}],
])('a new picture %s', async (_, pressed, also, prices, copies) => {
  const store = firstRun()
  store.set({ rev: 1 })
  const priced = (id: string) => ({ ...model(id, 'local'), prices: [{ tier: 'high', per: 'run', amount: 0.5, currency: 'CNY' }] })
  const info = { ...reported(true), models: [priced('sketch'), priced('other')] } as unknown as BackendInfo
  const [waiting, able] = [{ ...reported(false), models: [] } as unknown as BackendInfo, info]
  store.set({ backend: pressed ? able : waiting })
  // The kernel makes the picture, which the page's copy then shows, and none of the other model's beside it.
  vi.spyOn(api, 'execute').mockImplementation(async ({ command, args }) => {
    if (command !== 'node.create') return { ok: false, code: 'declined', rev: 1 } as never
    const { position, params } = args as Pick<NodeRecord, 'position' | 'params'>
    store.set({ doc: { edges: {}, nodes: { a: { id: 'a', type: IMAGE, position, params } } } })
    return { ok: true, rev: 1, result: { id: 'a' } }
  })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  const asks = async (r: Recipe) => ({ ok: true, ...yuan(r.model === 'other' ? 0.2 : 0.5) })
  vi.spyOn(api, 'checkNew').mockImplementation(asks as typeof api.checkNew)
  vi.useFakeTimers()
  let drafting = {} as DraftState
  const page = mount(<Drafts store={store} see={(now) => (drafting = now)} />)
  const recipe = { ...act.newRecipe(store, '雾中灯塔'), ...(pressed && { model: 'sketch', tier: 'high' }), count: 2 }
  await page.settle(() => drafting.startDraft({ x: 0, y: 0 }, [], recipe))
  await page.settle(() => drafting.changeDraft((d) => ({ ...d, also })))
  if (pressed === 'once') await page.settle(() => vi.advanceTimersByTime(400))
  vi.useRealTimers()
  if (pressed) await page.fire('click', 'card2d-run')
  else {
    await page.settle(() => awaitStart(store, { call: new Promise(() => undefined) }))
    await page.settle(() => store.set({ backend: able }))
  }
  await page.settle()
  const [ids, options] = run.mock.calls[0] ?? []
  expect([run.mock.calls.length, ids, options?.prices ?? {}, options?.planned?.map((p) => p.price)]).toEqual([1, ['a'], prices, copies])
})

it('a new picture run with a model picked in 对比 that needs the words it lacks flashes ⚙ and marks that model in 对比', async () => {
  const store = firstRun()
  const info = reported(true)
  // `wordless` takes only a size, as a workflow that marks no prompt does; `sketch`, picked in 对比, takes words.
  store.set({ backend: { ...info, models: [...info.models, { ...model('wordless', 'local'), takes: ['size'] }] } as BackendInfo })
  let drafting = {} as DraftState
  const page = mount(<Drafts store={store} see={(now) => (drafting = now)} />)
  await page.settle(() => drafting.startDraft({ x: 0, y: 0 }, [], { ...act.newRecipe(store), model: 'wordless', tier: 'high', prompt: '' }))
  await page.settle(() => drafting.changeDraft((d) => ({ ...d, also: [{ model: 'sketch', tier: 'high' }] })))
  await page.click('生成')
  const settings = page.tagged('button').find((b) => b['data-tip'] === SETTINGS)
  const flashed = page.styleOf('pulse') !== undefined
  await page.click('对比 1')
  const marked = page
    .tagged('button')
    .flatMap((b) => (b.class?.split(' ').includes('needs-words') ? [[b['aria-label'], b['data-tip']]] : []))
  expect({ settings: settings?.class, flashed, marked }).toEqual({
    settings: 'chip warn',
    flashed: true,
    marked: [['同时用 sketch 生成', '需要提示词：从对比中去掉它再生成']],
  })
})

it('a new picture sets its 质量 and 数量 in ⚙, and its card has a tag for each that differs from the usual', async () => {
  const store = firstRun()
  const info = reported(true)
  store.set({
    backend: { ...info, models: info.models.map((m) => (m.id === 'sketch' ? { ...m, tiers: ['low', 'high', 'reference'] } : m)) },
  })
  const { page, seen } = drafting(store, { recipe: { ...act.newRecipe(store), model: 'sketch', tier: 'high' } })
  await page.settle()
  await page.click(SETTINGS)
  await page.click('最高')
  expect(seen.draft?.recipe.tier).toBe('reference')
  await page.settle()
  expect(page.tagged('span').some((a) => a.class === 'card2d-tag' && a['data-tip'] === '质量')).toBe(true)
})

it.each([
  [1344, 768, '16:9'],
  [1024, 1024, '1:1'],
  [1000, 300, '10:3'],
  [1184, 864, '4:3'],
  [864, 1184, '3:4'],
  [896, 1152, '7:9'],
])('a %i×%i picture is called %s', (width, height, shape) => {
  expect(shapeOf(width, height)).toBe(shape)
})

it('the size menu of a model without the picture’s 1024×768 shows that size first, picked and greyed as 不支持', () => {
  const sizes = [
    { width: 1024, height: 1024 },
    { width: 1184, height: 864 },
  ]
  const gemini = { ...model('gemini', 'cloud'), limits: { sizes } }
  const recipe = defaultRecipe({ model: 'gemini', tier: 'high', width: 1024, height: 768, count: 1 }, { ...offered, models: [] } as never)
  const page = mount(<SizeItems model={gemini as never} recipe={recipe} set={() => undefined} close={() => undefined} />)
  expect(page.tagged('button').map((b) => [b['aria-checked'], b['data-tip'] ?? null])).toEqual([
    [true, '不支持：gemini 没有尺寸「1024×768」'],
    [false, null],
    [false, null],
  ])
})

it.each([
  ['sets the width typed, rounded down to a multiple of 8', 2048, '宽', '1207', { sets: [{ width: 1200 }], shown: '1200' }],
  [
    'sets a longest side off a multiple of 8 as the multiple below it, not above',
    1500,
    '宽',
    '1500',
    { sets: [{ width: 1496 }], shown: '1496' },
  ],
  ['refuses a height past the model’s most pixels with the width as it is', 2048, '高', '2048', { sets: [], shown: '1024' }],
])('the size menu of a model without exact sizes takes a size typed under 自定义: %s', async (_, side, name, typed, took) => {
  // At most 1.5 megapixels: 1536 px high with the width 1024, under its longest side.
  const flux = { ...model('flux', 'local'), limits: { side, pixels: { native: 1048576, max: 1572864 } } }
  const recipe = defaultRecipe({ model: 'flux', tier: 'high', width: 1024, height: 1024, count: 1 }, { ...offered, models: [] } as never)
  const set = vi.fn()
  const page = mount(<SizeItems model={flux as never} recipe={recipe} set={set} close={() => undefined} />)
  await page.type(name, typed)
  await page.press(name, 'Enter')
  expect({ sets: set.mock.calls.map(([patch]) => patch), shown: page.valueOf(name) }).toEqual(took)
})

it.each([
  ['with the other side as it is', 2048, ['可填 64–2048，向下取到 8 的倍数', '可填 64–1536，向下取到 8 的倍数']],
  ['up to the multiple of 8 under a longest side off one', 1500, ['可填 64–1496，向下取到 8 的倍数', '可填 64–1496，向下取到 8 的倍数']],
])('the size menu of a model without exact sizes says under 自定义 how wide and how high it can draw, %s', (_, side, tips) => {
  const flux = { ...model('flux', 'local'), limits: { side, pixels: { native: 1048576, max: 1572864 } } }
  const recipe = defaultRecipe({ model: 'flux', tier: 'high', width: 1024, height: 768, count: 1 }, { ...offered, models: [] } as never)
  const page = mount(<SizeItems model={flux as never} recipe={recipe} set={() => undefined} close={() => undefined} />)
  expect(page.tagged('input').map((i) => i['data-tip'])).toEqual(tips)
})

it('the size menu takes a size typed under 自定义 in multiples of the grid its model draws on, and says so', async () => {
  const klein = { ...model('klein', 'local'), limits: { grid: 16, pixels: { native: 2 ** 20, max: 2 ** 20 } } }
  const recipe = defaultRecipe({ model: 'klein', tier: 'high', width: 1024, height: 1000, count: 1 }, { ...offered, models: [] } as never)
  const set = vi.fn()
  const page = mount(<SizeItems model={klein as never} recipe={recipe} set={set} close={() => undefined} />)
  expect(page.tagged('input').map((i) => i['data-tip'])).toEqual(['可填 64–1040，向下取到 16 的倍数', '可填 64–1024，向下取到 16 的倍数'])
  await page.type('宽', '1000')
  await page.press('宽', 'Enter')
  expect(set).toHaveBeenCalledExactlyOnceWith({ width: 992 })
})

it('the 质量 menu labels a catalog price with its sample size and points to the estimate for the chosen size', () => {
  const store = onPlatform()
  const sizes = [
    { width: 1024, height: 1024 },
    { width: 4096, height: 4096 },
  ]
  const offered = { ...store.state.backend.models[0]!, limits: { sizes }, tiers: ['high', 'standard'] }
  const recipe = { ...act.newRecipe(store), width: 4096, height: 4096 }
  const page = mount(<TierItems model={offered} recipe={recipe} set={() => undefined} close={() => undefined} />)
  expect(page.text()).toContain('1024×1024 示例 US$0.13/次')
  expect(page.tagged('button').find((b) => b['aria-checked'])).toMatchObject({
    'aria-description': expect.stringContaining('预计花费'),
    'data-tip': expect.stringContaining('当前尺寸'),
  })
})

it('the 质量 menu of a model with 极速, 高 and 最高 lists every level in order, 标准 greyed as 不支持', () => {
  const sketch = { ...model('sketch', 'local'), tiers: ['reference', 'high', 'low'] }
  const offers = { models: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 1 }, offers as never, '灯塔')
  const page = mount(<TierItems model={sketch as never} recipe={recipe} set={() => undefined} close={() => undefined} />)
  expect(page.tagged('button').map((b) => [b['aria-disabled'] ?? null, b['data-tip'] ?? null])).toEqual([
    [null, null],
    ['true', '不支持：sketch 没有质量「标准」'],
    [null, null],
    [null, null],
  ])
  expect(page.text()).toBe('极速标准不支持高✓最高')
})

const acme = { id: 'cloud:acme', slots: 2 }
const machine = { id: 'machine:m-1', slots: 1 }

/** Where `id`'s run waits, as its card says, of `runs`, which list the runs under way first. */
function placeOf(runs: RunState[], id: string): string {
  const session = {
    document: { nodes: {}, edges: {} },
    runs,
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const Place = () => <span>{JSON.stringify(useQueuePlace(store, id))}</span>
  return mount(<Place />).text()
}

it.each<[string, RunState[], { position: number; startsIn?: number }]>([
  [
    'counts only the runs of its own lane',
    [
      { node: 'a', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 30 },
      { node: 'c', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 5, lane: machine },
      { node: 'b', state: 'queued', kind: 'generate' },
      { node: 'd', state: 'queued', kind: 'generate', lane: machine },
    ],
    { position: 2, startsIn: 5 },
  ],
  [
    'in a lane of 2 slots with two runs under way starts when the first of them ends',
    [
      { node: 'a', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 60, lane: acme },
      { node: 'b', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 70, lane: acme },
      { node: 'd', state: 'queued', kind: 'generate', lane: acme },
    ],
    { position: 3, startsIn: 60 },
  ],
  [
    'held by a picture it reads says only its place',
    [
      { node: 'a', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 30 },
      { node: 'd', state: 'queued', kind: 'generate', lane: acme, held: true },
    ],
    { position: 1 },
  ],
])('a waiting run’s place and wait %s', (_, runs, place) => {
  expect(placeOf(runs, 'd')).toBe(JSON.stringify(place))
})

const stepsAhead: RunState[] = [
  { node: 'c', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 10 },
  { node: 'a', state: 'queued', kind: 'steps' },
  { node: 'd', state: 'queued', kind: 'generate' },
]

it.each<[string, RunState[], boolean, { position: number; startsIn?: number }]>([
  [
    'counts the edit steps the run under way comes to after its picture, as their check times them',
    [
      { node: 'a', state: 'running', kind: 'generate', progress: 0.5, etaSeconds: 10 },
      { node: 'd', state: 'queued', kind: 'generate' },
    ],
    true,
    { position: 2, startsIn: 30 },
  ],
  [
    'counts a whole run of edit steps ahead of it, as their check times them, not a picture’s time',
    stepsAhead,
    true,
    { position: 3, startsIn: 30 },
  ],
  ['behind a run of edit steps whose check has not answered is not known, only its place', stepsAhead, false, { position: 3 }],
])('a waiting run’s wait %s', (_, runs, checked, place) => {
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, { ...offered, models: [] } as never, '灯塔')
  const crop = { id: 's1', on: true, kind: 'test.edit:crop', version: 1, settings: {} }
  const picture = (id: string, steps: object[]) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: id,
      recipe,
      results: [{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }],
      current: 0,
      size: 320,
      steps,
      outputs: {},
    },
  })
  const nodes = { a: picture('a', [crop]), c: picture('c', []), d: picture('d', []) }
  const session = {
    document: { nodes, edges: {} },
    runs,
    backend: { models: [], backends: [], runsOn: {} },
    plugins: { plugins: [] },
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const p = readImage(store.state.doc.nodes.a)!
  if (checked) noteStepChecks(store.state.contributions.entries, 'a', stepChecksKey(p, store.state), [{ id: 's1', costs: [], seconds: 20 }])
  const Place = () => <span>{JSON.stringify(useQueuePlace(store, 'd'))}</span>
  expect(JSON.parse(mount(<Place />).text())).toEqual(place)
})
