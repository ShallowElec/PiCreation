import { inPlaceOf, modeShown } from '@picreation/kernel/shared/agentMode'
import type { Session } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { act, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { AskCard } from '../ask/AskCard'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { AgentsFrame, AgentsSlot, doingText, stoppedText } from './AtWork'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
// The fake DOM has no layout to open a menu by.
vi.mock('../popover', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
afterEach(() => vi.restoreAllMocks())

const agent = (name: string, more: object = {}) =>
  ({ id: `external:${name}`, actor: `external:${name}`, name, colour: 0, runs: 0, spent: [], ...more }) as AgentAtWork
const none = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 }
const moving = { step: { id: '1', title: '移动', at: 'canvas', target: { id: 'a', name: '灯塔' } } }

function page(agents: AgentAtWork[], scopes = ['view', 'edit', 'run', 'own', 'admin']) {
  const session = {
    project: { name: 'Sea', dir: '/sea' },
    document: { nodes: {}, edges: {} },
    runs: [],
    contributions: { entries: [] },
    preferences: { keys: {} },
    principal: { scopes },
    asks: [],
    questions: [],
    agents,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  return {
    store,
    ...mount(
      <AgentsFrame store={store}>
        <i />
      </AgentsFrame>,
    ),
    say: (...list: AgentAtWork[]) => act(() => store.set({ agents: list })),
  }
}

it('takes no room while no agent is at work', () => {
  expect(page([]).said()).toEqual([])
})

it('says who is at work, what it does and what it has spent, and stops it at one press', async () => {
  const stop = vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  const { text, click } = page([agent('Codex', { ...moving, spent: [{ amount: 1.2, currency: 'CNY' }] })])
  expect(text()).toMatch(/Codex移动「灯塔」.*1\.2/)
  await click('停止「Codex」')
  expect(stop).toHaveBeenCalledWith('external:Codex')
})

it('lets an external agent that was stopped go on, and says what came of the stop', async () => {
  const resume = vi.spyOn(api, 'resumeAgent').mockResolvedValue(undefined as never)
  const { text, said, click } = page([
    agent('Codex', { stopped: { cancelled: 2, submitted: 1, charged: 0, unsure: 0, downloads: 0, kept: 5 } }),
  ])
  expect(text()).toContain('已停止取消 2 个，1 个已提交给平台、可能仍会计费，保留 5 张')
  expect(said()).not.toContain('停止「Codex」')
  await click('继续「Codex」')
  expect(resume).toHaveBeenCalledWith('external:Codex')
})

it('says that a stopped agent wants to begin a new task, beside 继续', () => {
  const stopped = { cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0, wants: true as const }
  const { text, said } = page([agent('Codex', { stopped })])
  expect(text()).toContain('Codex想开始新任务')
  expect(said()).toContain('继续「Codex」')
})

it('does not let an agent go on at the second press of a double click on 停止', async () => {
  vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  const resume = vi.spyOn(api, 'resumeAgent').mockResolvedValue(undefined as never)
  resume.mockClear()
  const now = vi.spyOn(Date, 'now').mockReturnValue(10_000)
  const { click, say } = page([agent('Codex', moving)])
  await click('停止「Codex」')
  say(agent('Codex', { stopped: none }))
  now.mockReturnValue(10_200)
  await click('继续「Codex」')
  expect(resume).not.toHaveBeenCalled()
  now.mockReturnValue(11_000)
  await click('继续「Codex」')
  expect(resume).toHaveBeenCalledOnce()
  now.mockRestore()
})

it.each([
  ['speaks of agents to whoever may edit, not as a second status of the page', ['view', 'edit'], [undefined]],
  ['has nothing that speaks where one may only look', ['view'], []],
])('%s', (_, scopes, roles) => {
  const spoken = page([], scopes).tagged('span')
  expect(spoken.filter((a) => a['aria-live'] || a.role).map((a) => a.role)).toEqual(roles)
})

it.each([
  ['stopped', 'ui-chip', { stopped: { cancelled: 2, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 5 } }],
  ['silent', 'at-work-doing', { silent: 0 }],
])('says an agent is %s in words the bar keeps when short of room', (_, look, more) => {
  const words = page([agent('Codex', more)]).tagged('span')
  expect(words.filter(({ class: c }) => c?.split(' ').includes(look) && !c.includes('wide-word'))).toHaveLength(1)
})

it.each([
  ["another person's agent", [agent('Codex', { person: '小林', locked: true })], undefined],
  ['an agent where one may only look', [agent('Codex')], ['view']],
])('offers no stop for %s', (_, agents, scopes) => {
  expect(page(agents, scopes).said()).not.toContain('停止「Codex」')
})

it('follows an agent from the list, and leads to where it works when that is not the canvas', async () => {
  const { store, click, said, text } = page([
    agent('Claude Code', { waiting: 'q' }),
    agent('Codex', { step: { id: '1', title: '下载模型', at: 'models' } }),
  ])
  await click('Agent：Claude Code')
  expect(said().filter((name) => name === '跟随' || name.startsWith('停止'))).toHaveLength(5)
  await click('跟随')
  expect(store.state.following).toBe('external:Claude Code')
  expect(text()).toContain('Claude Code跟随中')
  await click('Agent：Claude Code')
  await click('在模型库')
  expect(store.state.place).toMatchObject({ place: 'models' })
})

it('lists an agent long silent in one line, with what it did last and how long ago, and nothing to press', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(10 * 60_000)
  const { click, said, text } = page([
    agent('Codex', moving),
    agent('Gemini', { silent: 6 * 60_000, step: { id: '2', title: '整理', over: true } }),
  ])
  await click('Agent：Codex')
  expect(text()).toContain('Gemini上一步：整理4 分钟前')
  expect(said().filter((name) => name === '跟随' || name.startsWith('停止'))).toHaveLength(3)
  now.mockRestore()
})

it('stops one agent at two presses on one place, though the next agent is first by the second', async () => {
  const stop = vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  stop.mockClear()
  const { click, say } = page([agent('Codex', moving), agent('Gemini', moving)])
  await click('停止「Codex」')
  say(agent('Gemini', moving), agent('Codex', { stopped: none }))
  await click('停止「Gemini」')
  expect(stop.mock.calls).toEqual([['external:Codex']])
})

it.each([
  ['the pointer', 'pointerover'],
  ['the focus', 'focusin'],
])('goes on naming an agent under %s, whoever comes before it, and once it left offers no 停止 there', async (_, begins) => {
  const { fire, say, said, text } = page([agent('Codex', moving)])
  await fire(begins, 'at-work')
  say(agent('Gemini', { waiting: 'q' }), agent('Codex', moving))
  expect(said()).toEqual(expect.arrayContaining(['Agent：Codex', '停止「Codex」']))
  say(agent('Gemini', { waiting: 'q' }))
  expect(said()).toEqual(['Agent：Codex'])
  expect(text()).toContain('Codex已结束')
})

it('goes on naming one of two agents that call in turns, until it is idle for ten seconds or another waits for an answer', () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0)
  const calls = (n: number, over: boolean) => ({ step: { id: `${n}`, title: '移动', ...(over && { over: true }) } })
  const { say, said } = page([agent('Codex', calls(0, false)), agent('Gemini')])
  const named = () => said().find((name) => name.startsWith('Agent：'))
  for (let n = 1; n <= 6; n += 1) {
    now.mockReturnValue(n * 4000)
    // The one under way comes first; a short call of Codex is seen only once it is over.
    say(agent('Gemini', calls(n, false)), agent('Codex', calls(n, true)))
    expect(named()).toBe('Agent：Codex')
  }
  say(agent('Claude', { waiting: 'q' }), agent('Gemini', calls(7, false)), agent('Codex', calls(7, false)))
  expect(named()).toBe('Agent：Claude')
  say(agent('Codex', calls(8, false)), agent('Gemini', calls(8, true)), agent('Claude', calls(8, true)))
  expect(named()).toBe('Agent：Claude')
  now.mockReturnValue(24_000 + 10_000)
  say(agent('Codex', calls(9, false)), agent('Gemini', calls(8, true)), agent('Claude', calls(8, true)))
  expect(named()).toBe('Agent：Codex')
  now.mockRestore()
})

it('keeps the order of the open list, with one that came since at its end and one that left where it was', async () => {
  const { click, say, text } = page([agent('Codex', moving), agent('Gemini', moving), agent('Kimi', moving)])
  await click('Agent：Codex')
  say(agent('Claude Code', { waiting: 'q' }), agent('Kimi', moving), agent('Codex', moving))
  expect(text().slice(text().indexOf('全部停止'))).toMatch(/Codex.*Gemini已结束.*Kimi.*Claude Code/)
})

it('folds a row to one line only as the list opens, and until then dims one that fell silent or left', async () => {
  const { click, say, tagged } = page([agent('Codex', moving), agent('Gemini', { silent: 0 }), agent('Kimi', moving)])
  const looks = () => tagged('li').map((row) => row.class)
  await click('Agent：Codex')
  expect(looks()).toEqual([undefined, 'folded over', undefined])
  say(agent('Codex', { silent: 0 }), agent('Gemini', moving))
  expect(looks()).toEqual(['over', 'folded', 'over'])
  await click('Agent：Codex')
  await click('Agent：Codex')
  expect(looks()).toEqual(['folded over', undefined])
})

it('stops all agents that may be stopped at one press in the list', async () => {
  const stop = vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  stop.mockClear()
  const { click } = page([
    agent('Codex', moving),
    agent('Gemini', { locked: true }),
    agent('Kimi', { stopped: none }),
    agent('Claude'),
    agent('Qwen', { silent: 0 }),
  ])
  await click('Agent：Codex')
  await click('全部停止')
  expect(stop.mock.calls.flat()).toEqual(['external:Codex', 'external:Claude'])
})

it('is on every page once: in its bar, over a place, and on the page of all projects with the name of the open one', async () => {
  const { store } = page([agent('Codex', moving)])
  const frame = mount(
    <AgentsFrame store={store}>
      <header>
        <AgentsSlot />
      </header>
    </AgentsFrame>,
  )
  const stops = () => frame.said().filter((name) => name.startsWith('停止'))
  const corner = () => frame.tagged('div').filter((div) => div.class === 'at-work-corner')
  await frame.settle(() => store.set({ home: false }))
  expect([stops(), corner()]).toEqual([['停止「Codex」'], []])
  await frame.settle(() => store.set({ place: { place: 'activity' } }))
  expect([stops(), corner()]).toMatchObject([['停止「Codex」'], [{}]])
  await frame.settle(() => store.set({ home: true, place: { place: 'canvas' } }))
  expect([stops(), corner()]).toEqual([['停止「Codex」'], []])
  expect(frame.text()).toContain('Codex「Sea」')
})

it('leads from 等你回答 to the question of that agent, before older ones', async () => {
  const { store, click } = page([agent('Codex', { waiting: 'q2' })])
  const ask = (id: string, at: number) => ({
    id,
    at,
    title: id,
    accept: '好',
    origin: { kind: 'external', label: 'Codex' },
    expiresAt: 9e15,
  })
  act(() => store.set({ asks: [ask('q1', 1), ask('q2', 2)] as PendingAsk[] }))
  const card = mount(<AskCard store={store} only={() => true} />)
  expect(card.headings()).toEqual(['q1'])
  await click('Agent：Codex')
  await click('等你回答')
  expect(card.headings()).toEqual(['q2'])
})

it('opens the question an agent waits with at one press beside its name', async () => {
  const { store, click } = page([agent('Codex', { waiting: 'question:1' })])
  act(() => store.set({ questions: [{ id: 'question:1', at: 1, agent: 'Codex', account: 'owner', lines: [] }] }))
  await click('Codex：等你回答')
  expect(store.state.question).toBe('question:1')
})

it.each([
  ['gone', []],
  ['at work for something else', [agent('Codex', moving)]],
])('leads to a question whose agent is %s', async (_, agents) => {
  const { store, click } = page(agents)
  act(() => store.set({ questions: [{ id: 'question:1', at: 1, agent: 'Gemini', account: 'owner', lines: [] }] }))
  await click('Gemini：等你回答')
  expect(store.state.question).toBe('question:1')
})

it('has one way to the agents in the bar with none at work and with one, whose open list stays as that begins', async () => {
  vi.spyOn(api, 'devices').mockResolvedValue([])
  const { store } = page([])
  const frame = mount(
    <AgentsFrame store={store}>
      <AgentsSlot />
    </AgentsFrame>,
  )
  await frame.settle(() => store.set({ home: false }))
  await frame.click('外部 Agent')
  expect(frame.said()).toContain('接入与管理')
  act(() => store.set({ agents: [agent('Codex', moving)] }))
  expect(frame.said()).toEqual(expect.arrayContaining(['Agent：Codex', '接入与管理']))
  expect(frame.said()).not.toContain('外部 Agent')
})

it.each([
  ['its person', ['view', 'edit', 'own'], true],
  ['someone who may only edit', ['view', 'edit'], false],
])('says beside an agent that it goes by 全部放行, with the way back, to %s', (_, scopes, says) => {
  const mode = modeShown(undefined, inPlaceOf({ is: 'bypass' }, { is: 'review' }), 0)
  const { said } = page([agent('Codex', { ...moving, mode })], scopes)
  expect(said().includes('Codex：全部放行，改回「全部审核」')).toBe(says)
})

it('tells a screen reader that an agent begins, needs an answer and is stopped, and none of its steps', () => {
  const { say, text } = page([])
  say(agent('Codex', moving))
  expect(text()).toMatch(/^Codex 开始工作/)
  say(agent('Codex', { step: { ...moving.step, id: '2', title: '删除' } }))
  expect(text()).toMatch(/^Codex 开始工作/)
  say(agent('Codex', { waiting: 'q' }))
  expect(text()).toMatch(/^Codex 需要你决定/)
  say(agent('Codex', { stopped: none }))
  expect(text()).toMatch(/^Codex 已停止/)
})

it.each([
  [{ cancelled: 0, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 }, '已停止'],
  [{ cancelled: 0, submitted: 0, charged: 0, unsure: 2, downloads: 0, kept: 0 }, '已停止：2 个待确认'],
])('says no number of a stop that is none: %j', (stopped, words) => {
  expect(stoppedText(stopped)).toBe(words)
})

it.each([
  ['nothing for two minutes', { silent: 0, ...moving }, '一段时间没有动静'],
  ['several pictures being made', { runs: 3, step: { ...moving.step, id: 'run:a', title: '正在生成' } }, '正在生成「灯塔」 等 3 项'],
  ['no call yet', {}, '正在思考'],
  ['its last call over', { step: { ...moving.step, over: true } }, '上一步：移动「灯塔」'],
])('says of an agent with %s what it does', (_, more, words) => {
  expect(doingText(agent('Codex', more))).toBe(words)
})
