import type { Change, EdgeRecord, NodeRecord, ProjectDocument } from '@picreation/core'
import type { ActivityNews, ActivityPage, ActivityView } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { DEFAULT_NET, defaultPreferences, defaultSettings } from '@picreation/kernel/shared/prefs'
import { boardClips, emptyCut } from '@picreation/kernel/shared/timeline'
import { askedQuestions, atMost, backgroundEntry, changesOf, keepAnswers } from '@picreation/kernel/testing'
import { act as reactAct } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import * as act from '../actions'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { linOf, storyOf } from '../storyboard/fakeStory'
import { Activity } from './Activity'

// The page's modules read the window at import, and React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const entry = (id: string, more: Partial<ActivityView> = {}): ActivityView => ({
  id,
  at: Date.now() - 1000,
  kind: 'tool',
  actor: 'external:codex',
  name: 'Codex',
  title: '修改参数',
  outcome: 'done',
  ...more,
})
const page = (entries: ActivityView[], more: Partial<ActivityPage> = {}): ActivityPage => ({
  entries,
  more: false,
  turns: {},
  unsaved: false,
  ...more,
})
const setting = (id: string) =>
  entry(id, { kind: 'setting', title: '修改设置', changes: [{ field: 'new.count', before: { value: 1 }, after: { value: 4 } }] })

let hear: (news: ActivityNews) => void
beforeEach(() => {
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: typeof hear) => {
    if (channel === 'activity') hear = listener
    return () => undefined
  }) as unknown as typeof api.on)
})

async function shown(project: ActivityPage, own = page([]), count = 4, broken?: Error) {
  vi.spyOn(api, 'activity').mockImplementation(({ before }) =>
    Promise.resolve(before === undefined ? project : page([entry('older', { title: '更早的一步', at: 1 })])),
  )
  if (broken) vi.mocked(api.activity).mockRejectedValueOnce(broken)
  vi.spyOn(api, 'ownActivity').mockResolvedValue(own)
  const store = new Store(
    {
      runs: [],
      document: { nodes: { p1: { id: 'p1', type: 'image', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, edges: {} },
      backend: { models: [], backends: [] },
      models: { models: [], folders: [], found: [] },
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      app: { version: '1.0.0' },
      preferences: defaultPreferences('1.0.0'),
      settings: { ...defaultSettings([]), count },
      history: {},
      principal: { scopes: ['view', 'edit', 'own', 'admin'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ place: { place: 'activity' } })
  const view = mount(<Activity store={store} />)
  await view.settle()
  return { ...view, store }
}

it('says who did what, what changed, and why a step came to nothing', async () => {
  const change = {
    targets: [{ id: 'p1', name: '灯塔' }],
    changes: [{ node: 'p1', field: 'recipe.steps', before: { value: 4 }, after: { value: 8 } }],
  }
  const refused = entry('b', { title: '删除图片', outcome: 'refused', reason: '没有权限' })
  const view = await shown(page([refused, entry('a', change)]))
  for (const words of ['Codex', '修改参数「灯塔」', '步数：4 → 8', '删除图片', '被拒', '没有权限']) expect(view.text()).toContain(words)
})

it('shows a generation request being approved and then withdrawn before the agent uses its approval', async () => {
  const { questions, close } = await askedQuestions((message) => expect.fail(message))
  try {
    const request = entry('ask', { title: '生成', targets: [{ id: 'p1', name: '灯塔' }], outcome: 'unanswered', reason: '等待决定' })
    keepAnswers(questions, {
      amend: (id, { outcome, reason }) => hear({ entry: { ...request, id, outcome: outcome!, reason } }),
    })
    await questions.rule({
      who: request.actor,
      agent: 'Codex',
      account: 'owner',
      joins: false,
      as: () => 'generate',
      line: {
        call: request.id,
        title: request.title,
        effect: 'run',
        irreversible: true,
        digest: 'generate',
        cards: { p1: { name: '灯塔', was: 'day' } },
        gives: [],
        facts: [],
        terms: [],
        modes: ['review'],
      },
    })
    const retry = { ...request, id: 'retry', reason: '已在等待决定' }
    const view = await shown(page([retry, request]))
    expect(view.text()).toContain('申请生成「灯塔」待确认')
    const question = questions.pending()[0]!
    const line = question.lines[0]!
    await reactAct(() => questions.answer(question.id, { yes: { [line.id]: line.as }, no: [] }, { account: 'owner', admin: true }))
    expect(view.text()).toContain('申请生成「灯塔」已允许')
    expect(view.text()).toContain('已有相同申请')
    expect(view.text()).not.toMatch(/没人回答|待确认|正在生成|完成/)
    await reactAct(() => questions.withdraw(() => true, 'stopped'))
    expect(view.text()).toContain('申请生成「灯塔」询问已取消')
    expect(view.text()).not.toMatch(/没人回答|已允许|失败/)
  } finally {
    await close()
  }
})

it('names the changed parts of a cut even when the kernel only kept that a list changed', async () => {
  const { id: cut, ...fields } = emptyCut('cut-1')
  const id = `cut/episode-1/${cut}`
  const before = { id, type: 'cut', position: { x: 0, y: 0 }, params: { ...fields, created: 0 } }
  const clips = boardClips([{ id: 'shot', frames: 24 }])
  const captions = [{ id: 'sub', text: '天亮了', start: 0, frames: 24 }]
  const after = { ...before, params: { ...before.params, clips, captions, width: 640, height: 360, fps: 30, captionSize: 5 } }
  const edit = changesOf([{ table: 'nodes', id, before, after }], { nodes: { [id]: after }, edges: {} }, (text) => text)
  const view = await shown(page([entry('cut', { title: '编辑剪辑', ...edit })]))
  for (const words of ['画面宽度1920 → 640', '画面高度1080 → 360', '帧率24 → 30', '画面片段', '字幕', '字幕大小5'])
    expect(view.text()).toContain(words)
  await view.click('详情')
  expect(view.text()).not.toContain('内容')
})

it.each([
  ['story/episode-1', { workspace: 'script' }],
  ['shot/episode-1/scene/1', { workspace: 'board', focusShot: 'scene/1' }],
] as const)('opens %s from 查看 in its own episode without changing either cut', async (id, destination) => {
  const edit = entry('a', { targets: [{ id, name: '开场' }], changes: [{ node: id, field: 'card', after: { value: true } }] })
  const view = await shown(page([edit]))
  const nodes = { ...storyOf('scene/1', '林夏推开门'), ...linOf(undefined, 'scene/1') }
  await view.settle(() =>
    view.store.set({
      doc: { nodes, edges: {} },
      opened: { episode: 'episode-2', cuts: { 'episode-1': 'rough', 'episode-2': 'final' } },
    }),
  )
  await view.click('查看')
  expect(view.store.state).toMatchObject({
    ...destination,
    place: { place: 'canvas' },
    opened: { episode: 'episode-1', cuts: { 'episode-1': 'rough', 'episode-2': 'final' } },
  })
})

it('keeps each export of one cut separate and opens the exported version from 查看', async () => {
  const { id: cut, ...fields } = emptyCut('final', '定剪')
  const id = `cut/episode-1/${cut}`
  const node = { id, type: 'cut', position: { x: 0, y: 0 }, params: { ...fields, created: 1 } }
  const start = entry('start', { title: '成片导出', turn: 't', tool: 'export_film', outside: true })
  const job = (handle: string) => ({
    ...backgroundEntry(handle, start.at, `导出「定剪」MP4 ${handle}`, start),
    targets: [{ id, name: '定剪' }],
    outcome: 'done' as const,
  })
  const view = await shown(page([job('j2'), job('j1'), start]))
  await view.settle(() => view.store.set({ doc: { nodes: { [id]: node }, edges: {} } }))
  expect(view.said()).toEqual(expect.arrayContaining(['导出「定剪」MP4 j1', '导出「定剪」MP4 j2']))
  expect(view.said().filter((name) => name === '查看')).toEqual(['查看', '查看'])
  await view.click('查看')
  expect(view.store.state).toMatchObject({
    workspace: 'edit',
    place: { place: 'canvas' },
    opened: { episode: 'episode-1', cuts: { 'episode-1': cut } },
  })
})

it.each<[string, ActivityPage['turns'], boolean]>([
  ['owner', { t: [] }, true],
  ['mei', {}, false],
])('distinguishes an empty cost record from a hidden one for %s, in the details only', async (account, turns, visible) => {
  const view = await shown(page([entry('a', { account, turn: 't' })], { turns }))
  expect(view.text().includes('花费无费用记录')).toBe(visible)
  expect(view.said().some((name) => name.includes('无费用记录'))).toBe(false)
})

it('does not call an unresolved platform bill an empty record, or attribute a different run’s request to it', async () => {
  const run = entry('run', {
    kind: 'run',
    at: 1000,
    ms: 500,
    turn: 't',
    title: '生成',
    outcome: 'failed',
    targets: [{ id: 'p1', name: '灯塔' }],
  })
  const view = await shown(page([run], { turns: { t: [] } }))
  const request = { id: 'r', title: '生成', node: 'p1', at: 1400, status: 'unknown' as const, empty: 'unsure' as const }
  await view.settle(() => view.store.set({ openRequests: [request] }))
  expect(view.text()).toContain('花费待确认')
  expect(view.text()).not.toContain('无费用记录')
  // A second lost connection can move the same request past the recorded duration.
  await view.settle(() => view.store.set({ openRequests: [{ ...request, at: 2000, status: 'lost' }] }))
  expect(view.text()).not.toContain('花费')
  await view.settle(() =>
    view.store.set({
      openRequests: [
        { ...request, at: 800 },
        { ...request, id: 's', node: 'p2' },
      ],
    }),
  )
  expect(view.text()).toContain('花费无费用记录')
})

it('calls the owner of this computer 你, whom the kernel names and the page has no account of', async () => {
  const view = await shown(page([entry('a', { actor: 'agent:a', name: undefined, account: 'owner', agreed: true })]))
  expect(view.text()).toContain('谁同意的你')
})

it('says what became of the work of an agent the person stopped', async () => {
  const stopped = { cancelled: 2, submitted: 0, charged: 0, unsure: 0, downloads: 0, kept: 3 }
  const { text } = await shown(page([entry('s', { kind: 'agent', actor: 'user', name: undefined, title: '停止「Codex」', stopped })]))
  expect(text()).toMatch(/停止「Codex」.*取消 2 个，保留 3 张/)
})

it('goes to the card a step was of, and offers none for one deleted since', async () => {
  const gone = entry('b', { title: '移动', targets: [{ id: 'p2', name: '渡轮' }] })
  const view = await shown(page([gone, entry('a', { targets: [{ id: 'p1', name: '灯塔' }] })]))
  expect(view.text()).toContain('已删除')
  expect(view.said()).not.toContain('移动「渡轮」')
  // The list's row is of the task; the step's own button has the title alone.
  await view.click('修改参数「灯塔」')
  expect(view.store.state).toMatchObject({ place: { place: 'canvas' }, showNode: 'p1' })
})

it('puts a setting back at once while it is as that change left it', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined as never)
  const view = await shown(page([]), page([setting('a')]))
  await view.click('撤销')
  expect(save).toHaveBeenCalledWith({ count: 1 })
})

it('says what a setting is now and asks before it puts back one changed again since', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined as never)
  const view = await shown(page([]), page([setting('a')]), 9)
  await view.click('撤销')
  expect(save).not.toHaveBeenCalled()
  expect(view.text()).toContain('现在是「9」')
  expect(view.focused()).toContain('保留我的')
  await view.click('改回原来的')
  expect(save).toHaveBeenCalledWith({ count: 1 })
})

it('offers no way back for a setting that a project’s record tells of', async () => {
  const view = await shown(page([setting('a')]))
  expect(view.text()).toContain('修改设置')
  expect(view.said()).not.toContain('撤销')
})

it('shows what could be read when a record could not, says so, and reads it again when asked', async () => {
  const view = await shown(page([entry('a')]), page([setting('b')]), 4, new Error('offline'))
  expect(view.text()).toContain('有些活动没有读到')
  expect(view.text()).toContain('修改设置')
  await view.click('重试')
  expect(view.text()).not.toContain('有些活动没有读到')
  expect(view.text()).toContain('修改参数')
})

it('undoes a person’s step by its revision, and offers that only while undo would take back that step', async () => {
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', rev: 7, message: '' })
  const change = { actor: 'user' as const, changes: [{ node: 'p1', field: 'position' }], steps: [{ id: 1, rev: 7 }] }
  const view = await shown(page([entry('a', change)]))
  await view.settle(() => view.store.set({ rev: 7, history: { undo: '移动', undoRev: 5 } }))
  expect(view.said()).not.toContain('撤销')
  await view.settle(() => view.store.set({ history: { undo: '移动', undoRev: 7 } }))
  await view.click('撤销')
  expect(undo).toHaveBeenCalledWith(7, { step: 7 })
})

it('shows a step as it is made and as it ends', async () => {
  const view = await shown(page([]))
  expect(view.text()).toContain('接入外部 Agent')
  await view.settle(() => hear({ entry: entry('a', { outcome: 'running' }) }))
  expect(view.text()).toContain('进行中')
  await view.settle(() => hear({ entry: entry('a'), unsaved: true }))
  expect(view.text()).not.toContain('进行中')
  expect(view.text()).toContain('有些记录没有保存')
})

it('reads older steps when asked', async () => {
  const view = await shown(page([entry('a', { actor: 'user' })], { more: true }))
  expect(view.text()).not.toContain('更早的一步')
  await view.click('更早的活动')
  expect(view.text()).toContain('更早的一步')
})

it('goes from task to task with the arrow keys, showing each', async () => {
  const later = entry('b', { title: '移动', actor: 'external:claude', name: 'Claude Code' })
  const view = await shown(page([later, entry('a', { at: 1000 })]))
  expect(view.headings()).toContain('移动')
  await view.fire('keydown', 'activity-task', { key: 'ArrowDown', preventDefault: () => undefined })
  expect(view.headings()).toContain('修改参数')
  expect(view.focused()).toContain('修改参数')
})

/** What Codex did to the lighthouse, in a task with its step in the undo history. */
const work = (more: Partial<ActivityView> = {}) =>
  entry('a', {
    task: '换成夜景',
    turn: 't',
    targets: [{ id: 'p1', name: '灯塔' }],
    changes: [{ node: 'p1', field: 'recipe.prompt', before: { text: '白天' }, after: { text: '夜景' } }],
    steps: [{ id: 1, rev: 7 }],
    ...more,
  })
const edits = [{ node: 'p1', field: 'recipe.prompt', before: { text: '夜景' }, after: { text: '黄昏' } }]
const since = { ok: false as const, code: 'edited' as const, message: '', rev: 8, edits }
const gone = { ok: true as const, rev: 9, result: { label: '换成夜景', kept: 0, nodes: [] } }

it.each([
  ['保留我的', 'keep'],
  ['改回原来的', 'replace'],
] as const)('asks in a card’s line about what was changed since, and takes %s for an answer', async (button, choice) => {
  const undo = vi.spyOn(api, 'undoTask').mockResolvedValueOnce(since).mockResolvedValueOnce(gone)
  const view = await shown(page([work()]))
  await view.click('撤销')
  expect(view.text()).toContain('「灯塔」的提示词之后又改过')
  expect(view.focused()).toContain('保留我的')
  await view.click(button)
  const what = { task: 't', cards: ['p1'] }
  expect(undo.mock.calls).toEqual([[what], [{ ...what, edited: { choice, rev: 8 } }]])
})

it('全部撤销 takes back the cards as one step and the settings, asking once about what was changed since', async () => {
  const save = vi.spyOn(api, 'saveSettings').mockResolvedValue(undefined as never)
  const undo = vi.spyOn(api, 'undoTask').mockResolvedValueOnce(since).mockResolvedValueOnce(gone)
  const changed = { ...setting('b'), task: '换成夜景', turn: 't' }
  const view = await shown(page([work()]), page([changed]), 9)
  await view.click('全部撤销')
  expect(view.text()).toContain('「灯塔」数量之后又改过')
  await view.click('改回原来的')
  expect(undo.mock.lastCall).toEqual([{ task: 't', edited: { choice: 'replace', rev: 8 } }])
  expect(save).toHaveBeenCalledExactlyOnceWith({ count: 1 })
})

it('greys 撤销 for what was done before the project was closed', async () => {
  const undo = vi.spyOn(api, 'undoTask')
  const { steps: _, ...closed } = work()
  const view = await shown(page([closed]))
  await view.click('撤销')
  expect([undo.mock.calls, view.tagged('button').filter((b) => b['data-tip'] === '项目关闭过，不能再撤销').length]).toEqual([[], 2])
})

it('says a task the person stopped was stopped, and what the agent said of it as its words', async () => {
  const end = entry('z', {
    kind: 'end',
    task: '换成夜景',
    turn: 't',
    title: '任务结束',
    outcome: 'declined',
    reason: '已停止',
    said: '做了一半',
  })
  const view = await shown(page([end, work({ at: 1000 })]))
  expect(view.text()).toContain('已停止')
  expect(view.text()).toContain('Codex 说：做了一半')
  expect(view.text()).not.toContain('未同意')
})

it('preserves the film check and what it found rather than calling an empty cut a completed task', async () => {
  const end = entry('end', {
    kind: 'end',
    actor: 'agent:builtin',
    title: '完成任务',
    task: '验收短片',
    turn: 't',
    creation: {
      turn: 't',
      title: '短片',
      state: 'blocked',
      checksOnly: true,
      steps: [],
      reads: 1,
      shots: 0,
      ready: 0,
      captions: 0,
      seconds: 0,
      action: '检查已结束',
      reason: '时间线没有画面',
      next: '添加分镜',
    },
  })
  const view = await shown(page([end]))
  expect(view.said().find((row) => row.startsWith('验收短片'))).toContain('检查已结束')
  for (const fact of ['结束时：创作受阻', '时间线没有画面', '下一步：添加分镜']) expect(view.text()).toContain(fact)
  expect(view.text()).not.toMatch(/完成任务|成片已交付/)
})

it('does not call the whole task undone when the batch rolled back an edit but kept some materials', async () => {
  const failed = { turn: 't', tool: 'do_actions', outcome: 'failed' as const }
  const batch = entry('batch', { ...failed, title: '执行操作' })
  const added = entry('added', { ...failed, title: '添加素材', outside: true, of: [batch.id], materialsKept: 2 })
  const end = entry('end', { kind: 'end', turn: 't', title: '完成任务' })
  const view = await shown(page([end, added, work({ at: 1000, undone: true }), batch]))
  const row = view.said().find((name) => name.startsWith('换成夜景'))
  expect(row).toContain('失败 1')
  expect(row).not.toContain('已撤销')
  for (const words of ['执行操作失败', '添加素材部分失败', '已保留 2 项素材']) expect(view.text()).toContain(words)
})

it('全部撤销 leaves out the card whose later changes the person kept, and asks no more about it', async () => {
  const undo = vi.spyOn(api, 'undoTask').mockResolvedValueOnce(since).mockResolvedValue(gone)
  const ferry = { ...work(), id: 'b', targets: [{ id: 'p2', name: '渡轮' }], changes: [{ node: 'p2', field: 'position' }] }
  const view = await shown(page([ferry, work({ at: 1000 })]))
  await view.settle(() => {
    const { doc } = view.store.state
    view.store.set({ doc: { ...doc, nodes: { ...doc.nodes, p2: { ...doc.nodes['p1']!, id: 'p2' } } } })
  })
  await view.click('撤销')
  await view.click('保留我的')
  expect(view.text()).toContain('保留了之后的修改')
  await view.click('全部撤销')
  expect(undo.mock.lastCall).toEqual([{ task: 't', cards: ['p2'] }])
})

it.each([['an allowance let through', { within: 'allowance' as const }, '额度内，未询问']])(
  'says in 详情 of a call that %s that nobody was asked, and has what it was given behind 原始数据',
  async (_, more, words) => {
    const view = await shown(page([work({ tool: 'generate', args: { ids: ['p4'] }, ...more })]))
    await view.click('详情')
    expect(view.text()).toContain(`对象「灯塔」谁同意的${words}`)
    expect(view.text()).not.toContain('p4')
    await view.click('原始数据')
    expect(view.text()).toContain('p4')
  },
)

it.each([
  ['a card failed', entry('r', { kind: 'run', turn: 't', of: ['a'], outcome: 'failed', targets: [{ id: 'p1', name: '灯塔' }] }), '失败 1'],
  ['its only call failed', entry('r', { turn: 't', outcome: 'failed' }), '失败 1'],
])('marks a task that ended well though %s', async (_, failed, words) => {
  const end = entry('z', { kind: 'end', task: '换成夜景', turn: 't', title: '任务结束' })
  const view = await shown(page([end, { ...failed, at: 1000 }]))
  expect(view.said().find((name) => name.startsWith('换成夜景'))).toContain(words)
})

it('has 删除 in place of 撤销 for a card the task made that has a picture by now', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const made = work({ changes: [{ node: 'p1', field: 'card', after: { value: true } }] })
  const picture = { node: 'p1', field: 'picture', after: { asset: `${'a'.repeat(64)}.png` } }
  const run = entry('r', { kind: 'run', turn: 't', of: ['a'], targets: [{ id: 'p1', name: '灯塔' }], changes: [picture] })
  const view = await shown(page([run, made]))
  expect(view.said().filter((name) => name.endsWith('撤销'))).toEqual([])
  await view.click('删除')
  expect(execute.mock.lastCall?.[0]).toMatchObject({ args: { ids: ['p1'] } })
})

it('has the first way on from a failed run on its line, and what is wrong in words', async () => {
  const fix = vi.spyOn(act, 'applyFix').mockResolvedValue(undefined as never)
  const run = entry('r', { kind: 'run', turn: 't', outcome: 'failed', reason: '显存不足', targets: [{ id: 'p1', name: '灯塔' }] })
  const view = await shown(page([run]))
  const fixes = ['降低尺寸', '换模型'].map((label) => ({ label, runs: 'all' }))
  await view.settle(() =>
    view.store.set({
      principal: { ...view.store.state.principal, scopes: ['view', 'edit', 'run'] },
      runs: new Map([['p1', { node: 'p1', state: 'failed', fixes } as never]]),
    }),
  )
  expect(view.text()).toContain('显存不足')
  expect(view.said().filter((name) => ['降低尺寸', '换模型'].includes(name))).toEqual(['降低尺寸'])
  await view.click('降低尺寸')
  expect(fix.mock.lastCall?.slice(1, 3)).toEqual(['p1', 0])
})

/** A task that made cards `p1`, with a picture, and `p2`, without one, before the project was closed; `also` it did. */
async function madeTwo(also: ActivityView[] = []) {
  const by = { turn: 't', task: '画两张' }
  const made = ['p1', 'p2'].map((id) =>
    entry(id, { ...by, targets: [{ id, name: id }], changes: [{ node: id, field: 'card', after: { value: true } }] }),
  )
  const picture = { node: 'p1', field: 'picture', after: { asset: `${'a'.repeat(64)}.png` } }
  const run = entry('r', { ...by, kind: 'run', of: ['p1'], targets: [{ id: 'p1', name: 'p1' }], changes: [picture] })
  const view = await shown(page([run, ...made, ...also]))
  const { doc } = view.store.state
  const nodes = Object.fromEntries(['p1', 'p2', 'p3'].map((id) => [id, { ...doc.nodes['p1']!, id }]))
  await view.settle(() => view.store.set({ doc: { ...doc, nodes } }))
  return view
}

it('全部删除 deletes at once all the cards of a task that only made some, also after a restart, and once for two presses', async () => {
  const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.execute>>>()
  const execute = vi.spyOn(api, 'execute').mockReturnValue(answer.promise)
  execute.mockClear()
  const view = await madeTwo()
  expect(view.said()).not.toContain('全部撤销')
  await view.click('全部删除')
  await view.click('全部删除')
  answer.resolve({ ok: true, result: null, rev: 1 })
  await view.settle()
  expect(execute.mock.calls.map(([request]) => request)).toMatchObject([{ command: 'node.delete', args: { ids: ['p1', 'p2'] } }])
})

const card = (id: string, prompt = '', x = 0) =>
  ({
    id,
    type: 'image',
    position: { x, y: 0 },
    params: { name: id, recipe: { prompt }, results: [], current: 0, size: 256 },
  }) as unknown as NodeRecord
const wire = { id: 'w', from: { node: 'p2', port: 'image' }, to: { node: 'p3', port: 'reference' } } as unknown as EdgeRecord
const edited = { table: 'nodes', id: 'p1', before: card('p1'), after: card('p1', '夜景') } as const
const moved = { table: 'nodes', id: 'p1', before: card('p1'), after: card('p1', '', 9) } as const
const wired = { table: 'edges', id: 'w', before: undefined, after: wire } as const

const many = Array.from({ length: 41 }, (_, i) => ({ ...edited, id: `x${i}` }))
const manyMoved = ['p1', ...many.map(({ id }) => id)].map((id) => ({ ...moved, id }))

it.each<[string, Change[], Partial<ActivityView>, object]>([
  ['edited one', [edited], {}, { ids: ['p1'], unsure: false, mine: true }],
  ['drew a line from one', [wired], {}, { ids: ['p2'], unsure: false, mine: true }],
  ['did both', [edited, wired], {}, { ids: ['p1', 'p2'], unsure: false, mine: true }],
  ['only moved one', [moved], {}, { ids: [], unsure: false, mine: true }],
  ['took their edit back', [edited], { undone: true }, { ids: [], unsure: false, mine: true }],
  ['is someone else and edited one', [edited], { account: 'mei', actor: 'user:mei' }, { ids: ['p1'], unsure: false, mine: false }],
  ['is another agent and edited one', [edited], { actor: 'agent:b' }, { ids: [], unsure: false, mine: true }],
  ['did it with a plugin', [edited], { actor: 'plugin:tidy' }, { ids: ['p1'], unsure: false, mine: false }],
  ['edited more than an entry holds', [...many, edited], {}, { ids: [], unsure: true, mine: true }],
  ['moved more than an entry holds', manyMoved, {}, { ids: [], unsure: false, mine: true }],
])('全部删除 has the notice say which cards someone worked on since: who %s', async (_, done, by, told) => {
  const remove = vi.spyOn(act, 'removeCards').mockResolvedValue(undefined)
  const doc = {
    nodes: { p1: card('p1'), p2: card('p2'), p3: card('p3') },
    edges: (done.includes(wired) ? { w: wire } : {}) as Record<string, EdgeRecord>,
  }
  const { targets = [], changes = [] } = changesOf(done, doc as unknown as ProjectDocument, (text) => text)
  const since = { targets, ...atMost(changes) }
  const view = await madeTwo([entry('since', { kind: 'edit', actor: 'user', name: undefined, title: '修改', ...since, ...by })])
  // What the person did last is a task of its own, which 活动 shows first.
  await view.settle(() => view.store.set({ doc: { ...view.store.state.doc, edges: doc.edges }, place: { place: 'activity', entry: 'p1' } }))
  await view.click('全部删除')
  const calls = [...remove.mock.calls]
  remove.mockRestore()
  expect(calls).toEqual([[view.store, ['p1', 'p2'], told, true]])
})

it('全部删除 waits while a picture is being made', async () => {
  const execute = vi.spyOn(api, 'execute')
  execute.mockClear()
  const view = await madeTwo()
  await view.settle(() => view.store.set({ runs: new Map([['p2', { node: 'p2', state: 'running' } as never]]) }))
  await view.click('全部删除')
  expect(execute).not.toHaveBeenCalled()
})

it('has 全部撤销 for a task that changed another card too', async () => {
  const changes = [{ node: 'p3', field: 'recipe.steps', before: { value: 4 }, after: { value: 8 } }]
  const view = await madeTwo([entry('x', { turn: 't', targets: [{ id: 'p3', name: 'p3' }], steps: [{ id: 1, rev: 1 }], changes })])
  expect(view.said().filter((name) => name.startsWith('全部') && name !== '全部')).toEqual(['全部撤销'])
})

it('shows the task a link leads to while the page is open, again after another was chosen', async () => {
  const view = await shown(page([entry('b', { turn: 'b', task: '乙' }), entry('a', { turn: 'a', task: '甲', at: 1000 })]))
  for (const _ of [1, 2]) {
    await view.settle(() => view.store.set({ place: { place: 'activity', entry: 'a' } }))
    expect(view.headings()).toContain('甲')
    await view.fire('click', 'activity-task')
    expect(view.headings()).toContain('乙')
  }
})

it('全部删除 can be pressed again where the first had no answer', async () => {
  const execute = vi.spyOn(api, 'execute').mockRejectedValue(new Error('offline'))
  execute.mockClear()
  const view = await madeTwo()
  await view.click('全部删除')
  await view.click('全部删除')
  expect(execute).toHaveBeenCalledTimes(2)
})
