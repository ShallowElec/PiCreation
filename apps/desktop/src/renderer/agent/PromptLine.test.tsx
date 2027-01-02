import type { ActivityNews, ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { Store } from '../store'
import { dismiss, useToasts, type Toast } from '../toast'
import { register } from '../unsaved'
import { useFollowEdits } from './followEdits'
import { PromptLine } from './PromptLine'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '对小派说'
/** What a question carries with nothing selected. */
const HERE = { page: 'canvas' }
/** The conversation, where turn `id` is what was asked last. */
const said = (id: string) => [{ turn: id, at: 0, parts: [{ is: 'asked' as const, text: '画灯塔' }] }]

/** The line of a page with a provider logged in. */
function line(open = true) {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    agents: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({
    talk: { documentId: 'd', turns: said('t1') },
    agent: { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [] } as never,
  })
  const subscriptions = vi.spyOn(api, 'on')
  function Line() {
    useFollowEdits(store)
    return <PromptLine store={store} open={open} close={() => undefined} field={createRef()} />
  }
  const shown = mount(<Line />)
  const news = subscriptions.mock.calls.findLast(([channel]) => channel === 'activity')![1] as (news: ActivityNews) => void
  return { store, shown, news }
}

const amount = { currency: 'USD', amount: 0.42 }
const checking = {
  turn: 't1',
  client,
  label: '画灯塔',
  status: '上一步：检查可用的图像模型和运行位置',
  inspections: 7,
  spent: [amount],
  model: { spent: amount, cap: { ...amount, amount: 1 } },
}

it('keeps the action, count, model budget, steering and stop available together', async () => {
  const stop = vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  const { store, shown } = line()
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [checking] } }))
  await shown.type(FIELD, '继续用这台机器')
  expect(shown.text()).toContain(`${checking.status}，连续检查 7 次`)
  expect(shown.text()).toContain('花了 US$0.42，用时 ')
  expect(shown.valueOf(FIELD)).toBe('继续用这台机器')
  await shown.click('停止')
  expect(stop).toHaveBeenCalledExactlyOnceWith('t1')
})

it('follows the newest turn on this page while a cancelled call winds down, and stops that turn only', async () => {
  const stop = vi
    .spyOn(api, 'stopAgent')
    .mockClear()
    .mockResolvedValue(undefined as never)
  const { store, shown } = line()
  const status = '等待结果 · 1 项任务\n上次：远程 A · SD 1.5 已就绪'
  const waiting = { ...checking, turn: 't2', status, inspections: 0 }
  const work = { id: 't2', actor: 'agent:builtin' as const, colour: 0, runs: 1 }
  await shown.settle(() =>
    store.set({
      talk: { documentId: 'd', turns: said('t2') },
      agents: [work],
      agent: { ...store.state.agent!, running: [checking, waiting, { ...checking, client: 'other' }] },
    }),
  )
  expect(shown.text()).toContain(status)
  expect(shown.text()).not.toMatch(/连续检查|检查可用/)
  await shown.click('停止')
  expect(stop).toHaveBeenCalledExactlyOnceWith('t2')
  const stopped = { cancelled: 1, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 0 }
  await shown.settle(() => store.set({ agents: [{ ...work, stopped }] }))
  expect(shown.text()).not.toMatch(/等待结果|SD 1.5|连续检查/)
  expect(shown.said()).not.toContain('停止')
})

it('sends a prompt once when Enter is pressed again before the agent has taken it', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise(() => undefined))
  const { shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  expect(await shown.press(FIELD, 'Enter')).toBe(true)
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔', undefined, undefined, HERE)
})

it('offers a local note and provider login together without submitting ordinary words while signed out', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset().mockResolvedValue({ turn: 'note', remembered: true })
  const { store, shown } = line()
  await shown.settle(() =>
    store.set({
      principal: { id: 'here', name: '本机', kind: 'owner', scopes: ['view', 'edit', 'own'] },
      agent: { providers: [], running: [], receipts: [] },
      agentReview: true,
    }),
  )
  expect(shown.said()).toContain('去设置')
  expect(shown.text()).toContain('不用登录')
  await shown.type(FIELD, '画一张灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.click('保存个人记忆')
  expect(prompt).not.toHaveBeenCalled()
  expect(shown.valueOf(FIELD)).toBe('画一张灯塔')
  const words = '记住，我不要紫色调'
  await shown.type(FIELD, words)
  expect(shown.text()).toContain('相关内容会随提问发给所选模型平台')
  await shown.click('保存个人记忆')
  expect(prompt).toHaveBeenCalledExactlyOnceWith(words)
  expect(shown.valueOf(FIELD)).toBe('')
  expect(store.state).toMatchObject({ agentSending: null, agentPrompts: [], followPrompt: null, agentReview: true })
})

it('does not steer, move the camera or replace a newer draft when remembering something during a turn', async () => {
  const pending = Promise.withResolvers<{ turn: string; remembered: true }>()
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset().mockReturnValue(pending.promise)
  const { store, shown } = line()
  const previous = [{ turn: checking.turn, text: '画灯塔' }]
  const following = { turn: checking.turn }
  await shown.settle(() =>
    store.set({ agent: { ...store.state.agent!, running: [checking] }, agentPrompts: previous, followPrompt: following }),
  )
  const words = '请记住，我喜欢横版'
  await shown.type(FIELD, words)
  await shown.press(FIELD, 'Enter')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith(words)
  expect(store.state.followPrompt).toEqual(following)
  await shown.type(FIELD, '改成夜景')
  await shown.settle(() => pending.resolve({ turn: 'memory', remembered: true }))
  expect(shown.valueOf(FIELD)).toBe('改成夜景')
  expect(store.state).toMatchObject({ agentSending: null, agentPrompts: previous, followPrompt: following })
  expect(shown.said()).toContain('停止')
})

it('keeps a private note editable if the save is not confirmed', async () => {
  const prompt = vi
    .spyOn(api, 'agentPrompt')
    .mockReset()
    .mockRejectedValueOnce(new Error('保存失败'))
    .mockResolvedValue({ turn: 'ok', remembered: true })
  const { shown, store } = line()
  const words = '记住，分镜先用铅笔稿'
  await shown.type(FIELD, words)
  await shown.press(FIELD, 'Enter')
  expect(shown.valueOf(FIELD)).toBe(words)
  expect(store.state.agentSending).toBeNull()
  expect(prompt).toHaveBeenCalledTimes(1)
  await shown.click('保存个人记忆')
  expect(shown.valueOf(FIELD)).toBe('')
  expect(store.state.agentPrompts).toEqual([])
  let toasts: Toast[] = []
  const Reads = () => ((toasts = useToasts()), null)
  shown.show(<Reads />)
  const failure = toasts.find((notice) => notice.text === '保存失败')
  expect(failure).toBeDefined()
  await shown.settle(() => dismiss(failure!.id))
})

it('asks for 剪辑先审后改 with what it sends, also while another device works, as that may begin a turn of its own', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'theirs', unreviewed: true })
  const { store, shown } = line()
  await shown.settle(() => store.set({ agentReview: true, agent: { ...store.state.agent!, running: [{ ...checking, client: 'other' }] } }))
  await shown.type(FIELD, '再亮一点')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('再亮一点', undefined, true, HERE)
  await shown.settle(() => undefined)
  let toasts: Toast[] = []
  const Reads = () => ((toasts = useToasts()), null)
  shown.show(<Reads />)
  expect(toasts).toMatchObject([{ text: '已加入另一个窗口正在进行的任务，这次不会先审后改' }])
})

it('reopening the same draft on the canvas cannot submit it twice while waiting for the first turn', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise(() => undefined))
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  shown.show(null)
  shown.show(<PromptLine store={store} open close={() => undefined} field={createRef()} />)
  expect(shown.valueOf(FIELD)).toBe('灯塔')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('灯塔', undefined, undefined, HERE)
})

it('returns from a recalled prompt to the unsent draft when starting a new conversation', async () => {
  const { store, shown } = line()
  await shown.settle(() => store.set({ agentDraft: '剪辑草稿', agentPrompts: [{ turn: 'sent', text: '先写剧本' }] }))
  await shown.press(FIELD, 'ArrowUp')
  expect(shown.valueOf(FIELD)).toBe('先写剧本')
  await shown.settle(() => store.set({ agentPrompts: [] }))
  expect(shown.valueOf(FIELD)).toBe('剪辑草稿')
})

it('a late reply after a handover neither enters the new history nor releases the new person’s pending prompt', async () => {
  let taken!: (answer: { turn: string }) => void
  const prompt = vi.spyOn(api, 'agentPrompt').mockReturnValue(new Promise((resolve) => (taken = resolve)))
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ principal: { ...store.state.principal, account: 'bob' }, agentDraft: '' }))
  prompt.mockReturnValue(new Promise(() => undefined))
  await shown.type(FIELD, '海岸')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => taken({ turn: 't1' }))
  await shown.press(FIELD, 'Enter')
  expect(store.state.agentPrompts).toEqual([])
  expect(shown.valueOf(FIELD)).toBe('海岸')
  expect(prompt.mock.calls.map(([words]) => words)).toEqual(['灯塔', '海岸'])
})

it.each([
  ['goes on following as a press on its button folds the line', 'pointerdown', undefined, '.ask-agent', true],
  ['goes on following as Enter there does', 'keydown', 'Enter', '.ask-agent', true],
  ['goes on following as Space there does', 'keydown', ' ', '.ask-agent', true],
  ['goes on following as Escape there does', 'keydown', 'Escape', '.ask-agent', true],
  ['stops following at a press elsewhere', 'pointerdown', undefined, '.canvas', false],
])('%s', async (_, type, key, on, follows) => {
  class Key extends Event {
    key = key
  }
  class Target {
    matches = () => false
    closest = (query: string) => (query === on ? this : null)
  }
  vi.stubGlobal('KeyboardEvent', Key)
  vi.stubGlobal('Element', Target)
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ agentLine: true }))
  const event = Object.defineProperty(key ? new Key(type) : new Event(type), 'target', { value: new Target() })
  await shown.settle(() => void window.dispatchEvent(event))
  expect(store.state.followPrompt?.turn).toBe(follows ? 't1' : undefined)
})

it('does not attach an old turn to a reopened document in the same window', async () => {
  const pending = Promise.withResolvers<{ turn: string }>()
  vi.spyOn(api, 'agentPrompt').mockReturnValueOnce(pending.promise)
  const { store, shown } = line()
  await shown.type(FIELD, '灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ documentId: 'reopened' }))
  await shown.settle(() => pending.resolve({ turn: 'old' }))
  expect(store.state.agentPrompts).toEqual([])
  expect(shown.valueOf(FIELD)).toBe('灯塔')
})

it('sending a reviewed proposal leaves even an identical studio draft alone', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const { store, shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.settle(() => store.set({ agentDrafts: [{ name: 'Codex', text: '雾中灯塔' }] }))
  await shown.click('发送草稿')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔', undefined, undefined, undefined)
  expect(shown.valueOf(FIELD)).toBe('雾中灯塔')
})

it('names the private action on a proposed note and leaves the person’s own draft alone', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset().mockResolvedValue({ turn: 'private', remembered: true })
  const { store, shown } = line()
  await shown.type(FIELD, '看看灯塔')
  const text = '记住，灯光用暖色'
  await shown.settle(() => store.set({ agentDrafts: [{ name: 'Codex', text }] }))
  expect(shown.said()).not.toContain('发送草稿')
  expect(prompt).not.toHaveBeenCalled()
  await shown.click('保存草稿为个人记忆')
  expect(prompt).toHaveBeenCalledExactlyOnceWith(text)
  expect(shown.valueOf(FIELD)).toBe('看看灯塔')
  expect(store.state.agentPrompts).toEqual([])
  expect(shown.said()).not.toContain('保存草稿为个人记忆')
})

it('asks nothing of the agent, and keeps the words, while an edit it would not see cannot be saved', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't2' })
  const forget = register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) })
  const { shown } = line()
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  forget()
  expect([prompt.mock.calls, shown.valueOf(FIELD)]).toEqual([[], '雾中灯塔'])
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('雾中灯塔', undefined, undefined, HERE)
})

it('does not submit a prompt if edit access was withdrawn while saving', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const saved = Promise.withResolvers<boolean>()
  const forget = register({ left: () => '剧本', save: () => saved.promise })
  try {
    const { store, shown } = line()
    await shown.type(FIELD, '雾中灯塔')
    await shown.press(FIELD, 'Enter')
    await shown.settle(() => {
      store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
      saved.resolve(true)
    })
    expect(prompt).not.toHaveBeenCalled()
    expect(shown.valueOf(FIELD)).toBe('雾中灯塔')
  } finally {
    forget()
  }
})

it('keeps what is typed while a prompt is on its way and does not take the page back on acknowledgement', async () => {
  const pending = Promise.withResolvers<{ turn: string }>()
  vi.spyOn(api, 'agentPrompt').mockReturnValue(pending.promise)
  const { shown, store, news } = line()
  await shown.settle(() => store.set({ workspace: 'script', rev: 2, doc: { nodes: node('n1'), edges: {} } }))
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => news({ entry: wrote }))
  await shown.settle(() => void window.dispatchEvent(new Event('beforeinput')))
  await shown.type(FIELD, '再画一张夜景')
  await shown.settle(() => pending.resolve({ turn: 't1' }))
  expect(shown.valueOf(FIELD)).toBe('再画一张夜景')
  expect(store.state.workspace).toBe('script')
  expect(store.state.agentPrompts).toEqual([{ turn: 't1', text: '雾中灯塔' }])
})

const node = (id: string) => ({ [id]: { id, type: 'text', position: { x: 4000, y: 0 }, params: { name: id, text: '远处的灯塔' } } })
const wrote: ActivityView = {
  id: 'call',
  actor: 'agent:builtin',
  account: 'owner',
  turn: 't1',
  at: 1,
  title: '修改提示词片段',
  kind: 'tool',
  effect: 'edit',
  outcome: 'done',
  targets: [{ id: 'n1', name: '灯塔' }],
  changes: [{ node: 'n1', field: 'text', after: { text: '远处的灯塔' } }],
  steps: [{ id: 1, rev: 2 }],
}

it('shows only the card this page’s turn made, even when the tool and receipt beat the reply and the document', async () => {
  const { store, shown, news } = line()
  const receipt = { turn: 't1', outcome: 'done', entries: [], counts: { created: 1, changed: 0, generated: 0 } }
  vi.spyOn(api, 'agentPrompt').mockImplementation(async () => {
    news({ entry: { ...wrote, changes: [{ node: 'n1', field: 'card', after: { value: true } }] } })
    news({ entry: { ...wrote, kind: 'end', id: 'end' } })
    store.set({ agent: { ...store.state.agent, receipts: [receipt] } as never })
    return { turn: 't1' }
  })
  await shown.settle(() => store.set({ workspace: 'script' }))
  await shown.type(FIELD, '雾中灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => store.set({ rev: 1, doc: { nodes: node('someone-else'), edges: {} } }))
  expect([store.state.workspace, store.state.bringIntoSight]).toEqual(['script', null])
  await shown.settle(() => store.set({ rev: 2, doc: { nodes: { ...node('n1'), ...node('someone-else') }, edges: {} } }))
  expect(store.state.workspace).toBe('canvas')
  expect(store.state.agentEdit).toMatchObject({ ids: ['n1'] })
  const shownOnce = store.state.agentEdit
  await shown.settle(() => news({ entry: wrote }))
  expect(store.state.agentEdit).toBe(shownOnce)
})

const asset = `${'a'.repeat(64)}.png`
const picture = (id: string) => ({
  id,
  type: IMAGE,
  position: { x: -4000, y: 0 },
  params: { name: id, recipe: null, results: [{ asset, width: 4, height: 3 }], current: 0, size: 320 },
})

it('waits for this prompt’s running card, not another window, an old turn or a delayed write', async () => {
  const { store, shown, news } = line()
  const agent = store.state.agent!
  const first = picture('first')
  const other = picture('other')
  const running = { ...checking, activePicture: other.id }
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: checking.turn })
  await shown.settle(() => store.set({ workspace: 'script', doc: { nodes: { other }, edges: {} } }))
  await shown.type(FIELD, '画灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() =>
    store.set({
      agent: {
        ...agent,
        running: [
          { ...running, client: 'elsewhere' },
          { ...running, turn: 'previous' },
        ],
      },
    }),
  )
  expect(store.state.agentEdit).toBeNull()
  await shown.settle(() => {
    news({ entry: wrote })
    store.set({ agent: { ...agent, running: [{ ...running, activePicture: first.id }] } })
    store.set({ rev: 2, doc: { nodes: { ...node('n1'), other }, edges: {} } })
  })
  expect(store.state.workspace).toBe('script')
  await shown.settle(() => store.set({ doc: { nodes: { ...node('n1'), other, first }, edges: {} } }))
  expect(store.state.workspace).toBe('canvas')
  expect(store.state.agentEdit).toMatchObject({ ids: [first.id] })
})

it('moves straight to the next run without replaying a finished run or restarting the flight on progress', async () => {
  const { store, shown, news } = line()
  const agent = store.state.agent!
  const first = picture('first')
  const second = picture('second')
  const run = (activePicture: string) => store.set({ agent: { ...agent, running: [{ ...checking, activePicture }] } })
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: checking.turn })
  store.set({ rev: 2, doc: { nodes: { ...node('n1'), first, second }, edges: {} } })
  await shown.type(FIELD, '画灯塔')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => news({ entry: wrote }))
  expect(store.state.agentEdit).toMatchObject({ ids: ['n1'] })
  await shown.settle(() => run(first.id))
  expect(store.state.agentEdit).toMatchObject({ ids: [first.id] })
  await shown.settle(() => run(second.id))
  const flight = store.state.agentEdit
  expect(flight).toMatchObject({ ids: [second.id] })
  await shown.settle(() => {
    const targets = [{ id: first.id, name: '灯塔' }]
    news({ entry: { ...wrote, id: 'done', kind: 'run', targets, changes: [{ node: first.id, field: 'picture' }] } })
    run(second.id)
  })
  expect(store.state.agentEdit).toBe(flight)
  await shown.settle(() => {
    store.set({ agent })
    if (flight?.workspace === 'canvas') {
      const frame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementationOnce((draw) => {
        draw(0)
        return 1
      })
      flight.arrived()
      frame.mockRestore()
    }
  })
  expect(store.state.agentEdit).toBe(flight)
})

it.each(['following', 'wheel', 'other tab', 'other result'])('follows only this page’s current reviewed choice: %s', async (when) => {
  const { store, shown, news } = line()
  const pick = picture('pick')
  const last = picture('last')
  const receipt = {
    turn: 't1',
    client: when === 'other tab' ? 'another' : client,
    label: '灯塔',
    at: 2,
    outcome: 'done' as const,
    reply: '看过了',
    recommendation: { node: 'pick', asset: when === 'other result' ? `${'b'.repeat(64)}.png` : asset },
    entries: [],
    total: [],
    counts: { created: 3, generated: 3, changed: 0 },
  }
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  const agent = store.state.agent!
  store.set({ rev: 2, doc: { nodes: { ...node('n1'), pick, last }, edges: {} } })
  await shown.type(FIELD, '选一张')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => {
    news({ entry: wrote })
    store.set({ agent: { ...agent, running: [{ ...checking, activePicture: last.id }] } })
  })
  expect(store.state.agentEdit).toMatchObject({ ids: [last.id] })
  if (when === 'wheel') await shown.settle(() => void window.dispatchEvent(new Event('wheel')))
  await shown.settle(() => {
    news({ entry: { ...wrote, id: 'end', kind: 'end' } })
    store.set({ agent: { ...agent, running: [{ ...checking, activePicture: pick.id }] } })
  })
  const previous = expect.objectContaining({ ids: [last.id] })
  expect(store.state.agentEdit).toEqual(when === 'wheel' ? null : previous)
  await shown.settle(() => {
    store.set({ agent: { ...agent, receipts: [receipt] } })
    news({ entry: { ...wrote, id: 'last', kind: 'run' } })
  })
  const target = expect.objectContaining({ ids: [when === 'following' ? 'pick' : 'last'] })
  expect(store.state.agentEdit).toEqual(when === 'wheel' ? null : target)
})

it.each(['document', 'account', 'permission'])('drops an edit awaiting its revision after a change of %s', async (what) => {
  const { store, shown, news } = line()
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  await shown.settle(() => store.set({ workspace: 'script' }))
  await shown.type(FIELD, '改成夜景')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => news({ entry: wrote }))
  await shown.settle(() => {
    const { principal } = store.state
    if (what === 'document') store.set({ documentId: 'reopened' })
    else if (what === 'account') store.set({ principal: { ...principal, account: 'bob' } })
    else store.set({ principal: { ...principal, scopes: ['view'] } })
    store.set({ rev: 2, doc: { nodes: node('n1'), edges: {} } })
  })
  expect(store.state.workspace).toBe('script')
  expect(store.state.agentEdit).toBeNull()
})

it('does not follow reads, previews, failed calls, history or another agent, account or turn', async () => {
  const { store, shown, news } = line()
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
  await shown.settle(() => store.set({ workspace: 'script', rev: 2, doc: { nodes: node('n1'), edges: {} } }))
  await shown.type(FIELD, '改成夜景')
  await shown.press(FIELD, 'Enter')
  const ignored: Partial<ActivityView>[] = [
    { effect: 'read' },
    { changes: [] },
    { outcome: 'running' },
    { outcome: 'failed' },
    { undone: true },
    { kind: 'redo' },
    { actor: 'external:a' },
    { actor: 'agent:someone' },
    { account: 'someone' },
    { turn: 'other-page' },
  ]
  await shown.settle(() => {
    ignored.forEach((more, i) => news({ entry: { ...wrote, id: `c${i}`, ...more } }))
    news({ own: { account: 'owner' }, entry: wrote })
  })
  expect(store.state.workspace).toBe('script')
  await shown.settle(() => news({ entry: wrote }))
  expect(store.state.workspace).toBe('canvas')
})

it.each(['pointerdown', 'wheel', 'keydown', 'beforeinput', 'dialog', 'unsaved'])(
  'does not turn the page after %s while a verified edit is waiting to be drawn',
  async (what) => {
    const { store, shown, news } = line()
    vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't1' })
    await shown.settle(() => store.set({ workspace: 'script' }))
    await shown.type(FIELD, '改成夜景')
    await shown.press(FIELD, 'Enter')
    await shown.settle(() => news({ entry: wrote }))
    const leave =
      what === 'dialog' ? holdModal('question') : what === 'unsaved' ? register({ left: () => '剧本', save: async () => false }) : undefined
    try {
      if (!leave) await shown.settle(() => void window.dispatchEvent(new Event(what)))
      await shown.settle(() => store.set({ rev: 2, doc: { nodes: node('n1'), edges: {} } }))
    } finally {
      leave?.()
    }
    await shown.settle(() => news({ entry: { ...wrote, id: 'again' } }))
    expect(store.state.workspace).toBe('script')
  },
)
