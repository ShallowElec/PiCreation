import type { Receipt } from '@picreation/kernel/shared/agent'
import type { ActivityNews, ActivityPage, ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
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
async function ended(did: ActivityView[], end: Partial<ActivityView> = {}, on: Partial<State> = {}, receipt?: Partial<Receipt>) {
  const over = entry('end', { kind: 'end', title: '完成任务', ...end })
  const page: ActivityPage = { entries: [over, ...did], more: false, turns: {}, unsaved: false }
  vi.spyOn(api, 'activity').mockResolvedValue(page)
  const node = (id: string) => ({ id, type: 'image', position: { x: 0, y: 0 }, params: {} })
  const session = {
    document: { nodes: Object.fromEntries(['a', 'b', 'c'].map((id) => [id, node(id)])), edges: {} },
    runs: [],
    openRequests: [],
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
  await view.click('任务结果：Agent完成')
  for (const words of ['换成夜景', 'Agent 说：挪开了一点', '完成1 项']) expect(view.text()).toContain(words)
})

it.each<[string, string[], Partial<ActivityView>]>([
  ['goes after a minute', [], {}],
  ['stays for a failure until it was seen', ['任务结果：Agent失败'], { outcome: 'failed' }],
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
  expect([view.isOpen(), view.said().includes('任务结果：Agent正在生成')]).toEqual([false, true])
  if (!opens) await view.settle(() => view.store.set({ selected: new Set(['a']) }))
  await view.settle(() => hear({ entry: { ...run, outcome: 'done', ...made, id: 'run' } }))
  expect(view.isOpen()).toBe(opens)
  if (opens) return
  await view.settle(() => void vi.advanceTimersByTime(MARK_MS))
  expect(view.said()).toContain('任务结果：Agent失败')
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
])('its mark, once %s, stands beside the agents at work and leads to the task in 活动', async (_, at) => {
  const view = await ended([wrote('a')])
  const codex = { id: 'external:codex', actor: 'external:codex', name: 'Codex', colour: 0, since: 0, runs: 0 } as AgentAtWork
  await view.settle(() => view.store.set({ ...at, agents: [codex] }))
  expect(view.said()).toEqual(expect.arrayContaining(['任务结果：Agent完成', 'Agent：Codex']))
  await view.click('任务结果：Agent完成')
  expect(view.store.state.place).toMatchObject({ place: 'activity', entry: 'end' })
  expect(view.said()).not.toContain('任务结果：Agent完成')
})

it('每一步 leads to the task in 活动', async () => {
  const view = await ended(THREE)
  await view.click('每一步')
  expect(view.store.state.place).toEqual({ place: 'activity', entry: 'end', from: CANVAS })
})
