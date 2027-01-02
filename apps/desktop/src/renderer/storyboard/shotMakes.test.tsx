/** Making pictures on the storyboard, on the kernel's own commands. */
import { builtinCommands, CommandBus, type NodeRecord, type ProjectDocument } from '@picreation/core'
import type { BackendInfo, History, RunState, Session } from '@picreation/kernel/shared/api'
import { filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { FRAME } from '@picreation/kernel/shared/frame'
import { defaultRecipe, IMAGE, inputEdges, OUT, readImage } from '@picreation/kernel/shared/image'
import type { ModelsPage } from '@picreation/kernel/shared/models'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { appCommands, keepWordsOnUndo } from '@picreation/kernel/testing'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { undo } from '../actions/commands'
import { api } from '../bridge'
import { ShotBadge } from '../canvas/cards/ShotBadge'
import { mount } from '../fakeDom'
import { signedInAgent } from '../fakeProject'
import { keepShotEnglish, Store, type State } from '../store'
import { linOf, storyOf } from './fakeStory'
import { StoryEditor } from './StoryEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
const place = (id: string, name: string) => ({ id, name, plugin: id, ready: true, cloud: true, offers })
const model = (id: string, more: object = {}) => ({
  id,
  name: id,
  backend: 'one',
  tiers: ['high'],
  capabilities: ['text-to-image'],
  prices: [{ tier: 'high', per: 'run', amount: 0.13, currency: 'USD' }],
  ...more,
})
const backend = (...models: object[]) =>
  ({ models, backends: [place('one', '云端一'), place('two', '云端二')], runsOn: {}, capabilities: [] }) as unknown as BackendInfo

const priced = (amount: number): JobCheck => ({ ok: true, seconds: 20, cost: { amount, currency: 'USD' } })
const still: NodeRecord = {
  id: 'still',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }], current: 0, size: 256 },
}

/** The storyboard of two shots, 码头 and 灯塔, in a project of `nodes`, whose platform answers each check with `answer`. */
async function board(
  {
    nodes = {},
    edges = {},
    answer = priced(0.23),
    info = backend(model('sketch')),
    scopes = ['view', 'edit', 'run'],
    count = 1,
    state = {},
  } = {} as {
    nodes?: Record<string, NodeRecord>
    edges?: ProjectDocument['edges']
    answer?: JobCheck
    info?: BackendInfo
    scopes?: string[]
    /** How many a new picture of the person's draws. */
    count?: number
    state?: Partial<State>
  },
) {
  const story = Object.values(storyOf('s1', '码头'))[0]!
  const [first] = story.params['shots'] as object[]
  const told = { ...story, params: { ...story.params, shots: [first, { ...first, id: 's2', action: '灯塔' }] } }
  let made = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => `new-${++made}`,
    onListenerError: (error) => {
      throw error
    },
    document: { nodes: { [told.id]: told, ...nodes }, edges },
  })
  keepWordsOnUndo(bus)
  const session = {
    documentId: 'opening',
    project: { name: '潮汐', dir: '/sea' },
    document: bus.document,
    rev: 0,
    history: {},
    runs: [],
    envs: [],
    asks: [],
    openRequests: [],
    downloads: { downloads: [] },
    plugins: { plugins: [], problems: [] },
    models: { models: [], folders: [] },
    contributions: { entries: [] },
    gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
    backend: info,
    settings: { model: 'sketch', tier: 'high', width: 1024, height: 1024, count },
    preferences: { keys: {}, remoteMachines: false, budget: null, agent: { provider: null, model: null } },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { id: 'owner', name: '小林', kind: 'person', scopes },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', ...state })
  bus.subscribe((broadcast) => {
    const history = { undo: bus.undoLabel, undoRev: bus.undoRevOf(undefined), redo: bus.redoLabel } as History
    store.update({ broadcast, history })
  })
  const execute = vi
    .spyOn(api, 'execute')
    .mockImplementation(async ({ command, args, id }) => bus.execute({ command, args, actor: 'user', ...(id && { id }) }))
  vi.spyOn(api, 'undo').mockImplementation(async (baseRev, options) =>
    bus.undo({ actor: 'user', ...(baseRev !== undefined && { baseRev }), ...options }),
  )
  vi.spyOn(api, 'queryModels').mockResolvedValue({ models: [], total: 0 } as Partial<ModelsPage> as ModelsPage)
  vi.spyOn(api, 'check').mockResolvedValue(answer)
  const checkNew = vi.spyOn(api, 'checkNew').mockResolvedValue(answer)
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const page = mount(<StoryEditor store={store} mode="board" />)
  const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(1000)))
  await settle()
  const cards = () =>
    Object.values(bus.document.nodes).flatMap((node) => {
      const p = readImage(node)
      return p?.shotId === undefined ? [] : [{ id: node.id, shot: p.shotId, p }]
    })
  const frames = () => Object.values(bus.document.nodes).filter(({ type }) => type === FRAME)
  const runs = (...states: RunState[]) => page.settle(() => store.set({ runs: new Map(states.map((state) => [state.node, state])) }))
  /** Presses the button whose words start with `words`, the `nth` of them. */
  const press = async (words: string, nth = 0) => {
    const name = page.said().filter((said) => said.startsWith(words))[nth]
    if (name === undefined) throw new Error(`No button says ${words}: ${page.said().join(' | ')}`)
    await page.click(name)
    await settle()
  }
  return { store, bus, page, execute, checkNew, run, settle, cards, frames, press, runs }
}

it('says at each shot what its picture takes and costs, and below them how many lack one with the sum, asking once for shots made alike', async () => {
  const { page, checkNew } = await board()
  expect(page.said().filter((name) => name.startsWith('生成画面'))).toEqual(Array(2).fill('生成画面约 20 秒，US$0.23'))
  expect(page.text()).toMatch(/还有 2 镜没有画面.*约 40 秒.*US\$0\.46/)
  expect(checkNew).toHaveBeenCalledTimes(1)
})

it('says of a platform that names no price that it is not known, at the shot and in the sum', async () => {
  const { page } = await board({ answer: { ok: true, seconds: 20 }, info: backend(model('sketch', { prices: undefined })) })
  expect(page.said()).toContain('生成画面约 20 秒，价格未知')
  expect(page.text()).toMatch(/费用价格未知/)
})

it('tells a member of a server what an hour of its GPU costs, at the shot and beside the other prices of the sum', async () => {
  const info = backend(model('sketch', { backend: 'gpu', prices: undefined }), model('flow'))
  const gpu = { ...place('gpu', '服务器'), cloud: false, machine: SERVER_MACHINE }
  const state = { server: { role: 'member' }, serverState: { rate: { amount: 6, currency: 'CNY' } } } as unknown as Partial<State>
  const { page, press, checkNew, settle } = await board({
    answer: { ok: true, seconds: 20 },
    info: { ...info, backends: [...info.backends, gpu] } as BackendInfo,
    state,
  })
  expect(page.said()).toContain('生成画面约 20 秒，¥6.00/显卡小时')
  expect(page.text()).toMatch(/显卡费率¥6\.00\/显卡小时/)
  checkNew.mockResolvedValue(priced(0.23))
  await press('单镜')
  await press('参数')
  await page.type('仅此镜', '')
  await press('sketch')
  await press('flow')
  await press('总览')
  await settle()
  expect(page.text()).toMatch(/费用US\$0\.23.*显卡费率¥6\.00\/显卡小时/)
})

it('makes one picture of a shot, and says what one costs, however many a new picture draws', async () => {
  const { page, press, cards } = await board({ count: 4 })
  expect(page.said()).toContain('生成画面约 20 秒，US$0.23')
  await press('生成缺少的画面')
  expect(cards().map(({ p }) => p.recipe?.count)).toEqual([1, 1])
})

it('says at least how long the missing pictures take while the time of one is not known', async () => {
  const { page, press, checkNew, settle } = await board({ info: backend(model('sketch'), model('flow')) })
  checkNew.mockResolvedValue({ ok: true, cost: { amount: 0.23, currency: 'USD' } })
  await press('单镜')
  await press('参数')
  await page.type('仅此镜', '')
  await press('sketch')
  await press('flow')
  await press('总览')
  await settle()
  expect(page.text()).toMatch(/时间至少 20 秒.*US\$0\.46/)
})

it('makes all missing pictures as cards in one frame, asks about their cost once, and one undo takes them all back', async () => {
  const { store, bus, run, cards, frames, press, execute } = await board()
  const before = bus.document
  await press('生成缺少的画面')
  expect([cards().map(({ shot }) => shot), frames().length, execute.mock.calls.length]).toEqual([['s1', 's2'], 1, 1])
  const ids = cards().map(({ id }) => id)
  const cost = { amount: 0.23, currency: 'USD' }
  expect(run.mock.calls).toEqual([
    [ids, expect.objectContaining({ missing: true, prices: Object.fromEntries(ids.map((id) => [id, expect.objectContaining({ cost })])) })],
  ])
  await act(async () => void (await undo(store)))
  expect(bus.document).toEqual(before)
})

it('makes one card for each shot and starts it once where its button and the one for all are pressed while it is on its way', async () => {
  const { page, bus, run, cards, settle, execute } = await board()
  const answer = Promise.withResolvers<void>()
  execute.mockImplementation(async ({ command, args, id }) => {
    await answer.promise
    return bus.execute({ command, args, actor: 'user', ...(id && { id }) })
  })
  const [name] = page.said().filter((said) => said.startsWith('生成画面'))
  await page.click(name!)
  await page.click('生成中')
  await page.click('生成缺少的画面')
  answer.resolve()
  await settle()
  expect([
    cards()
      .map(({ shot }) => shot)
      .toSorted(),
    run.mock.calls.flatMap(([ids]) => ids).toSorted(),
  ]).toEqual([
    ['s1', 's2'],
    cards()
      .map(({ id }) => id)
      .toSorted(),
  ])
})

it('a kernel restart releases the old shot order and its late answer cannot start or release the new order', async () => {
  const { page, store, execute, run, cards, press, bus } = await board()
  const old = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>()
  execute
    .mockImplementationOnce(async () => {
      await old.promise
      return { ok: true, rev: 0, result: { ids: ['old'] } }
    })
    .mockImplementationOnce(async ({ command, args }) => {
      await next.promise
      return bus.execute({ command, args, actor: 'user' })
    })
  await press('生成画面')
  await page.settle(() => store.set({ documentId: 'restarted' }))
  await press('生成画面')
  expect(execute).toHaveBeenCalledTimes(2)
  await page.settle(() => old.resolve())
  expect(run).not.toHaveBeenCalled()
  expect(page.said()).toContain('生成中')
  await page.settle(() => next.resolve())
  expect(cards().map(({ shot }) => shot)).toEqual(['s1'])
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[cards()[0]!.id]])
})

it('goes on with the card it made where the answer to making it was lost', async () => {
  const { bus, run, cards, press, execute } = await board()
  execute.mockImplementationOnce(async ({ command, args, id }) => {
    bus.execute({ command, args, actor: 'user', ...(id && { id }) })
    throw new TypeError('Failed to fetch')
  })
  await press('生成画面')
  expect([cards().length, run.mock.calls.map(([ids]) => ids)]).toEqual([1, [[cards()[0]!.id]]])
})

it('shows how far a shot’s picture is in its cell with a way to stop it, and leaves it out of the count', async () => {
  const { page, cards, press, runs } = await board()
  const cancel = vi.spyOn(api, 'cancel').mockResolvedValue(undefined)
  await press('生成画面')
  const { id } = cards()[0]!
  await runs({ node: id, state: 'running', kind: 'generate', progress: 0.4, phase: '采样' })
  expect(page.text()).toContain('采样')
  expect(page.text()).toContain('还有 1 镜没有画面')
  await press('停止')
  expect(cancel).toHaveBeenCalledWith(id)
})

it('waits for a job its platform still has rather than pay for another, and leaves it out of the sum', async () => {
  const { store, page, cards, press, run, settle } = await board()
  await press('生成画面')
  const { id } = cards()[0]!
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  const lost = { id: 'job', title: '生成', node: id, kind: 'generate' as const, at: 1, status: 'lost' as const, reconnects: true as const }
  store.set({ openRequests: [lost] })
  await settle()
  expect(page.said()).toContain('重新连接')
  expect(page.text()).toMatch(/费用US\$0\.23/)
  await press('生成缺少的画面')
  const [, second] = cards()
  expect([reconnect.mock.calls, run.mock.calls.map(([ids]) => ids)]).toEqual([[['job']], [[id], [second!.id]]])
})

it('says in its cell why a picture failed, with a way to try again', async () => {
  const { page, cards, press, runs, run } = await board()
  await press('生成画面')
  const { id } = cards()[0]!
  await runs({ node: id, state: 'failed', kind: 'generate', message: '显存不足' })
  expect(page.text()).toContain('显存不足')
  await press('重试')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[id], [id]])
})

it('offers another picture for a shot whose own failed', async () => {
  const { page, cards, press, runs } = await board({ nodes: { still } })
  await press('生成画面')
  await runs({ node: cards()[0]!.id, state: 'failed', kind: 'generate', message: '显存不足' })
  expect(page.said().filter((name) => name.startsWith('生成画面'))).toHaveLength(1)
  await press('选择已有图片')
  await press('灯塔')
  expect(cards().map(({ shot, p }) => [shot, p.results.length])).toEqual([
    ['s1', 0],
    ['s1', 1],
  ])
})

it('asks where a model runs before its first picture, and makes none until then', async () => {
  const { page, execute, press } = await board({ info: backend(model('sketch'), model('sketch', { backend: 'two' })) })
  await press('在哪里运行')
  expect(execute).not.toHaveBeenCalled()
  expect(page.text()).toMatch(/云端一.*云端二/)
})

it('selecting a shot’s only paid location shows its rate and does not create or run a card', async () => {
  const rate = { amount: 6, currency: 'CNY' }
  const info = backend(model('sketch', { prices: [{ tier: 'high', per: 'hour', ...rate }] }), model('sketch', { backend: 'two' }))
  info.backends[0] = { ...info.backends[0]!, name: '机房', cloud: false, machine: SERVER_MACHINE }
  info.backends[1]!.ready = false
  const state: Partial<State> = { server: { name: '机房', role: 'member' }, serverState: { online: true, view: null, rate } }
  const runOn = vi.spyOn(api, 'runOn').mockResolvedValue(undefined)
  const { page, execute, run, press } = await board({ info, state })
  expect(page.text()).toContain('服务器 ¥6.00/显卡小时')
  expect(runOn).not.toHaveBeenCalled()
  await press('选用服务器「机房」')
  expect(runOn.mock.calls).toEqual([['sketch', 'one']])
  expect(execute).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

it('lets who may only look make nothing', async () => {
  const { page, press, execute } = await board({ scopes: ['view'] })
  expect(page.text()).toContain('仅查看')
  await press('生成缺少的画面')
  expect(execute).not.toHaveBeenCalled()
  expect(page.said()).not.toContain('选择已有图片')
})

it('has a shot show a picture of the project without making one', async () => {
  const { page, cards, press, run } = await board({ nodes: { still } })
  await press('选择已有图片')
  await press('灯塔')
  expect(cards().map(({ shot, p }) => [shot, p.results[0]?.asset])).toEqual([['s1', `${'a'.repeat(64)}.png`]])
  expect(run).not.toHaveBeenCalled()
  expect(page.text()).toContain('还有 1 镜没有画面')
})

it('makes the shots of an episode with the model chosen for one, but with 仅此镜 only that one', async () => {
  const { page, cards, press } = await board({ info: backend(model('sketch'), model('flow'), model('ink')) })
  const choose = async (from: string, to: string) => {
    await press(from)
    await press(to)
  }
  await press('单镜')
  await press('参数')
  await choose('sketch', 'flow')
  await page.type('仅此镜', '')
  await choose('flow', 'ink')
  await press('总览')
  await press('生成缺少的画面')
  expect(cards().map(({ p }) => p.recipe?.model)).toEqual(['ink', 'flow'])
})

it.each<[string, string[], string, string]>([
  ['takes none', ['text-to-image'], '不支持参考图', '参考：林夏'],
  ['takes them', ['text-to-image', 'references'], '参考：林夏', '不支持参考图'],
])(
  'says of a shot without a card whether its model takes the picture of who is in it, as one that %s',
  async (_, capabilities, says, not) => {
    // The model usual for new pictures takes references the other way round, so the one picked for the shot is what tells.
    const usual = model('sketch', { capabilities: says.startsWith('参考') ? ['text-to-image'] : ['text-to-image', 'references'] })
    const { page, settle } = await board({
      nodes: linOf(`${'8'.repeat(64)}.png`, 's1'),
      info: backend(usual, model('ink', { capabilities })),
      state: { boardPicks: { 'episode-1': { shots: { s1: { model: 'ink', tier: 'high' } } } } },
    })
    await settle()
    expect(page.text().includes('不支持参考图')).toBe(says === '不支持参考图')
    await page.click('单镜')
    expect([page.text().includes(says), page.text().includes(not)]).toEqual([true, false])
  },
)

it('leaves the page’s bright button to the shots until an import can be sent', async () => {
  const { page } = await board()
  const bright = () => page.tagged('button').flatMap(({ class: look }, i) => (look?.includes('primary') ? [page.said()[i]] : []))
  await page.click('更多')
  await page.click('导入分镜')
  expect(bright()).toEqual(expect.arrayContaining(['生成缺少的画面']))
  await page.type('粘贴分镜表', '镜号\t画面\n1\t新稿')
  expect(bright()).not.toContain('生成缺少的画面')
})

it('shows the button for all shots blocked while none can be made, saying what stops the first', async () => {
  const { page } = await board({ nodes: storyOf('s1', '') })
  const foot = () => page.tagged('button')[page.said().findIndex((said) => said?.startsWith('生成缺少的画面'))]
  expect(foot()).toMatchObject({ class: 'story-btn blocked', 'data-tip': '请先填写画面描述' })
})

it('makes another version on the selected image card at the checked price, leaving the other shot alone', async () => {
  const info = backend(model('sketch'))
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 1 }, info)
  const made = { ...still, params: { ...still.params, recipe, shotId: 's1' } }
  const { page, cards, press, run } = await board({ info, nodes: { still: made } })
  expect(page.said().some((name) => name.startsWith('再来一张'))).toBe(false)
  await press('单镜')
  expect(page.said()).toContain('再来一张约 20 秒，US$0.23')
  await press('再来一张')
  expect(cards().map(({ id }) => id)).toEqual(['still'])
  expect(run.mock.calls).toEqual([
    [['still'], expect.objectContaining({ prices: { still: expect.objectContaining({ cost: { amount: 0.23, currency: 'USD' } }) } })],
  ])
  expect(run.mock.calls[0]?.[1]?.missing).toBeUndefined()
})

it.each(['replace', 'remove'])('keeps the original version and draws with the new inputs after a reference %s', async (change) => {
  const info = backend(model('sketch', { capabilities: ['text-to-image', 'references'] }))
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 1 }, info)
  const original = { ...still, id: 'original', params: { ...still.params, recipe, shotId: 's1' } }
  const result = { asset: `${'b'.repeat(64)}.png`, width: 512, height: 512 }
  const pier = { ...still, id: 'pier', params: { ...still.params, name: '栈桥', results: [result] } }
  const { page, press, run, checkNew, bus, cards, settle } = await board({
    info,
    nodes: { ...storyOf('s1', '码头', { imageIds: [still.id] }), still, original, pier },
    edges: { first: { id: 'first', from: { node: still.id, port: OUT }, to: { node: original.id, port: 'reference' } } },
  })
  await press('单镜')
  await press('参考图')
  await press('移除参考图 灯塔')
  if (change === 'replace') await page.fire('change', '选择参考图', {}, { value: pier.id })
  await settle()
  const wanted = change === 'replace' ? [pier.id] : []
  expect(checkNew.mock.lastCall?.[1]).toEqual(wanted.map((node) => ({ role: 'reference', node })))
  await press('再来一张')
  const [, next] = cards()
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[next!.id]])
  const inputs = (id: string) => inputEdges(bus.document, id).map(({ edge }) => edge.from.node)
  expect([inputs(original.id), inputs(next!.id)]).toEqual([[still.id], wanted])
  expect(page.said()).toContain('版本 1')
})

it.each([
  [0, '再来 4 张约 80 秒，US$0.92', 0.92],
  [2, '再来 2 张约 40 秒，US$0.46', 0.46],
] as const)('quotes and requests only the remaining pictures of a four-image card after %i were made', async (made, label, amount) => {
  const info = backend(model('sketch'))
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 4 }, info)
  const picture = { ...still, params: { ...still.params, recipe, shotId: 's1' } }
  const { page, press, run, runs } = await board({ info, nodes: { still: picture } })
  if (made)
    await runs({ node: still.id, state: 'failed', kind: 'generate', interrupted: true, message: '已中断', partial: { made, of: 4 } })
  await press('单镜')
  expect(page.said()).toContain(label)
  await press(label)
  expect(run.mock.calls[0]?.[1]?.prices?.[still.id]?.cost).toEqual({ amount, currency: 'USD' })
})

it.each(['image', 'video'])('reports and retries the failed still beside an imported %s on its own card', async (kind) => {
  const result = { asset: `${'b'.repeat(64)}.mp4`, width: 512, height: 512, duration: 2, kind }
  const original = { ...still, params: { ...still.params, shotId: 's1', ...(kind === 'video' && { results: [result] }) } }
  const { page, cards, press, runs, run, settle } = await board({ nodes: { still: original } })
  await press('单镜')
  await press('再来一张')
  const [, attempt] = cards()
  await runs({ node: attempt!.id, state: 'failed', kind: 'generate', message: '显存不足' })
  await settle()
  expect(page.text()).toContain('显存不足')
  expect(page.said().some((name) => name.startsWith('再来一张'))).toBe(false)
  await press('重试')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[attempt!.id], [attempt!.id]])
  expect(cards().map(({ id }) => id)).toEqual([original.id, attempt!.id])
  expect(page.said()).toContain('版本 1')
})

it('prices an explicit new version of an imported still without charging for it on the wall', async () => {
  const { page, cards, press, run } = await board({ nodes: { still } })
  await press('选择已有图片')
  await press('灯塔')
  await press('单镜')
  const bright = () => page.tagged('button').flatMap(({ class: look }, i) => (look?.includes('primary') ? [page.said()[i]] : []))
  expect(bright()).toEqual(['生成视频'])
  expect(page.said()).toContain('再来一张约 20 秒，US$0.23')
  await press('再来一张')
  const [original, next] = cards()
  expect(original?.p.results[0]?.asset).toBe(`${'a'.repeat(64)}.png`)
  expect(next?.shot).toBe('s1')
  expect(run.mock.calls[0]?.[0]).toEqual([next?.id])
  expect(run.mock.calls[0]?.[1]?.missing).toBeUndefined()
  expect(run.mock.calls[0]?.[1]?.prices?.[next!.id]?.cost).toEqual({ amount: 0.23, currency: 'USD' })
  await press('总览')
  expect(bright()).toEqual(['生成缺少的画面'])
  await press('生成缺少的画面')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[next?.id], [cards().find(({ shot }) => shot === 's2')!.id]])
})

it('takes the selected still to a video draft on the canvas without ordering anything', async () => {
  const { store, cards, press, run } = await board({ nodes: { still } })
  await press('选择已有图片')
  await press('灯塔')
  await press('单镜')
  await press('生成视频')
  const [selected] = cards()
  expect(store.state).toMatchObject({
    workspace: 'canvas',
    focusShot: 's1',
    draftVideo: { shot: 's1', card: selected!.id, asset: selected!.p.results[0]!.asset },
  })
  expect(run).not.toHaveBeenCalled()
})

it.each(['online', 'after reconnecting'] as const)('a video waits for the new shot length to be saved: %s', async (when) => {
  const info = backend(model('sketch', { capabilities: ['text-to-image', 'image-to-video'], limits: { durations: [3, 5, 8] } }))
  const nodes = { still: { ...still, params: { ...still.params, shotId: 's1' } } }
  const { store, page, press, run, settle } = await board({ nodes, info })
  await press('单镜')
  const recipe = defaultRecipe(store.state.settings, info)
  // Capture what the canvas has when it opens, not what arrives later.
  let seconds: number | undefined
  const stop = store.subscribe(() => {
    const { doc, draftVideo } = store.state
    if (draftVideo) seconds ??= shotRecipe(doc, draftVideo.shot, { ...recipe, output: 'video' }, info).duration
  })
  if (when === 'after reconnecting') await page.settle(() => store.set({ online: false }))
  await page.type('时长', '7s')
  await press('生成视频')
  if (when === 'after reconnecting') {
    await page.settle(() => store.set({ online: true }))
    await settle()
  }
  expect(store.state).toMatchObject(
    when === 'after reconnecting' ? { workspace: 'board', draftVideo: null } : { workspace: 'canvas', draftVideo: { shot: 's1' } },
  )
  if (when === 'after reconnecting') await press('生成视频')
  stop()
  expect(seconds).toBe(8)
  expect(run).not.toHaveBeenCalled()
})

it.each(['chosen', 'refused', 'left the shot'] as const)('a video waits for a version picked while saving: %s', async (how) => {
  const results = ['a', 'b'].map((letter) => ({ asset: `${letter.repeat(64)}.png`, width: 512, height: 512 }))
  const nodes = { still: { ...still, params: { ...still.params, shotId: 's1', results } } }
  const { store, page, press, run, execute, bus, settle } = await board({ nodes })
  await press('单镜')
  const save = Promise.withResolvers<void>()
  const pick = Promise.withResolvers<void>()
  execute.mockImplementation(async ({ command, args, id }) => {
    if (command === 'film.save') await save.promise
    if (command === 'shot.use') {
      await pick.promise
      if (how === 'refused') return { ok: false, code: 'failed', message: '找不到这个版本', rev: bus.rev } as const
    }
    return bus.execute({ command, args, actor: 'user', ...(id && { id }) })
  })
  await page.type('画面', '夜里的码头')
  await page.click('版本 2')
  await page.click('生成视频')
  expect(store.state.workspace).toBe('board')
  save.resolve()
  await settle()
  expect(store.state.workspace).toBe('board')
  if (how === 'left the shot') {
    await page.click('下一镜')
    await page.click('上一镜')
  }
  pick.resolve()
  await settle()
  expect(store.state).toMatchObject(
    how === 'chosen'
      ? { workspace: 'canvas', draftVideo: { card: 'still', shot: 's1', asset: results[1]!.asset } }
      : { workspace: 'board', draftVideo: null },
  )
  expect(run).not.toHaveBeenCalled()
})

it('offers the three generation controls together without covering the price of the first picture', async () => {
  const { page, press } = await board()
  await press('单镜')
  expect(page.said()).not.toContain('sketch')
  await press('参数')
  expect(page.text()).toMatch(/模型.*sketch.*运行于.*云端一.*比例/)
  expect(page.said()).toContain('生成画面约 20 秒，US$0.23')
})

it('names on a card the shot it shows, and goes to it, also in another episode', async () => {
  const { store } = await board()
  const { film } = readFilm(store.state.doc.nodes)
  const [first] = film.episodes
  const shots = first!.story.shots.map((shot) => ({ ...shot, id: `two-${shot.id}` }))
  const episodes = [first!, { ...first!, id: 'two', name: '第 2 集', story: { ...first!.story, shots } }]
  const { put } = filmEdit(film, { ...film, episodes }, store.state.doc.nodes, 1)
  const added = put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }])
  store.set({ workspace: 'canvas', doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...Object.fromEntries(added) } } })
  const page = mount(<ShotBadge store={store} shot="two-s2" />)
  expect(page.text()).toBe('分镜 2')
  await page.click('在分镜中查看镜头 2')
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 'two-s2', opened: { episode: 'two' } })
})

it('has the words of all missing pictures put in English at one press, for a model that reads no Chinese, and makes the cards with it', async () => {
  const { page, press, cards } = await board({
    info: backend(model('sketch', { promptLanguages: ['en'] })),
    state: { agent: signedInAgent },
  })
  const translate = vi
    .spyOn(api, 'agentTranslate')
    .mockImplementation(async ({ texts }) => texts.map((text) => (text.includes('灯塔') ? 'a lighthouse' : 'a pier')))
  expect(page.text()).toMatch(/sketch 看不懂中文提示词.*提供商 opus.*可能产生费用/)
  expect(page.said().filter((name) => name.startsWith('翻译成英文'))).toEqual(['翻译成英文（2 段）'])
  await press('翻译成英文（2 段）')
  expect(page.text()).not.toContain('看不懂中文')
  await press('单镜')
  expect(page.text()).not.toContain('看不懂中文')
  await page.key('ArrowRight')
  expect(page.valueOf('画面')).toBe('灯塔')
  expect(page.said()).not.toContain('翻译成英文')
  await page.key('Escape')
  expect(page.focused()).toBe('镜头 2')
  expect(translate).toHaveBeenCalledTimes(1)
  await press('生成缺少的画面')
  expect(cards().map(({ p }) => p.recipe?.english?.map(({ text }) => text))).toEqual([['a pier'], ['a lighthouse']])
})

it('neither a shot nor the whole board spends while translating, and the missing shots keep their English after reload', async () => {
  const state = { agent: signedInAgent }
  const info = backend(model('sketch', { promptLanguages: ['en'] }))
  const kept = new Map<string, string>()
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  const { store, press, page, run, cards } = await board({ info, state })
  keepShotEnglish(store, storage)
  const answer = Promise.withResolvers<string[]>()
  const translate = vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  await press('翻译成英文（2 段）')
  await press('生成画面')
  await press('单镜')
  expect(page.text()).toContain('小派正在翻译')
  expect(page.said()).not.toContain('翻译成英文')
  await press('生成画面')
  await press('下一镜')
  expect(page.text()).toContain('小派正在翻译')
  await press('总览')
  await press('生成缺少的画面')
  expect(translate).toHaveBeenCalledOnce()
  expect(cards()).toEqual([])
  expect(run).not.toHaveBeenCalled()
  page.show(null)
  await page.settle(() => answer.resolve(['a pier', 'a lighthouse']))
  const back = await board({ info, state })
  await back.page.settle(() => keepShotEnglish(back.store, storage))
  expect(back.page.text()).not.toContain('看不懂中文')
  await back.press('单镜')
  expect(back.page.text()).not.toContain('看不懂中文')
  await back.press('总览')
  await back.press('生成缺少的画面')
  expect(back.cards().map(({ p }) => p.recipe?.english?.map(({ text }) => text))).toEqual([['a pier'], ['a lighthouse']])
})

it('a stopped board translation cannot change cards made in the original Chinese', async () => {
  const { page, press, cards, run } = await board({
    info: backend(model('sketch', { promptLanguages: ['en'] })),
    state: { agent: signedInAgent },
  })
  const answer = Promise.withResolvers<string[]>()
  const translate = vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  const abort = vi.spyOn(api, 'agentTranslateAbort').mockResolvedValue(undefined)
  await press('翻译成英文（2 段）')
  await press('单镜')
  await press('停止')
  expect(abort).toHaveBeenCalledExactlyOnceWith(translate.mock.calls[0]![0].id)
  await press('总览')
  await press('生成缺少的画面')
  await page.settle(() => answer.resolve(['a pier', 'a lighthouse']))
  expect(run).toHaveBeenCalledOnce()
  expect(cards().map(({ p }) => p.recipe?.english)).toEqual([undefined, undefined])
})

it('translates only the chosen shot and keeps the same paid request across the wall and single shot', async () => {
  const { page, press, cards, run, settle } = await board({
    info: backend(model('sketch', { promptLanguages: ['en'] })),
    state: { agent: signedInAgent },
  })
  const answer = Promise.withResolvers<string[]>()
  const translate = vi.spyOn(api, 'agentTranslate').mockReturnValue(answer.promise)
  await page.click('镜头 2')
  await press('单镜')
  expect(page.text()).toMatch(/sketch 看不懂中文提示词.*提供商 opus.*可能产生费用/)
  expect(page.said().filter((name) => name.startsWith('翻译成英文'))).toEqual(['翻译成英文'])
  await press('翻译成英文')
  expect(translate.mock.calls).toMatchObject([[{ provider: 'p', model: 'opus', texts: [expect.stringContaining('灯塔')] }]])
  await press('总览')
  expect(page.text()).toContain('小派正在翻译')
  await press('生成缺少的画面')
  await press('单镜')
  expect(page.text()).toContain('小派正在翻译')
  await press('生成画面')
  expect(run).not.toHaveBeenCalled()
  expect(cards()).toEqual([])
  await page.settle(() => answer.resolve(['a lighthouse']))
  await settle()
  expect(page.text()).not.toContain('看不懂中文')
  await press('上一镜')
  expect(page.said()).toContain('翻译成英文')
  await press('下一镜')
  expect(page.valueOf('画面')).toBe('灯塔')
  await press('生成画面')
  expect(cards().map(({ shot, p }) => [shot, p.recipe?.english?.map(({ text }) => text)])).toEqual([['s2', ['a lighthouse']]])
  expect(translate).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
})

it('puts the single shot’s English on its existing card without starting another version', async () => {
  const info = backend(model('sketch', { promptLanguages: ['en'] }))
  const recipe = defaultRecipe({ model: 'sketch', tier: 'high', width: 1024, height: 1024, count: 1 }, info)
  const made = { ...still, params: { ...still.params, recipe, shotId: 's1' } }
  const { press, cards, page, run } = await board({ info, nodes: { still: made }, state: { agent: signedInAgent } })
  const translate = vi.spyOn(api, 'agentTranslate').mockResolvedValue(['a pier'])
  await press('单镜')
  await press('翻译成英文')
  expect(translate).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  expect(cards().map(({ id, p }) => [id, p.recipe?.english?.map(({ text }) => text)])).toEqual([[still.id, ['a pier']]])
  expect(page.text()).not.toContain('看不懂中文')
  await press('再来一张')
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([[still.id]])
})

it('reconnects to an already ordered shot instead of offering to translate or pay for it again', async () => {
  const { store, page, cards, press, run } = await board({
    info: backend(model('sketch', { promptLanguages: ['en'] })),
    state: { agent: signedInAgent },
  })
  const translate = vi.spyOn(api, 'agentTranslate').mockResolvedValue([])
  const reconnect = vi.spyOn(api, 'reconnect').mockResolvedValue(undefined)
  await press('生成画面')
  const { id } = cards()[0]!
  const job = { id: 'job', title: '生成', node: id, kind: 'generate' as const, at: 1, status: 'lost' as const, reconnects: true as const }
  await page.settle(() => store.set({ openRequests: [job] }))
  await press('单镜')
  expect(page.said()).not.toContain('翻译成英文')
  await press('重新连接')
  expect(reconnect).toHaveBeenCalledExactlyOnceWith('job')
  expect(translate).not.toHaveBeenCalled()
  expect(run).toHaveBeenCalledOnce()
})

it.each(['unsupported', 'viewer', 'cannot run'])('offers no paid translation for an unavailable single shot: %s', async (reason) => {
  const { page, press, run } = await board({
    info: backend(model('sketch', { promptLanguages: ['en'] })),
    state: { agent: signedInAgent },
    scopes: reason === 'unsupported' ? ['view', 'edit', 'run'] : reason === 'viewer' ? ['view'] : ['view', 'edit'],
    answer: reason === 'unsupported' ? { ok: false, reason: '不支持当前尺寸' } : priced(0.23),
  })
  await press('单镜')
  expect(page.said()).not.toContain('翻译成英文')
  expect(page.text()).toContain(reason === 'unsupported' ? '无法生成' : '仅查看')
  expect(run).not.toHaveBeenCalled()
})
