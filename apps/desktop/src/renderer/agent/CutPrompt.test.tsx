import type { ActivityNews } from '@picreation/kernel/shared/activity'
import type { AgentRecovery, AgentTurn, Receipt } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import type { CutDesk, CutGroup, CutVisit, DeskResult } from '@picreation/kernel/shared/cutDesk'
import type { Box } from '@picreation/kernel/shared/finish'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { createRef, useState } from 'react'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { api, client } from '../bridge'
import { View } from '../canvas/view'
import { useViewReport } from '../canvas/viewReport'
import { mount } from '../fakeDom'
import { makePicture } from '../film/assemble'
import { useCutFollow } from '../film/useCutFollow'
import { holdModal } from '../modal'
import { chooseShot, Store, useStore } from '../store'
import { storyOf } from '../storyboard/fakeStory'
import { register } from '../unsaved'
import { useAgentFollow } from './follow'
import { useFollowEdits } from './followEdits'
import { PromptLine } from './PromptLine'
import { reportScope } from './promptScope'
import { useCutDesk } from './useCutDesk'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '对小派说'

beforeEach(() => {
  vi.spyOn(api, 'agentRecoveries').mockReset().mockResolvedValue([])
})

/**
 * The open line of a page with a provider logged in, whose one prompt went to a turn that ended with `receipt`, on a
 * canvas of `nodes`.
 */
function line(receipt?: Partial<Receipt>, nodes: object = {}) {
  const session = {
    documentId: 'doc',
    rev: 2,
    document: { nodes, edges: {} },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    principal: { id: 'person', scopes: ['view', 'edit', 'run'] },
    preferences: defaultPreferences('1'),
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const ended: Receipt = {
    client,
    turn: 't1',
    label: 'Agent：雾中灯塔',
    at: 0,
    outcome: 'done',
    reply: '',
    entries: [],
    total: [],
    counts: { created: 0, changed: 0, generated: 0 },
    wrote: false,
    ...receipt,
  }
  store.set({
    agent: {
      providers: [{ id: 'sea', name: '海风', auth: ['api_key'], billing: 'metered', loggedIn: 'api_key', models: ['eye'], latest: 'eye' }],
      running: [],
      receipts: receipt ? [ended] : [],
    },
    agentPrompts: receipt ? [{ turn: 't1', text: '雾中灯塔' }] : [],
  })
  const shown = mount(<PromptLine store={store} open close={() => undefined} field={createRef()} covered={false} />)
  return { store, shown }
}

const turn: AgentTurn = {
  client,
  turn: 't1',
  label: 'Agent：剪辑预告片',
  status: '思考中',
  spent: [],
  model: { spent: { currency: 'USD', amount: 0 }, cap: { currency: 'USD', amount: 2 } },
}
const step = { episodeId: 'episode-1', cutId: 'cut-1', frame: 48, clip: 'title', rev: 2, index: 1, label: '剪辑 · 添加标题' }
const cut = { ...emptyCut(step.cutId), captions: [{ id: step.clip, start: 48, frames: 72, text: '归航', lane: 1 }] }

interface EditorPage {
  store: Store
  pointing?: { box: Box; cut: Cut }
}

function Editing({ store, pointing }: EditorPage) {
  const [frame, seek] = useState(0)
  const clip = useStore(store, (s) => s.focusClip)
  useCutFollow(store, pointing?.cut ?? cut, seek, {
    episodeId: step.episodeId,
    frame,
    selectedIds: clip ? [clip] : [],
    range: { start: 30, end: 90 },
    box: pointing?.box,
  })
  return <button onClick={() => seek(60)}>第 {frame} 帧</button>
}

function Watching({ store, ...props }: EditorPage) {
  useAgentFollow(store)
  useFollowEdits(store)
  const workspace = useStore(store, (s) => s.workspace)
  const [view] = useState(() => new View())
  useViewReport({ store, view, selected: store.state.selected, free: () => null })
  return (
    <>
      {workspace === 'edit' && <Editing store={store} {...props} />}
      <PromptLine store={store} open close={() => undefined} field={createRef()} covered={false} />
    </>
  )
}

function titleEdit() {
  const title = { ...group, marks: [{ ...group.marks[0]!, track: 'captions' as const, item: step.clip, after: cut.captions[0]! }] }
  vi.spyOn(api, 'agentCutDesk').mockResolvedValue({ ...desk, visits: [{ ...visit, groups: [title] }] })
  return { ...turn, step, desk: hint }
}

it('keeps a timeline inspection on the script page and leaves the playhead and selection alone on its receipt', async () => {
  const { store, shown } = line({ outcome: 'done' })
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const check = { ...step, label: '核对事件' }
  const state = store.state.agent!
  await shown.settle(() => store.set({ workspace: 'script' }))
  shown.show(<Watching store={store} />)
  await shown.settle(() => store.set({ agent: { ...state, running: [{ ...turn, step: check }] } }))
  expect(store.state.workspace).toBe('script')
  await shown.settle(() => store.set({ agent: state }))
  await shown.settle(() => store.set({ workspace: 'edit', focusClip: 'chosen' }))
  await shown.click('第 0 帧')
  const receipt = { ...state.receipts[0]!, step: { ...check, workspace: 'edit' as const } }
  await shown.settle(() => store.set({ agent: { ...state, receipts: [receipt] } }))
  expect(store.state.focusClip).toBe('chosen')
  expect(shown.said()).toContain('第 60 帧')
})

it('follows only this page’s edit after it arrives, leaving manual navigation alone until following is turned back on', async () => {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const update = (t: AgentTurn) => store.set({ agent: { ...store.state.agent!, running: [t] } })
  await shown.settle(() => store.set({ workspace: 'board', rev: 1 }))
  shown.show(<Watching store={store} />)
  const edit = titleEdit()
  await shown.settle(() => update({ ...edit, client: 'other-tab', step: { ...step, rev: 1 } }))
  expect(store.state.workspace).toBe('board')
  await shown.settle(() => update(edit))
  expect(store.state.workspace).toBe('board')
  await shown.settle(() => store.set({ rev: 2 }))
  expect([store.state.workspace, store.state.focusClip]).toEqual(['edit', 'title'])
  await shown.click('第 48 帧')
  await shown.settle(() => update({ ...edit, step: { ...step, index: 2, frame: 5 }, status: '检查音频' }))
  expect(shown.said()).toContain('第 60 帧')
  await shown.click('取消跟随')
  await shown.settle(() => store.set({ workspace: 'script' }))
  await shown.settle(() => update({ ...edit, step: { ...step, index: 3, frame: 70 } }))
  expect(store.state.workspace).toBe('script')
  await shown.click('跟随小派')
  expect(shown.said()).toContain('第 70 帧')
})

it('follows a verified canvas change before a precise film edit without treating either as manual navigation', async () => {
  const card = { id: 'card', type: 'text', params: { name: '灯塔', text: '海边' }, position: { x: 0, y: 0 } }
  const { store, shown } = line(undefined, { card })
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: turn.turn })
  const subscriptions = vi.spyOn(api, 'on')
  await shown.settle(() => store.set({ workspace: 'board' }))
  shown.show(<Watching store={store} />)
  const news = subscriptions.mock.calls.findLast(([channel]) => channel === 'activity')![1] as (news: ActivityNews) => void
  await shown.type(FIELD, '先改提示词，再加片头')
  await shown.press(FIELD, 'Enter')
  const running = (item: AgentTurn) => shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [item] } }))
  await running({ ...turn, step: { node: card.id, label: '查看灯塔', index: 1, rev: 2 } })
  expect(store.state.workspace).toBe('board')
  await shown.settle(() =>
    news({
      entry: {
        id: 'write',
        actor: 'agent:builtin',
        turn: turn.turn,
        kind: 'tool',
        outcome: 'done',
        at: 1,
        title: '改提示词',
        targets: [{ id: card.id, name: '灯塔' }],
        changes: [{ node: card.id, field: 'text' }],
        steps: [{ id: 1, rev: 2 }],
      },
    }),
  )
  expect(store.state).toMatchObject({ workspace: 'canvas', agentEdit: { ids: ['card'] }, agentManual: null })
  await running({ ...titleEdit(), step: { ...step, index: 2 } })
  expect(store.state).toMatchObject({ workspace: 'edit', focusClip: step.clip, agentManual: null })
  expect(shown.said()).toContain('第 48 帧')
})

it('does not take the page back for a precise visit when the person moved before the prompt was acknowledged', async () => {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const answer = Promise.withResolvers<{ turn: string }>()
  vi.spyOn(api, 'agentPrompt').mockReturnValueOnce(answer.promise)
  await shown.settle(() => store.set({ workspace: 'board' }))
  shown.show(<Watching store={store} />)
  await shown.type(FIELD, '加片头')
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => void window.dispatchEvent(new Event('pointerdown')))
  await shown.settle(() => store.set({ workspace: 'script' }))
  await shown.settle(() => answer.resolve({ turn: turn.turn }))
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [titleEdit()] } }))
  expect(store.state.workspace).toBe('script')
  await shown.click('跟随小派')
  expect(shown.said()).toContain('第 48 帧')
})

it('sends the latest playhead and marked range before a steer, then pauses, resumes and takes over without replaying the prompt', async () => {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  const report = vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: turn.turn })
  const pause = vi.spyOn(api, 'agentPause').mockResolvedValue(undefined)
  const stop = vi.spyOn(api, 'agentAbort').mockResolvedValue(undefined)
  const edit = titleEdit()
  shown.show(<Watching store={store} />)
  await shown.settle(() => store.set({ workspace: 'edit', rev: 2, agent: { ...store.state.agent!, running: [edit] } }))
  await shown.click('第 48 帧')
  await shown.type(FIELD, '这里加一秒')
  await shown.press(FIELD, 'Enter')
  expect(report.mock.calls.at(-1)?.[0].cut).toMatchObject({ frame: 60, selectedIds: ['title'], range: { start: 30, end: 90 } })
  await shown.click('暂停')
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [{ ...edit, pause: 'paused' }] } }))
  await shown.click('继续')
  await shown.click('停止并接管')
  expect(pause.mock.calls).toEqual([
    ['t1', true],
    ['t1', false],
  ])
  expect(stop).toHaveBeenCalledExactlyOnceWith('t1')
  // The page went to 48 with the edit, so where it stands is not what the person points at.
  expect(prompt).toHaveBeenCalledExactlyOnceWith('这里加一秒', 't1', undefined, { page: 'edit', follows: true })
})

const pointing: NonNullable<EditorPage['pointing']> = {
  box: [0.125, 0.25, 0.5, 0.75],
  cut: { ...cut, name: '/private/secret-cut' },
}

async function pointedLine() {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  const report = vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: turn.turn })
  await shown.settle(() => store.set({ workspace: 'edit', rev: 12 }))
  shown.show(<Watching store={store} pointing={pointing} />)
  return { store, shown, report, prompt }
}

it('sends the displayed frame and marks beside the words, without private film data', async () => {
  const { shown, report, prompt } = await pointedLine()
  await shown.click('第 0 帧')
  await shown.type(FIELD, '把这里压暗')
  await shown.press(FIELD, 'Enter')
  expect(report.mock.lastCall?.[0].cut).toMatchObject({ frame: 60, box: pointing.box })
  const located = {
    episodeId: step.episodeId,
    cutId: step.cutId,
    fps: cut.fps,
    frame: 60,
    box: pointing.box,
    range: { start: 30, end: 90 },
  }
  const sent = { page: 'edit', cut: located, chips: ['画面选框 00:00:02:12', '选段 00:00:01:06 – 00:00:03:18'] }
  expect(prompt.mock.lastCall).toEqual(['把这里压暗', undefined, undefined, sent])
  await shown.press(FIELD, 'ArrowUp')
  expect(shown.valueOf(FIELD)).toBe('把这里压暗')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual(['把这里压暗', undefined, undefined, sent])
})

it.each(['cut', 'selection'])('keeps a scoped draft unsent if the %s changes under the same box while reporting', async (what) => {
  const { store, shown, report, prompt } = await pointedLine()
  const pending = Promise.withResolvers<void>()
  await shown.type(FIELD, '改这里')
  report.mockReturnValueOnce(pending.promise)
  await shown.press(FIELD, 'Enter')
  if (what === 'selection') await shown.settle(() => store.set({ focusClip: step.clip }))
  else {
    const next = { ...pointing.cut, captions: [{ ...cut.captions[0]!, text: '第二幕' }] }
    shown.show(<Watching store={store} pointing={{ ...pointing, cut: next }} />)
  }
  await shown.settle(() => pending.resolve())
  expect(prompt).not.toHaveBeenCalled()
  expect(shown.valueOf(FIELD)).toBe('改这里')
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledOnce()
})

it('says a range and the moment without inventing a box, and a chip taken out stays out of one question only', async () => {
  const { store, shown, prompt } = await pointedLine()
  shown.show(<Watching store={store} />)
  const range = { start: 30, end: 90 }
  await shown.type(FIELD, '这里放慢')
  await shown.click('发送')
  const sent = () => prompt.mock.lastCall?.[3]
  expect(sent()).toMatchObject({ cut: { frame: 0, range } })
  expect(sent()?.cut).not.toHaveProperty('box')
  await shown.click('不附带选段 00:00:01:06 – 00:00:03:18')
  await shown.type(FIELD, '片尾加两秒')
  await shown.click('发送')
  expect(sent()).toMatchObject({ leftOut: ['range'], chips: ['剪辑 00:00'] })
  expect(sent()?.cut).not.toHaveProperty('range')
  await shown.type(FIELD, '这里再慢一点')
  await shown.click('发送')
  expect(sent()).toMatchObject({ cut: { range } })
})

it('leaves marks out of a steer while the page goes along with the edits, until the person puts them in', async () => {
  const { store, shown, report, prompt } = await pointedLine()
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [turn] } }))
  await shown.type(FIELD, '先等一下')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual(['先等一下', turn.turn, undefined, { page: 'edit', follows: true }])
  await shown.click('附上画面选框 00:00:00:00')
  expect(store.state.agentManual).toBe(turn.turn)
  await shown.type(FIELD, '处理这个区域')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual([
    '处理这个区域',
    turn.turn,
    undefined,
    expect.objectContaining({ cut: expect.objectContaining({ box: pointing.box }) }),
  ])
  await shown.settle(() => store.set({ workspace: 'canvas' }))
  await shown.type(FIELD, '换一张图')
  await shown.press(FIELD, 'Enter')
  expect(report.mock.lastCall?.[0].cut).toBeUndefined()
  expect(prompt.mock.lastCall).toEqual(['换一张图', turn.turn, undefined, { page: 'canvas' }])
})

it('leaves the whole length of a request to the person’s own words', async () => {
  const { shown, prompt } = await pointedLine()
  const draft = '云'.repeat(4000)
  await shown.type(FIELD, draft)
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual([draft, undefined, undefined, expect.objectContaining({ page: 'edit', cut: expect.anything() })])
  await shown.type(FIELD, `${draft}海`)
  await shown.press(FIELD, 'Enter')
  expect(prompt).toHaveBeenCalledOnce()
  expect(shown.valueOf(FIELD)).toBe(`${draft}海`)
})

it('folds immediately before the first frame but keeps the field when a moving fold is interrupted', async () => {
  const { store, shown } = line()
  shown.show(null)
  const motion = {
    currentTime: 0,
    playbackRate: 1,
    onfinish: null as (() => void) | null,
    reverse() {
      this.playbackRate *= -1
    },
  }
  const create = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag) => {
    const element = create(tag)
    return tag === 'div' ? Object.assign(element, { animate: () => motion }) : element
  })
  const field = createRef<HTMLTextAreaElement>()
  const show = (open: boolean) => shown.show(<PromptLine store={store} open={open} close={() => undefined} field={field} />)
  show(true)
  show(false)
  expect(field.current).toBeNull()
  show(true)
  const reopened = field.current
  expect(reopened).not.toBeNull()
  motion.currentTime = 50
  show(false)
  expect(field.current).toBe(reopened)
  show(true)
  motion.currentTime += 50 * motion.playbackRate
  show(false)
  expect(field.current).toBe(reopened)
  await shown.settle(() => {
    if (motion.playbackRate < 0) motion.onfinish?.()
  })
  expect(field.current).toBeNull()
})

it('has no chip for a cut with nothing in it', async () => {
  const { store, shown } = line()
  await shown.settle(() => {
    store.set({ workspace: 'edit' })
    reportScope(store, { episodeId: step.episodeId, cutId: step.cutId, frame: 0, selectedIds: [] }, emptyCut(step.cutId))
  })
  expect(shown.text()).not.toContain('剪辑 00:00')
})

it('opts in to review on a new turn only, with the current selection even without a box or in and out points', async () => {
  const { store, shown } = line()
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: turn.turn })
  await shown.settle(() => {
    store.set({ workspace: 'edit' })
    reportScope(store, { episodeId: step.episodeId, cutId: step.cutId, frame: 48, selectedIds: [step.clip] }, cut)
  })
  await shown.click('剪辑先审后改')
  await shown.type(FIELD, '淡入')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual(['淡入', undefined, true, expect.objectContaining({ chips: ['剪辑 00:02', '已选 1 项'] })])
  expect(prompt.mock.lastCall?.[3]?.cut).toMatchObject({ frame: 48, selectedIds: ['title'] })
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [turn] } }))
  expect(shown.said()).not.toContain('剪辑先审后改')
  await shown.type(FIELD, '其他继续')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall).toEqual(['其他继续', turn.turn, undefined, { page: 'edit', follows: true }])
})

it('keeps a shot chosen on the board through the next tool visit and sends that choice with the next instruction', async () => {
  const { store, shown } = line(undefined, storyOf('mine', '潮水退去'))
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: turn.turn })
  await shown.settle(() => store.set({ workspace: 'board', focusShot: null, agent: { ...store.state.agent!, running: [turn] } }))
  shown.show(<Watching store={store} />)
  await shown.settle(() => chooseShot(store, 'mine'))
  const next = { ...turn, step: { ...step, workspace: 'script' as const, shot: 'mine' } }
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [next] } }))
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 'mine', agentManual: turn.turn })
  await shown.type(FIELD, '这一镜换成特写')
  await shown.press(FIELD, 'Enter')
  expect(prompt.mock.lastCall?.[3]).toMatchObject({ page: 'board', shot: { id: 'mine' }, chips: ['分镜 1'] })
})

it('visits board and script shots, then leaves manual page navigation alone through the final receipt', async () => {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  shown.show(<Watching store={store} />)
  const move = (index: number, workspace: 'script' | 'board', shot: string) =>
    shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [{ ...turn, step: { ...step, index, workspace, shot } }] } }))
  await move(1, 'board', 'a')
  expect([store.state.workspace, store.state.focusShot]).toEqual(['board', 'a'])
  await move(2, 'script', 'b')
  expect([store.state.workspace, store.state.scriptJump]).toEqual(['script', { shot: 'b' }])
  await shown.settle(() => store.set({ workspace: 'canvas' }))
  await move(3, 'board', 'c')
  expect(store.state.workspace).toBe('canvas')
  await shown.click('跟随小派')
  expect([store.state.workspace, store.state.focusShot]).toEqual(['board', 'c'])
  await shown.settle(() => store.set({ workspace: 'script' }))
  const ended: Receipt = {
    ...turn,
    step: { ...step, index: 4 },
    at: 1,
    outcome: 'done',
    reply: '',
    entries: [],
    total: [],
    wrote: true,
    counts: { created: 0, changed: 1, generated: 0 },
  }
  await shown.settle(() =>
    store.set({ agentPrompts: [{ turn: turn.turn, text: '剪辑' }], agent: { ...store.state.agent!, running: [], receipts: [ended] } }),
  )
  expect(store.state.workspace).toBe('script')
})

it.each([
  ['scrubbing the timeline', 'pointerdown', '.film-timeline'],
  ['trimming a storyboard shot', 'pointerdown', '.board-strip'],
  ['typing in the editor', 'input', 'textarea'],
  ['moving the canvas', 'wheel', '.canvas'],
])('yields only the view when %s, not on hover or scrolling the dock', async (_, type, area) => {
  const { store, shown } = line()
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const pause = vi.spyOn(api, 'agentPause')
  const target = document.createElement('div')
  vi.stubGlobal('Element', target.constructor)
  const gesture = (event: string, region: string) => {
    Object.assign(target, { closest: (query: string) => (query.split(/,\s*/).includes(region) ? target : null) })
    return shown.tell(event, { target, defaultPrevented: true })
  }
  await shown.settle(() =>
    store.set({
      workspace: area === '.canvas' ? 'canvas' : area === '.board-strip' ? 'board' : 'edit',
      agent: { ...store.state.agent!, running: [turn] },
    }),
  )
  shown.show(<Watching store={store} />)
  await gesture('pointermove', area)
  await gesture('wheel', '.ask-panel')
  expect(store.state.agentManual).toBeNull()
  await gesture(type, area)
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [titleEdit()] } }))
  expect(shown.said()).toContain('跟随小派')
  expect(pause).not.toHaveBeenCalled()
  await shown.click('跟随小派')
  expect(shown.said()).toContain('第 48 帧')
})

const picture = { ...cut, clips: ['渡轮', '灯塔'].map((name, i) => ({ ...makePicture(24), id: `c${i}`, name })) }
const group: CutGroup = {
  id: 'look',
  label: '调整高光',
  marks: [
    {
      item: 'c0',
      track: 'picture',
      name: '渡轮',
      kind: 'change',
      before: { start: 0, frames: 72 },
      after: { start: 0, frames: 72 },
      detail: '压低高光',
    },
  ],
}
const visit: CutVisit = {
  id: 'last',
  cutId: step.cutId,
  episodeId: step.episodeId,
  rev: 2,
  name: '初剪',
  title: '调色',
  reason: '保留水面的细节',
  state: 'applied',
  groups: [group],
  applied: [group.id],
}
const desk: CutDesk = { documentId: 'doc', turn: turn.turn, version: 3, visits: [visit] }
const hint = { version: desk.version, pending: false }
const words = '这个镜头保留原版，其他继续'

async function changes(visits: CutVisit[], selectedIds = ['c0'], finished = false) {
  vi.spyOn(api, 'agentCutDesk').mockResolvedValue({ ...desk, visits })
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'another' })
  const decide = vi.spyOn(api, 'agentCutDecide').mockResolvedValue({ rev: 3, applied: [] })
  const last = { client, desk: hint, step: { ...step, reason: visit.reason } }
  const { store, shown } = line(finished ? last : undefined)
  await shown.settle(() => {
    store.set({ workspace: 'edit', ...(!finished && { agent: { ...store.state.agent!, running: [{ ...turn, ...last }] } }) })
    reportScope(store, { episodeId: step.episodeId, cutId: step.cutId, frame: 0, selectedIds }, picture)
  })
  return { store, shown, prompt, decide }
}

it('restores only the latest matching applied change, steering once and keeping a newer draft', async () => {
  const { store, shown, prompt, decide } = await changes([
    { ...visit, id: 'old' },
    visit,
    { ...visit, id: 'removed', applied: [] },
    { ...visit, id: 'other', cutId: 'other' },
  ])
  const reply = Promise.withResolvers<DeskResult>()
  decide.mockReturnValueOnce(reply.promise)
  expect(shown.text()).toContain(visit.reason)
  await shown.type(FIELD, words)
  expect(shown.text()).toContain('仅恢复「渡轮」')
  expect(store.state.agentManual).toBe(turn.turn)
  await shown.press(FIELD, 'Enter')
  await shown.press(FIELD, 'Enter')
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    documentId: 'doc',
    turn: 't1',
    version: 3,
    visit: 'last',
    rev: 2,
    action: 'restore',
    groups: ['look'],
    instruction: words,
  })
  await shown.type(FIELD, '片尾留白')
  await shown.settle(() => reply.resolve({ rev: 3, applied: [] }))
  expect(shown.valueOf(FIELD)).toBe('片尾留白')
  expect(prompt).not.toHaveBeenCalled()
})

it('restores a single recent picture from a receipt without an instruction or a new paid turn', async () => {
  const { store, shown, prompt, decide } = await changes([visit], [], true)
  expect(shown.text()).toContain(visit.reason)
  await shown.type(FIELD, '刚才那个镜头还是原版好，其他地方继续')
  await shown.click('发送')
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    documentId: 'doc',
    turn: 't1',
    version: 3,
    visit: 'last',
    rev: 2,
    action: 'restore',
    groups: ['look'],
  })
  expect(prompt).not.toHaveBeenCalled()
  expect(shown.valueOf(FIELD)).toBe('')
  await shown.click('查看剪辑改动')
  expect(store.state.agentVisit).toEqual({ turn: turn.turn, visit: visit.id })
})

it.each<[string[], CutVisit, string]>([
  [['c0', 'c1'], visit, '请只选中'],
  [['c1'], visit, '没有与之匹配'],
  [['c0'], { ...visit, groups: [{ ...group, linked: '配音与画面联动' }] }, '配音与画面联动'],
  [['c0'], { ...visit, atomic: '同时更新了分镜' }, '同时更新了分镜'],
  [['c0'], { ...visit, state: 'pending', applied: [] }, '还未应用'],
])('asks instead of guessing or spending when the request needs clarification: %s %s', async (ids, recent, why) => {
  const { shown, prompt, decide } = await changes([recent], ids)
  await shown.type(FIELD, words)
  await shown.press(FIELD, 'Enter')
  expect(shown.text()).toContain(why)
  expect(shown.valueOf(FIELD)).toBe(words)
  expect(prompt).not.toHaveBeenCalled()
  expect(decide).not.toHaveBeenCalled()
})

it('takes an ambiguous correction to the linked group rather than a more recent visit in a different cut', async () => {
  const linked = { ...visit, groups: [{ ...group, linked: '配音与画面联动' }] }
  const { store, shown, decide } = await changes([linked, { ...visit, id: 'other', cutId: 'other' }])
  await shown.type(FIELD, words)
  await shown.click('查看剪辑改动')
  expect(store.state.agentVisit).toEqual({ turn: turn.turn, visit: linked.id })
  expect(shown.valueOf(FIELD)).toBe(words)
  expect(decide).not.toHaveBeenCalled()
})

it('hides an undone turn’s edit and continuation without offering an older correction, and restores them on redo', async () => {
  const { store, shown } = await changes([visit], ['c0'], true)
  const agent = store.state.agent!
  const last = { ...agent.receipts[0]!, outcome: 'partial' as const, wrote: true, message: '第三镜还没配音' }
  const older = { ...last, turn: 'older' }
  const show = (receipt: Receipt) => shown.settle(() => store.set({ agent: { ...agent, receipts: [receipt, older] } }))
  const controls = ['查看剪辑改动']
  await show(last)
  await shown.type(FIELD, words)
  for (const label of controls) expect(shown.said()).toContain(label)
  await show({ ...last, undone: true })
  for (const label of controls) expect(shown.said()).not.toContain(label)
  expect(shown.text()).toContain('当前没有可恢复的剪辑改动')
  await show(last)
  for (const label of controls) expect(shown.said()).toContain(label)
  expect(shown.text()).toContain('仅恢复「渡轮」')
})

it('ignores a late visit from an undone receipt but follows the next edit', async () => {
  const edit = { ...step, workspace: 'edit' as const, reason: visit.reason }
  const { store, shown } = line({ step: edit, wrote: true, undone: true })
  Object.assign(document, { hasFocus: () => true })
  vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  await shown.settle(() => store.set({ workspace: 'board' }))
  shown.show(<Watching store={store} />)
  expect(store.state.workspace).toBe('board')
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [{ ...turn, turn: 'next', step: edit }] } }))
  expect(store.state.workspace).toBe('edit')
})

it('does not act on an outdated receipt while a newer correction is being read', async () => {
  const { store, shown, prompt, decide } = await changes([visit], ['c0'], true)
  const refresh = Promise.withResolvers<CutDesk>()
  vi.mocked(api.agentCutDesk).mockReturnValueOnce(refresh.promise)
  await shown.type(FIELD, words)
  const receipts = store.state.agent!.receipts.map((r) => ({ ...r, desk: { ...hint, version: 4 } }))
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, receipts } }))
  await shown.press(FIELD, 'Enter')
  await shown.settle(() => refresh.resolve({ ...desk, version: 4, visits: [{ ...visit, applied: [] }] }))
  expect(shown.text()).toContain('没有与之匹配')
  expect(shown.valueOf(FIELD)).toBe(words)
  expect(decide).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

it('retains the exact draft after a refused correction, without resubmitting as a prompt', async () => {
  const { shown, prompt, decide } = await changes([visit])
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  decide.mockRejectedValueOnce(new Error('镜头已被修改'))
  await shown.type(FIELD, words)
  await shown.press(FIELD, 'Enter')
  expect(shown.valueOf(FIELD)).toBe(words)
  await shown.press(FIELD, 'Enter')
  expect(shown.valueOf(FIELD)).toBe('')
  expect(prompt).not.toHaveBeenCalled()
})

function Folded({ store }: { store: Store }) {
  useCutDesk(store)
  return <PromptLine store={store} open={false} close={() => undefined} field={createRef()} covered={false} />
}

const recovery = {
  id: 'ticket',
  label: '完成灯塔短片',
  instruction: '完成灯塔短片，保留原对白。',
  at: 100,
  completed: ['拆分镜头', '已提交配音'],
  interrupted: '等待配音结果',
  changed: true,
  review: true,
  provider: 'sea',
  model: 'eye',
  blockedSpend: true,
  target: { episodeId: step.episodeId, cutId: step.cutId },
} satisfies AgentRecovery

const script = '她回头看向码头。'
const scripts = {
  'story/second': { id: 'story/second', type: 'story', params: { title: '归航', script, shots: [] } },
}

it('surfaces a folded interruption and follows the approved turn once without replaying its work or replacing the draft', async () => {
  const grant = Promise.withResolvers<{ turn: string }>()
  const resume = vi.spyOn(api, 'agentResume').mockReturnValue(grant.promise)
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset()
  vi.mocked(api.agentRecoveries).mockResolvedValue([recovery])
  const { store, shown } = line()
  await shown.type(FIELD, '另一件事')
  shown.show(<Folded store={store} />)
  await shown.settle()
  expect(shown.text()).toContain('1 个任务待续作')
  expect(shown.text()).not.toContain(recovery.instruction)
  await shown.click('查看中断任务')
  for (const note of ['已提交配音', '等待配音结果', '项目已变更', '剪辑先审后改', '海风', 'eye', 'US$1.00', '不能发起新的生成'])
    expect(shown.text()).toContain(note)
  expect(resume).not.toHaveBeenCalled()
  await shown.click('确认续作')
  await shown.click('确认续作')
  expect(resume).toHaveBeenCalledExactlyOnceWith('doc', recovery.id)
  // The running channel can beat the resume reply and remove the notice.
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [turn] } }))
  await shown.settle(() => grant.resolve({ turn: turn.turn }))
  expect(store.state).toMatchObject({
    workspace: 'edit',
    agentDraft: '另一件事',
    agentPrompts: [{ turn: turn.turn, text: recovery.instruction }],
    openAgent: true,
  })
  const failed: Receipt = {
    ...turn,
    at: 500,
    outcome: 'error',
    reply: '',
    entries: [],
    total: [],
    counts: { created: 0, changed: 0, generated: 0 },
    wrote: false,
  }
  vi.mocked(api.agentRecoveries).mockResolvedValue([])
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [], receipts: [failed] } }))
  shown.show(<PromptLine store={store} open close={() => undefined} field={createRef()} covered={false} />)
  expect(shown.said()).not.toContain('重试')
  await shown.press(FIELD, 'ArrowUp')
  expect(shown.valueOf(FIELD)).toBe(recovery.instruction)
  await shown.press(FIELD, 'Enter')
  await shown.click('返回草稿')
  expect(shown.valueOf(FIELD)).toBe('另一件事')
  expect(prompt).not.toHaveBeenCalled()
})

it('returns to the original cut, reloads its ticket and asks before discarding only the selected task', async () => {
  const discard = vi.spyOn(api, 'agentDiscard').mockResolvedValue(undefined)
  const resume = vi.spyOn(api, 'agentResume').mockReset()
  const other = { ...recovery, id: 'other', label: '其他任务', instruction: '补充字幕' }
  const ready = { ...recovery, target: { episodeId: 'second', cutId: step.cutId }, blockedSpend: false }
  const blocked = { ...ready, stopped: '请先切回原剪辑' }
  vi.mocked(api.agentRecoveries).mockResolvedValue([other, blocked])
  const { store, shown } = line(undefined, scripts)
  await shown.settle()
  await shown.click('查看中断任务')
  await shown.click('下一项')
  expect(shown.text()).toContain('请先切回原剪辑')
  await shown.click('确认续作')
  vi.mocked(api.agentRecoveries).mockResolvedValue([other, ready])
  await shown.click('查看原剪辑')
  expect(store.state.opened).toMatchObject({ episode: 'second' })
  expect(shown.text()).toContain('付费生成需重新确认预算')
  await shown.click('放弃续作')
  expect(shown.text()).toContain('不会取消已提交的生成')
  await shown.click('返回')
  expect(discard).not.toHaveBeenCalled()
  await shown.click('放弃续作')
  vi.mocked(api.agentRecoveries).mockResolvedValue([other])
  await shown.click('确认放弃')
  expect(discard).toHaveBeenCalledExactlyOnceWith('doc', ready.id)
  expect(resume).not.toHaveBeenCalled()
  expect(shown.text()).toContain(other.label)
  expect(shown.text()).not.toContain(recovery.label)
})

it('keeps old task details off a new account and rechecks on reconnect, not on every edit', async () => {
  const first = Promise.withResolvers<AgentRecovery[]>()
  const read = vi.mocked(api.agentRecoveries).mockResolvedValueOnce([recovery]).mockReturnValueOnce(first.promise)
  const { store, shown } = line()
  await shown.settle()
  await shown.click('查看中断任务')
  await shown.settle(() => store.set({ online: false }))
  await shown.settle(() => first.resolve([recovery]))
  expect(shown.text()).not.toContain(recovery.label)
  expect(shown.said()).not.toContain('查看中断任务')
  read.mockRejectedValueOnce(new Error('读取任务失败')).mockResolvedValue([{ ...recovery, label: '新任务', instruction: '新要求' }])
  await shown.settle(() => store.set({ principal: { ...store.state.principal, account: 'another' }, online: true }))
  // A handover drops the preceding account's agent channel until the new snapshot arrives.
  expect(shown.said()).not.toContain('查看中断任务')
  await shown.settle(() => store.set({ agent: { providers: [], running: [], receipts: [] } }))
  expect(shown.text()).toContain('中断任务读取失败')
  await shown.click('查看中断任务')
  expect(shown.text()).toContain('新要求')
  expect(shown.text()).not.toContain(recovery.instruction)
  const calls = read.mock.calls.length
  await shown.settle(() => store.set({ rev: 3 }))
  await shown.settle(() => store.set({ rev: 4 }))
  expect(read).toHaveBeenCalledTimes(calls)
  expect(shown.said()).not.toContain('确认续作')
})

it('allows a task to be discarded but not sent to a different model or redirected to a missing cut', async () => {
  const resume = vi.spyOn(api, 'agentResume').mockReset()
  const discard = vi.spyOn(api, 'agentDiscard').mockReset().mockResolvedValue(undefined)
  const missing = { ...recovery, target: { ...recovery.target, cutId: 'removed' } }
  vi.mocked(api.agentRecoveries).mockResolvedValue([{ ...recovery, id: 'first', model: 'previous' }, missing])
  const { shown } = line()
  await shown.settle()
  await shown.click('查看中断任务')
  expect(shown.text()).toContain('previous')
  await shown.click('确认续作')
  await shown.click('下一项')
  expect(shown.text()).toContain('原剪辑版本已不存在')
  expect(shown.said()).not.toContain('查看原剪辑')
  await shown.click('确认续作')
  expect(resume).not.toHaveBeenCalled()
  await shown.click('放弃续作')
  vi.mocked(api.agentRecoveries).mockResolvedValue([])
  await shown.click('确认放弃')
  expect(discard).toHaveBeenCalledExactlyOnceWith('doc', missing.id)
})

it('offers only confirmed discard for an unreadable record and keeps its neighbour resumable', async () => {
  const damaged: AgentRecovery = { unreadable: true, id: 'damaged', label: '损坏的任务记录', stopped: '无法读取原任务' }
  const discard = vi.spyOn(api, 'agentDiscard').mockReset().mockResolvedValue(undefined)
  const resume = vi.spyOn(api, 'agentResume').mockReset().mockResolvedValue({ turn: 'continued' })
  vi.mocked(api.agentRecoveries).mockResolvedValue([damaged, recovery])
  const { shown } = line()
  await shown.settle()
  await shown.click('查看中断任务')
  expect(shown.text()).toContain(damaged.label)
  expect(shown.text()).toContain(damaged.stopped)
  expect(shown.text()).not.toMatch(/海风|计费|US[$]|已完成|中断时|查看任务原文/)
  expect(shown.said()).not.toContain('确认续作')
  await shown.click('下一项')
  expect(shown.text()).toContain(recovery.label)
  expect(shown.said()).toContain('确认续作')
  await shown.click('上一项')
  await shown.click('放弃续作')
  expect(discard).not.toHaveBeenCalled()
  expect(resume).not.toHaveBeenCalled()
  vi.mocked(api.agentRecoveries).mockResolvedValue([recovery])
  await shown.click('确认放弃')
  expect(discard).toHaveBeenCalledExactlyOnceWith('doc', damaged.id)
  await shown.click('确认续作')
  expect(resume).toHaveBeenCalledExactlyOnceWith('doc', recovery.id)
})

it('requires a fresh preview after a refused resume and never switches to an ordinary prompt', async () => {
  vi.mocked(api.agentRecoveries).mockResolvedValue([recovery])
  const resume = vi.spyOn(api, 'agentResume').mockReset().mockRejectedValueOnce(new Error('任务已经续作'))
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset()
  const { shown } = line()
  await shown.settle()
  await shown.click('查看中断任务')
  await shown.click('确认续作')
  expect(shown.text()).toContain('任务已经续作')
  vi.mocked(api.agentRecoveries).mockResolvedValue([])
  await shown.click('重新查看')
  expect(shown.said()).not.toContain('确认续作')
  expect(resume).toHaveBeenCalledOnce()
  expect(prompt).not.toHaveBeenCalled()
})

it.each(['project', 'account', 'revision', 'connection', 'cost', 'close'])(
  'never resumes after a %s change during save',
  async (change) => {
    const resume = vi.spyOn(api, 'agentResume').mockReset()
    vi.mocked(api.agentRecoveries).mockResolvedValue([recovery])
    const { store, shown } = line()
    await shown.settle()
    await shown.click('查看中断任务')
    const save = Promise.withResolvers<boolean>()
    const forget = register({ left: () => '正在保存', save: () => save.promise })
    try {
      await shown.click('确认续作')
      if (change === 'close') await shown.click('关闭预览')
      await shown.settle(() => {
        if (change === 'project') store.set({ documentId: 'other' })
        if (change === 'account') store.set({ principal: { ...store.state.principal, account: 'other' } })
        if (change === 'revision') store.set({ rev: 3 })
        if (change === 'connection') store.set({ online: false })
        if (change === 'cost') {
          const { preferences } = store.state
          store.set({ preferences: { ...preferences, agent: { ...preferences.agent, turnCap: { amount: 20, currency: 'USD' } } } })
        }
        save.resolve(true)
      })
      expect(resume).not.toHaveBeenCalled()
      expect(store.state.agentSending).toBeNull()
    } finally {
      forget()
    }
  },
)

it('previews a whole-film materials request from a script alone, then syncs the current episode before a new turn without sending the draft', async () => {
  const { store, shown } = line(undefined, scripts)
  Object.assign(document, { hasFocus: () => true })
  const report = vi.spyOn(api, 'reportView').mockReset().mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset().mockResolvedValue({ turn: 'plan' })
  expect(shown.said()).not.toContain('从剧本备齐素材')
  await shown.type(FIELD, '私密草稿')
  shown.show(<Watching store={store} />)
  await shown.settle(() => store.set({ workspace: 'script', opened: { episode: 'second', cuts: {} } }))
  const offers = () => shown.said().filter((name) => ['把剧本拆成分镜', '从剧本备齐素材', '不附带剧本 2 字'].includes(name))
  expect(offers()).toEqual(['把剧本拆成分镜', '从剧本备齐素材'])
  const said = { turn: 't0', at: 1, parts: [{ is: 'asked' as const, text: '早' }], ended: { at: 2, outcome: 'done' as const } }
  const scriptSelection = { start: 0, end: 2, text: script.slice(0, 2) }
  await shown.settle(() => store.set({ talk: { ...store.state.talk, turns: [said] } as never, scriptSelection }))
  expect(offers()).toEqual(['不附带剧本 2 字', '从剧本备齐素材'])
  await shown.click('从剧本备齐素材')
  expect(shown.text()).toContain('预算')
  expect(prompt).not.toHaveBeenCalled()
  await shown.click('关闭预览')
  expect(shown.valueOf(FIELD)).toBe('私密草稿')
  await shown.click('从剧本备齐素材')
  report.mockClear()
  await shown.click('发送备料请求')
  expect(report.mock.lastCall?.[0].film?.episode).toBe('second')
  const text = prompt.mock.lastCall?.[0] ?? ''
  for (const word of ['剧本', '分镜', '复用', '画面', '对白', '环境声', '拟音', '模型', '预算', '等我确认', '当前剪辑版本'])
    expect(text).toContain(word)
  expect(text).not.toContain(script)
  expect(text).not.toContain('私密草稿')
  expect(prompt).toHaveBeenCalledExactlyOnceWith(text, undefined, false)
  expect(store.state).toMatchObject({ agentDraft: '私密草稿', agentPrompts: [{ turn: 'plan', text }] })
})

it('withholds the material request when another episode replaces the reviewed script while reporting', async () => {
  const { store, shown } = line(undefined, scripts)
  Object.assign(document, { hasFocus: () => true })
  const report = vi.spyOn(api, 'reportView').mockReset().mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockReset()
  await shown.settle(() => store.set({ workspace: 'board', opened: { episode: 'second', cuts: {} } }))
  shown.show(<Watching store={store} />)
  await shown.click('从剧本备齐素材')
  const sending = Promise.withResolvers<void>()
  report.mockReturnValueOnce(sending.promise)
  await shown.click('发送备料请求')
  await shown.settle(() => store.set({ opened: { episode: 'episode-1', cuts: {} } }))
  await shown.settle(() => sending.resolve())
  expect(prompt).not.toHaveBeenCalled()
  expect(shown.said()).not.toContain('发送备料请求')
})

it('shares one desk request, ignores stale replies and another page, and keeps pending changes reachable', async () => {
  const { store, shown } = line()
  const old = Promise.withResolvers<CutDesk>()
  const pending = { ...visit, state: 'pending' as const, applied: [] }
  const read = vi
    .spyOn(api, 'agentCutDesk')
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue({ ...desk, visits: [pending] })
  const update = (t: AgentTurn) => shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [t] } }))
  store.set({ agentManual: turn.turn })
  await update({ ...turn, client: 'other-page', desk: hint })
  expect(read).not.toHaveBeenCalled()
  await update({ ...turn, desk: { version: 2, pending: false } })
  await update({ ...turn, desk: { ...hint, pending: true } })
  await shown.settle(() => old.resolve({ ...desk, version: 2 }))
  expect(read).toHaveBeenCalledTimes(2)
  expect(store.state.workspace).toBe('canvas')
  expect(shown.said()).toContain('查看待确认改动')
  await shown.click('查看待确认改动')
  expect(store.state).toMatchObject({
    workspace: 'edit',
    agentVisit: { turn: 't1', visit: 'last' },
    panels: { edit: { right: true } },
    agentSeek: { clip: 'c0', frame: 0 },
  })
})

it('opens a pending visit once after its revision arrives and never reopens on a status update', async () => {
  const { store, shown } = line()
  const pending = { ...visit, state: 'pending' as const, applied: [], rev: 4 }
  const current = { ...turn, desk: { ...hint, pending: true } }
  const decide = vi.spyOn(api, 'agentCutDecide').mockReset()
  vi.spyOn(api, 'agentCutDesk').mockResolvedValue({ ...desk, visits: [pending] })
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running: [current] } }))
  expect(store.state.workspace).toBe('canvas')
  await shown.settle(() => store.set({ rev: 4 }))
  expect(store.state.agentVisit).toEqual({ turn: turn.turn, visit: pending.id })
  await shown.settle(() => store.set({ agentVisit: null, agent: { ...store.state.agent!, running: [{ ...current, status: '等待确认' }] } }))
  expect(store.state.agentVisit).toBeNull()
  expect(decide).not.toHaveBeenCalled()
})

it('opens a cut to review once the question’s card over the page is answered, and still follows', async () => {
  const { store, shown } = line()
  vi.spyOn(api, 'agentCutDesk').mockResolvedValue({ ...desk, visits: [{ ...visit, state: 'pending', applied: [] }] })
  const release = holdModal('ask', { above: true })
  onTestFinished(release)
  store.set({ cornerOpen: true })
  const running = [{ ...turn, desk: { ...hint, pending: true } }]
  await shown.settle(() => store.set({ agent: { ...store.state.agent!, running } }))
  const waiting = [store.state.agentVisit, store.state.agentManual]
  release()
  await shown.settle(() => store.set({ cornerOpen: false }))
  expect([waiting, store.state.agentVisit]).toEqual([[null, null], { turn: turn.turn, visit: visit.id }])
})
