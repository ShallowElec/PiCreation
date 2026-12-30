import type { Receipt } from '@picreation/kernel/shared/agent'
import { CANCELLED, type ActivityNews, type ActivityPage, type ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import type { CreationProgress, CreationSnapshot } from '@picreation/kernel/shared/creation'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type FilmExport } from '@picreation/kernel/shared/film'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { askedQuestions } from '@picreation/kernel/testing'
import { inPlaceOf, modeShown } from '@picreation/kernel/shared/agentMode'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { backgroundEntry } from '@picreation/kernel/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { ExportRecord } from '../film/ExportDialog'
import { CANVAS, placeAt } from '../places/places'
import { NO_FOCUS, Store, type State } from '../store'
import { AgentsFrame, AgentsSlot } from './AtWork'
import { ProgressClock } from './Progress'
import { PromptLine } from './PromptLine'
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
    agent: {
      providers: [],
      running: [],
      receipts: receipt
        ? [{ turn: 't1', client, counts: { created: 0, changed: 0, generated: 0 }, total: [], entries: [], ...receipt }]
        : [],
    } as never,
    ...on,
  })
  const scene = (open: boolean) => (
    <ProgressClock store={store}>
      <AgentsFrame store={store}>
        <AgentsSlot />
      </AgentsFrame>
      <PromptLine store={store} open={open} close={() => undefined} field={{ current: null }} />
      <ExportRecord store={store} />
    </ProgressClock>
  )
  const view = mount(scene(false))
  Object.assign(document, { hasFocus: () => true })
  await view.settle(() => hear({ entry: over }))
  return { ...view, store, isOpen: () => view.text().includes('每一步'), openPrompt: () => view.show(scene(true)) }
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
  ['stays closed while another prompt is being submitted', false, THREE, {}, { agentSending: Symbol() }],
  [
    'stays closed for an earlier prompt after a newer one was acknowledged',
    false,
    THREE,
    {},
    {
      agentPrompts: [
        { turn: 't2', text: '继续' },
        { turn: 't1', text: '换成夜景' },
      ],
    },
  ],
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
  expect(view.said()).not.toContain('创作进度')
  await view.click('任务结果：Agent 本轮结束')
  for (const words of ['换成夜景', 'Agent 说：挪开了一点', '操作完成1 项']) expect(view.text()).toContain(words)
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

async function expired(end: Partial<ActivityView>, receipt: Partial<Receipt>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const view = await ended([], end, {}, { outcome: 'done', ...receipt })
  await view.settle(() => void vi.advanceTimersByTime(MARK_MS + 1))
  expect(marks(view)).toEqual([])
  const agent = view.store.state.agent!
  await view.settle(() =>
    view.store.set({
      agent: {
        ...agent,
        providers: [{ id: 'p', name: 'P', auth: ['api_key'], billing: 'metered', loggedIn: 'api_key', models: [], latest: null }],
      },
    }),
  )
  view.openPrompt()
  return view
}

it('reopens an expired private reply from the latest turn and from its recalled prompt without resending', async () => {
  const prompt = vi.spyOn(api, 'agentPrompt').mockClear()
  const view = await expired({ task: '私人对话' }, { reply: '建议用**铜铃**。' })
  await view.click('查看上轮回复')
  expect(view.text()).toContain('Agent 说：建议用铜铃。')
  await view.click('关闭任务结果')
  await view.settle(() =>
    view.store.set({ agentPrompts: [{ turn: 't2', text: '新问题' }, ...view.store.state.agentPrompts], agentDraft: '还没写完' }),
  )
  await view.press('让 Agent 做', 'ArrowUp')
  expect(view.said()).not.toContain('查看回复')
  await view.press('让 Agent 做', 'ArrowUp')
  expect(view.valueOf('让 Agent 做')).toBe('换成夜景')
  await view.click('查看回复')
  expect(view.text()).toContain('Agent 说：建议用铜铃。')
  expect(view.store.state.agentDraft).toBe('还没写完')
  expect(view.store.state.results[0]?.end.said).toBeUndefined()
  expect(prompt).not.toHaveBeenCalled()
  await view.click('关闭任务结果')
  await view.settle(() => view.store.set({ agent: { ...view.store.state.agent!, receipts: [] } }))
  expect(view.said()).not.toContain('查看回复')
})

it.each<[string, Partial<ActivityView>, Partial<Receipt>]>([
  ['a public reply', { said: '公开内容' }, { reply: '公开内容' }],
  ['a different page', {}, { client: 'elsewhere', reply: '其他页面的回复' }],
  ['a different turn', {}, { turn: 't2', reply: '不同轮次的回复' }],
  ['an external task', { actor: 'external:other' }, { reply: '小派的回复' }],
])('does not revive an expired mark for %s in the prompt line', async (_, end, receipt) => {
  const view = await expired(end, receipt)
  expect(view.said()).not.toContain('查看上轮回复')
  await view.press('让 Agent 做', 'ArrowUp')
  expect(view.said()).not.toContain('查看回复')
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

const warning = '本轮未使用记忆与技能。请在「设置 › Agent」检查本机记录。'

it('shows the private reply when its receipt arrives and never keeps it in the activity entry', async () => {
  const reply = '记住了**铜铃**。\n\n| 声音 | 来源 |\n| --- | --- |\n| `叮` | 船头 |'
  const view = await ended([wrote('a')], { task: '私人对话' }, {}, { outcome: 'done', reply, warning })
  const agent = view.store.state.agent!
  await view.settle(() => view.store.set({ agent: { ...agent, receipts: [] } }))
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).not.toContain('铜铃')
  await view.settle(() => view.store.set({ agent }))
  expect(view.text()).toContain('Agent 说：记住了铜铃。')
  expect(view.text()).toContain('声音来源叮船头')
  expect(view.tagged('td')).toHaveLength(2)
  expect(view.text()).toContain(warning)
  await view.settle(() => view.store.set({ agent: { ...agent, receipts: [] } }))
  expect(view.text()).not.toContain('铜铃')
  expect(view.tagged('table')).toHaveLength(0)
  expect(view.store.state.results[0]?.end.said).toBeUndefined()
})

it.each(['done', 'unverified'] as const)('does not display a private %s reply from another page of this account', async (outcome) => {
  const view = await ended(
    [picture],
    { task: '私人对话' },
    {},
    { client: 'elsewhere', outcome, reply: '私人正文', assessment: '私人评价', warning },
  )
  expect(view.isOpen()).toBe(true)
  expect(view.text()).not.toMatch(/私人正文|私人评价|本轮未使用记忆/)
})

it('shows the reviewed choice once as an action and gives the full assessment without repeating the summary', async () => {
  const asset = `${'a'.repeat(64)}.png`
  const params = { name: '临海 · 2', recipe: null, results: [{ asset, width: 512, height: 512 }], current: 0, size: 320 }
  const a = { id: 'a', type: 'image', position: { x: 0, y: 0 }, params }
  const reason = '金光从灯室射出，地平线仍是冷蓝色。'
  const assessment = `已用本机 \`moss_image_sft_int8_convrot\` 生成水彩画。我推荐**《临海 · 2》**。\n\n${reason}`
  const said = `已生成 1 个结果（512×512）。推荐「临海 · 2」。\n模型回复（已收到预览）：${assessment}`
  const view = await ended(
    [picture],
    { said },
    { doc: { nodes: { a }, edges: {} } },
    { client, outcome: 'done', reply: said, assessment, recommendation: { node: 'a', asset }, warning },
  )
  expect(view.text()).toContain(warning)
  expect(view.said()).toContain('查看推荐「临海 · 2」')
  expect(view.text().match(/推荐「临海 · 2」/g)).toHaveLength(1)
  expect(view.text()).toContain('操作完成1 项')
  expect(view.text()).not.toMatch(/已生成 1 个结果|模型回复/)
  expect(view.text()).toContain(`Agent 说：已用本机 moss_image_sft_int8_convrot 生成水彩画。我推荐《临海 · 2》。\n\n${reason}`)
})

it('formats Chinese inline text but leaves code contents, unmatched markers, HTML and link targets inert', async () => {
  const raw = '<img src=x>![图](https://example.org/p.png) [打开](javascript:alert(1)) **未闭合'
  const view = await ended([], { said: `选**灯塔**，保留\`**原文**\`。\n${raw}` })
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain(`Agent 说：选灯塔，保留**原文**。\n${raw}`)
  expect(view.tagged('strong')).toHaveLength(1)
  expect(view.tagged('code')).toHaveLength(1)
  expect(view.tagged('img')).toEqual([])
  expect(view.links()).toEqual([])
})

it('shows a film review as rows and leaves ordinary pipes before and after it alone', async () => {
  const said = '甲 | 乙\n\n| 镜头 | 对照 |\n| :--- | --- |\n| 7｜00:25 | **湿窗台** |\n| 8｜00:30 | 灯下\\|白羽 |\n保留 | 原文'
  const view = await ended([], { said })
  await view.click('任务结果：Agent 本轮结束')
  expect(view.tagged('th')).toHaveLength(2)
  expect(view.tagged('td')).toHaveLength(4)
  expect(view.text()).toContain('镜头对照7｜00:25湿窗台8｜00:30灯下|白羽')
  expect(view.text()).toContain('甲 | 乙')
  expect(view.text()).toContain('保留 | 原文')
})

it.each([
  ['```markdown', '```'],
  ['  ~~~~md', '  ~~~~~'],
])('keeps examples inside %s literal and formats the review after the fence', async (open, close) => {
  const table = '| 镜头 | 对照 |\n| --- | --- |\n| **7** | `窗台` |'
  const example = `${open}\n~~~\n${table}\n[成片](picreation://asset/${'a'.repeat(64)}.mp4)\n${close}`
  const view = await ended([], { said: `${example}\n${table}` })
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain(example)
  expect(view.tagged('table')).toHaveLength(1)
  expect(view.text()).toContain('镜头对照7窗台')
})

it('keeps the rest of an unfinished code example literal even without a table', async () => {
  const example = '````\n```\n**原文**与`示例`'
  const view = await ended([], { said: `**示范**\n${example}` })
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain(`Agent 说：示范\n${example}`)
})

it('shows only the asset label without turning the reply into an action or rewriting code and ordinary brackets', async () => {
  const link = `[《蓝信》（MP4）](picreation://asset/${'a'.repeat(64)}.mp4)`
  const raw = '[版本](原版) [说明](https://example.org/) [片段](picreation://asset/bad.mp4)'
  const view = await ended([], { said: `${link} 已导出。${raw}\n\`${link}\`` })
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain(`Agent 说：《蓝信》（MP4） 已导出。${raw}\n${link}`)
  expect(view.links()).toEqual([])
  expect(view.tagged('img')).toEqual([])
})

it.each([
  ['another turn', 'agent:a', 't2'],
  ['an external agent', 'external:codex', 't1'],
] as const)('keeps the recorded words instead of a review from %s', async (_, actor, turn) => {
  const said = '画面内容尚未核验。'
  const view = await ended([{ ...picture, actor }], { actor, said }, {}, { turn, outcome: 'done', assessment: '灯塔清晰。' })
  expect(view.text()).toContain(said)
  expect(view.text()).not.toContain('灯塔清晰。')
})

it('lets the person inspect the generated picture when the model could not verify its contents', async () => {
  const view = await ended([picture], { said: '已生成 1 个结果。当前模型不支持看图，画面内容尚未核验。' }, { workspace: 'script' })
  expect(view.text()).toContain('画面内容尚未核验')
  expect(view.store.state.workspace).toBe('script')
  await view.click('查看')
  expect(view.store.state.workspace).toBe('canvas')
  expect(view.store.state.selected).toEqual(new Set(['a']))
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
  await view.click('任务结果：Agent 本轮结束')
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
  ['that wrote before failing cannot be replayed', { outcome: 'error', wrote: true }, []],
  ['that already spent money cannot be replayed', { outcome: 'error', total: [{ amount: 1, currency: 'USD' }] }, []],
  [
    'with a run still settling cannot be replayed',
    { outcome: 'error', entries: [{ kind: 'run', title: '生成', cost: [], estimated: false }] },
    [],
  ],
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
  await view.click('任务结果：Agent 本轮结束')
  expect(view.store.state.place).toMatchObject({ place: 'activity', entry: 'end' })
  expect(view.said()).not.toContain('任务结果：Agent 本轮结束')
})

const codex = (more: Partial<AgentAtWork> = {}): AgentAtWork =>
  ({ id: 'external:codex', actor: 'external:codex', name: 'Codex', colour: 0, since: 0, runs: 0, spent: [], ...more }) as AgentAtWork
const marks = (view: { said(): string[] }) => view.said().filter((name) => name.startsWith('任务结果'))

it('never offers to replay a resumed task as an ordinary retry', async () => {
  const view = await ended([], { outcome: 'failed' }, { agentPrompts: [{ turn: 't1', text: '续作', resumed: true }] }, { outcome: 'error' })
  expect(view.isOpen()).toBe(true)
  expect(view.said()).not.toContain('重试')
})

it('puts the inspection ahead of an unverified delivery claim in the existing result sheet', async () => {
  const reply = '成片已完成。'
  const message = '第三镜还没有画面'
  const view = await ended([], { outcome: 'failed', reason: message, said: reply }, {}, { outcome: 'unverified', message, reply, warning })
  expect(marks(view)).toContain('任务结果：Agent 未通过验收')
  expect(view.text()).toContain(warning)
  expect(view.text().split(message)).toHaveLength(2)
  expect(view.text()).not.toContain(reply)
  await view.click('明细')
  expect(view.text()).toContain(`小派原话：${reply}`)
  await view.click('处理验片问题')
  expect(view.isOpen()).toBe(false)
  expect(view.store.state.openAgent).toBe(true)
})

it('refreshes the export verdict when the director settles the exact finding, without replaying the edit', async () => {
  const message = '请核对片尾黑场'
  const view = await ended([], { outcome: 'failed', reason: message }, {}, { outcome: 'unverified', message, exportId: 'film' })
  expect(view.text()).toContain(message)
  const agent = view.store.state.agent!
  const { message: _resolved, ...receipt } = agent.receipts[0]!
  await view.settle(() => view.store.set({ agent: { ...agent, receipts: [{ ...receipt, outcome: 'done' }] } }))
  expect(marks(view)).toContain('任务结果：Agent 本轮结束')
  expect(view.text()).not.toContain(message)
  expect(view.said()).not.toContain('处理验片问题')
})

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

it.each(['pointerover', 'focusin'])('replaces a stale turn and its price on %s without putting a new stop in reach', async (event) => {
  const view = await ended([], {}, { agents: [own({ spent: [{ amount: 0.42, currency: 'USD' }] })] })
  await view.fire(event, 'at-work')
  await view.settle(() =>
    view.store.set({
      agents: [own({ id: 't2', step: { id: 'new', title: '编辑分镜' }, spent: [{ amount: 0.13, currency: 'USD' }] })],
    }),
  )
  expect(view.text()).toContain('编辑分镜本轮 US$0.13')
  expect(view.text()).not.toMatch(/已结束|0\.42/)
  expect(view.said()).not.toContain('停止「Agent」')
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
  expect(marks(view)).toEqual([])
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

it('puts away the previous receipt when a new request is sent but still lets the person inspect it', async () => {
  const view = await ended(THREE, {}, {}, undefined, { t1: [{ amount: 0.42, currency: 'USD' }] })
  expect(view.text()).toContain('本轮花费US$0.42')
  await view.settle(() => view.store.set({ agentPrompts: [{ turn: 't2', text: '继续' }] }))
  expect(view.text()).not.toContain('US$0.42')
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain('本轮花费US$0.42')
})

it('does not open again once it was closed, whatever came and went in the bar since', async () => {
  const view = await ended(THREE)
  await view.click('关闭任务结果')
  await view.settle(() => view.store.set({ agents: [codex()] }))
  await view.settle(() => view.store.set({ agents: [] }))
  expect([view.isOpen(), marks(view)]).toEqual([false, ['任务结果：Agent 本轮结束']])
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
  await view.click('任务结果：Agent 本轮结束')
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

it('keeps the cost of a delivered picture in the receipt when the task only partly succeeded', async () => {
  const cost = [{ amount: 0.5, currency: 'CNY' }]
  const view = await ended([{ ...picture, cost }], { outcome: 'failed' }, {}, { outcome: 'partial' }, { t1: cost })
  expect(marks(view)).toContain('任务结果：Agent 部分完成')
  expect(view.text()).toContain('本轮花费¥0.50')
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

const film: CreationSnapshot = {
  turn: 't1',
  title: '制作《归航》',
  state: 'blocked',
  action: '本轮已结束',
  reason: '缺少镜头画面',
  next: '补齐第三镜',
  compute: 'owned',
  reads: 9,
  shots: 3,
  ready: 2,
  captions: 4,
  seconds: 12.5,
  steps: [
    { label: '剧本', done: true, at: 'script' },
    { label: '分镜', done: true, at: 'board' },
    { label: '算力', done: false, at: 'engines' },
    { label: '画面', done: false, at: 'canvas' },
    { label: '验收成片', done: false, at: 'cut' },
  ],
}
const usd = (amount: number) => [{ amount, currency: 'USD' }]
const filming = (creation: CreationSnapshot, on: Partial<State> = {}): Partial<State> => ({
  agent: {
    providers: [{ id: 'p', name: 'P', auth: ['api_key'], billing: 'metered', loggedIn: 'api_key', models: [], latest: null }],
    running: [],
    receipts: [],
    creation: { ...creation, spent: usd(0.23) },
  },
  spent: usd(0.71),
  ...on,
})

it('times the current instruction in the bar and folded dock, not an old turn, a tool or a stopped agent', async () => {
  vi.useFakeTimers({ now: 10_000 })
  const turn = {
    turn: 't2',
    client,
    label: 'private',
    status: '等待模型响应\n图片任务',
    spent: [],
    model: { spent: usd(0)[0]!, cap: usd(1)[0]! },
  }
  const agent = { providers: [], receipts: [], running: [{ ...turn, waitingSince: Date.now() }] }
  const view = await ended([], {}, { agents: [own({ id: turn.turn })], agent })
  const waits = () => view.text().match(/已等 \d+ 秒/g)
  await view.settle(() => void vi.advanceTimersByTime(7800))
  expect(waits()).toEqual(['已等 7 秒', '已等 7 秒'])
  expect(view.text()).not.toContain('private')
  const steer = { ...turn, status: '已收到补充，等待继续', waitingSince: Date.now() }
  await view.settle(() => view.store.set({ agent: { ...agent, running: [steer] } }))
  expect(waits()).toEqual(['已等 0 秒', '已等 0 秒'])
  await view.settle(() => view.store.set({ agent: { ...agent, running: [{ ...turn, status: '找模型' }] } }))
  expect(view.text()).toContain('找模型')
  expect(waits()).toBeNull()
  await view.settle(() => void vi.advanceTimersByTime(3000))
  const next = { ...turn, turn: 't3', waitingSince: Date.now() }
  await view.settle(() => view.store.set({ agents: [own({ id: next.turn })], agent: { ...agent, running: [steer, next] } }))
  await view.settle(() => void vi.advanceTimersByTime(2000))
  expect(waits()).toEqual(['已等 2 秒', '已等 2 秒'])
  await view.settle(() => view.store.set({ agents: [own({ id: next.turn, stopped: NONE })] }))
  expect(waits()).toBeNull()
})

it('shows checks in the bar between calls and gives a waiting question precedence over the running status', async () => {
  const questions = await pending()
  const status = '上一步：查找模型'
  const turn = { turn: 't2', client, label: '画灯塔', status, inspections: 4, spent: [], model: { spent: usd(0)[0]!, cap: usd(1)[0]! } }
  const view = await ended([], {}, { agents: [own({ id: 't2' })], agent: { running: [turn], providers: [], receipts: [] } })
  const button = view.tagged('button').find((b) => b['aria-label'] === 'Agent：Agent')
  expect(button?.['aria-description']).toBe(`${status} · 连续检查 4 次`)
  expect(view.text()).not.toContain('思考')
  await view.settle(() => view.store.set({ agents: [own({ id: 't2', waiting: questions[0]!.id })], questions }))
  expect(view.said()).toEqual(expect.arrayContaining(['Agent：等你回答', '停止「Agent」']))
  expect(view.text()).not.toContain(status)
  await view.click('Agent：等你回答')
  expect(view.store.state.question).toBe(questions[0]!.id)
})

it('shows an in-flight check before its first count and never links its finding to an earlier card', async () => {
  const status = '检查生成算力 · 图片 · 远程 A'
  const turn = { turn: 't2', client, label: '画灯塔', status, spent: [], model: { spent: usd(0)[0]!, cap: usd(1)[0]! } }
  const step = { id: 'edit', title: '移动', at: 'canvas' as const, target: { id: 'a', name: '此前的卡片' }, over: true as const }
  const view = await ended([], {}, { agents: [own({ id: 't2', step })], agent: { providers: [], receipts: [], running: [turn] } })
  const button = () => view.tagged('button').find((b) => b['aria-label'] === 'Agent：Agent')
  expect(button()?.['aria-description']).toBe(status)
  await view.click('Agent：Agent')
  expect(view.text()).not.toContain('此前的卡片')
  const ready = { ...turn, status: '已收到成图预览 · 1 张' }
  await view.settle(() => view.store.set({ agent: { ...view.store.state.agent!, running: [ready] } }))
  expect(button()?.['aria-description']).toBe(ready.status)
  expect(view.text()).toContain(ready.status)
  expect(view.said()).not.toContain(ready.status)
  expect(view.text()).not.toContain(status)
})

it('keeps the active finding in the film plan until a pending approval takes its place', async () => {
  const questions = await pending()
  const status = '上一步：找模型 · 文生图\n远程 A · 模型未索引 · 下一步：检查模型库'
  const turn = { turn: 't1', client, label: film.title, status, inspections: 2, spent: [], model: { spent: usd(0)[0]!, cap: usd(1)[0]! } }
  const initial = filming({ ...film, state: 'running', action: '思考中' })
  const view = await ended([], { turn: 'earlier' }, { ...initial, agent: { ...initial.agent!, running: [turn] }, agents: [own()] })
  const plan = () => view.tagged('button').find((b) => b['aria-label'] === '创作进度')
  expect(plan()?.['aria-description']).toContain(`${status} · 连续检查 2 次`)
  await view.click('创作进度')
  expect(view.text()).toContain(`当前：${status} · 连续检查 2 次`)
  await view.settle(() => view.store.set({ questions, agents: [own({ waiting: questions[0]!.id })] }))
  expect(view.text()).not.toContain('模型未索引')
  expect(view.text()).toContain('当前：等待授权')
  await view.click('查看待确认事项')
  expect(view.store.state.question).toBe(questions[0]!.id)
})

it('keeps a stopped search’s reason and next step visible without claiming delivery or covering the current edit', async () => {
  const reason = '连续检查模型后仍未找到可运行的位置。请连接远程机器后重试。'
  const view = await ended([], { outcome: 'failed', reason }, { workspace: 'board', focusShot: 's' }, { outcome: 'error', message: reason })
  expect(view.isOpen()).toBe(false)
  expect(marks(view)).toEqual(['任务结果：Agent 失败'])
  expect(view.text()).toContain(reason)
  await view.click('任务结果：Agent 失败')
  expect(view.isOpen()).toBe(true)
  expect(view.text().split(reason)).toHaveLength(2)
  await view.click('关闭任务结果')
  expect(view.text()).not.toContain(reason)
})

it('shows the current action and matching turn ledger in the closed plan even while the film has a gap', async () => {
  const action = '正在准备分镜'
  const creation: CreationSnapshot = { ...film, state: 'running', action }
  const initial = filming(creation)
  const view = await ended(
    [],
    {},
    {
      ...initial,
      agent: {
        ...initial.agent!,
        running: [{ turn: 't1', label: film.title, status: action, spent: usd(0.23), model: { spent: usd(0.13)[0]!, cap: usd(1)[0]! } }],
      },
      agents: [own({ spent: usd(0.04) })],
    },
  )
  expect(view.text()).toContain(action)
  expect(view.text()).toContain('画面 2/3')
  expect(view.text()).toContain('本轮 US$0.23')
  expect(view.text()).not.toContain('US$0.04')
  expect(view.said()).not.toContain('收起创作进度')
})

it('keeps the live film in reach on each workspace without opening a sheet over edits or changing pages until asked', async () => {
  const view = await ended(THREE, { creation: film }, filming({ ...film, ready: 1 }))
  expect(view.isOpen()).toBe(false)
  expect(marks(view)).toEqual(['任务结果：Agent 本轮结束'])
  expect(view.text().match(/创作受阻/g)).toHaveLength(1)
  expect(view.text()).toContain('缺少镜头画面下一步：补齐第三镜')
  for (const [label, page] of [
    ['剧本：前往剧本', 'script'],
    ['分镜：前往分镜', 'board'],
    ['验收成片：前往剪辑', 'edit'],
    ['画面：前往画布', 'canvas'],
  ] as const) {
    const before = view.store.state.workspace
    await view.click('创作进度')
    expect(view.store.state.workspace).toBe(before)
    expect(view.text()).toContain('画面就绪1/3 镜')
    await view.click(label)
    expect(view.store.state.workspace).toBe(page)
    expect(view.said()).not.toContain('收起创作进度')
  }
  await view.click('创作进度')
  for (const fact of ['创作受阻', film.title, '2/5 步', '本轮只读9 次', '时间线12.5 秒', '字幕4 条', '缺少镜头画面', '下一步：补齐第三镜'])
    expect(view.text()).toContain(fact)
  expect(view.text()).toContain('本机或自有远程机器，不用云端平台')
  await view.click('收起创作进度')
  expect(view.said()).not.toContain('编辑续作指令')
  await view.click('创作进度')
  await view.click('算力：前往引擎与平台')
  expect(view.store.state.place.place).toBe('engines')
})

const accepted: Omit<CreationProgress, 'spent'> = {
  ...film,
  state: 'delivered',
  steps: [
    { label: '验收成片', done: true, at: 'cut', delivery: { episodeId: 'sea', exportId: 'accepted', asset: `${'a'.repeat(64)}.mp4` } },
  ],
}

function flagged(first: number, second: number): CreationSnapshot {
  const step = accepted.steps[0]!
  const reviewPoints = [
    { frame: first, reason: '文字可能超出安全区。' },
    { frame: second, reason: '字幕可能遮挡主体。' },
  ]
  const delivery = { ...step.delivery!, reviewPoints }
  return { ...accepted, state: 'partial', action: '成片待复核', steps: [{ ...step, done: false, delivery }] }
}

function deliveries(status: 'accepted' | 'identical' | 'deleted' | 'replaced' | 'unique' = 'accepted', range?: FilmExport['range']) {
  const name = '归航'
  const still = { name, kind: 'image' as const, asset: `${'c'.repeat(64)}.png` }
  const output = (id: string, cutId: string, created: number, digit: string): FilmExport => ({
    id,
    cutId,
    created,
    name,
    ...(range && { range }),
    frames: 48,
    fps: 24,
    audio: false,
    black: [],
    stills: [still, still, still],
    video: { name, kind: 'video', asset: `${digit.repeat(64)}.mp4`, width: 1280, height: 720, duration: 2 },
  })
  const first = emptyEpisode('harbor', '第 1 集')
  first.cuts = [emptyCut('copy', name)]
  if (status !== 'unique') first.exports = [output('accepted', 'copy', 1, status === 'identical' ? 'a' : 'd')]
  const episode = emptyEpisode('sea', '第 2 集')
  episode.cuts = [emptyCut('original', name), emptyCut('copy', name)]
  episode.exports = [output('latest', 'original', 2, 'b')]
  if (status !== 'deleted') episode.exports.push(output('accepted', 'copy', 1, status === 'replaced' ? 'e' : 'a'))
  const base = readFilm({}).film
  const { put } = filmEdit(base, { ...base, episodes: [first, episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, params, position: { x: 0, y: 0 } }]))
  return { nodes, edges: {} }
}

it.each(['accepted', 'identical'] as const)(
  'opens the accepted copy without guessing its source when another episode shares the export id (%s)',
  async (status) => {
    const opened = { episode: 'sea', cuts: { sea: 'original' } }
    const view = await ended([], {}, filming(accepted, { doc: deliveries(status), opened, preferences: defaultPreferences('1') }))
    const { principal } = view.store.state
    await view.settle(() => view.store.set({ principal: { ...principal, scopes: ['view', 'edit', 'own'] } }))
    const start = vi.spyOn(api, 'exportFilm')
    await view.click('创作进度')
    await view.click('验收成片：查看成片')
    expect(view.said()).not.toContain('收起创作进度')
    expect(view.tagged('video').map((video) => video.src)).toEqual([`assets/${'a'.repeat(64)}.mp4`])
    expect(view.text()).toContain('找不到对应的剪辑或导出记录')
    expect(view.said()).not.toContain('在对应剪辑中验片')
    expect(view.store.state).toMatchObject({ workspace: 'canvas', opened })
    expect(start).not.toHaveBeenCalled()
  },
)

it('opens the same cut point from the receipt and the plan and follows confirmation and reversal without replaying the turn', async () => {
  const point = { frame: 12, reason: '请确认色彩变化', intentKey: 'color-cut' }
  const message = `第 13 帧：${point.reason}`
  const reply = '未发现异常。'
  const step = accepted.steps[0]!
  const delivery = { ...step.delivery!, reviewPoints: [point] }
  const plan = (done: boolean): CreationSnapshot => ({
    ...film,
    state: done ? 'delivered' : 'partial',
    action: done ? '成片已核验' : '成片待复核',
    reason: done ? undefined : message,
    next: done ? '预览成片' : '核对切点',
    steps: [...film.steps.slice(0, -1).map((item) => ({ ...item, done: true })), { ...step, done, delivery }],
  })
  const doc = deliveries('unique')
  const opened = { episode: 'sea', cuts: { sea: 'copy' } }
  const view = await ended(
    [],
    { outcome: 'failed', creation: plan(false), reason: message, said: reply },
    { doc, opened, workspace: 'edit', rev: 7, documentId: 'document', spent: [], preferences: defaultPreferences('1') },
    { outcome: 'unverified', exportId: delivery.exportId, message, reply },
  )
  const { store } = view
  vi.spyOn(api, 'ownActivity').mockResolvedValue({ entries: [], more: false, turns: {}, unsaved: false })
  const receipt = store.state.agent!.receipts[0]!
  const { message: _resolved, ...confirmed } = receipt
  const refresh = (done: boolean) =>
    view.settle(() =>
      store.set({
        principal: { ...store.state.principal, scopes: ['view', 'edit', 'own'] },
        agent: {
          ...store.state.agent!,
          creation: { ...plan(done), spent: [] },
          receipts: [done ? { ...confirmed, outcome: 'done' } : receipt],
        },
      }),
    )
  const decide = vi.spyOn(api, 'agentExportDecision').mockClear().mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockClear()
  const target = { documentId: 'document', rev: 7, episodeId: 'sea', exportId: delivery.exportId, key: point.intentKey }
  const pending = '任务结果：Agent 已导出，待复核'
  await refresh(false)
  expect(marks(view)).toContain(pending)
  expect(view.text()).toContain('4/5 步')
  expect(view.text()).not.toMatch(/未通过验收|尚未交付|未发现异常/)
  await view.click(pending)
  expect(view.text()).toContain('本轮结束时：已导出，待复核')
  expect(view.text()).toContain(`当前：${message}`)
  await view.click('明细')
  expect(view.text()).toContain(`小派原话：${reply}`)
  await view.click('查看成片')
  expect(view.tagged('video')[0]?.src).toBe(`assets/${delivery.asset}`)
  expect(view.said()).toContain('定位成片 00:00:00:12')
  await view.click(`标为创作意图：${message} 00:00:00:12`)
  expect(decide).toHaveBeenCalledExactlyOnceWith({ ...target, intentional: true })
  expect(marks(view)).toContain(pending)
  await refresh(true)
  await view.click('关闭')
  expect(marks(view)).toContain('任务结果：Agent 成片已交付')
  await view.click('任务结果：Agent 成片已交付')
  expect(view.text()).toContain(`当时原因：${message}`)
  expect(view.text()).not.toContain(`当前：${message}`)
  expect(view.text()).toContain(`小派原话：${reply}`)
  await view.click('关闭任务结果')
  await view.click('创作进度')
  expect(view.text()).toContain('5/5 步')
  await view.click('验收成片：查看成片')
  const pause = vi.fn()
  await view.fire('loadedmetadata', '已导出成片', {}, { pause })
  expect(pause).not.toHaveBeenCalled()
  await view.click(`撤销创作意图标记：${message} 00:00:00:12`)
  expect(decide).toHaveBeenLastCalledWith({ ...target, intentional: false })
  await refresh(false)
  await view.click('关闭')
  expect(marks(view)).toContain(pending)
  expect(view.text()).toContain('4/5 步')
  expect(store.state).toMatchObject({ doc, opened, workspace: 'edit', rev: 7 })
  expect(prompt).not.toHaveBeenCalled()
})

it.each(['deleted', 'replaced'] as const)('does not redirect a %s receipt to a namesake export or label it for review', async (status) => {
  const plan = flagged(0, 36)
  const view = await ended([], { creation: plan }, { doc: deliveries(status) }, { outcome: 'unverified', exportId: 'accepted' })
  await view.settle(() => view.store.set({ agent: { ...view.store.state.agent!, creation: { ...plan, spent: [] } } }))
  expect(marks(view)).toContain('任务结果：Agent 未通过验收')
  expect(view.text()).not.toContain('已导出，待复核')
  expect(view.said()).toContain('成片记录不可用')
  expect(view.said()).not.toContain('查看成片')
})

it('opens the exact export for review without counting a flagged caption as accepted', async () => {
  const reason = '第 130 帧：文字可能超出画面边缘 5% 的安全区，请核对画面。'
  const steps = [{ ...accepted.steps[0]!, done: false }]
  const plan = { ...accepted, steps, state: 'partial' as const, action: '成片待复核', reason, next: '核对字幕' }
  const view = await ended([], {}, filming(plan, { doc: deliveries(), preferences: defaultPreferences('1') }))
  await view.click('创作进度')
  expect(view.text()).toContain('已导出，待复核')
  expect(view.text()).toContain(reason)
  expect(view.text()).toContain('0/1 步')
  const label = '验收成片：查看成片'
  expect(view.tagged('button').find((button) => button['aria-label'] === label)).toMatchObject({
    'aria-description': '成片待复核',
    'data-tip': expect.stringContaining('待复核'),
  })
  await view.click(label)
  expect(view.tagged('video').map((video) => video.src)).toEqual([`assets/${'a'.repeat(64)}.mp4`])
  expect(view.store.state.workspace).toBe('canvas')
  const pause = vi.fn()
  await view.fire('loadedmetadata', '已导出成片', {}, { pause })
  expect(pause).not.toHaveBeenCalled()
})

it.each([
  { first: 0, second: 36, range: undefined, at: 0, timecode: '00:00:00:00' },
  { first: 129, second: 156, range: { start: 120, end: 168 }, at: 9 / 24, timecode: '00:00:00:09' },
])('pauses the pinned movie on frame $first and lets the person inspect the next risk without changing cuts', async (row) => {
  const opened = { episode: 'sea', cuts: { sea: 'original' } }
  const doc = deliveries('accepted', row.range)
  const plan = flagged(row.first, row.second)
  const view = await ended([], {}, filming(plan, { doc, opened, workspace: 'edit', preferences: defaultPreferences('1') }))
  const prompt = vi.spyOn(api, 'agentPrompt').mockClear()
  await view.click('创作进度')
  await view.click('验收成片：查看成片')
  expect(view.tagged('video').map((video) => video.src)).toEqual([`assets/${'a'.repeat(64)}.mp4`])
  expect(view.text()).toContain(`第 ${row.first + 1} 帧：文字可能超出安全区。`)
  expect(view.text()).toContain('字幕可能遮挡主体。')
  expect(view.said()).toContain(`定位成片 ${row.timecode}`)
  let position: (() => number) | undefined
  await view.fire(
    'loadedmetadata',
    '已导出成片',
    {},
    {
      pause(this: HTMLVideoElement) {
        position = () => this.currentTime
      },
    },
  )
  expect(position?.()).toBe(row.at)
  await view.click('定位成片 00:00:01:12')
  expect(position?.()).toBe(1.5)
  await view.fire('loadedmetadata', '已导出成片')
  expect(position?.()).toBe(1.5)
  expect(view.store.state).toMatchObject({ workspace: 'edit', opened })
  expect(prompt).not.toHaveBeenCalled()
})

it.each([
  { status: 'deleted', plan: accepted },
  { status: 'replaced', plan: accepted },
  { status: 'deleted', plan: flagged(0, 36) },
  { status: 'replaced', plan: flagged(0, 36) },
] as const)('disables a $status delivery while the $plan.state plan is open', async ({ status, plan }) => {
  const view = await ended([], {}, filming(plan, { doc: deliveries() }))
  await view.click('创作进度')
  expect(view.said()).toContain('验收成片：查看成片')
  await view.settle(() => view.store.set({ doc: deliveries(status) }))
  expect(view.tagged('button').find((button) => button['aria-label'] === '验收成片：成片记录不可用')).toHaveProperty('disabled')
  expect(view.said()).not.toContain('验收成片：前往剪辑')
  expect(view.tagged('video')).toEqual([])
})

it('closes the old plan when a different project restores the same turn and export ids', async () => {
  const view = await ended([], {}, filming(accepted, { documentId: 'first', doc: deliveries() }))
  await view.click('创作进度')
  expect(view.said()).toContain('验收成片：查看成片')
  await view.settle(() => view.store.set(filming(accepted, { documentId: 'second', doc: deliveries() })))
  expect(view.said()).not.toContain('验收成片：查看成片')
  expect(view.tagged('video')).toEqual([])
})

it('keeps the cut shortcut for older delivered plans without an export id', async () => {
  const steps = [{ label: '验收成片', done: true, at: 'cut' as const }]
  const view = await ended([], {}, filming({ ...accepted, steps }, { doc: deliveries() }))
  await view.click('创作进度')
  await view.click('验收成片：前往剪辑')
  expect(view.store.state.workspace).toBe('edit')
  expect(view.tagged('video')).toEqual([])
})

it('separates a read-only check from delivery and shows the same turn cost in the plan and the receipt, apart from the project', async () => {
  const check = { ...film, checksOnly: true, action: '检查已结束', ready: 0 }
  const view = await ended([], { creation: check }, filming(check), undefined, { t1: usd(0.23) })
  expect(marks(view)).toEqual(['任务结果：Agent 检查已结束'])
  await view.click('创作进度')
  expect(view.text()).toContain('本轮花费US$0.23本项目累计US$0.71')
  expect(view.said()).toContain('编辑续作指令')
  expect(view.text()).toContain('不会自动发送')
  await view.click('收起创作进度')
  await view.click('任务结果：Agent 检查已结束')
  expect(view.text()).toContain('本轮花费US$0.23')
  expect(view.text()).toContain('本轮结束时：创作受阻')
  expect(view.text()).toContain('画面就绪0/3 镜')
  expect(view.text()).not.toMatch(/成片已交付|完成任务/)
})

it('leaves delivery to the live film and keeps the earlier verification in the receipt after a manual edit', async () => {
  const { reason: _reason, ...facts } = film
  const delivery: CreationSnapshot = { ...facts, state: 'delivered', action: '成片已核验', ready: 3, next: '预览成片' }
  const view = await ended([], { creation: delivery }, filming(delivery))
  expect(marks(view)).toEqual(['任务结果：Agent 本轮结束'])
  expect(view.text().match(/成片已交付/g)).toHaveLength(1)
  await view.settle(() => view.store.set(filming(film)))
  expect(marks(view)).toEqual(['任务结果：Agent 本轮结束'])
  expect(view.text().match(/创作受阻/g)).toHaveLength(1)
  expect(view.text()).not.toContain('成片已交付')
  expect(view.text()).toContain('缺少镜头画面')
  await view.click('任务结果：Agent 本轮结束')
  expect(view.text()).toContain('本轮结束时：成片已交付')
})

it('leads to the waiting approval, without approving it or starting another turn', async () => {
  const questions = await pending()
  const waiting = questions[0]!.id
  const creation = { ...film, state: 'waiting' as const }
  const view = await ended([], { creation }, filming(creation, { questions, agents: [own({ waiting })] }))
  await view.click('创作进度')
  expect(view.said()).not.toContain('编辑续作指令')
  await view.click('查看待确认事项')
  expect(view.store.state.question).toBe(waiting)
})

it.each(['interrupted', 'blocked'] as const)('lets the person review and send a continuation once when %s', async (state) => {
  const prompt = vi
    .spyOn(api, 'agentPrompt')
    .mockClear()
    .mockReturnValue(new Promise(() => undefined))
  const creation = { ...film, state }
  const view = await ended([], { creation, said: '重复提交' }, filming(creation, { workspace: 'edit' }))
  await view.click('创作进度')
  await view.click('编辑续作指令')
  const draft = view.valueOf('继续创作的指令')
  expect(view.text()).toContain('新一轮可能产生模型费用')
  expect(draft).toContain('继续上次的创作')
  expect(draft).toContain('不要重复提交')
  expect(prompt).not.toHaveBeenCalled()
  await view.type('继续创作的指令', '请继续，保留新字幕')
  await view.click('发送并继续')
  await view.click('收起创作进度')
  await view.click('创作进度')
  await view.click('发送并继续')
  expect(prompt).toHaveBeenCalledExactlyOnceWith('请继续，保留新字幕')
  expect(view.store.state.workspace).toBe('edit')
})

it('does not offer to restart work while a generation is still in flight after the turn', async () => {
  const { changes: _none, ...run } = picture
  const view = await ended([{ ...run, outcome: 'running' }], { creation: film }, filming(film))
  await view.click('创作进度')
  expect(view.text()).toContain('后台进行中')
  expect(view.said()).not.toContain('编辑续作指令')
  await view.settle(() => hear({ entry: picture }))
  expect(view.said()).toContain('编辑续作指令')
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
