import type { NodeRecord } from '@picreation/core'
import { thumbUrl, type Session } from '@picreation/kernel/shared/api'
import { filmEdit, filmPlace, openFilm, readFilm, type Episode, type Film, type FilmEdit } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { act, useState, type ReactNode } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mount } from '../fakeDom'
import { ScriptPeople } from '../film/ScriptPeople'
import { api } from '../bridge'
import { Header } from '../chrome/Header'
import { LibraryPanel } from '../chrome/LibraryPanel'
import { Sidebar } from '../chrome/Sidebar'
import { makePicture } from '../film/assemble'
import { goTo } from '../pages'
import { Store, useStore } from '../store'
import { register } from '../unsaved'
import { linOf, storyOf } from './fakeStory'
import type { Shot } from '@picreation/kernel/shared/shotTable'
import * as draft from './draft'
import type { StoryDraft, StoryShot } from './draft'
import { StoryEditor } from './StoryEditor'
import { findSourceRange, isSourceChanged, resolveShotMedia, shotRefStatus } from './shotPresentation'

vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock('../chrome/Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

let nextMockId = 1
const makeShot = (fields: Partial<Shot> = {}): StoryShot => ({
  id: `shot-${nextMockId++}`,
  number: fields.number ?? '',
  action: fields.action ?? '',
  people: fields.people ?? '',
  scene: fields.scene ?? '',
  sound: fields.sound ?? '',
  duration: fields.duration ?? '',
  references: fields.references ?? '',
  source: fields.source ?? '',
  imageIds: [],
})

const draftHarness = vi.hoisted(() => ({
  initial: { title: '', script: '', shots: [] as StoryShot[] },
  flush: vi.fn(async () => true),
  linked: vi.fn((_shotId: string): string | undefined => undefined),
  latest: null as StoryDraft | null,
}))

vi.mock('./draft', () => ({
  newShot: (fields?: Partial<Shot>) => makeShot(fields),
  useStory: (store: Store) => {
    const [plan, setPlan] = useState<StoryDraft>(() => draftHarness.initial)
    const doc = useStore(store, (s) => s.doc)
    draftHarness.latest = plan
    return {
      film: openFilm(readFilm(doc.nodes).film, store.state.opened),
      plan,
      change: (next: StoryDraft | ((prev: StoryDraft) => StoryDraft)) =>
        setPlan((prev) => {
          const updated = typeof next === 'function' ? next(prev) : next
          draftHarness.latest = updated
          return updated
        }),
      flush: () => draftHarness.flush(),
      linked: (shotId: string) => draftHarness.linked(shotId),
    }
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  nextMockId = 1
  draftHarness.initial = { title: '', script: '', shots: [] }
  draftHarness.flush = vi.fn(async () => true)
  draftHarness.linked = vi.fn(() => undefined)
  draftHarness.latest = null
  vi.stubGlobal('navigator', { platform: 'Linux' })
})

const asset = (ch: string) => `${ch.repeat(64)}.png`
const pictureNode = (id: string, name: string, file: string, shotId?: string) => ({
  id,
  type: 'image',
  position: { x: 0, y: 0 },
  params: { name, recipe: null, results: [{ asset: file, width: 512, height: 512 }], current: 0, size: 512, ...(shotId && { shotId }) },
})

const settings = { model: '', width: 1344, height: 768, tier: '', count: 1, samplerDefaults: {}, vramReserveBytes: 0 }

function storyStore(over: object = {}) {
  const session = {
    documentId: 'opening',
    project: { name: '潮汐来信', dir: '/projects/tide' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    history: {},
    runs: [],
    downloads: { downloads: [] },
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    models: { models: [], folders: [] },
    envs: [],
    openRequests: [],
    settings,
    contributions: { entries: [] },
    backend: { models: [], backends: [], runsOn: {} },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'own'] },
    ...over,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'script' })
  return store
}

/** The page under the header all of a film's pages have. */
const headed = (store: Store, mode: 'script' | 'board') => (
  <>
    <Header store={store} />
    <Sidebar store={store} />
    <LibraryPanel store={store} />
    <StoryEditor store={store} mode={mode} />
  </>
)

const { film: emptyFilm } = readFilm({})
/** The nodes `edit` puts into a document. */
const nodesOf = ({ put }: FilmEdit) =>
  Object.fromEntries(put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }]))
const storedFilm = (film: Film) => nodesOf(filmEdit(emptyFilm, film, {}, 1))

/** Where the canvas was left, at a card and a shot, which what is shown on it next takes the place of. */
const leftAt = { selected: new Set(['before']), focusShot: 's9' }

function savedStoryDocument(title: string, script: string, over: Partial<Episode> = {}) {
  const episode = { ...emptyFilm.episodes[0]!, name: '第一场', story: { title, script, shots: [] }, ...over }
  return { nodes: storedFilm({ ...emptyFilm, episodes: [episode] }), edges: {} }
}

function twoEpisodes(story = emptyFilm.episodes[0]!.story) {
  const first = emptyFilm.episodes[0]!
  const episodes = [
    { ...first, story },
    { ...first, id: 'two', name: '第 2 集' },
  ]
  return { nodes: storedFilm({ ...emptyFilm, episodes }), edges: {} }
}

/** Let a save, an undo or a change of episode update the draft through the page's writer. */
async function editInProject() {
  const actual = await vi.importActual<typeof draft>('./draft')
  vi.spyOn(draft, 'useStory').mockImplementation(actual.useStory)
}

/** The project of `store` takes each save, and the page hears of it. */
const takeSaves = (store: Store) =>
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => {
    const edit = args as FilmEdit
    const kept = Object.entries(store.state.doc.nodes).filter(([id]) => !edit.remove.includes(id))
    const rev = store.state.rev + 1
    store.set({ doc: { ...store.state.doc, nodes: { ...Object.fromEntries(kept), ...nodesOf(edit) } }, rev })
    return { ok: true, rev, result: null }
  })
/** The project agrees to whatever the page has it do with whole shots, which the page then hears of by itself. */
const takeCommands = () => vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 0, result: null })
/** The first episode as the project of `store` has it. */
const savedEpisode = (store: Store) => readFilm(store.state.doc.nodes).film.episodes[0]!

it('offers editing alongside the storyboard and extracts selected text into a shot without leaving the script', async () => {
  const store = storyStore()
  const shown = mount(<StoryEditor store={store} mode="script" />)

  expect(shown.tagged('main')).toEqual([expect.objectContaining({ 'aria-label': '剧本' })])

  await shown.click('自己写')
  await shown.type('剧本', '潮水退去。\n  阿遥听见远处的船笛。\n')
  expect(shown.said()).not.toContain('添加到分镜')

  // Select the second line verbatim (including leading indentation) and add it without leaving script view.
  await shown.fire('mouseup', 'script-editor', {}, { value: '潮水退去。\n  阿遥听见远处的船笛。\n', selectionStart: 6, selectionEnd: 18 })
  await shown.click('添加到分镜')

  expect(store.state.workspace).toBe('script')
  expect(draftHarness.latest?.shots).toEqual([
    expect.objectContaining({
      number: '',
      action: '  阿遥听见远处的船笛。',
      source: '  阿遥听见远处的船笛。',
      anchor: { start: 6, end: 18 },
    }),
  ])
  expect(shown.text()).toContain('分镜（1）')
})

it('has the passage the person selected at hand for 小派, not one 小派 showed them, and none after the page is left', async () => {
  const script = '潮水退去。\n阿遥听见船笛。'
  draftHarness.initial = { title: '', script, shots: [] }
  const store = storyStore()
  const shown = mount(<StoryEditor store={store} mode="script" />)
  const select = () => shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: 5 })
  await select()
  expect(store.state.scriptSelection).toEqual({ start: 0, end: 5, text: '潮水退去。' })
  expect(shown.tagged('mark')).toHaveLength(0)
  await shown.settle(() => store.set({ passageGoes: true }))
  expect(shown.tagged('mark')).toHaveLength(1)
  await shown.settle(() => store.set({ scriptJump: { start: 6, end: 13, text: '阿遥听见船笛。' } }))
  expect(store.state.scriptSelection).toBeNull()
  // A browser tells of the selection the page set as it does of one a person draws.
  const same = () => shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 6, selectionEnd: 13 })
  await same()
  expect(store.state.scriptSelection).toBeNull()
  await shown.fire('mousedown', 'script-editor', { button: 0 })
  await same()
  expect(store.state.scriptSelection).toEqual({ start: 6, end: 13, text: '阿遥听见船笛。' })
  await select()
  shown.show(null)
  expect(store.state.scriptSelection).toBeNull()
})

it('copies only a saved UTF-16 selection with the exact MCP range for an external agent', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText } })
  const script = '前文不应泄露\n  阿遥😀\n尾文不应泄露'
  const source = '  阿遥😀'
  const start = script.indexOf(source)
  const end = start + source.length
  draftHarness.initial = { title: '', script, shots: [] }
  const store = storyStore({ document: savedStoryDocument('', script) })
  const shown = mount(<StoryEditor store={store} mode="script" />)

  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: start, selectionEnd: end })
  await shown.click('复制给助手')
  await shown.settle()

  expect(draftHarness.flush).toHaveBeenCalledOnce()
  expect(writeText).toHaveBeenCalledOnce()
  const copied = writeText.mock.calls[0]?.[0] ?? ''
  expect(copied).toContain(JSON.stringify({ episodeId: 'episode-1', scene: '第一场', anchor: { start, end } }))
  expect(copied).toContain(`已选原文：\n${source}`)
  expect(copied).not.toContain('前文不应泄露')
  expect(copied).not.toContain('尾文不应泄露')
})

it('keeps the selected passage and offers newly authorized agents on return from settings', async () => {
  const script = '她回到防波堤。'
  draftHarness.initial = { title: '码头', script, shots: [] }
  vi.spyOn(api, 'devices')
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'new', name: 'Codex', kind: 'agent', scopes: ['view', 'edit'], expiresAt: null }] as never)
  const store = storyStore({
    document: savedStoryDocument('码头', script),
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'admin'] },
  })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 1, selectionEnd: 6 })
  await shown.click('请求分镜')
  await shown.click('管理外部 Agent')
  await shown.settle(() => store.set({ place: { place: 'canvas' } }))
  expect(shown.text()).toContain('选中 5 字')
  expect(shown.text()).toContain('Codex')
})

it('queues one saved selection for a chosen editable external agent without changing the script', async () => {
  const script = '阿遥在防波堤听见父亲的录音。'
  const source = '父亲的录音'
  const start = script.indexOf(source)
  const end = start + source.length
  draftHarness.initial = { title: '防波堤', script, shots: [] }
  vi.spyOn(api, 'devices').mockResolvedValue([
    { id: 'agent-id', name: 'Claude Code', kind: 'agent', scopes: ['view', 'edit'], expiresAt: null },
  ] as never)
  const store = storyStore({
    document: savedStoryDocument('防波堤', script),
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'admin'] },
  })
  takeSaves(store)
  const shown = mount(<StoryEditor store={store} mode="script" />)

  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: start, selectionEnd: end })
  await shown.click('请求分镜')
  await vi.waitFor(() => expect(shown.text()).toContain('Claude Code'))
  expect(shown.text()).toContain(`选中 ${source.length} 字和关联参考 · 仅返回建议`)
  await shown.click('选择 Claude Code')
  await shown.click('提交请求')
  await vi.waitFor(() => expect(shown.text()).toContain('等待助手处理'))

  const saved = savedEpisode(store)
  expect(saved.storyRequest).toMatchObject({
    agentId: 'agent-id',
    scene: '防波堤',
    source,
    anchor: { start, end },
  })
  expect(saved.story).toEqual({ title: '防波堤', script, shots: [] })
  expect(shown.text()).not.toContain('agent-id')
})

/** The script page with a storyboard request of its whole script about to be submitted, which `answer` answers. */
async function requesting(answer: (take: () => Promise<number>, tries: number) => Promise<Awaited<ReturnType<typeof api.execute>>>) {
  const script = '阿遥看向灯塔。'
  draftHarness.initial = { title: '防波堤', script, shots: [] }
  vi.spyOn(api, 'devices').mockResolvedValue([
    { id: 'agent-id', name: 'Codex', kind: 'agent', scopes: ['view', 'edit'], expiresAt: null },
  ] as never)
  const store = storyStore({
    document: savedStoryDocument('防波堤', script),
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'admin'] },
  })
  const taken = takeSaves(store).getMockImplementation()!
  const ids: (string | undefined)[] = []
  vi.spyOn(api, 'execute').mockImplementation((request) => {
    // The project does what it is sent twice under one id once.
    const again = request.id !== undefined && ids.includes(request.id)
    ids.push(request.id)
    return answer(async () => (again ? store.state.rev : (await taken(request)).rev), ids.length)
  })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  await shown.click('请求分镜')
  await vi.waitFor(() => expect(shown.text()).toContain('Codex'))
  await shown.click('选择 Codex')
  await shown.click('提交请求')
  return { store, shown, ids }
}

it('has a request submitted, and cancelled, that the project could not write to its file yet', async () => {
  const { shown } = await requesting(async (take) => ({ ok: false, code: 'unsaved', message: '项目未保存到磁盘', rev: await take() }))
  await vi.waitFor(() => expect(shown.text()).toContain('等待助手处理'))
  expect(shown.text()).not.toContain('未提交')
  await shown.click('取消请求')
  await vi.waitFor(() => expect(shown.text()).not.toContain('等待助手处理'))
  expect(shown.text()).not.toContain('未取消')
})

it.each([
  ['asks again under the same id where the answer to a request is lost, and has it submitted', 1, '等待助手处理'],
  ['does not call a request unsubmitted that no answer tells of', 2, '未连接，提交状态待确认'],
])('%s', async (_, lost, says) => {
  const { shown, ids } = await requesting(async (take, tries) => {
    const rev = await take()
    if (tries <= lost) throw new TypeError('Failed to fetch')
    return { ok: true, rev, result: null }
  })
  await vi.waitFor(() => expect(shown.text()).toContain(says))
  expect(shown.text()).not.toContain('未提交')
  expect([ids.length, new Set(ids).size, typeof ids[0]]).toEqual([2, 1, 'string'])
})

it('does not submit a stale selected source or overwrite a pending request', async () => {
  const script = '阿遥看向灯塔。'
  draftHarness.initial = { title: '防波堤', script, shots: [] }
  vi.spyOn(api, 'devices').mockResolvedValue([
    { id: 'agent-id', name: 'Codex', kind: 'agent', scopes: ['view', 'edit'], expiresAt: null },
  ] as never)
  const execute = vi.spyOn(api, 'execute')
  const staleStore = storyStore({
    document: savedStoryDocument('防波堤', '阿遥走向灯塔。'),
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'admin'] },
  })
  const stale = mount(<StoryEditor store={staleStore} mode="script" />)
  await stale.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  await stale.click('请求分镜')
  await vi.waitFor(() => expect(stale.text()).toContain('Codex'))
  await stale.click('选择 Codex')
  await stale.click('提交请求')
  await vi.waitFor(() => expect(stale.text()).toContain('原文已修改，请重新选择'))
  expect(execute).not.toHaveBeenCalled()

  const pendingStore = storyStore({
    document: savedStoryDocument('防波堤', script, {
      storyRequest: { id: 'request', agentId: 'agent-id', scene: '防波堤', source: script, anchor: { start: 0, end: script.length } },
    }),
    principal: { id: 'owner', name: '小林', kind: 'person', scopes: ['view', 'edit', 'admin'] },
  })
  const shown = mount(<StoryEditor store={pendingStore} mode="script" />)
  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  expect(shown.tagged('button').find((button) => button['aria-label'] === '请求分镜')).toEqual(expect.objectContaining({ disabled: '' }))
  expect(shown.text()).toContain('等待助手处理')

  takeSaves(pendingStore)
  await shown.click('取消请求')
  await vi.waitFor(() => expect(savedEpisode(pendingStore).storyRequest).toBeUndefined())
  expect(savedEpisode(pendingStore).story).toEqual({ title: '防波堤', script, shots: [] })
})

it('does not copy a failed save or any selection for a view-only member', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText } })
  const script = '阿遥看向灯塔。'
  draftHarness.initial = { title: '防波堤', script, shots: [] }
  draftHarness.flush = vi.fn(async () => false)
  const shown = mount(<StoryEditor store={storyStore({ document: savedStoryDocument('防波堤', script) })} mode="script" />)

  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  await shown.click('复制给助手')
  await shown.settle()
  expect(writeText).not.toHaveBeenCalled()
  expect(shown.text()).toContain('保存失败，未复制')

  draftHarness.flush = vi.fn(async () => true)
  const viewer = mount(
    <StoryEditor
      store={storyStore({
        document: savedStoryDocument('防波堤', script),
        principal: { id: 'viewer', name: '访客', kind: 'person', scopes: ['view'] },
      })}
      mode="script"
    />,
  )
  await viewer.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  expect(viewer.said()).not.toContain('复制给助手')
  expect(writeText).not.toHaveBeenCalled()
})

it('refuses an overlong selection before it can reach the clipboard', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText } })
  const script = '原文'.repeat(3001)
  draftHarness.initial = { title: '防波堤', script, shots: [] }
  const shown = mount(<StoryEditor store={storyStore({ document: savedStoryDocument('防波堤', script) })} mode="script" />)

  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  await shown.click('复制给助手')
  await shown.settle()

  expect(draftHarness.flush).not.toHaveBeenCalled()
  expect(writeText).not.toHaveBeenCalled()
  expect(shown.tagged('button').find((button) => button['aria-label'] === '复制给助手')).toEqual(expect.objectContaining({ disabled: '' }))
})

it('matches whole source excerpts when locating, alerts when edited past 12 chars or fully deleted, and never selects unrelated text', async () => {
  const quote = '一二三四五六七八九十十一十二后半段原文'
  const shot = { ...makeShot({ action: quote, source: quote }), id: 's1', anchor: { start: 0, end: quote.length } }

  // Shifted intact paragraph resolves to its exact new range.
  const shifted = `前文新增。\n${quote}`
  expect(findSourceRange(shifted, shot)).toEqual({ start: 6, end: 6 + quote.length })
  expect(isSourceChanged(shifted, shot)).toBe(false)

  // Editing after the first 12 characters or deleting the entire script marks the source changed.
  const tailEdited = '一二三四五六七八九十十一十二已改成别的话'
  expect(findSourceRange(tailEdited, shot)).toBeNull()
  expect(isSourceChanged(tailEdited, shot)).toBe(true)
  expect(findSourceRange('', shot)).toBeNull()
  expect(isSourceChanged('', shot)).toBe(true)

  // A shot with a changed passage moves below the manuscript and never selects unrelated text.
  draftHarness.initial = { title: '潮声', script: tailEdited, shots: [shot] }
  const setSelectionRange = vi.fn()
  const store = storyStore()
  const shown = mount(<StoryEditor store={store} mode="script" />)
  await shown.fire('mouseup', 'script-editor', {}, { setSelectionRange })
  expect(shown.saidIn('script-loose')).toEqual([`镜头 1：${quote}`])
  expect(shown.text()).toContain('剧本已改')
  await shown.click(`镜头 1：${quote}`)
  expect(shown.text()).toContain('原文已修改或删除')
  expect(setSelectionRange).not.toHaveBeenCalled()

  // Deleting the entire script still shows 剧本已改 and warns without selecting anything.
  await shown.type('剧本', '')
  expect(shown.text()).toContain('剧本已改')
  await shown.click(`镜头 1：${quote}`)
  expect(shown.text()).toContain('原文已修改或删除')
  expect(setSelectionRange).not.toHaveBeenCalled()
})

it('steps through exact passages and keeps the current shot when the writer selects different words or focuses the script', async () => {
  const words = ['雨声渐停。', '灯塔亮起。']
  const script = words.join('\n')
  const shots = words.map((action, i) => makeShot({ action, source: action, number: `A${i + 1}` }))
  draftHarness.initial = { title: '', script, shots }
  const store = storyStore()
  const shown = mount(<StoryEditor store={store} mode="script" />)
  const button = (label: string) => shown.tagged('button')[shown.said().indexOf(label)]
  await shown.click('剧本更多')
  await shown.click('下一镜')
  await shown.click('剧本更多')
  expect([shown.caret(), store.state.focusShot, button('上一镜')?.disabled]).toEqual([0, shots[0]!.id, ''])
  expect(shown.text()).toContain('镜头 A1')
  await shown.click('下一镜')
  await shown.click('剧本更多')
  expect([shown.caret(), store.state.focusShot, button('下一镜')?.disabled]).toEqual([script.indexOf('灯塔'), shots[1]!.id, ''])
  expect(shown.text()).toContain('镜头 A2')
  await shown.click('剧本更多')
  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: 2 })
  expect(shown.text()).toContain('已选 2 字')
  expect(shown.text()).not.toContain('镜头 A2')
  await shown.click('剧本更多')
  await shown.click('专注')
  expect(shown.saidIn('script-lines')).toEqual([])
  await shown.click('剧本更多')
  expect(shown.said()).not.toContain('下一镜')
  await shown.click('显示对照')
  await shown.click('剧本更多')
  await shown.click('上一镜')
  expect(shown.text()).toContain('镜头 A1')
  await shown.click('取消选择')
  expect(shown.said()).not.toContain('添加到分镜')
  await shown.click('镜头 A2：灯塔亮起。')
  expect([shown.caret(), store.state.focusShot]).toEqual([script.indexOf('灯塔'), shots[1]!.id])
})

it('selects the requested occurrence once and leaves subsequent manuscript edits and cursor choices alone', async () => {
  const source = '退潮了。'
  const script = `${source}\n${source}`
  const shot = { ...makeShot({ source }), anchor: { start: source.length + 1, end: script.length } }
  draftHarness.initial = { title: '', script, shots: [shot] }
  const store = storyStore()
  store.set({ workspace: 'edit' })
  goTo(store, { workspace: 'script', shot: shot.id })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  expect([shown.focused(), shown.caret()]).toEqual(['剧本', shot.anchor.start])
  const changed = `清晨。\n${script}`
  await shown.type('剧本', changed)
  await shown.fire('mouseup', 'script-editor', {}, { selectionStart: 0, selectionEnd: 2 })
  await shown.settle(() => store.set({ rev: 1 }))
  expect(shown.text()).toContain('已选 2 字')
  expect(shown.valueOf('剧本')).toBe(changed)
})

it('locates an unbound passage by its exact offsets and never selects the replacement text of a stale link', async () => {
  const script = '海风。\n夜航。'
  const passage = { start: 4, end: 7, text: '夜航。' }
  draftHarness.initial = { title: '', script, shots: [] }
  const store = storyStore()
  goTo(store, { workspace: 'script', passage })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  expect(shown.caret()).toBe(passage.start)
  expect(shown.text()).toContain('已选 3 字')
  await shown.type('剧本', '海风。\n返航。')
  await shown.settle(() => goTo(store, { workspace: 'script', passage }))
  expect(shown.text()).toContain('原文已修改或删除')
  expect(shown.said()).not.toContain('添加到分镜')
  expect(shown.valueOf('剧本')).toBe('海风。\n返航。')
})

it('takes the field with the caret and the selection away when the page turns to another episode', async () => {
  const shot = { ...makeShot({ source: '灯塔亮了。' }), anchor: { start: 5, end: 10 } }
  draftHarness.initial = { title: '', script: '海面很静。灯塔亮了。', shots: [shot] }
  const [first] = emptyFilm.episodes
  const nodes = storedFilm({ ...emptyFilm, episodes: [first!, { ...first!, id: 'two', name: '第 2 集' }] })
  const store = storyStore({ document: { nodes, edges: {} } })
  store.set({ opened: { episode: 'two', cuts: {} } })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  await shown.click('镜头 1：灯塔亮了。')
  expect(shown.text()).toContain('已选 5 字')
  await shown.settle(() => store.set({ doc: { ...store.state.doc }, opened: { cuts: {} } }))
  expect(shown.text()).not.toContain('已选')
  await expect(shown.key('潮')).rejects.toThrow('Nothing has the focus')
})

it('preserves copy-prompt fallback, split-by-line for sound-only shots, and inline confirmation before replacing shots', async () => {
  await editInProject()
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const store = storyStore()
  const execute = takeSaves(store)
  const save = execute.getMockImplementation()!
  execute.mockImplementation(async (request) => {
    if (request.command === 'film.save') return save(request)
    const { shots } = request.args as Pick<StoryDraft, 'shots'>
    const story = { ...savedEpisode(store).story, shots }
    const rev = store.state.rev + 1
    store.set({ doc: savedStoryDocument('', '', { story }), rev })
    return { ok: true, rev, result: null }
  })
  const replaced = (shot: Partial<StoryShot>) => {
    const args = { episode: 'episode-1', shots: [expect.objectContaining(shot)] }
    const sent = execute.mock.calls.filter(([request]) => request.command === 'shot.replace')
    expect(sent).toEqual([[{ command: 'shot.replace', args, documentId: 'opening', baseRev: store.state.rev - 1 }]])
    execute.mockClear()
  }
  const shown = mount(<StoryEditor store={store} mode="script" />)

  await shown.click('自己写')
  await shown.type('剧本', '镜号\t声音\n\t潮声')
  await shown.click('剧本更多')
  await shown.click('复制指令')
  expect(shown.text()).toContain('无法访问剪贴板，请手动复制剧本')
  expect(shown.valueOf('剧本')).toBe('镜号\t声音\n\t潮声')

  // Sound-only shot table parses cleanly and switches to storyboard without forcing picture text.
  await shown.type('剧本', '镜号\t声音\n3\t潮声')
  await shown.click('拆成分镜')
  await shown.click('按行拆')
  expect(store.state.workspace).toBe('board')
  replaced({ number: '3', sound: '潮声', action: '' })

  // Saving the words the person saw as they confirmed must not invalidate the confirmation.
  shown.show(<StoryEditor store={store} mode="board" />)
  await shown.click('单镜')
  await shown.type('画面', '退潮')
  await shown.click('更多')
  await shown.click('导入分镜')
  await shown.type('粘贴分镜表', '镜号\t画面\n1\t灯塔远景')
  await shown.click('确认导入')
  expect(shown.text()).toContain('替换现有 1 个镜头')
  expect(execute).not.toHaveBeenCalled()
  await shown.click('确认替换')
  replaced({ number: '1', action: '灯塔远景' })
  await shown.click('单镜')
  expect(shown.valueOf('画面')).toBe('灯塔远景')
  await shown.click('更多')
  await shown.click('导入分镜')
  expect(shown.valueOf('粘贴分镜表')).toBe('')
})

describe('replacing the shots of an episode', () => {
  const table = '镜号\t画面\n1\t灯塔亮起'
  const another = { episode: 'two', cuts: {} }
  async function asking(kind: 'split' | 'import', mode: 'script' | 'board' = 'script', empty = false) {
    const story = { title: '', script: '灯塔亮起', shots: empty ? [] : [makeShot({ action: '退潮' })] }
    draftHarness.initial = story
    const store = storyStore({ document: twoEpisodes(story) })
    store.set({ workspace: mode })
    const execute = takeCommands()
    const shown = mount(<StoryEditor store={store} mode={mode} />)
    if (mode === 'board') await shown.click('单镜')
    if (kind === 'split') {
      await shown.click(empty ? '拆成分镜' : '剧本更多')
      await shown.click(empty ? '按行拆' : '重新拆分全部')
    } else {
      await shown.click(mode === 'board' ? '更多' : '剧本更多')
      await shown.click('导入分镜')
      await shown.type('粘贴分镜表', table)
      await shown.click('确认导入')
    }
    if (!empty) expect(shown.said()).toContain('确认替换')
    return { store, shown, execute, story }
  }

  it('withdraws the old question and imports into the newly opened episode only on a fresh request', async () => {
    await editInProject()
    const { store, shown, execute } = await asking('import')
    await shown.settle(() => store.set({ opened: another }))
    expect(shown.said()).not.toContain('确认替换')
    expect(execute).not.toHaveBeenCalled()
    await shown.click('确认导入')
    const args = { episode: 'two', shots: [expect.objectContaining({ action: '灯塔亮起' })] }
    expect(execute).toHaveBeenCalledExactlyOnceWith({ command: 'shot.replace', args, documentId: 'opening', baseRev: 0 })
  })

  it.each(['document', 'shot', 'script', 'table'] as const)('withdraws the question on a change of %s', async (change) => {
    const { store, shown, execute } = await asking(change === 'script' ? 'split' : 'import', change === 'shot' ? 'board' : 'script')
    if (change === 'document') await shown.settle(() => store.set({ documentId: 'reopened' }))
    if (change === 'shot') await shown.type('画面', '涨潮')
    if (change === 'script') await shown.type('剧本', '日出')
    if (change === 'table') await shown.type('粘贴分镜表', '日落')
    expect(shown.said()).not.toContain('确认替换')
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(['episode', 'document', 'shot', 'first shot', 'script', 'table', 'card'] as const)(
    'does not replace after a change of %s while waiting for a save',
    async (change) => {
      const saved = Promise.withResolvers<boolean>()
      draftHarness.flush.mockReturnValue(saved.promise)
      const empty = change === 'first shot'
      const { store, shown, execute, story } = await asking(change === 'table' ? 'import' : 'split', 'script', empty)
      if (!empty) await shown.click('确认替换')
      expect(draftHarness.flush).toHaveBeenCalledOnce()
      if (change === 'table') await shown.type('粘贴分镜表', '日落')
      await shown.settle(() => {
        if (change === 'episode') store.set({ opened: another })
        if (change === 'document') store.set({ documentId: 'reopened' })
        if (change === 'script') store.set({ doc: twoEpisodes({ ...story, script: '日出' }) })
        if (change === 'shot' || empty) {
          const shot = { ...(story.shots[0] ?? makeShot()), action: '涨潮' }
          store.set({ doc: twoEpisodes({ ...story, shots: [shot] }) })
        }
        if (change === 'card') {
          const card = pictureNode('a', '海', asset('a'), story.shots[0]!.id)
          store.set({ doc: { nodes: { ...store.state.doc.nodes, a: card }, edges: {} } })
        }
        saved.resolve(true)
      })
      expect(execute).not.toHaveBeenCalled()
      expect(store.state.workspace).toBe('script')
    },
  )

  it('keeps the table for a fresh confirmation when the project refuses a stale replacement', async () => {
    const { shown, store, execute } = await asking('import')
    execute.mockResolvedValueOnce({ ok: false, code: 'stale', rev: 1, message: 'stale' })
    await shown.click('确认替换')
    expect(shown.text()).toContain('项目已更新，请重试')
    expect([shown.valueOf('粘贴分镜表'), store.state.workspace]).toEqual([table, 'script'])
  })

  it.each(['table', 'episode', 'page'] as const)('does not clear or leave a new %s when the replacement arrives', async (change) => {
    const { shown, store, execute } = await asking('import')
    const sent = Promise.withResolvers<Awaited<ReturnType<typeof api.execute>>>()
    execute.mockReturnValue(sent.promise)
    await shown.click('确认替换')
    expect(execute).toHaveBeenCalledOnce()
    if (change === 'table') await shown.type('粘贴分镜表', '日落')
    if (change === 'episode') await shown.settle(() => store.set({ opened: another }))
    if (change === 'page') await shown.settle(() => store.set({ workspace: 'edit' }))
    await shown.settle(() => sent.resolve({ ok: true, rev: 0, result: null }))
    expect(store.state.workspace).toBe(change === 'page' ? 'edit' : 'script')
    expect(shown.valueOf('粘贴分镜表')).toBe(change === 'table' ? '日落' : table)
  })
})

it.each(['script', 'board'] as const)('says in the %s what an import takes and leaves out before it replaces a shot', async (mode) => {
  const store = storyStore()
  store.set({ workspace: mode })
  const shown = mount(<StoryEditor store={store} mode={mode} />)
  if (mode === 'script') {
    await shown.click('自己写')
    await shown.click('剧本更多')
  }
  await shown.click('导入分镜')
  await shown.type('粘贴分镜表', '镜号\t画面\t备注\t机型\n1\t灯塔远景\t日落前\tA7\n2\t码头\t\t')
  expect(shown.text()).toContain('2 个镜头')
  expect(shown.text()).toContain('不导入：备注、机型')
  await shown.type('粘贴分镜表', '镜号\t画面\n1')
  expect(shown.text()).not.toContain('个镜头')
  expect(shown.text()).toContain('分镜表只有表头，请添加镜头')
})

it('moves a shot from the wall menu and confirms deletion of the shot under the pointer', async () => {
  const refAsset = asset('a')
  draftHarness.initial = {
    title: '潮声',
    script: '',
    shots: [
      { ...makeShot({ action: '码头黄昏', people: '阿遥' }), id: 's1' },
      { ...makeShot({ action: '灯塔近景', duration: '3s' }), id: 's2' },
    ],
  }
  const { nodes } = savedStoryDocument('', '', { story: draftHarness.initial })
  const store = storyStore({ document: { nodes: { ...nodes, 'ref-1': pictureNode('ref-1', '阿遥定妆', refAsset) }, edges: {} } })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)

  expect(shown.tagged('main')).toEqual([expect.objectContaining({ 'aria-label': '分镜' })])
  expect(shown.text()).toContain('缺参考图')

  expect(shown.tagged('textarea')).toEqual([])
  expect(shown.text()).toContain('码头黄昏')
  expect(shown.tagged('aside')).toEqual([])
  takeSaves(store)
  await shown.click('镜头 1 更多操作')
  await shown.click('后移镜头')
  expect(savedEpisode(store).story.shots.map(({ id }) => id)).toEqual(['s2', 's1'])

  await shown.fire('contextmenu', '镜头 1', { clientX: 80, clientY: 80 })
  await shown.click('删除镜头')
  expect(shown.text()).toContain('删除镜头 1？')
  const execute = takeCommands()
  await shown.click('删除')
  expect(execute).toHaveBeenLastCalledWith({
    command: 'shot.delete',
    args: { shots: ['s1'] },
    baseRev: store.state.rev,
    documentId: store.state.documentId,
  })
})

describe('beside a cut somebody has edited', () => {
  /** A board of two shots, opened at one, whose cut has the first in one clip of 2 s and the second in two. */
  const edited = (focusShot = 's1', { voice = false, locked = false } = {}) => {
    const shots = ['s1', 's2'].map((id) => ({ ...makeShot({ duration: '5s' }), id }))
    draftHarness.initial = { title: '', script: '', shots }
    const clips = [
      { id: 'a', frames: 48 },
      { id: 'b', frames: 30 },
      { id: 'c', frames: 42 },
    ].map((clip, i) => ({ ...makePicture(24), ...clip, shotId: i ? 's2' : 's1' }))
    const source = { asset: `${'c'.repeat(64)}.wav`, kind: 'audio' as const, name: '船要开了', duration: 1 }
    const sound = { id: 'voice', start: 60, frames: 24, track: 'dialogue' as const, source, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 }
    const heard = { sounds: [sound], captions: [{ id: 'said', start: 60, frames: 24, text: '船要开了', soundId: 'voice' }] }
    const cuts = [storedCut({ ...emptyCut('cut-1'), clips, ...(voice && heard), ...(locked && { locked: ['picture'] }) })]
    const { nodes } = savedStoryDocument('', '', { story: { title: '', script: '', shots }, cuts })
    const cards: Record<string, NodeRecord> = { one: pictureNode('one', '镜头 1', asset('a'), 's1') }
    if (voice) {
      const { params, ...node } = pictureNode('two', '镜头 2', source.asset, 's2')
      const result = { kind: 'audio', asset: source.asset, width: 512, height: 128, duration: 1 }
      cards['two'] = { ...node, params: { ...params, results: [result], current: 0 } }
    }
    const store = storyStore({ document: { nodes: { ...nodes, ...cards }, edges: {} } })
    store.set({ workspace: 'board', focusShot })
    return { store, execute: takeSaves(store), shown: mount(<StoryEditor store={store} mode="board" />) }
  }
  const length = (shown: ReturnType<typeof mount>) => shown.tagged('input').find((input) => input['aria-label'] === '时长')

  /** Leaves the field, and waits as long as the page does for more words before it saves. */
  const leave = async (shown: ReturnType<typeof mount>) => {
    vi.useFakeTimers()
    await shown.fire('focusout', '时长')
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)))
    vi.useRealTimers()
  }

  it('shows how long a shot runs there, and trims its clip once another length is entered', async () => {
    const { store, execute, shown } = edited()
    const saved = () => {
      const { story, cuts } = savedEpisode(store)
      return [story.shots[0]!.duration, story.shots[0]!.held, cuts[0]!.clips[0]!.frames, shown.valueOf('时长')]
    }
    await shown.click('单镜')
    expect(shown.valueOf('时长')).toBe('2s')
    await shown.type('时长', '0:04')
    expect(execute).not.toHaveBeenCalled()
    await leave(shown)
    expect(saved()).toEqual(['4s', true, 96, '4s'])
    await shown.type('时长', '')
    await leave(shown)
    expect(saved()).toEqual(['', undefined, 72, '3s'])
    await shown.type('时长', '很短')
    await shown.fire('focusout', '时长')
    expect([execute.mock.calls.length, shown.valueOf('时长')]).toEqual([2, '3s'])
    expect(shown.text()).toContain('无法识别时长「很短」')
    expect(draftHarness.latest).toBe(draftHarness.initial)
  })

  it('keeps a length entered without a connection, and saves it with the clip once there is one', async () => {
    const { store, execute, shown } = edited()
    await shown.click('单镜')
    act(() => store.set({ online: false }))
    await shown.type('时长', '4')
    await shown.fire('focusout', '时长')
    expect([shown.valueOf('时长'), execute.mock.calls.length]).toEqual(['4s', 0])
    await act(async () => store.set({ online: true }))
    expect(savedEpisode(store)).toMatchObject({ story: { shots: [{ duration: '4s' }, {}] }, cuts: [{ clips: [{ frames: 96 }, {}, {}] }] })
  })

  it('says why it takes no length where the clip is on a locked track', async () => {
    const { execute, shown } = edited('s1', { locked: true })
    await shown.click('单镜')
    await shown.type('时长', '4')
    await shown.fire('focusout', '时长')
    expect(shown.text()).toContain('的画面轨已锁定')
    expect([shown.valueOf('时长'), execute.mock.calls.length]).toEqual(['2s', 0])
  })

  it('opens the duration read-only for a shot with several clips there', async () => {
    const { shown } = edited()
    await shown.click('查看镜头 2 时长')
    expect(shown.focused()).toBe('时长')
    expect([shown.valueOf('时长'), length(shown)]).toEqual(['3s', expect.objectContaining({ readOnly: '' })])
    expect(shown.text()).toContain('剪辑中有 2 个片段，请在剪辑中调整')
  })

  it('says what goes with a shot before it is deleted', async () => {
    const { shown } = edited()
    await shown.click('镜头 1 更多操作')
    await shown.click('删除镜头')
    expect(shown.text()).toContain('删除镜头 1，同时删除 1 张卡片和 1 个剪辑片段？')
  })

  it('says of the voice and the captions of a shot that they go with it', async () => {
    const { shown } = edited('s2', { voice: true })
    await shown.click('镜头 2 更多操作')
    await shown.click('删除镜头')
    expect(shown.text()).toContain('删除镜头 2，同时删除 1 张卡片、2 个剪辑片段、1 段声音和 1 条字幕？')
  })

  it('asks before it joins two shots that are both in the cut, naming the clips that go, and not what stays to be heard', async () => {
    const { store, execute, shown } = edited('s1', { voice: true })
    await shown.click('镜头 1 更多操作')
    await shown.click('合并下一镜')
    expect(execute).not.toHaveBeenCalled()
    expect(shown.text()).toContain('合并镜头 1 和 2，同时删除 2 个剪辑片段？')
    await shown.click('合并')
    expect(execute.mock.calls.map(([{ args }]) => (args as FilmEdit).joined)).toEqual([[{ shot: 's2', to: 's1' }]])
    const { story, cuts } = savedEpisode(store)
    expect([story.shots, cuts[0]!.clips, cuts[0]!.captions].map((list) => list.map(({ id }) => id))).toEqual([['s1'], ['a'], ['said']])
  })
})

it.each<[string, string[], string[], string | undefined]>([
  ['without shots starts with an empty one, whose words have the keys', [], [''], '画面'],
  ['with shots keeps them as they are', ['灯塔亮起'], ['灯塔亮起'], undefined],
])('a board begun from an empty canvas %s', async (_, actions, shots, focused) => {
  draftHarness.initial = { title: '', script: '', shots: actions.map((action) => makeShot({ action })) }
  const store = storyStore()
  store.set({ workspace: 'board', firstShot: true })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.settle()
  expect({ shots: draftHarness.latest?.shots.map((s) => s.action), focused: shown.focused(), asked: store.state.firstShot }).toEqual({
    shots,
    focused,
    asked: false,
  })
})

it.each(['undo', 'delete', 'another episode'] as const)('leaves the board empty after %s takes away its first shot', async (change) => {
  await editInProject()
  const empty = twoEpisodes()
  const store = storyStore({ document: empty })
  store.set({ workspace: 'board', firstShot: true })
  const execute = takeSaves(store)
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.settle()
  const first = savedEpisode(store).story.shots[0]!
  expect([shown.focused(), first.action]).toEqual(['画面', ''])
  const takeAway = () => store.set({ doc: empty, rev: store.state.rev + 1 })
  if (change === 'undo') await shown.settle(takeAway)
  if (change === 'delete') {
    execute.mockImplementationOnce(async () => {
      takeAway()
      return { ok: true, rev: store.state.rev, result: null }
    })
    await shown.click('更多')
    await shown.click('删除镜头')
  }
  if (change === 'another episode') await shown.settle(() => store.set({ opened: { episode: 'two', cuts: {} } }))
  expect(shown.text()).toContain('还没有镜头')
  expect(execute.mock.calls.filter(([request]) => request.command === 'film.save')).toHaveLength(1)
  await shown.click('添加镜头')
  const current = readFilm(store.state.doc.nodes).film.episodes[change === 'another episode' ? 1 : 0]!
  expect(current.story.shots[0]!.id).not.toBe(first.id)
})

it.each<[string, boolean, string | undefined]>([
  ['begun from the canvas, as by 写剧本, has the keys', true, '剧本'],
  ['opened from the tabs leaves the keys where they are', false, undefined],
])('a script %s', async (_, writeScript, focused) => {
  const store = storyStore()
  store.set({ workspace: 'script', writeScript })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  await shown.settle()
  expect(shown.focused()).toBe(focused)
})

it('opens the current manuscript at its end only on the visit requested from home', () => {
  const script = '大雨。\n林夏合上伞。'
  draftHarness.initial = { title: '', script, shots: [] }
  const store = storyStore()
  store.set({ homeAction: 'script' })
  const shown = mount(<StoryEditor store={store} mode="script" />)
  expect([shown.focused(), shown.caret(), store.state.homeAction]).toEqual(['剧本', script.length, null])
  shown.show(null)
  shown.show(<StoryEditor store={store} mode="script" />)
  expect(shown.focused()).toBeUndefined()
})

it('opens the line draft from home and appends only confirmed nonblank lines, separate from a replacement table', async () => {
  const kept = makeShot({ action: '渡轮离岸。', duration: '4s' })
  draftHarness.initial = { title: '', script: '林夏上船。', shots: [kept] }
  const store = storyStore()
  store.set({ workspace: 'board', homeAction: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  expect([shown.focused(), store.state.homeAction]).toEqual(['拆分分镜', null])
  await shown.type('拆分分镜', ' \n\t')
  expect(shown.tagged('button')[shown.said().indexOf('追加到分镜')]?.disabled).toBe('')
  const lines = '  灯塔亮起。\n\n\t\n场景：海滩  '
  await shown.type('拆分分镜', lines)
  await shown.click('取消')
  expect(draftHarness.latest).toEqual({ title: '', script: '林夏上船。', shots: [kept] })
  await shown.click('更多')
  await shown.click('导入分镜')
  await shown.type('粘贴分镜表', '镜号\t画面\n1\t新稿')
  await shown.click('拆分分镜')
  expect(shown.valueOf('拆分分镜')).toBe(lines)
  await shown.click('追加到分镜')
  expect(draftHarness.latest?.shots).toEqual([
    kept,
    expect.objectContaining({ action: '灯塔亮起。', source: '' }),
    expect.objectContaining({ action: '场景：海滩', source: '' }),
  ])
  expect(store.state.focusShot).toBe(draftHarness.latest?.shots[1]?.id)
  expect(shown.said()).not.toContain('追加到分镜')
  await shown.click('更多')
  await shown.click('导入分镜')
  expect(shown.valueOf('粘贴分镜表')).toBe('镜号\t画面\n1\t新稿')
  await shown.click('拆分分镜')
  expect(shown.valueOf('拆分分镜')).toBe('')
})

it('without a shot offers only what works then, adding one with the page’s one bright button', () => {
  draftHarness.initial = { title: '', script: '灯塔亮起', shots: [] }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  const bright = shown.tagged('button').flatMap(({ class: look }, i) => (look?.includes('primary') ? [shown.said()[i]] : []))
  expect([shown.said(), bright]).toEqual([['从剧本拆', '添加镜头', '导入分镜'], ['添加镜头']])
})

it('selects a cell without opening it and edits the same shot in place on double-click', async () => {
  draftHarness.initial = { title: '', script: '', shots: ['s1', 's2'].map((id) => ({ ...makeShot({ action: id }), id })) }
  const store = storyStore()
  store.set({ workspace: 'board', focusShot: 's2' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('镜头 1')
  expect([store.state.focusShot, shown.tagged('textarea')]).toEqual(['s1', []])
  await shown.fire('dblclick', '镜头 1')
  expect([shown.headings(), shown.valueOf('画面')]).toEqual([['镜头 1'], 's1'])
  await shown.type('画面', '黄昏')
  await shown.click('总览')
  expect([shown.focused(), draftHarness.latest?.shots.map(({ action }) => action)]).toEqual(['镜头 1', ['黄昏', 's2']])
  expect(shown.text()).toContain('黄昏')
})

it('navigates the wall by column and row, steps by shot outside fields and returns the keys to the current cell', async () => {
  const style = globalThis.getComputedStyle
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '3' }))
  onTestFinished(() => {
    vi.stubGlobal('getComputedStyle', style)
  })
  draftHarness.initial = { title: '', script: '', shots: ['海', '船', '港', '岸', '潮', '灯'].map((action) => makeShot({ action })) }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.fire('keydown', '镜头 1', { key: 'ArrowRight' })
  expect(shown.focused()).toBe('镜头 2')
  await shown.key('ArrowDown')
  expect(shown.focused()).toBe('镜头 5')
  await shown.key('ArrowLeft')
  await shown.key('ArrowUp')
  expect(shown.focused()).toBe('镜头 1')
  await shown.key('Enter')
  expect(shown.valueOf('画面')).toBe('海')
  await shown.key('ArrowRight')
  expect(shown.valueOf('画面')).toBe('船')
  await shown.fire('keydown', '时长', { key: 'ArrowLeft' })
  expect(shown.valueOf('画面')).toBe('船')
  await shown.key('Escape')
  expect([shown.focused(), store.state.focusShot]).toEqual(['镜头 2', draftHarness.initial.shots[1]!.id])
})

it('drops a shot on the far edge after its neighbour, with no second write on drag end', async () => {
  const shots = ['海', '船', '港'].map((action) => makeShot({ action }))
  draftHarness.initial = { title: '', script: '', shots }
  const store = storyStore({ document: savedStoryDocument('', '', { story: draftHarness.initial }) })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  const execute = takeSaves(store)
  const drag = { dataTransfer: { setData: vi.fn() }, clientX: 10 }
  await shown.fire('dragstart', '镜头 1', drag)
  await shown.fire('dragover', '镜头 2', drag)
  await shown.fire('drop', '镜头 2', drag)
  await shown.fire('dragend', '镜头 1', drag)
  expect(savedEpisode(store).story.shots.map(({ action }) => action)).toEqual(['船', '海', '港'])
  expect(store.state.focusShot).toBe(shots[0]!.id)
  expect(execute).toHaveBeenCalledOnce()
})

it('edits the duration from its cell and steps through only the filtered shots', async () => {
  const shots = [
    makeShot({ people: '阿遥', sound: '海浪' }),
    makeShot({ action: '远景' }),
    makeShot({ people: '小林', sound: '船笛', number: '3B' }),
  ]
  draftHarness.initial = { title: '', script: '', shots }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('编辑镜头 3B 时长')
  expect(shown.focused()).toBe('时长')
  await shown.click('声音')
  expect(shown.valueOf('声音')).toBe('船笛')
  await shown.type('时长', '5s')
  await shown.click('缺参考 2')
  await shown.click('上一镜')
  await shown.click('声音')
  expect([shown.valueOf('声音'), shown.valueOf('时长')]).toEqual(['海浪', ''])
  expect(shown.tagged('button')[shown.said().indexOf('上一镜')]?.disabled).toBe('')
  await shown.click('下一镜')
  await shown.click('声音')
  expect([shown.valueOf('声音'), shown.valueOf('时长')]).toEqual(['船笛', '5s'])
  expect(shown.tagged('button')[shown.said().indexOf('下一镜')]?.disabled).toBe('')
})

it('inserts below the original shot when only the second and fourth shots pass the filter', async () => {
  const shots = ['海', '船', '港', '岸'].map((action, i) => makeShot({ action, people: i % 2 ? '阿遥' : '' }))
  draftHarness.initial = { title: '', script: '', shots }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('缺参考 2')
  expect(shown.tagged('article')).toHaveLength(2)
  await shown.click('镜头 2 更多操作')
  await shown.click('在下方插入镜头')
  expect(draftHarness.latest?.shots.map((shot) => shot.action)).toEqual(['海', '船', '', '港', '岸'])
  expect([shown.focused(), shown.valueOf('画面')]).toEqual(['画面', ''])
  await shown.click('总览')
  expect(shown.tagged('article')).toHaveLength(5)
})

it('the menu of a shot says why it cannot be split or joined', async () => {
  draftHarness.initial = { title: '潮声', script: '', shots: [{ ...makeShot({ action: '船' }), id: 's1' }] }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('镜头 1 更多操作')
  await shown.click('拆分')
  expect(shown.focused()).toBe('画面')
  await shown.click('更多')
  const whys = shown.tagged('button').flatMap((b) => (b.role === 'menuitem' && b['aria-disabled'] ? [b['data-tip']] : []))
  expect(whys).toEqual(['先把光标放到要拆分的位置', '没有下一镜可合并', '已经是第一镜', '已经是最后一镜'])
})

it.each(['缺参考', '已上画布'])('keeps the %s filter across tabs but reveals a shot added with 添加并查看', async (filter) => {
  const script = '灯塔亮起'
  const old = makeShot({ people: '阿遥' })
  draftHarness.initial = { title: '', script, shots: [old] }
  draftHarness.linked = vi.fn((id) => (id === old.id ? 'a' : undefined))
  const store = storyStore({ document: { nodes: { a: pictureNode('a', '海', asset('a'), old.id) }, edges: {} } })
  store.set({ workspace: 'board' })
  function Page() {
    const mode = useStore(store, (s) => s.workspace)
    return mode === 'script' || mode === 'board' ? headed(store, mode) : null
  }
  const shown = mount(<Page />)
  await shown.click('更多')
  await shown.click(filter)
  await shown.click('剧本')
  await shown.click('分镜')
  expect(shown.text()).toContain(`筛选：${filter}`)
  await shown.click('剧本')
  await shown.fire('mouseup', 'script-editor', {}, { value: script, selectionStart: 0, selectionEnd: script.length })
  await shown.click('添加并查看')
  expect(shown.tagged('article')[1]?.class).toContain('selected')
  await shown.click('单镜')
  expect(shown.headings()).toContain('镜头 2')
  expect(shown.valueOf('画面')).toBe(script)
})

it('accepts custom framing and camera notes without requiring a preset or a value', async () => {
  draftHarness.initial = { title: '', script: '', shots: [makeShot({ action: '渡轮靠岸' })] }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('单镜')
  expect(shown.said()).not.toContain('景别')
  await shown.click('添加')
  await shown.click('景别')
  await shown.type('景别', '中远景，留出左侧船灯')
  await shown.click('添加')
  await shown.click('运镜')
  await shown.type('运镜', '贴水面横移，再跟焦')
  expect(draftHarness.latest?.shots[0]).toMatchObject({ size: '中远景，留出左侧船灯', camera: '贴水面横移，再跟焦' })
  await shown.click('景别')
  expect(shown.valueOf('景别')).toBe('中远景，留出左侧船灯')
  await shown.type('景别', '')
  await shown.click('运镜')
  await shown.type('运镜', '')
  expect(shown.said()).not.toContain('景别')
  expect(shown.said()).not.toContain('运镜')
  expect(draftHarness.latest?.shots[0]).toMatchObject({ size: '', camera: '' })
})

it('has a shot be as long as its lines until somebody types a length, and again once that is cleared', async () => {
  draftHarness.initial = { title: '', script: '', shots: [makeShot({ action: '渡轮靠岸' })] }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('单镜')
  await shown.click('添加')
  await shown.click('声音')
  await shown.type('声音', '林晚：船要开了，我们得走了，快一点。')
  expect(shown.text()).toContain('4.5s')
  await shown.type('时长', '0:06')
  expect(shown.text()).toContain('6s')
  expect(draftHarness.latest?.shots[0]).toMatchObject({ duration: '0:06', held: true })
  await shown.type('时长', '')
  expect(shown.text()).toContain('4.5s')
  expect(draftHarness.latest?.shots[0]).not.toHaveProperty('held')
})

it.each([
  ['typed', { duration: '3秒12帧', held: true as const }],
  ['in a shot table', { duration: '3秒12帧' }],
])('marks a length %s that it cannot read, and says which one counts', async (_, length) => {
  draftHarness.initial = { title: '', script: '', shots: [makeShot({ sound: '林晚：船要开了，我们得走了，快一点。', ...length })] }
  const store = storyStore()
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('单镜')
  expect(shown.valueOf('时长')).toBe('3秒12帧')
  expect(shown.tagged('input').find((input) => input['aria-label'] === '时长')?.['aria-invalid']).toBe(true)
  expect(shown.text()).toContain('无法识别，按 4.5s 计算')
})

it.each(['ctrlKey', 'metaKey'])('splits at the caret with Shift+Enter and %s but never while composing', async (modifier) => {
  const story = { title: '', script: '', shots: [makeShot({ action: '黄昏。船到岸。' })] }
  draftHarness.initial = story
  const store = storyStore({ document: savedStoryDocument('', '', { story }) })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  const execute = takeSaves(store)
  await shown.click('单镜')
  const key = { key: 'Enter', shiftKey: true, [modifier]: true }
  const caret = { selectionStart: 3, nodeName: 'INPUT' }
  await shown.fire('keydown', '画面', { ...key, isComposing: true }, caret)
  expect(execute).not.toHaveBeenCalled()
  await shown.fire('keydown', '画面', key, caret)
  expect(savedEpisode(store).story.shots.map(({ action }) => action)).toEqual(['黄昏。', '船到岸。'])
})

it('splits a shot at the text caret while preserving the existing canvas linkage', async () => {
  draftHarness.initial = {
    title: '潮声',
    script: '',
    shots: [
      {
        ...makeShot({ action: '阿遥转身，看向渡轮。', people: '阿遥', scene: '防波堤', sound: '海浪', duration: '3s' }),
        id: 's1',
        imageIds: ['ref-1'],
      },
      { ...makeShot({ action: '渡轮靠岸。', duration: '2s' }), id: 's2' },
    ],
  }
  const shots = [{ id: 's1', references: [{ entityId: 'lin', revisionId: 'v1' }], chosen: true }]
  const { nodes, edges } = savedStoryDocument('', '', { story: draftHarness.initial, shots })
  const store = storyStore({ document: { nodes: { ...nodes, ...linOf() }, edges } })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)

  takeSaves(store)
  // The visible command reads the last caret and keeps the shot its card names on the first part.
  await shown.click('单镜')
  await shown.fire('mouseup', '画面', {}, { selectionStart: 5 })
  await shown.click('更多')
  await shown.click('拆分')
  const { story, shots: records } = savedEpisode(store)
  expect(story.shots).toEqual([
    expect.objectContaining({ id: 's1', action: '阿遥转身，', sound: '海浪', duration: '3s', imageIds: ['ref-1'] }),
    expect.objectContaining({ action: '看向渡轮。', people: '阿遥', scene: '防波堤', sound: '', duration: '', imageIds: ['ref-1'] }),
    expect.objectContaining({ id: 's2' }),
  ])
  // Who a person put in goes on being in both.
  expect(records).toEqual([shots[0], { ...shots[0], id: story.shots[1]!.id }])
})

it('shows real linked canvas thumbnails with error fallback, and the cards of all shots with their board on the canvas', async () => {
  const linkedFile = asset('b')
  draftHarness.initial = {
    title: '潮声',
    script: '',
    shots: [
      { ...makeShot({ action: '第一镜' }), id: 's1' },
      { ...makeShot({ action: '第二镜' }), id: 's2' },
    ],
  }
  draftHarness.linked = vi.fn((id: string) => (id === 's1' ? 'node-1' : undefined))
  // The first shot stands in its board, inside a frame round more; the second one's card was dragged out of both.
  const frame = (id: string, w: number) => ({
    id,
    type: 'frame',
    position: { x: -50, y: -50 },
    params: { name: id, w, h: w, collapsed: false },
  })
  const nodes = {
    ...storedFilm({ ...emptyFilm, episodes: [{ ...emptyFilm.episodes[0]!, story: draftHarness.initial }] }),
    ...{ all: frame('all', 2000), board: frame('board', 700) },
    'node-1': pictureNode('node-1', '镜头 1', linkedFile, 's1'),
    'node-2': { ...pictureNode('node-2', '镜头 2', linkedFile), position: { x: 5000, y: 0 } },
  }
  // At a revision past those of the saves before, which the camera waits for.
  const store = storyStore({ rev: 99, document: { nodes, edges: {} } })
  store.set({ workspace: 'board', focusShot: null })
  const shown = mount(<StoryEditor store={store} mode="board" />)

  expect(shown.tagged('img').map((img) => img.src)).toEqual([thumbUrl(linkedFile, 512)])

  // Broken linked thumbnail falls back cleanly instead of staying broken.
  await shown.fire('error', 'story-thumb-img')
  expect(shown.tagged('img')).toEqual([])
  expect(shown.text()).toContain('暂无画面')

  draftHarness.linked = vi.fn((id: string) => (id === 's1' ? 'node-1' : 'node-2'))
  shown.show(<StoryEditor store={store} mode="board" />)
  await shown.settle(() => store.set(leftAt))
  await shown.click('更多')
  await shown.click('在画布中查看')
  expect(store.state).toMatchObject({ workspace: 'canvas', selected: new Set(['node-1', 'node-2']), focusShot: null })
  expect(store.state.bringIntoSight?.ids).toEqual(['board', 'node-1', 'node-2'])
})

it.each([
  ['画布', { workspace: 'canvas' }],
  ['剪辑', { workspace: 'edit' }],
  ['首页', { workspace: 'canvas', home: true }],
])('leaves for %s though the script cannot be saved', async (name, place) => {
  onTestFinished(register({ left: () => '剧本：未连接', save: () => Promise.resolve(false) }))
  const store = storyStore()
  const shown = mount(headed(store, 'script'))
  await shown.click(name)
  expect(store.state).toMatchObject(place)
})

it('renders read-only in view-only mode without offering edit or add controls', async () => {
  draftHarness.initial = { title: '潮声', script: '只读剧本', shots: [{ ...makeShot({ action: '只读镜头' }), id: 's1' }] }
  const store = storyStore({ principal: { id: 'viewer', name: '访客', kind: 'person', scopes: ['view'] } })
  store.set({ workspace: 'board', homeAction: 'board' })
  const shown = mount(headed(store, 'board'))

  expect(shown.text()).toContain('仅查看')
  expect(shown.said()).not.toContain('添加镜头')
  expect(shown.said()).not.toContain('导入分镜')
  expect(shown.said()).not.toContain('追加到分镜')
  expect(store.state.homeAction).toBeNull()
  await shown.click('查看镜头 1 时长')
  expect(shown.focused()).toBe('时长')
  expect(shown.said()).not.toContain('添加')
  await shown.click('更多')
  expect(shown.said()).not.toContain('删除镜头')
  expect(shown.said()).not.toContain('导入分镜')
  await shown.type('画面', '试图修改')
  expect(draftHarness.latest?.shots[0]?.action).toBe('只读镜头')
})

it('shows only one missing-ref hint per shot, keeps an independent button when stills/notes are hidden, and clears invalid references', async () => {
  const validAsset = asset('c')
  draftHarness.initial = {
    title: '潮声',
    script: '',
    shots: [
      { ...makeShot({ action: '码头', people: '阿遥' }), id: 's1' },
      { ...makeShot({ action: '灯塔' }), id: 's2', imageIds: ['deleted-node'] },
    ],
  }
  const store = storyStore({ document: { nodes: { 'ref-ok': pictureNode('ref-ok', '阿遥', validAsset) }, edges: {} } })
  store.set({ workspace: 'board', focusShot: null })
  const shown = mount(<StoryEditor store={store} mode="board" />)

  // With empty thumbnails visible, each shot shows its hint once (in the thumbnail), never duplicated below prose.
  expect(shown.text().match(/缺参考图/g)).toHaveLength(1)
  expect(shown.text().match(/参考图已失效/g)).toHaveLength(1)

  // Hiding stills and notes keeps an independent missing/stale reference button visible once per shot.
  await shown.click('更多')
  await shown.fire('click', '隐藏画面')
  await shown.fire('click', '隐藏标注')
  expect(shown.said()).toContain('缺参考图')
  expect(shown.said()).toContain('参考图已失效')
  expect(shown.text().match(/缺参考图/g)).toHaveLength(1)
  expect(shown.text().match(/参考图已失效/g)).toHaveLength(1)

  // Clicking the invalid-ref button opens detail where the user can clear the stale reference.
  await shown.click('参考图已失效')
  expect(shown.text()).toContain('图片已移除')
  await shown.click('移除失效参考图')
  expect(draftHarness.latest?.shots[1]?.imageIds).toEqual([])
  expect(shown.text()).not.toContain('参考图已失效')
})

it('checks every matching visual setting without treating another entity reference as sufficient', () => {
  const settingAsset = asset('c')
  const episode = {
    ...emptyFilm.episodes[0]!,
    shots: [
      {
        id: 's1',
        references: [
          { entityId: 'lin', revisionId: 'lin-old' },
          { entityId: 'pier', revisionId: 'pier-current' },
        ],
      },
    ],
  }
  const configured = {
    ...emptyFilm,
    episodes: [episode],
    entities: [
      {
        id: 'lin',
        name: '林遥',
        kind: 'character' as const,
        current: 'lin-current',
        revisions: [
          { id: 'lin-old', created: 1, notes: '', avoid: '', references: [], variant: '' },
          {
            id: 'lin-current',
            created: 2,
            notes: '',
            avoid: '',
            references: [{ asset: settingAsset, kind: 'image' as const, name: '林遥' }],
            variant: '',
          },
        ],
      },
      {
        id: 'pier',
        name: '防波堤',
        kind: 'place' as const,
        current: 'pier-current',
        revisions: [
          {
            id: 'pier-current',
            created: 1,
            notes: '',
            avoid: '',
            references: [{ asset: settingAsset, kind: 'image' as const, name: '防波堤' }],
            variant: '',
          },
        ],
      },
      {
        id: 'recorder',
        name: '录音机',
        kind: 'prop' as const,
        current: 'recorder-current',
        revisions: [
          {
            id: 'recorder-current',
            created: 1,
            notes: '',
            avoid: '',
            references: [{ asset: settingAsset, kind: 'image' as const, name: '录音机' }],
            variant: '',
          },
        ],
      },
      {
        id: 'father',
        name: '父亲',
        kind: 'voice' as const,
        current: 'father-current',
        revisions: [{ id: 'father-current', created: 1, notes: '', avoid: '', references: [], variant: '' }],
      },
    ],
  }
  const shot = { ...makeShot({ people: '林遥', scene: '防波堤', action: '林遥握紧录音机', sound: '父亲旁白' }), id: 's1' }
  const status = shotRefStatus(shot, new Set(), openFilm(configured, { cuts: {} }))

  expect(status.missing.map(({ name }) => name)).toEqual(['林遥'])
  expect(status.older.map(({ name }) => name)).toEqual(['林遥'])
  expect(status.label).toBe('林遥缺图，林遥旧版')
  expect(status.label).not.toContain('防波堤')
  expect(status.label).not.toContain('录音机')
  expect(status.label).not.toContain('父亲')

  draftHarness.initial = { title: '潮声', script: '', shots: [shot] }
  draftHarness.linked = vi.fn(() => 'linked-1')
  const document = {
    nodes: { ...storedFilm(configured), 'linked-1': pictureNode('linked-1', '镜头 1', asset('d')) },
    edges: {},
  }
  const boardStore = storyStore({ document })
  boardStore.set({ workspace: 'board' })
  const board = mount(<StoryEditor store={boardStore} mode="board" />)
  expect(board.text()).toContain('林遥缺图，林遥旧版')

  const scriptStore = storyStore({ document })
  const script = mount(<StoryEditor store={scriptStore} mode="script" />)
  expect(script.text()).toContain('林遥缺图，林遥旧版')
})

it('缺参考 lists who has no picture, and a picture of the canvas picked there is theirs', async () => {
  const execute = takeCommands()
  const shot = { ...makeShot({ action: '她回头' }), id: 's1' }
  draftHarness.initial = { title: '潮声', script: '', shots: [shot] }
  const document = {
    nodes: { ...storyOf('s1', '她回头'), ...linOf(undefined, 's1'), pic: pictureNode('pic', '定妆', asset('d')) },
    edges: {},
  }
  const store = storyStore({ document })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('缺参考 1')
  await shown.click('添加图片：定妆')
  await vi.waitFor(() => expect(execute).toHaveBeenCalled())
  expect(execute.mock.lastCall![0]).toMatchObject({
    command: 'film.save',
    args: {
      put: [{ params: { name: '林夏', revisions: [{ id: 'v1', references: [{ asset: asset('d'), name: '定妆', nodeId: 'pic' }] }] } }],
    },
  })
})

it('says what a shot takes along by the settings it is bound to, not by names in its words', () => {
  const shot = { ...makeShot({ action: '林夏回头' }), id: 's1' }
  const filmWith = (bound?: string) => openFilm(readFilm({ ...storyOf('s1', ''), ...linOf(asset('a'), bound) }).film, { cuts: {} })
  expect(shotRefStatus(shot, new Set(), filmWith()).withNames).toEqual([])
  expect(shotRefStatus(shot, new Set(), filmWith('s1')).withNames).toEqual(['林夏'])
})

it('prefers generated canvas output over reference preview, keeps reference preview for ungenerated linked cards, and labels references distinctly in both board and script', async () => {
  const refFile = asset('e')
  const genFile = asset('f')
  const none = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] }
  const waits = defaultRecipe({ model: '', tier: '', width: 1344, height: 768, count: 1 }, none)
  const pendingNode = {
    id: 'pending-1',
    type: 'image',
    position: { x: 0, y: 0 },
    params: { name: '镜头 1', shotId: 's1', recipe: waits, results: [], current: 0, size: 512 },
  }
  const refNode = pictureNode('ref-1', '人物参考', refFile)
  const generated = pictureNode('gen-1', '镜头 1 成片', genFile)
  const generatedNode = { ...generated, params: { ...generated.params, shotId: 's1' } }
  const shotWithRef: StoryShot = { ...makeShot({ action: '码头近景' }), id: 's1', imageIds: ['ref-1'] }
  const shotWithoutRef: StoryShot = { ...makeShot({ action: '灯塔远景' }), id: 's2', imageIds: [] }

  // Priority order: generated > valid reference > ungenerated linked > empty.
  expect(resolveShotMedia({ nodes: { 'gen-1': generatedNode, 'ref-1': refNode }, edges: {} }, shotWithRef, 'gen-1')).toMatchObject({
    kind: 'linked',
    url: thumbUrl(genFile, 512),
    nodeId: 'gen-1',
  })
  expect(resolveShotMedia({ nodes: { 'pending-1': pendingNode, 'ref-1': refNode }, edges: {} }, shotWithRef, 'pending-1')).toMatchObject({
    kind: 'ref',
    url: thumbUrl(refFile, 512),
    nodeId: 'pending-1',
  })
  expect(resolveShotMedia({ nodes: { 'pending-1': pendingNode }, edges: {} }, shotWithoutRef, 'pending-1')).toMatchObject({
    kind: 'linked-pending',
    url: null,
    nodeId: 'pending-1',
  })
  expect(resolveShotMedia({ nodes: {}, edges: {} }, shotWithoutRef, undefined)).toEqual({ kind: 'none', url: null })

  // Board shows reference preview tagged 「参考图」 while the shot's versions say 「未生成」 (never the reference image).
  draftHarness.initial = { title: '潮声', script: '码头近景', shots: [shotWithRef] }
  draftHarness.linked = vi.fn(() => 'pending-1')
  const store = storyStore({ document: { nodes: { 'pending-1': pendingNode, 'ref-1': refNode }, edges: {} } })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)

  expect(shown.text()).toContain('参考图')
  expect(shown.text().split('未生成')).toHaveLength(2)
  expect(shown.tagged('img').map((img) => img.src)).toEqual([thumbUrl(refFile, 512)])
  await shown.click('单镜')
  expect(shown.text()).toContain('参考图')
  expect(shown.text().split('未生成')).toHaveLength(2)
  expect(shown.tagged('section').map((section) => section['aria-label'])).toContain('版本')
  expect(shown.said().filter((name) => name.startsWith('版本 '))).toEqual([])

  // The script's column of shots marks the preview as 「参考图」 too, and says the same of the shot, once.
  shown.show(<StoryEditor store={store} mode="script" />)
  expect(shown.tagged('img').map((img) => img.src)).toEqual([thumbUrl(refFile, 512)])
  expect(shown.text()).toContain('参考图')
  expect(shown.text().split('未生成')).toHaveLength(2)

  // The wall menu locates the linked pending card, not the card that supplied the reference.
  shown.show(<StoryEditor store={store} mode="board" />)
  await shown.settle(() => store.set(leftAt))
  await shown.click('镜头 1 更多操作')
  await shown.click('在画布中查看')
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'pending-1', focusShot: 's1' })
})

it('lists the versions of a shot, and uses the one clicked once what the page changed is saved', async () => {
  const picture = (id: string, file: string) => pictureNode(id, '镜头 1', file, 's1')
  draftHarness.initial = { title: '潮声', script: '', shots: [{ ...makeShot({ action: '码头近景' }), id: 's1' }] }
  draftHarness.linked = vi.fn(() => 'one')
  const store = storyStore({ document: { nodes: { one: picture('one', asset('a')), two: picture('two', asset('b')) }, edges: {} } })
  store.set({ workspace: 'board' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('单镜')
  const versions = shown.tagged('button').filter((button) => String(button['aria-label']).startsWith('版本'))
  expect(versions.map((button) => [button['aria-label'], button['aria-pressed']])).toEqual([
    ['版本 1', true],
    ['版本 2', false],
  ])
  draftHarness.flush = vi.fn(async () => false)
  await shown.click('版本 2')
  expect(execute).not.toHaveBeenCalled()
  expect(shown.text()).toContain('保存失败，未选用')
  draftHarness.flush = vi.fn(async () => true)
  await shown.click('版本 2')
  expect(execute).toHaveBeenCalledWith({
    command: 'shot.use',
    args: { shot: 's1', card: 'two', asset: asset('b') },
    baseRev: store.state.rev,
    documentId: store.state.documentId,
  })
})

it.each(['剪辑', '画布', '首页'])('hands the shot pressed in the script on to %s, not the one the page was opened at', async (tab) => {
  draftHarness.initial = {
    title: '潮声',
    script: '',
    shots: [
      { ...makeShot({ action: '防波堤' }), id: 's3' },
      { ...makeShot({ action: '灯塔' }), id: 's7' },
    ],
  }
  const store = storyStore()
  store.set({ focusShot: 's3' })
  const shown = mount(headed(store, 'script'))
  await shown.click(shown.said().find((name) => name.includes('灯塔'))!)
  await shown.click(tab)
  expect(store.state.focusShot).toBe('s7')
})

it.each([
  ['opens the shot of the card chosen on the canvas and offers settings for it', 's1', true],
  ['opens no shot the episode lacks, such as one of another, and offers settings for none', 's9', false],
])('%s', async (_, focusShot, has) => {
  const revision = { id: 'r1', created: 1, notes: '', avoid: '', references: [], variant: '' }
  const entity = { id: 'lin', name: '林遥', kind: 'character' as const, current: 'r1', revisions: [revision] }
  draftHarness.initial = { title: '潮声', script: '', shots: [{ ...makeShot({ action: '码头' }), id: 's1' }] }
  vi.spyOn(api, 'listProjects').mockResolvedValue([])
  const episodes = [{ ...emptyFilm.episodes[0]!, story: draftHarness.initial }]
  const store = storyStore({ document: { nodes: storedFilm({ ...emptyFilm, episodes, entities: [entity] }), edges: {} } })
  store.set({ workspace: 'board', focusShot })
  const shown = mount(headed(store, 'board'))
  const open = shown.tagged('article').some((row) => row.class?.includes('selected'))
  await shown.click('设定与素材')
  await shown.click('设定')
  expect([open, shown.said().includes('用于此镜')]).toEqual([has, has])
})

it.each([
  ['shows the first shot that a filter leaves when it hides the open shot', '灯塔', ['镜头 2']],
  ['returns to the wall when a filter leaves no shot', '', null],
])('%s', async (_, people, shows) => {
  const shots = [
    { ...makeShot({ action: '船' }), id: 's1' },
    { ...makeShot({ action: '码头', number: '2', people }), id: 's2' },
  ]
  draftHarness.initial = { title: '潮声', script: '', shots }
  const store = storyStore()
  store.set({ workspace: 'board', focusShot: null })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('镜头 1 更多操作')
  await shown.click('打开单镜')
  expect(shown.headings()).toContain('镜头 1')
  await shown.click('更多')
  await shown.click('缺参考')
  expect(
    shown
      .headings()
      .join('')
      .match(/镜头 \d/g),
  ).toEqual(shows)
})

it('缺参考 offers the people the script has speak who are not there yet in any case, and adds them all in one step', async () => {
  const execute = takeCommands()
  const shot = { ...makeShot({ action: '林夏回头', people: '林夏' }), id: 's1' }
  const script = '林夏：等等。\n陈伯：没有船了。\nMARY: Wait.\nMary: Please.\nANNA: No.'
  draftHarness.initial = { title: '潮声', script, shots: [shot] }
  const [story] = Object.values(storyOf('s1', '林夏回头'))
  const [anna] = Object.values(linOf(asset('a')))
  const document = {
    nodes: {
      [story!.id]: { ...story!, params: { ...story!.params, script } },
      [anna!.id]: { ...anna!, params: { ...anna!.params, name: 'Anna' } },
    },
    edges: {},
  }
  const store = storyStore({ document })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('缺参考 1')
  expect(shown.said()).toContain('添加角色「陈伯」')
  await shown.click('全部添加')
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
  const { put } = execute.mock.lastCall![0].args as { put: { params: { name?: string; kind?: string } }[] }
  expect(put.flatMap(({ params }) => (params.kind === 'character' ? [params.name] : []))).toEqual(['林夏', '陈伯', 'Mary'])
})

it('缺参考 offers the place of a shot that names no person, once and until there is a setting for it', async () => {
  const execute = takeCommands()
  const scene = '内景 码头，深夜，小雨。'
  const shots = ['s1', 's2'].map((id) => ({ ...makeShot({ action: '海面', scene }), id }))
  draftHarness.initial = { title: '潮声', script: '', shots }
  const [story] = Object.values(storyOf('s1', '海面', { scene }))
  const store = storyStore({ document: { nodes: { [story!.id]: { ...story!, params: { ...story!.params, shots } } }, edges: {} } })
  store.set({ workspace: 'board' })
  const shown = mount(<StoryEditor store={store} mode="board" />)
  await shown.click('缺参考 2')
  await shown.click('添加场景「码头」')
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
  const { put } = execute.mock.lastCall![0].args as { put: { params: { kind?: string; references?: object[] } }[] }
  expect(put.filter(({ params }) => params.kind)).toMatchObject([{ params: { name: '码头', kind: 'place' } }])
  expect(put.filter(({ params }) => params.references?.length)).toHaveLength(2)
})

it.each([
  ['内景 码头，深夜，小雨。', '码头'],
  ['深夜，码头', '码头'],
  ['场景一 码头', '码头'],
  ['第一场 夜 码头', '码头'],
  ['1. 码头 / 夜', '码头'],
  ['码头-夜', '码头'],
  ['日 内景 林夏的家', '林夏的家'],
  ['INT./EXT. CAR - DAY', 'CAR'],
  ['同上', undefined],
  ['雨夜', undefined],
  ['——', undefined],
])('of the scene %s the place offered is %s', (scene, place) => {
  const { film } = readFilm(storyOf('s1', '海面', { scene }))
  const shown = mount(<ScriptPeople store={storyStore()} film={openFilm(film, { cuts: {} })} />)
  expect(shown.said().filter((label) => label.startsWith('添加场景'))).toEqual(place ? [`添加场景「${place}」`] : [])
})
