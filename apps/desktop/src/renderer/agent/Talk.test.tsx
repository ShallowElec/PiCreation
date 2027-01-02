import type { Receipt } from '@picreation/kernel/shared/agent'
import { EDIT_RUN, type ActivityNews, type ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { learningStateSchema, type LearningState } from '@picreation/kernel/shared/learning'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import type { AgentQuestion, QuestionOver } from '@picreation/kernel/shared/question'
import { KernelError } from '@picreation/kernel/shared/rpc'
import type { TalkEnd, TalkNews, TalkTurn } from '@picreation/kernel/shared/talk'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { askedQuestions } from '@picreation/kernel/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { AskPanel } from '../chrome/AskPanel'
import { Header } from '../chrome/Header'
import { Agent } from '../chrome/settings/Agent'
import { mount } from '../fakeDom'
import { Store, type State } from '../store'
import * as notices from '../toast'
import { QuestionSheet } from '../ask/QuestionSheet'
import { savedReadings } from '../ask/readings'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  const kept = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  })
  vi.stubGlobal('HTMLElement', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const asset = `${'a'.repeat(64)}.png`
const over = (more: Partial<TalkEnd> = {}): TalkEnd => ({ at: 39_000, outcome: 'done', ...more })
const turn = (more: Partial<TalkTurn> = {}): TalkTurn => ({
  turn: 't1',
  at: 1000,
  parts: [
    { is: 'asked', text: '哪张更好？' },
    { is: 'did', title: '检查图片' },
    { is: 'did', title: '检查图片' },
    { is: 'said', text: '我选黄昏这张。光从海面来，脸最清楚。' },
  ],
  ended: over(),
  ...more,
})
const card = (id: string, name: string) => ({
  id,
  type: 'image',
  position: { x: 0, y: 0 },
  params: { name, recipe: null, results: [{ asset, width: 512, height: 512 }], current: 0, size: 320 },
})
const ran: ActivityView = {
  id: 'run',
  at: 20_000,
  kind: 'run',
  actor: 'agent:builtin',
  account: 'owner',
  turn: 't1',
  task: '哪张更好？',
  title: '生成',
  outcome: 'done',
  cost: [{ amount: 0.12, currency: 'USD' }],
  targets: [{ id: 'dusk', name: '黄昏' }],
  changes: [{ node: 'dusk', field: 'picture', after: { asset }, still: true }],
}

/** The page of a project whose conversation the kernel has as `kept`. */
async function page(kept: TalkTurn[] | Promise<TalkTurn[]> = [], on: Partial<State> = {}, entries: ActivityView[] = []) {
  const heard = new Map<string, Set<(news: never) => void>>()
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: (news: never) => void) => {
    const all = heard.get(channel) ?? new Set()
    heard.set(channel, all.add(listener))
    return () => void all.delete(listener)
  }) as never)
  vi.spyOn(api, 'agentRecoveries').mockResolvedValue([])
  const learning = vi.spyOn(api, 'agentLearning').mockResolvedValue({ enabled: false, revision: 0, entries: [] })
  const read = vi.spyOn(api, 'agentTalk').mockImplementation(async () => [...(await kept)])
  vi.spyOn(api, 'activity').mockResolvedValue({ entries, more: false, turns: { t1: [{ amount: 0.12, currency: 'USD' }] }, unsaved: false })
  const session = {
    documentId: 'd',
    document: { nodes: {}, edges: {} },
    history: {},
    saved: { state: 'saved' },
    runs: [],
    agents: [],
    asks: [],
    questions: [],
    openRequests: [],
    plugins: { plugins: [] },
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    preferences: defaultPreferences('1'),
    project: { name: '海边灯塔', dir: '/projects/lighthouse' },
    clients: [],
    joins: [],
    llmSpent: [],
    spent: [],
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const agent = { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [] } as never
  store.set({ home: false, agent, agentLine: true, ...on })
  const view = mount(<AskPanel store={store} />)
  await view.settle()
  const tell = (channel: string, news: object) =>
    view.settle(() => {
      for (const listener of heard.get(channel) ?? []) listener(news as never)
    })
  return {
    ...view,
    store,
    read,
    learning,
    says: (now: TalkTurn) => tell('talk', { documentId: 'd', account: 'owner', turn: now } satisfies TalkNews),
    cleared: (left: string[]) => tell('talk', { documentId: 'd', account: 'owner', turn: null, kept: left } satisfies TalkNews),
    overs: (over: QuestionOver) => tell('questionOver', over),
    ends: (entry: ActivityView) => tell('activity', { entry } satisfies ActivityNews),
  }
}

it('shows each word as it is said, its steps folded between', async () => {
  const view = await page()
  const parts = turn().parts
  await view.says({ turn: 't1', at: 1000, parts: [...parts, { is: 'did', title: '读取画布' }, { is: 'said', text: '再看**一眼**' }] })
  for (const words of ['哪张更好？', '检查图片 2 次', '我选黄昏这张。光从海面来，脸最清楚。', '再看一眼'])
    expect(view.text()).toContain(words)
  expect(view.tagged('li')).toEqual([])
  await view.click('检查图片 2 次')
  expect(view.tagged('li')).toHaveLength(2)
})

it('gives a screen reader whole sentences, not what is still being said', async () => {
  const view = await page([turn({ turn: 't0', parts: [] })])
  const parts = [{ is: 'said', text: '先看看' }] as TalkTurn['parts']
  // What is drawn has the words once, and what is read out has them again.
  const times = () => view.text().split('先看看').length - 1
  await view.says({ turn: 't1', at: 2000, parts })
  const midway = times()
  await view.says({ turn: 't1', at: 2000, parts: [...parts, { is: 'did', title: '检查图片' }] })
  expect([midway, times()]).toEqual([1, 2])
})

it.each([
  ['pictures', [true, true], '加了 2 张图'],
  ['a picture and a note', [true, false], '加了 2 张卡片'],
])('counts %s that came as the name of the undo step does', async (_, stills, words) => {
  const changes = stills.map((still, i) => ({
    node: `n${i}`,
    field: 'card',
    after: { value: true },
    ...(still && { still: true as const }),
  }))
  const made: ActivityView = { ...ran, id: 'made', kind: 'tool', title: '添加卡片', effect: 'edit', cost: [], changes }
  const view = await page([turn()], {}, [made])
  expect(view.text()).toContain(`用时 38 秒，${words}`)
})

it('says that pictures are still being made only until they are', async () => {
  const going: ActivityView = { ...ran, outcome: 'running', changes: [] }
  const view = await page([turn()], {}, [going])
  expect(view.text()).toContain('还在生成，做好的会出现在画布上')
  await view.ends(ran)
  expect(view.text()).not.toContain('还在生成')
})

it('says of a picture drawn anew what the undo step says, and that it was undone once its run says so', async () => {
  const changes = [{ node: 'dusk', field: 'picture', before: { asset: 'old.png' }, after: { asset }, still: true as const }]
  const again: ActivityView = { ...ran, changes, targets: [{ id: 'dusk', name: '黄昏' }] }
  const view = await page([turn()], {}, [again])
  expect(view.text()).toContain('重画了 1 张图')
  expect(view.text()).not.toMatch(/已撤销|新图/)
  await view.ends({ ...again, undone: true })
  expect(view.text()).toContain('重画了 1 张图，已撤销')
})

it.each([
  ['drawn anew', { before: { value: true }, after: { value: true } }, '重新生成了 1 项'],
  ['made', { after: { value: true } }, '生成了 1 项'],
])('calls no sound a picture that was %s', async (_, sides, words) => {
  const view = await page([turn()], {}, [{ ...ran, changes: [{ node: 'dusk', field: 'picture', ...sides }] }])
  expect(view.said()).toContain(`明细：花了 US$0.12，用时 38 秒，${words}`)
})

it('does not call it drawn anew where only edit steps ran, whose picture an undo leaves', async () => {
  const sides = { before: { asset: 'old.png' }, after: { asset }, still: true as const }
  const edit: ActivityView = { ...ran, title: EDIT_RUN, changes: [{ node: 'dusk', field: 'picture', ...sides }] }
  const view = await page([turn()], {}, [edit])
  expect(view.said()).toContain('明细：花了 US$0.12，用时 38 秒，出了 1 张新图')
})

it('ends with the picture, what to do with it, and cost, time and changes in one line', async () => {
  const doc = { nodes: { dusk: card('dusk', '黄昏') }, edges: {} } as never
  const like = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true } as never)
  const view = await page([turn({ ended: over({ recommendation: { node: 'dusk', asset } }) })], { doc }, [ran])
  expect(view.text()).toContain('小派推荐')
  expect(view.said()).toContain('明细：花了 US$0.12，用时 38 秒，出了 1 张新图')
  await view.click('用「黄昏」')
  expect(like).toHaveBeenCalled()
  expect(view.store.state.showNode).toBe('dusk')
})

it.each<[string, Partial<State>, ActivityView[]]>([
  ['the card was deleted', {}, [ran]],
  ['活动 was trimmed', {}, []],
])('still reads well when %s', async (_, on, entries) => {
  const view = await page([turn({ ended: over({ recommendation: { node: 'dusk', asset } }) })], on, entries)
  expect(view.text()).toContain('我选黄昏这张')
  expect(view.text()).toContain('图片已移除')
  expect(view.said().filter((name) => name.startsWith('用「') || name === '再来一版')).toEqual([])
})

it.each<[string, Partial<Receipt>, string[]]>([
  ['that reached its cap leads to the cap', { outcome: 'capped' }, ['调整上限']],
  ['that failed can be asked again', { outcome: 'error' }, ['重试']],
  ['that wrote before failing cannot be replayed', { outcome: 'error', wrote: true }, []],
  ['that already spent money cannot be replayed', { outcome: 'error', total: [{ amount: 1, currency: 'USD' }] }, []],
  ['its provider refused the key of leads only to the settings', { outcome: 'error', failure: 'key' }, []],
])('a turn %s', async (_, more, offered) => {
  const counts = { created: 0, changed: 0, generated: 0 }
  const receipt = { turn: 't1', client, label: '', at: 2, reply: '', entries: [], total: [], counts, wrote: false, ...more } as Receipt
  const agent = { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [receipt] } as never
  const view = await page([turn({ ended: over({ outcome: receipt.outcome }) })], { agent })
  expect(view.said().filter((name) => ['调整上限', '重试'].includes(name))).toEqual(offered)
})

it('shows with a question what it pointed at, and points at that again when it is asked again', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't2' })
  const counts = { created: 0, changed: 0, generated: 0 }
  const receipt = {
    turn: 't1',
    client,
    label: '',
    at: 2,
    reply: '',
    entries: [],
    total: [],
    counts,
    wrote: false,
    outcome: 'error',
  } as const
  const agent = { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [receipt] } as never
  const pointed = { page: 'canvas' as const, cards: [{ id: 'gone-since' }], chips: ['已选 3 张'] }
  const parts = [{ is: 'asked' as const, text: '哪张更好？', with: pointed.chips }]
  const steer = { turn: 't1', text: '参考这张' }
  const failed = turn({ parts, pointed, ended: over({ outcome: 'error' }) })
  const view = await page([failed], { agent, agentPrompts: [steer], agentDraft: '换个说法' })
  expect(view.text()).toContain('已选 3 张')
  await view.click('重试')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('哪张更好？', undefined, undefined, pointed)
  await view.says(turn({ parts, ended: failed.ended! }))
  expect(view.said()).not.toContain('重试')
  await view.click('放回输入框')
  expect(view.store.state.agentDraft).toBe('换个说法\n哪张更好？')
  expect(prompt).toHaveBeenCalledOnce()
})

it('follows what the person decides about the film after the turn, without a new one', async () => {
  const message = '请核对片尾黑场'
  const view = await page([turn({ ended: over({ outcome: 'unverified', message, exportId: 'film' }) })])
  expect(view.text()).toContain(message)
  expect(view.text()).toContain('未通过验收')
  expect(view.said()).toContain('成片记录不可用')
  const receipt = { turn: 't1', client, outcome: 'done', entries: [], total: [], exportId: 'film' } as never
  await view.settle(() => view.store.set({ agent: { ...view.store.state.agent!, receipts: [receipt] } }))
  expect(view.text()).not.toMatch(/请核对片尾黑场|未通过验收/)
})

it('says of a check before the last turn, or from before a restart, that it is how things stood then', async () => {
  const message = '请核对片尾黑场'
  const checked = turn({ ended: over({ outcome: 'unverified', message }) })
  const receipt = { turn: 't1', client, outcome: 'unverified', message, entries: [], total: [] }
  const agent = { providers: [{ loggedIn: 'api_key' }], running: [], receipts: [receipt] } as never
  const past = [
    (await page([checked], { agent })).text(),
    (await page([checked])).text(),
    (await page([checked, turn({ turn: 't2' })], { agent })).text(),
  ].map((text) => [text.includes(message), text.includes('这是当时的结果，之后可能变了')])
  expect(past).toEqual([
    [true, false],
    [true, true],
    [true, true],
  ])
})

it('says what the kernel does of it, and takes what is said next, when the conversation cannot be read', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const view = await page(Promise.reject(new KernelError('unavailable', '清空对话后可以重新开始')))
  expect(view.text()).toContain('清空对话后可以重新开始')
  await view.says(turn())
  expect(view.text()).toContain('我选黄昏这张')
})

it('keeps what was said while the conversation was being read', async () => {
  const kept = Promise.withResolvers<TalkTurn[]>()
  const view = await page(kept.promise)
  await view.says(turn())
  await view.settle(() => kept.resolve([turn({ turn: 't0', parts: [{ is: 'asked', text: '更早的话' }] }), turn({ parts: [] })]))
  expect(view.text()).toContain('更早的话')
  expect(view.text()).toContain('我选黄昏这张')
})

it('drops what another window cleared', async () => {
  const view = await page([turn()])
  view.read.mockResolvedValue([])
  await view.cleared([])
  expect(view.text()).not.toContain('我选黄昏这张')
})

it('clears the conversation only once confirmed', async () => {
  const clear = vi.spyOn(api, 'agentNew').mockResolvedValue(undefined as never)
  const view = await page([turn()])
  vi.spyOn(api, 'agentState').mockResolvedValue(view.store.state.agent!)
  await view.click('更多')
  await view.click('清空对话')
  expect(clear).not.toHaveBeenCalled()
  await view.click('清空')
  expect(clear).toHaveBeenCalledOnce()
})

it.each([
  ['a line for 8 seconds and then only the mark', true, '我选黄昏这张。'],
  ['only the mark where it is not to speak unasked', false, ''],
] as const)('finished while it is closed, shows %s, and never opens', async (_, agentSpeaks, line) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const view = await page([], { agentLine: false })
  await view.settle(() => view.store.set({ preferences: { ...view.store.state.preferences, agentSpeaks } }))
  const { ended: _ended, ...running } = turn()
  await view.says(running)
  expect(view.store.state.unread).toBe(false)
  await view.says(turn())
  expect(view.text()).toBe(line)
  await view.settle(() => void vi.advanceTimersByTime(8000))
  expect([view.text(), view.store.state.unread, view.store.state.agentLine, view.focused()]).toEqual(['', true, false, undefined])
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.store.state.unread).toBe(false)
})

const suggestion = { id: 'aspect-landscape', text: '偏爱横版画面', count: 5 }
const pending = learningStateSchema.parse({ enabled: true, revision: 7, entries: [], suggestions: [suggestion] })
const resolved = learningStateSchema.parse({ enabled: true, revision: 8, entries: [] })

it('asks privately once, beside the original turn, and remembers only after an explicit choice', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'unexpected' })
  const learned = Promise.withResolvers<LearningState>()
  const write = vi.spyOn(api, 'agentLearn').mockReturnValue(learned.promise)
  const view = await page([turn()], { agentLine: false })
  view.learning.mockResolvedValue(pending)
  expect(view.learning).not.toHaveBeenCalled()
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.focused()).toBe('对小派说')
  await view.type('对小派说', '别动这段草稿')
  const next = turn({ turn: 't2', at: 48_000, parts: [{ is: 'said', text: '这是下一轮。' }] })
  await view.says({ turn: next.turn, at: next.at, parts: [{ is: 'said', text: '这是' }] })
  expect(view.learning).toHaveBeenCalledExactlyOnceWith('d')
  await view.says(next)
  expect(view.learning).toHaveBeenCalledTimes(2)
  expect(view.text()).toMatch(/偏爱横版画面.*要我记住吗？.*这是下一轮/)
  expect(view.said().filter((s) => s === '记住')).toHaveLength(1)
  expect(view.store.state.talk?.turns).toEqual([turn(), next])
  await view.click('仅此项目')
  expect(write).not.toHaveBeenCalled()
  await view.click('记住')
  await view.click('不记')
  expect(write).toHaveBeenCalledExactlyOnceWith('d', 7, { op: 'accept', id: suggestion.id, scope: 'project' })
  expect(view.text()).not.toContain('已保存为项目记忆')
  const entry = {
    kind: 'memory',
    scope: 'project',
    text: suggestion.text,
    id: '572c375d-d4f5-4e15-956b-037aee728408',
    source: 'user',
    via: 'suggestion',
    updatedAt: 50_000,
  }
  await view.settle(() => learned.resolve(learningStateSchema.parse({ ...resolved, entries: [entry] })))
  expect(view.text()).toContain('已保存为项目记忆')
  expect(view.said()).not.toContain('不记')
  expect(view.valueOf('对小派说')).toBe('别动这段草稿')
  expect(prompt).not.toHaveBeenCalled()
})

it('keeps a rejected preference out of the conversation after reopening, without answering a model question', async () => {
  const write = vi.spyOn(api, 'agentLearn').mockResolvedValue(resolved)
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const view = await page([], { agentLine: false })
  view.learning.mockResolvedValueOnce(pending).mockResolvedValue(resolved)
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.text()).toContain('5 次')
  await view.click('不记')
  expect(write).toHaveBeenCalledExactlyOnceWith('d', 7, { op: 'dismiss', id: suggestion.id })
  expect(answer).not.toHaveBeenCalled()
  await view.settle(() => view.store.set({ agentLine: false }))
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.learning).toHaveBeenCalledTimes(2)
  expect(view.text()).not.toContain(suggestion.text)
})

it('leaves an unanswered proposal in settings without asking it again or treating a closed conversation as a decision', async () => {
  const write = vi.spyOn(api, 'agentLearn').mockResolvedValue(resolved)
  const view = await page([], { agentLine: false })
  view.learning.mockResolvedValue(pending)
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.said()).toContain('记住')
  await view.settle(() => view.store.set({ agentLine: false }))
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.said()).not.toContain('记住')
  view.show(<Agent store={view.store} />)
  await view.settle()
  expect(view.text()).toContain(suggestion.text)
  expect(view.said()).toContain('不记')
  expect(write).not.toHaveBeenCalled()
})

it('refreshes the open notebook when a local note ends without a task receipt', async () => {
  const view = await page([], { agentLine: false })
  view.show(
    <>
      <AskPanel store={view.store} />
      <Agent store={view.store} />
    </>,
  )
  await view.settle()
  const entry = {
    id: '320761e9-3afe-4545-8f8a-56d86b76eeff',
    kind: 'memory',
    scope: 'personal',
    text: '不要紫色调',
    source: 'user',
    via: 'chat',
    updatedAt: 50_000,
  }
  view.learning.mockResolvedValue(learningStateSchema.parse({ enabled: false, revision: 1, entries: [entry] }))
  await view.says(
    turn({
      parts: [
        { is: 'asked', text: '记住，不要紫色调' },
        { is: 'said', text: '已记为个人偏好。' },
      ],
    }),
  )
  expect(view.text()).toContain('不要紫色调你在对话中说的')
  expect(view.text()).toContain('个人（跨项目）')
})

it('retires a pending question in both open views as soon as this project opts out', async () => {
  const write = vi.spyOn(api, 'agentLearn').mockResolvedValue({ ...resolved, enabled: false })
  const view = await page([], { agentLine: false })
  view.learning.mockResolvedValue(pending)
  view.show(
    <>
      <AskPanel store={view.store} />
      <Agent store={view.store} />
    </>,
  )
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.said().filter((label) => label === '记住')).toHaveLength(2)
  await view.click('在此项目使用记忆与技能')
  expect(write).toHaveBeenCalledExactlyOnceWith('d', 7, { op: 'enable', enabled: false })
  expect(view.text()).not.toContain(suggestion.text)
  expect(view.said()).not.toContain('记住')
})

it.each([
  ['a conflict', new KernelError('conflict', '偏好已更新'), '偏好已更新'],
  ['a lost reply', new Error('Failed to fetch'), '未收到保存结果'],
] as const)('rereads a retired suggestion after %s without replaying the decision', async (_, reason, message) => {
  const write = vi.spyOn(api, 'agentLearn').mockRejectedValue(reason)
  const view = await page([], { agentLine: false })
  view.learning.mockResolvedValueOnce(pending).mockResolvedValue(resolved)
  await view.settle(() => view.store.set({ openAgent: true }))
  await view.click('记住')
  expect(write).toHaveBeenCalledExactlyOnceWith('d', 7, { op: 'accept', id: suggestion.id, scope: 'personal' })
  expect(view.text()).toContain(message)
  expect(view.text()).not.toContain(suggestion.text)
  expect(view.said()).not.toContain('记住')
})

it('does not write or ask from a read-only notebook, then unlocks on an in-place retry at the same revision', async () => {
  const write = vi.spyOn(api, 'agentLearn').mockResolvedValue(resolved)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'note', remembered: true })
  const view = await page([], { agentLine: false })
  view.learning.mockResolvedValueOnce({ ...pending, warning: '迁移失败，请先备份' }).mockResolvedValue(pending)
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.text()).toContain('记忆与技能暂时只读')
  expect(view.text()).not.toContain(suggestion.text)
  await view.type('对小派说', '记住，分镜用铅笔稿')
  await view.press('对小派说', 'Enter')
  expect(prompt).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  await view.click('重新读取记忆')
  expect(view.text()).not.toContain('迁移失败')
  expect(view.text()).toContain(suggestion.text)
  await view.click('不记')
  expect(write).toHaveBeenCalledExactlyOnceWith('d', 7, { op: 'dismiss', id: suggestion.id })
})

it.each([
  ['disabled', { ...pending, enabled: false }],
  ['limited to project memory', { ...pending, projectOnly: true }],
] as const)('retires pending reads offline and ignores suggestions while %s and after losing edit access', async (_, limited) => {
  const first = Promise.withResolvers<LearningState>()
  const last = Promise.withResolvers<LearningState>()
  const view = await page([], { agentLine: false })
  view.learning.mockReturnValueOnce(first.promise).mockResolvedValueOnce(limited).mockReturnValueOnce(last.promise)
  await view.settle(() => view.store.set({ openAgent: true }))
  await view.settle(() => view.store.set({ online: false }))
  await view.settle(() => view.store.set({ online: true }))
  await view.settle(() => first.resolve(pending))
  expect(view.text()).not.toContain(suggestion.text)
  await view.settle(() => void window.dispatchEvent(new Event('focus')))
  expect(view.learning).toHaveBeenCalledTimes(3)
  await view.settle(() => view.store.set({ principal: { ...view.store.state.principal, scopes: ['view'] } }))
  await view.settle(() => last.resolve(pending))
  await view.settle(() => void window.dispatchEvent(new Event('focus')))
  expect(view.learning).toHaveBeenCalledTimes(3)
  expect(view.said()).not.toContain('记住')
})

it('can reread suggestions after an error without interrupting the draft or showing a different device’s reply', async () => {
  const late = Promise.withResolvers<LearningState>()
  const principal: Session['principal'] = { id: 'here', name: '本机', kind: 'device', scopes: ['edit'], account: 'me' }
  const view = await page([], { principal, agentLine: false })
  view.learning
    .mockReturnValueOnce(late.promise)
    .mockRejectedValueOnce(new KernelError('unavailable', '暂时无法读取'))
    .mockResolvedValue(resolved)
  await view.settle(() => view.store.set({ openAgent: true }))
  await view.settle(() => view.store.set({ principal: { ...principal, id: 'another' } }))
  await view.settle(() => view.store.set({ openAgent: true }))
  await view.type('对小派说', '还没发')
  await view.settle(() => late.resolve(pending))
  expect(view.text()).toContain('暂时无法读取')
  expect(view.text()).not.toContain(suggestion.text)
  await view.click('重新读取记忆')
  expect(view.text()).not.toContain('暂时无法读取')
  expect(view.valueOf('对小派说')).toBe('还没发')
})

it('brings up a picture that failed twice in a row once, and not at the third time', async () => {
  const view = await page([], { agentLine: false })
  const fails = (id: string): ActivityView => ({ ...ran, id, actor: 'user', outcome: 'failed', reason: '显存不足' })
  const lines: (string | undefined)[] = []
  for (const id of ['r1', 'r2', 'r3']) {
    await view.settle(() => view.store.set({ peek: null }))
    await view.ends(fails(id))
    lines.push(view.store.state.peek?.text)
  }
  expect(lines).toEqual([undefined, '「黄昏」连着两次没有做成。', undefined])
  expect(view.store.state.agentLine).toBe(false)
  await view.settle(() => view.store.set({ openAgent: true }))
  expect(view.said()).toContain('让小派看看')
})

it('takes back what it said of a failing picture once that succeeds', async () => {
  const view = await page([])
  for (const id of ['r1', 'r2']) await view.ends({ ...ran, id, actor: 'user', outcome: 'failed', reason: '显存不足' })
  const before = view.store.state.nudges.length
  await view.ends({ ...ran, id: 'r3', actor: 'user' })
  expect([before, view.store.state.nudges.length]).toEqual([1, 0])
})

it('marks what ended while the page was offline', async () => {
  const { ended: _, ...running } = turn()
  const kept = [running]
  const view = await page(kept, { agentLine: false })
  await view.settle(() => view.store.set({ online: false }))
  kept[0] = turn()
  await view.settle(() => view.store.set({ online: true }))
  expect([view.store.state.unread, view.store.state.peek?.text]).toEqual([true, '我选黄昏这张。'])
})

it('brings up a budget nearly used once, not with each further cent', async () => {
  const view = await page([])
  const budget = { amount: 10, currency: 'USD' }
  await view.settle(() => view.store.set({ preferences: { ...view.store.state.preferences, budget } }))
  for (const amount of [8, 9.1, 9.2]) await view.settle(() => view.store.set({ spent: [{ amount, currency: 'USD' }] }))
  expect(view.store.state.nudges).toHaveLength(1)
  expect(view.said()).toContain('调整预算')
})

/** 小派 and Codex each want something. */
async function wanted() {
  const asked = await askedQuestions((message) => expect.fail(message))
  try {
    for (const [who, agent, title] of [
      ['agent:builtin\nwindow', '小派', '删除'],
      ['external:codex', 'Codex', '移动'],
    ] as const) {
      const price = { cost: [], unpriced: [], hourly: [] }
      const more = { gives: [], facts: [], terms: [], cards: {}, irreversible: false, call: '', digest: title }
      const line = { title, effect: 'edit' as const, modes: ['review' as const], price, ...more }
      await asked.questions.rule({ who, turn: 't1', agent, account: 'owner', joins: false, line, as: () => title })
    }
    return asked.questions.pending()
  } finally {
    await asked.close()
  }
}

it('asks in the conversation with the buttons of the sheet, which external agents keep', async () => {
  const questions = await wanted()
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const view = await page([turn()], { questions })
  expect(view.text()).toContain('小派想删除')
  expect(view.text()).not.toContain('Codex')
  await view.click('拒绝')
  expect(answer).toHaveBeenCalledExactlyOnceWith(questions[0]!.id, expect.objectContaining({ yes: {} }))
  view.show(<QuestionSheet store={view.store} />)
  await view.settle(() => view.store.set({ question: questions[1]!.id }))
  expect(view.text()).toContain('Codex 想移动')
})

/** What 小派 wants, to delete and to move. */
async function two() {
  const [one] = await wanted()
  return [{ ...one!, lines: [one!.lines[0]!, { ...one!.lines[0]!, id: 'move', title: '移动', as: 'move' }] }]
}

it.each(['closed', 'reloaded'])('leaves out what was struck from a question after the conversation was %s', async (how) => {
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const questions = await two()
  let view = await page([], { questions })
  await view.click('删除')
  await view.settle(() => view.store.set({ agentLine: false }))
  if (how === 'reloaded') view = await page([], { questions, readings: savedReadings() })
  await view.settle(() => view.store.set({ agentLine: true }))
  await view.click('允许移动')
  const [deletes, moves] = questions[0]!.lines
  expect(answer).toHaveBeenCalledExactlyOnceWith(questions[0]!.id, { yes: { move: moves!.as }, no: [deletes!.id] })
})

it('says that a question was answered in another window', async () => {
  const [question] = await wanted()
  const notice = vi.spyOn(notices, 'toast').mockReturnValue(1)
  const view = await page([turn()], { questions: [question!] })
  await view.overs({ id: question!.id, account: 'owner', agent: '小派', how: 'yes' })
  await view.settle(() => view.store.set({ questions: [] }))
  expect(notice).toHaveBeenCalledExactlyOnceWith('已在另一个窗口回答')
})

it('says 等你 on its button while a question waits in the closed conversation, and leads there at one press', async () => {
  const questions = await wanted()
  const view = await page([turn()], { agentLine: false, questions: questions.slice(1) })
  view.show(<Header store={view.store} />)
  const before = view.text()
  await view.settle(() => view.store.set({ questions }))
  expect([before.includes('等你'), view.text().includes('等你')]).toEqual([false, true])
  await view.click('等你决定，问小派')
  expect(view.store.state.openAgent).toBe(true)
})

it.each<[string, Partial<State>, string]>([
  [
    'a selected picture',
    { doc: { nodes: { dusk: card('dusk', '黄昏') }, edges: {} } as never, selected: new Set(['dusk']) },
    '给「黄昏」换三种光线',
  ],
  ['an empty canvas', {}, '画一张海边的灯塔，黄昏'],
  ['an empty script', { workspace: 'script' }, '写一部 30 秒短片的剧本'],
])('with nothing said yet, offers what fits %s, which it writes but does not send', async (_, on, words) => {
  const prompt = vi.spyOn(api, 'agentPrompt')
  const view = await page([], on)
  await view.click(words)
  expect(view.valueOf('对小派说')).toBe(words)
  expect(prompt).not.toHaveBeenCalled()
  await view.says(turn())
  expect(view.said()).not.toContain(words)
})

it('keeps the answers to a question out of what scrolls', async () => {
  const view = await page([turn()], { questions: await two() })
  expect(view.saidIn('talk')).toContain('检查图片 2 次')
  expect(view.saidIn('talk')).not.toContain('拒绝')
  expect(view.saidIn('talk-foot')).toEqual(['拒绝', '同意 2 项'])
})

it.each([
  ['先不做，发送', 'as what to do instead, with a no to all', () => ({})],
  [
    '同意 2 项',
    'beside a yes to what is ticked',
    (lines: AgentQuestion['lines']) => Object.fromEntries(lines.map(({ id, as }) => [id, as])),
  ],
])('by 「%s」 takes what is written while a question waits %s, and keeps it until the kernel has it', async (button, _, agreed) => {
  const questions = await two()
  const { id, lines } = questions[0]!
  const answer = vi
    .spyOn(api, 'answerQuestion')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(undefined as never)
  const prompt = vi.spyOn(api, 'agentPrompt')
  const view = await page([turn()], { questions })
  await view.type('对小派说', '改成夜景')
  await view.click(button)
  expect(view.valueOf('对小派说')).toBe('改成夜景')
  await view.click(button)
  const yes = agreed(lines)
  const no = lines.flatMap(({ id }) => (id in yes ? [] : [id]))
  expect(answer).toHaveBeenLastCalledWith(id, { yes, no, word: '改成夜景' })
  expect(view.valueOf('对小派说')).toBe('')
  expect(prompt).not.toHaveBeenCalled()
})

it('has one bright button while a question waits: the one that allows', async () => {
  const view = await page([turn()], { questions: await two() })
  await view.type('对小派说', '改成夜景')
  const bright = view.tagged('button').filter((button) => button.class?.split(' ').includes('primary'))
  expect(bright).toHaveLength(1)
  expect(view.saidIn('talk-foot')).toContain('同意 2 项')
  expect(view.saidIn('primary')).toEqual(['同意 2 项'])
})

it('says why it cannot be allowed while the words are too many, until they fit', async () => {
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const view = await page([turn()], { questions: await two() })
  await view.type('对小派说', '夜'.repeat(503))
  const why = '和回答一起发送的文字最多 500 字，请缩短 3 个字'
  const long = view.text().includes(why)
  await view.click('同意 2 项')
  expect([long, answer.mock.calls.length]).toEqual([true, 0])
  await view.type('对小派说', '夜'.repeat(500))
  expect(view.text()).not.toContain('请缩短')
  await view.click('同意 2 项')
  expect(answer).toHaveBeenCalledOnce()
})

it('lets go of a recalled prompt once it was sent as an answer', async () => {
  vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const view = await page([turn()], { questions: await two(), agentPrompts: [{ turn: 't0', text: '改成夜景' }] })
  await view.press('对小派说', 'ArrowUp')
  await view.click('先不做，发送')
  expect(view.valueOf('对小派说')).toBe('')
})

it('never uses a direct memory as an answer to a pending approval', async () => {
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'note', remembered: true })
  const view = await page([turn()], { questions: await two() })
  const words = '记住，天空不要太亮'
  await view.type('对小派说', words)
  await view.press('对小派说', 'Enter')
  expect(prompt).toHaveBeenCalledExactlyOnceWith(words)
  expect(answer).not.toHaveBeenCalled()
  await view.type('对小派说', '记住，保留环境声')
  await view.click('同意 2 项')
  expect(answer).toHaveBeenCalledOnce()
  expect(answer.mock.lastCall?.[1]).not.toHaveProperty('word')
  expect(view.valueOf('对小派说')).toBe('记住，保留环境声')
})

it('says no to nothing unseen: a draft left in the line is no part of a yes while nobody is logged in', async () => {
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const agent = { providers: [{ loggedIn: null }], running: [], receipts: [] } as never
  const view = await page([turn()], { questions: await two(), agent, agentDraft: '改成夜景' })
  await view.click('同意 2 项')
  expect(answer.mock.lastCall?.[1]).not.toHaveProperty('word')
})

it.each([
  ['does nothing to a question of what cannot be undone', true, 0],
  ['says no to any other, never yes', false, 1],
])('Enter in the line %s', async (_, irreversible, answers) => {
  const answer = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined as never)
  const [question] = await two()
  const lines = question!.lines.map((line) => ({ ...line, irreversible }))
  const view = await page([turn()], { questions: [{ ...question!, lines }] })
  await view.type('对小派说', '改成夜景')
  await view.press('对小派说', 'Enter')
  expect(answer.mock.calls.map(([, { yes }]) => yes)).toEqual(Array(answers).fill({}))
})

const usd = { amount: 0, currency: 'USD' }
const working = { turn: 't1', client: 'other', status: '读取画布', spent: [], model: { spent: usd, cap: usd } }

it('shows in every window of the person that a cut waits to be confirmed, and in which', async () => {
  const running = [{ ...working, desk: { pending: 'cut' } }]
  const agent = { providers: [{ loggedIn: 'api_key' }], running, receipts: [] } as never
  const { ended: _ended, ...live } = turn()
  const view = await page([live], { agent })
  expect(view.text()).toContain('在另一个窗口等你确认剪辑')
  await view.settle(() => view.store.set({ agentLine: false }))
  view.show(<Header store={view.store} />)
  expect(view.text()).toContain('等你')
})

it('has 停止 beside its button while the page folded the conversation off what 小派 edits', async () => {
  const stop = vi.spyOn(api, 'stopAgent').mockResolvedValue(undefined as never)
  const mine = { ...working, client }
  const agent = { providers: [], running: [mine], receipts: [] } as never
  const view = await page([], { agentLine: false, agentAside: 't1', agent })
  view.show(<Header store={view.store} />)
  await view.click('停止小派')
  expect(stop).toHaveBeenCalledExactlyOnceWith('t1')
})

it('says 在做 on its button while 小派 works for the person in any window and the conversation is closed', async () => {
  const view = await page([], { agentLine: false })
  view.show(<Header store={view.store} />)
  expect(view.text()).toContain('问小派')
  await view.settle(() => view.store.set({ agent: { providers: [], running: [working], receipts: [] } as never }))
  expect(view.text()).toContain('在做')
})

it('leads from a film that failed its check to the cut it came from', async () => {
  const cut = emptyCut('copy', '归航')
  const still = { name: '归航', kind: 'image' as const, asset }
  const video = { name: '归航', kind: 'video' as const, asset: `${'b'.repeat(64)}.mp4`, width: 1280, height: 720, duration: 2 }
  const record = {
    id: 'film',
    cutId: 'copy',
    created: 1,
    name: '归航',
    frames: 48,
    fps: 24,
    audio: false,
    black: [],
    stills: [still, still, still],
    video,
  }
  const episode = { ...emptyEpisode('sea', '第 2 集'), cuts: [emptyCut('original', '归航'), cut], exports: [record] }
  const base = readFilm({}).film
  const { put } = filmEdit(base, { ...base, episodes: [...base.episodes, episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, params, position: { x: 0, y: 0 } }]))
  const view = await page([turn({ ended: over({ outcome: 'unverified', exportId: 'film' }) })], { doc: { nodes, edges: {} } as never })
  await view.click('去剪辑查看')
  expect(view.store.state).toMatchObject({ workspace: 'edit', opened: { episode: 'sea', cuts: { sea: 'copy' } } })
})
