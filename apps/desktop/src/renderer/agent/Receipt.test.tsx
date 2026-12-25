import type { Receipt } from '@picreation/kernel/shared/agent'
import { CANCELLED, type ActivityNews, type ActivityPage, type ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { askedQuestions } from '@picreation/kernel/testing'
import { inPlaceOf, modeShown } from '@picreation/kernel/shared/agentMode'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { backgroundEntry } from '@picreation/kernel/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { CANVAS, placeAt } from '../places/places'
import { NO_FOCUS, Store, type State } from '../store'
import { AgentsFrame, AgentsSlot } from './AtWork'
import { MARK_MS } from './Receipt'

// The page's modules read the window at import, and React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

let hear: (news: ActivityNews) => void
beforeEach(() => {
  vi.spyOn(api, 'agentModesHere').mockResolvedValue({})
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: typeof hear) => {
    // The page's own list listens too; the end is told to all of them.
    const before = hear
    if (channel === 'activity') hear = (news) => (before?.(news), listener(news))
    return () => undefined
  }) as unknown as typeof api.on)
})
afterEach(() => {
  hear = undefined as never
  vi.useRealTimers()
})

const entry = (id: string, more: Partial<ActivityView> = {}): ActivityView => ({
  id,
  at: Date.now(),
  kind: 'tool',
  actor: 'agent:a',
  // The kernel names the owner, whose page on their own computer has no account.
  account: 'owner',
  turn: 't1',
  task: '换成夜景',
  title: '修改参数',
  outcome: 'done',
  ...more,
})
const wrote = (node: string) =>
  entry(node, { targets: [{ id: node, name: node }], changes: [{ node, field: 'position' }], steps: [{ id: 1, rev: 1 }] })
const THREE = ['a', 'b', 'c'].map(wrote)

/** The bar of a page as a turn of the agent that did `did` ends with `end`. */
async function ended(
  did: ActivityView[],
  end: Partial<ActivityView> = {},
  on: Partial<State> = {},
  receipt?: Partial<Receipt>,
  turns: ActivityPage['turns'] = {},
) {
  const over = entry('end', { kind: 'end', title: '完成任务', ...end })
  const page: ActivityPage = { entries: [over, ...did], more: false, turns, unsaved: false }
  vi.spyOn(api, 'activity').mockResolvedValue(page)
  const node = (id: string) => ({ id, type: 'image', position: { x: 0, y: 0 }, params: {} })
  const session = {
    document: { nodes: Object.fromEntries(['a', 'b', 'c'].map((id) => [id, node(id)])), edges: {} },
    runs: [],
    openRequests: [],
    asks: [],
    questions: [],
    preferences: {},
    project: { name: 'Sea' },
    plugins: { plugins: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({
    place: CANVAS,
    home: false,
    workspace: 'canvas',
    agents: [],
    agentPrompts: [{ turn: 't1', text: '换成夜景' }],
    agent: { providers: [], running: [], receipts: receipt ? [{ turn: 't1', ...receipt }] : [] } as never,
    ...on,
  })
  const view = mount(
    <AgentsFrame store={store}>
      <AgentsSlot />
    </AgentsFrame>,
  )
  Object.assign(document, { hasFocus: () => true })
  await view.settle(() => hear({ entry: over }))
  return { ...view, store, isOpen: () => view.text().includes('每一步') }
}
const picture = entry('run', {
  kind: 'run',
  targets: [{ id: 'a', name: 'a' }],
  changes: [{ node: 'a', field: 'picture', after: { asset: 'x' } }],
})

it.each<[string, boolean, ActivityView[], Partial<ActivityView>, Partial<State>]>([
  ['opens for three things changed', true, THREE, {}, {}],
  ['opens for one new picture', true, [picture], {}, {}],
  ['opens for a task that failed', true, [], { outcome: 'failed', reason: '连不上' }, {}],
  ['stays closed for less', false, [wrote('a')], {}, {}],
  ['stays closed for one the person stopped', false, THREE, { outcome: 'declined' }, {}],
  ['stays closed while something is selected', false, THREE, {}, { selected: new Set(['a']) }],
  ['stays closed over the shot chosen in 分镜', false, THREE, {}, { workspace: 'board', focusShot: 's' }],
  ['stays closed while the film plays', false, THREE, {}, { workspace: 'edit', filmPlays: true }],
  ['stays closed in the 3D view', false, THREE, {}, { focus: { ...NO_FOCUS, depth: true } }],
  ['stays closed in a place beside the canvas', false, THREE, {}, { place: placeAt('agent') }],
])('the sheet of a task that is over %s by itself', async (_, opens, did, end, on) => {
  expect((await ended(did, end, on)).isOpen()).toBe(opens)
})

it('shows no mark for the task of another member', async () => {
  const view = await ended([], { account: 'mei' })
  expect(view.said().filter((name) => name.startsWith('任务结果'))).toEqual([])
})

it('its mark opens what a small task came to, with the agent’s words told as its own', async () => {
  const view = await ended([wrote('a')], { said: '挪开了一点' })
  await view.click('任务结果：Agent 完成')
  for (const words of ['换成夜景', 'Agent 说：挪开了一点', '完成1 项']) expect(view.text()).toContain(words)
})

it.each<[string, string[], Partial<ActivityView>]>([
  ['goes after a minute', [], {}],
  ['stays for a failure until it was seen', ['任务结果：Agent 失败'], { outcome: 'failed' }],
])('the mark %s', async (_, marks, end) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const view = await ended([], end, { selected: new Set(['a']) })
  expect(view.said().filter((name) => name.startsWith('任务结果'))).toHaveLength(1)
  await view.settle(() => void vi.advanceTimersByTime(MARK_MS))
  expect(view.said().filter((name) => name.startsWith('任务结果'))).toEqual(marks)
})

it.each<[string, Partial<ActivityView>, boolean]>([
  ['a new picture opens the sheet', picture, true],
  ['a failure leaves the mark until it was seen', { outcome: 'failed', reason: '连不上' }, false],
])('once the pictures of a task that is over are made, %s', async (_, made, opens) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { changes: _none, ...run } = picture
  const view = await ended([{ ...run, outcome: 'running' }])
  await view.settle(() => void vi.advanceTimersByTime(MARK_MS))
  expect([view.isOpen(), view.said().includes('任务结果：Agent 正在生成 1')]).toEqual([false, true])
  if (!opens) await view.settle(() => view.store.set({ selected: new Set(['a']) }))
  await view.settle(() => hear({ entry: { ...run, outcome: 'done', ...made, id: 'run' } }))
  expect(view.isOpen()).toBe(opens)
  if (opens) return
  await view.settle(() => void vi.advanceTimersByTime(MARK_MS))
  expect(view.said()).toContain('任务结果：Agent 失败 1')
})

it('counts only the actual generation, refusal and failure, not requests for approval', async () => {
  const requests = ['等待决定', '已在等待决定', '已允许', '询问已取消'].map((reason) =>
    entry(reason, { title: '生成', outcome: 'unanswered', reason }),
  )
  const view = await ended([picture, ...requests, entry('no', { outcome: 'declined' }), entry('error', { outcome: 'failed' })])
  for (const words of ['完成1 项', '被拦下1 项', '调用失败1 项']) expect(view.text()).toContain(words)
})

it('counts a hint as waiting for the person, not a completed action or a refusal', async () => {
  const hint = entry('hint', { title: '指给你看：创建令牌', effect: 'read', outcome: 'unanswered', reason: '已提示，等你操作' })
  const view = await ended([hint])
  await view.click('任务结果：Agent 待你操作 1')
  expect(view.text()).toContain('待你操作1 项')
  expect(view.text()).toContain('指给你看：创建令牌')
  expect(view.text()).not.toMatch(/没有改动|完成1 项|被拦下|不能在这里撤销/)
})

it('reports the kept materials and a single call failure for a partially successful batch', async () => {
  const failed = { tool: 'do_actions', outcome: 'failed' as const }
  const batch = entry('batch', { ...failed, title: '执行操作' })
  const added = entry('added', { ...failed, title: '添加素材', outside: true, of: [batch.id], materialsKept: 2 })
  const view = await ended([added, batch])
  expect(view.said()).toContain('任务结果：Agent 失败 1')
  expect(view.text()).toContain('调用失败1 项')
  expect(view.text()).toContain('添加素材已保留 2 项素材，不能在这里撤销部分失败')
  expect(view.text()).not.toMatch(/没有改动|完成1 项|失败1 项调用失败/)
})

it('keeps the item count of a successful import with its title', async () => {
  const view = await ended([entry('added', { title: '添加素材', outside: true, materialsKept: 3 })])
  await view.click('任务结果：Agent 完成')
  expect(view.text()).toContain('添加素材已保留 3 项素材，不能在这里撤销')
  expect(view.text()).not.toContain('失败')
})

it('replaces a queued download with its failure on the sheet and the bar, without counting it as a completed action', async () => {
  const start = entry('start', { title: '下载模型', outside: true })
  const download = backgroundEntry('download', start.at, start.title, start)
  const view = await ended([{ ...download, outcome: 'running' }, start])
  expect(view.said()).toContain('任务结果：Agent 进行中 1')
  await view.settle(() => hear({ entry: { ...download, outcome: 'failed', reason: '磁盘已满' } }))
  expect(view.said()).toContain('任务结果：Agent 失败 1')
  expect(view.text()).toContain('失败1 项')
  expect(view.text()).toContain('磁盘已满')
  expect(view.text()).not.toContain('完成1 项')
  expect(view.text()).not.toContain('不能在这里撤销')
})

it.each<[string, Partial<Receipt>, string[]]>([
  ['that reached its cap leads to the cap', { outcome: 'capped' }, ['调整上限']],
  ['that failed can be asked again', { outcome: 'error' }, ['重试']],
  ['its provider refused the key of leads only to the settings', { outcome: 'error', failure: 'key' }, []],
])('a turn %s', async (_, receipt, offered) => {
  const view = await ended([], { outcome: 'failed' }, {}, receipt)
  expect(view.said().filter((name) => ['调整上限', '重试'].includes(name))).toEqual(offered)
})

it.each<[string, Partial<State>]>([
  ['over a place', { place: placeAt('agent') }],
  ['among the projects', { home: true }],
])('how a task ended leads, once %s, to the task in 活动', async (_, at) => {
  const view = await ended([wrote('a')])
  await view.settle(() => view.store.set(at))
  await view.click('任务结果：Agent 完成')
  expect(view.store.state.place).toMatchObject({ place: 'activity', entry: 'end' })
  expect(view.said()).not.toContain('任务结果：Agent 完成')
})

const codex = (more: Partial<AgentAtWork> = {}): AgentAtWork =>
  ({ id: 'external:codex', actor: 'external:codex', name: 'Codex', colour: 0, since: 0, runs: 0, spent: [], ...more }) as AgentAtWork
const marks = (view: { said(): string[] }) => view.said().filter((name) => name.startsWith('任务结果'))

it('gives the bar to an agent at work, and lists the one that ended with the way to its result', async () => {
  const view = await ended([wrote('a')])
  await view.settle(() => view.store.set({ agents: [codex()] }))
  expect(marks(view)).toEqual([])
  await view.click('Agent：Codex')
  await view.click('任务结果')
  expect(view.isOpen()).toBe(true)
})

it('has one place in the bar for an agent that ended one task and is at the next', async () => {
  const view = await ended([wrote('a')], { actor: 'external:codex', name: 'Codex' })
  await view.settle(() => view.store.set({ agents: [codex()] }))
  expect(marks(view)).toEqual([])
  expect(view.said().filter((name) => name.includes('Codex'))).toEqual(['Agent：Codex', '停止「Codex」'])
})

const NONE = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 }
const own = (more: Partial<AgentAtWork> = {}) => codex({ id: 't1', actor: 'agent:a', name: 'Agent', ...more })

/** Has the pointer stay where it pressed 停止 of the built-in agent, whose turn the kernel names for a while yet as `was`. */
async function stoppedUnderPointer(was: Partial<AgentAtWork['stopped']> = {}) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  const view = await ended([], { outcome: 'declined', reason: '已停止' })
  await view.settle(() => view.store.set({ agents: [own()] }))
  await view.fire('pointerover', 'at-work')
  await view.click('停止「Agent」')
  const stopped = own({ stopped: { ...NONE, ...was } })
  await view.settle(() => view.store.set({ agents: [stopped] }))
  return {
    ...view,
    pass: (ms: number) => view.settle(() => void vi.advanceTimersByTime(ms)),
    /** Another agent begins. */
    begins: () => view.settle(() => view.store.set({ agents: [codex(), stopped] })),
    stops: () => view.said().filter((name) => name.startsWith('停止')),
  }
}

it.each([
  ['its result once that is there', {}, 1000, ['任务结果：Agent 已停止'], '已停止'],
  ['the notice while something of it may still be charged', { submitted: 1 }, 1200, [], '1 个已提交给平台、可能仍会计费'],
  ['that it is over where another begins at once', {}, 400, [], '已结束'],
  ['its result where another begins later', {}, 1200, ['任务结果：Agent 已停止'], '已停止'],
])('under a pointer that rests where it stopped the built-in agent stays %s, and no 停止 of another', async (_, was, ms, shown, words) => {
  const view = await stoppedUnderPointer(was)
  await view.pass(ms)
  await view.begins()
  await view.pass(5000)
  expect([marks(view), view.stops()]).toEqual([shown, []])
  expect(view.text()).toContain(words)
})

it('shows what the agent asks next though the pointer still rests on how the last task ended', async () => {
  const questions = await pending()
  const view = await stoppedUnderPointer()
  await view.pass(1000)
  const waiting = questions[0]!.id
  await view.settle(() => view.store.set({ agents: [own({ id: 't2', waiting })], questions }))
  await view.click('Agent：等你回答')
  expect([view.store.state.question, view.stops()]).toEqual([waiting, []])
})

it('keeps the next turn’s list and way back from 全部放行 available under the pointer, without another stop', async () => {
  const view = await stoppedUnderPointer()
  await view.pass(1000)
  const mode = modeShown(undefined, inPlaceOf({ is: 'bypass' }, { is: 'auto' }))
  await view.settle(() =>
    view.store.set({
      agents: [own({ id: 't2', mode })],
      principal: { ...view.store.state.principal, scopes: ['view', 'edit', 'own'] },
    }),
  )
  expect(view.said()).toEqual(expect.arrayContaining(['Agent：Agent', 'Agent：全部放行，改回「自动」']))
  expect(view.stops()).toEqual([])
  await view.fire('pointerout', 'at-work')
  await view.pass(1000)
  expect(view.stops()).toEqual(['停止「Agent」'])
})

it('keeps a question one press away while the pointer is on a different agent', async () => {
  const questions = await pending()
  const view = await ended([], {}, { agents: [codex()] })
  await view.fire('pointerover', 'at-work')
  const waiting = questions[0]!.id
  await view.settle(() => view.store.set({ agents: [own({ waiting }), codex()], questions: questions.slice(0, 1) }))
  await view.click('Agent：等你回答')
  expect(view.store.state.question).toBe(waiting)
})

it('gives the bar to the agent that began meanwhile once the pointer left the result', async () => {
  const view = await stoppedUnderPointer()
  await view.pass(1000)
  await view.begins()
  await view.fire('pointerout', 'at-work')
  await view.pass(1000)
  expect([marks(view), view.stops()]).toEqual([[], ['停止「Codex」']])
})

it('does not open again once it was closed, whatever came and went in the bar since', async () => {
  const view = await ended(THREE)
  await view.click('关闭任务结果')
  await view.settle(() => view.store.set({ agents: [codex()] }))
  await view.settle(() => view.store.set({ agents: [] }))
  expect([view.isOpen(), marks(view)]).toEqual([false, ['任务结果：Agent 完成']])
})

it('opens once the question just answered has gone', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const view = await ended(THREE, {}, { asks: [{ id: 'q', at: 1 }] as never })
  expect(view.isOpen()).toBe(false)
  await view.settle(() => view.store.set({ asks: [] }))
  await view.settle(() => void vi.advanceTimersByTime(1000))
  expect(view.isOpen()).toBe(true)
})

it('Escape closes it wherever the person is but in words they write', async () => {
  const view = await ended(THREE)
  const press = (target: object) => view.tell('keydown', { key: 'Escape', target, stopPropagation: () => undefined })
  await press({ selectionStart: 0, value: '黄昏' })
  expect(view.isOpen()).toBe(true)
  await press({})
  expect(view.isOpen()).toBe(false)
})

it.each<[string, Partial<ActivityView>, boolean]>([
  ['that left without a word', { outcome: 'unanswered', reason: '已离开' }, false],
  ['the person stopped, which may go on from there', { outcome: 'declined', reason: '已停止' }, true],
])('tells the result of an outside agent %s', async (_, end, goesOn) => {
  const resume = vi.spyOn(api, 'resumeAgent').mockResolvedValue(undefined as never)
  const by = { actor: 'external:codex', name: 'Codex' } as const
  const view = await ended([{ ...wrote('a'), ...by }], { ...by, ...end })
  await view.click(`任务结果：Codex ${end.reason}`)
  expect([view.isOpen(), view.said().includes('继续')]).toEqual([true, goesOn])
  if (!goesOn) return
  await view.click('继续')
  expect(resume).toHaveBeenCalledWith('external:codex')
})

it('says of a task whose pictures were called off how many, not that it was done', async () => {
  const { changes: _none, ...run } = picture
  const view = await ended([{ ...run, outcome: 'failed', reason: CANCELLED }])
  expect(marks(view)).toEqual(['任务结果：Agent 已取消 1'])
})

it('shows an empty ledger in the receipt without calling the task free', async () => {
  const view = await ended([wrote('a')], {}, {}, undefined, { t1: [] })
  await view.click('任务结果：Agent 完成')
  expect(view.text()).toContain('花费无费用记录')
  expect(view.text()).not.toMatch(/免费|¥0/)
})

it('shows a late charge once as the call and then its run report it before the empty turn total is refreshed', async () => {
  const call = entry('call', { title: '生成' })
  const run = { ...picture, of: [call.id] }
  const view = await ended([run, call], {}, {}, undefined, { t1: [] })
  const cost = [{ amount: 0.25, currency: 'USD' }]
  for (const step of [call, run]) {
    await view.settle(() => hear({ entry: { ...step, cost } }))
    expect(view.text()).toMatch(/花费\S*0\.25/)
    expect(view.text()).not.toMatch(/无费用记录|其中模型费用/)
  }
})

it('says what the model itself cost, which no line of it does', async () => {
  const usd = (amount: number) => [{ amount, currency: 'USD' }]
  const view = await ended([{ ...picture, cost: usd(0.6) }], {}, {}, undefined, { t1: usd(0.63) })
  expect(view.text()).toMatch(/花费\S*0\.63其中模型费用\S*0\.03/)
})

it.each([
  ['beside what was spent', [{ amount: 0.6, currency: 'USD' }], /花费\S*0\.60 1 个已计费/],
  ['where the price is not known', [], /花费 1 个已计费/],
])('says in 花费 that a stop came too late for a picture, %s', async (_, cost, words) => {
  const stopped = { ...NONE, charged: 1 }
  const stop = entry('stop', { kind: 'agent', actor: 'user', title: '停止「Agent」', stopped })
  const view = await ended([{ ...picture, cost }, stop], { outcome: 'declined', reason: '已停止' }, {}, undefined, { t1: cost })
  await view.click('任务结果：Agent 已停止')
  expect(view.text()).toMatch(words)
  expect(view.text()).not.toContain('无费用记录')
})

it('每一步 leads to the task in 活动', async () => {
  const view = await ended(THREE)
  await view.click('每一步')
  expect(view.store.state.place).toEqual({ place: 'activity', entry: 'end', from: CANVAS })
})

async function pending(external = 'Codex') {
  const asked = await askedQuestions((message) => expect.fail(message))
  try {
    for (const [who, agent, title] of [
      ['agent:owner\nwindow', 'Agent', '删除'],
      ['external:codex', external, '移动'],
    ] as const) {
      const line = {
        title,
        effect: 'edit',
        gives: [],
        facts: [],
        irreversible: false,
        call: '',
        digest: title,
        cards: {},
        terms: [],
      } as const
      const wanted = { ...line, gives: [], facts: [], terms: [], modes: ['review' as const], price: { cost: [], unpriced: [], hourly: [] } }
      await asked.questions.rule({ who, turn: 't1', agent, account: 'owner', joins: false, line: wanted, as: () => title })
    }
    return asked.questions.pending()
  } finally {
    await asked.close()
  }
}

it.each([
  ['agent:builtin', 'Agent', 'Agent 想删除', 0],
  ['external:codex', 'Agent', 'Agent 想移动', 1],
  ['external:codex', 'Codex「工作室」', 'Codex『工作室』想移动', 1],
] as const)('lists only what %s still waits for, even when its name %s is shared or quoted', async (actor, name, button, index) => {
  const questions = await pending(name)
  const view = await ended(THREE, { actor, name }, { questions })
  expect(view.said().filter((said) => said.includes('想'))).toEqual([button])
  await view.click(button)
  expect([view.store.state.question, view.isOpen()]).toEqual([questions[index]!.id, false])
})
