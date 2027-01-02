import type { Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import type { FirstRunInfo } from '@picreation/kernel/shared/firstRun'
import { expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { signedInAgent } from '../fakeProject'
import { Store } from '../store'
import { Starters } from './Starters'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** This computer, whose GPU one plan fits: 9 GB to download. */
const MACHINE: FirstRunInfo = {
  gpu: { name: 'RTX 4070', vramBytes: 12 * 2 ** 30 },
  plans: [
    {
      id: 'diffusers/sdxl-turbo',
      vramGb: 8,
      licence: { id: 'MIT', name: 'MIT', commercial: true },
      engine: { plugin: 'diffusers', backend: 'diffusers', env: 'diffusers', name: 'Diffusers', bytes: 2e9 },
      model: { name: 'SDXL Turbo', page: 'https://huggingface.co/stabilityai/sdxl-turbo' },
    },
  ],
  found: [],
  disk: { path: '/data/models', freeBytes: 100e9, totalBytes: 500e9 },
  sampleBoard: true,
}

const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
/** An engine and its model, which can make pictures once the engine is `ready`, beside a platform that lacks its key. */
const backend = (ready: boolean) => ({
  models: [{ id: 'm', name: 'SDXL', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }],
  backends: [
    { id: 'b', name: '本机', plugin: 'p', ready, offers },
    { id: 'cloud', name: '云', plugin: 'cloud', cloud: true, ready: true, missing: 'API 密钥', offers },
  ],
  runsOn: {},
})

/** What the panel asks the canvas for. */
const canvas = { make: vi.fn(), wait: vi.fn(), script: vi.fn(), board: vi.fn(), add: vi.fn(), paste: vi.fn() }

/**
 * The panel over an empty canvas where something can make a picture (`able`) or nothing can, for a person who holds
 * `scopes`; `fresh` while the canvas has held nothing since it opened. `becomesAble` tells it of an engine that now can,
 * and `again` shows another page in its place and then the panel again, as going to 剧本 and back does.
 */
async function start(able: boolean | undefined, { fresh = true, scopes = ['view', 'edit', 'run', 'own', 'admin'] as Scope[] } = {}) {
  vi.spyOn(api, 'firstRun').mockResolvedValue(MACHINE)
  vi.spyOn(api, 'starterSize').mockResolvedValue({ bytes: 7e9 })
  const store = new Store(
    {
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      backend: backend(able === true),
      settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
      principal: { scopes },
      contributions: { entries: [] },
      models: { models: [], found: [], folders: [] },
      plugins: { plugins: [], problems: [] },
      envs: [],
      components: [],
      downloads: { downloads: [], upstreams: [] },
      preferences: { keys: {}, agent: { provider: null, model: null } },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    } as unknown as Session,
    { state: 'idle' },
  )
  const runKey = { current: null }
  const panel = (able: boolean | undefined) => <Starters store={store} able={able} fresh={fresh} runKey={runKey} {...canvas} />
  const page = mount(panel(able))
  await page.settle()
  const becomesAble = () =>
    page.settle(() => {
      store.set({ backend: backend(true) as never })
      page.show(panel(true))
    })
  const again = async () => {
    page.show(null)
    page.show(panel(able))
    await page.settle()
  }
  return { page, store, becomesAble, again }
}

it('the empty canvas of a page that may only look says it is empty and offers nothing to start', async () => {
  const { page } = await start(false, { scopes: ['view'] })
  expect({ text: page.text(), buttons: page.said() }).toEqual({ text: '画布上还没有内容', buttons: [] })
})

it('nothing shows until it is known whether something can make a picture, so no way to start flashes by', async () => {
  const { page } = await start(undefined)
  expect([page.text(), page.said()]).toEqual(['', []])
})

const EDITOR: Scope[] = ['view', 'edit', 'run']
it.each<[string, boolean, Scope[], string[]]>([
  ['where something can make a picture', true, [...EDITOR, 'own'], ['写剧本', '做分镜', '导入图片、视频或音频']],
  ['where nothing can, with the sample', false, [...EDITOR, 'own'], ['写剧本', '导入图片、视频或音频', '打开示例']],
  // The sample opens as a project of one's own, which the kernel would refuse them.
  ['to an editor of someone else’s projects where nothing can', false, EDITOR, ['写剧本', '导入图片、视频或音频', '做分镜']],
])('offers the other beginnings of a project %s', async (_, able, scopes, offered) => {
  const { page } = await start(able, { scopes })
  expect(page.said().filter((name) => ['写剧本', '做分镜', '导入图片、视频或音频', '打开示例'].includes(name))).toEqual(offered)
})

it('each of the other beginnings asks the canvas for its own', async () => {
  const { page } = await start(true)
  const calls = () => [canvas.script, canvas.board, canvas.add].map((asked) => asked.mock.calls.length)
  const seen = []
  for (const name of ['写剧本', '做分镜', '导入图片、视频或音频']) {
    await page.click(name)
    seen.push(calls())
  }
  expect(seen).toEqual([
    [1, 0, 0],
    [1, 1, 0],
    [1, 1, 1],
  ])
})

it.each([
  ['takes the keys on a canvas opened empty', true, '提示词'],
  ['leaves the keys where they are on a canvas that was emptied', false, undefined],
])('the field %s', async (_, fresh, focused) => {
  const { page } = await start(true, { fresh })
  expect(page.focused()).toBe(focused)
})

it('生成 waits for words, and what it makes is of those, never of the example in the field', async () => {
  const { page } = await start(true)
  await page.click('生成')
  await page.press('提示词', 'Enter')
  const early = canvas.make.mock.calls.length
  await page.type('提示词', '海边的灯塔')
  await page.click('生成')
  expect([early, canvas.make.mock.calls]).toEqual([
    0,
    [[expect.objectContaining({ prompt: '海边的灯塔', model: 'm' }), { price: {}, steps: {} }]],
  ])
})

it('Enter in the field makes the picture', async () => {
  const { page } = await start(true)
  await page.type('提示词', '海边的灯塔')
  await page.press('提示词', 'Enter')
  expect(canvas.make).toHaveBeenCalledOnce()
})

it('a download takes along the words typed before it', async () => {
  vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const { page } = await start(false)
  await page.type('提示词', '海边的灯塔')
  await page.click('下载 9.0 GB')
  expect(canvas.wait.mock.calls).toEqual([
    [expect.objectContaining({ prompt: '海边的灯塔' }), expect.objectContaining({ plan: 'diffusers/sdxl-turbo' })],
  ])
})

it('offers translation for the model selected on the empty canvas and holds Enter only while it is in flight', async () => {
  const { store, page } = await start(true)
  const answer = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const { backend } = store.state
  const models = backend.models.map((m) => ({ ...m, promptLanguages: ['en'] }))
  await page.settle(() => store.set({ agent: signedInAgent, backend: { ...backend, models } }))
  await page.type('提示词', '灯塔')
  expect(page.text()).toContain('SDXL 看不懂中文提示词')
  await page.click('翻译成英文')
  await page.press('提示词', 'Enter')
  expect(canvas.make).not.toHaveBeenCalled()
  await page.settle(() => answer.resolve(['a lighthouse']))
  await page.press('提示词', 'Enter')
  expect(canvas.make.mock.calls[0]?.[0]).toMatchObject({ prompt: '灯塔', english: [{ of: '灯塔', text: 'a lighthouse' }] })
})

it('shows an English-only starter plan before download and hands its translation to the waiting draft', async () => {
  const { page, store, again } = await start(false)
  const plan = MACHINE.plans[0]!
  vi.mocked(api.firstRun).mockResolvedValue({ ...MACHINE, plans: [{ ...plan, model: { ...plan.model, promptLanguages: ['en'] } }] })
  vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  vi.spyOn(api, 'agentTranslate').mockResolvedValue(['a lighthouse'])
  await page.settle(() => store.set({ agent: signedInAgent }))
  await again()
  await page.type('提示词', '灯塔')
  expect(page.text()).toContain('SDXL Turbo 看不懂中文提示词')
  await page.click('翻译成英文')
  await page.click('下载 9.0 GB')
  expect(canvas.wait.mock.calls).toMatchObject([
    [
      { prompt: '灯塔', english: [{ of: '灯塔', text: 'a lighthouse' }] },
      { unreadBy: 'SDXL Turbo', plan: plan.id },
    ],
  ])
})

it('uses the recommended engine library model’s languages before that model is installed', async () => {
  const { page, store } = await start(false)
  const { backend } = store.state
  const library = {
    items: [
      { id: 'cpu', kind: 'engine' as const, name: 'CPU', size: 1e8, state: 'available' as const, recommended: true },
      {
        id: 'sd15',
        kind: 'model' as const,
        name: 'SD 1.5',
        size: 2e9,
        state: 'available' as const,
        recommended: true,
        promptLanguages: ['en'],
      },
    ],
  }
  const backends = backend.backends.map((b) => (b.id === 'b' ? { ...b, library } : b))
  await page.settle(() => store.set({ backend: { ...backend, backends } }))
  await page.type('提示词', '灯塔')
  expect(page.text()).toContain('SD 1.5 看不懂中文提示词')
  expect(page.said()).toContain('登录小派后翻译')
})

it('editing a project without control of its machine gives no way to start a local installation', async () => {
  const download = vi.spyOn(api, 'startStarter').mockClear().mockResolvedValue(undefined)
  const { page } = await start(false, { scopes: EDITOR })
  await page.click('下载 9.0 GB')
  expect(download).not.toHaveBeenCalled()
  expect(canvas.wait).not.toHaveBeenCalled()
})

it('Enter in the field where nothing can make a picture leads to the white button and downloads nothing', async () => {
  const download = vi.spyOn(api, 'startStarter').mockResolvedValue(undefined)
  const { page } = await start(false)
  await page.press('提示词', 'Enter')
  expect(page.focused()).toBe('下载 9.0 GB')
  expect(download).not.toHaveBeenCalled()
})

it('once something can make a picture the field has the keys again, with the words typed so far and a model', async () => {
  const { page, becomesAble } = await start(false)
  await page.type('提示词', '海边的灯塔')
  await page.click('选择平台')
  await becomesAble()
  const focused = page.focused()
  await page.click('生成')
  expect([focused, canvas.make.mock.calls]).toEqual([
    '提示词',
    [[expect.objectContaining({ prompt: '海边的灯塔', model: 'm' }), { price: {}, steps: {} }]],
  ])
})

it('the words and the model picked stay while another page shows, though nothing runs that model then', async () => {
  const { page, store, again } = await start(true)
  /** A second engine with a model of its own, beside the one that can make pictures. */
  const withFlux = (ready: boolean) => {
    const { models, backends, ...rest } = backend(true)
    const flux = { ...models[0], id: 'n', name: 'Flux', backend: 'c' }
    return { ...rest, models: [...models, flux], backends: [...backends, { id: 'c', name: '二号', plugin: 'q', ready, offers }] } as never
  }
  await page.settle(() => store.set({ backend: withFlux(true) }))
  await page.type('提示词', '海边的灯塔')
  await page.click('SDXL')
  await page.click('Flux')
  await page.settle(() => store.set({ backend: withFlux(false) }))
  await again()
  await page.settle(() => store.set({ backend: withFlux(true) }))
  await page.click('生成')
  expect(canvas.make.mock.calls).toEqual([[expect.objectContaining({ prompt: '海边的灯塔', model: 'n' }), { price: {}, steps: {} }]])
})

it('the 引擎与平台 icon is told to rest its mark while the ways to start show, and only then', async () => {
  const { store, becomesAble } = await start(false)
  const shown = store.state.firstRun
  await becomesAble()
  expect([shown, store.state.firstRun]).toEqual([true, false])
})

it('打开示例 opens one copy however often it is pressed', async () => {
  const open = vi.spyOn(act.projects, 'openSampleBoard').mockReturnValue(new Promise(() => undefined))
  const { page } = await start(false)
  await page.click('打开示例')
  await page.click('打开示例')
  expect(open).toHaveBeenCalledOnce()
})

it.each<[string, { files?: File[]; text?: string; html?: string }, number]>([
  ['a picture’s file goes to the canvas', { files: [new File([], 'a.png', { type: 'image/png' })] }, 1],
  ['a picture copied off a page goes to the canvas', { html: '<img src="https://example.com/a.png">' }, 1],
  ['words stay', { text: '海边的灯塔' }, 0],
  ['a page’s words stay, whatever pictures come with them', { text: '海边', html: '海边<img src="https://example.com/a.png">' }, 0],
])('of what is pasted in the field, %s', async (_, { files = [], text = '', html = '' }, brought) => {
  const { page } = await start(true)
  const getData = (type: string) => (type === 'text/plain' ? text : type === 'text/html' ? html : '')
  await page.fire('paste', 'start-words', { clipboardData: { files, getData } })
  expect(canvas.paste).toHaveBeenCalledTimes(brought)
})
