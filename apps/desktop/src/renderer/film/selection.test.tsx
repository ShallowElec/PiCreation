/** What is selected goes along between the pages of a film: the canvas, 剧本, 分镜 and 剪辑. */
import type { ActivityNews } from '@picreation/kernel/shared/activity'
import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmId, filmPlace, readFilm, type Film } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { IMAGE } from '@picreation/kernel/shared/image'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { act, type ReactNode } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { askAgent } from '../actions/agent'
import { useFollowEdits } from '../agent/followEdits'
import { LINGER_MS } from '../agent/marks'
import { api } from '../bridge'
import { useScene } from '../canvas/hooks/useScene'
import { useKeepSelection, useSelection } from '../canvas/hooks/useShowNode'
import { View } from '../canvas/view'
import { mount } from '../fakeDom'
import { newShot } from '../storyboard/draft'
import { StoryEditor } from '../storyboard/StoryEditor'
import { Store, useStore, type Workspace } from '../store'
import { makePicture } from './assemble'
import { FilmWorkspace } from './FilmWorkspace'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('../chrome/Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))

/**
 * The shots s1 to s4: s1, s2 and s4 have the cards c1, c2 and c4, and s2 a second one, c5. The clips k1 and k3 are s1's
 * and s3's, k2 and k5 both s2's. The card photo and the clip still are no shot's. A clip is read out by its shot and its
 * length, so each has a length of its own.
 */
const cards: [id: string, shot?: string][] = [['photo'], ['c1', 's1'], ['c2', 's2'], ['c4', 's4'], ['c5', 's2']]
const clips: [id: string, shot?: string][] = [['k1', 's1'], ['k2', 's2'], ['k5', 's2'], ['k3', 's3'], ['still']]
const cut = clips.map(([id, shotId], i) => ({ ...makePicture(24), id, name: shotId ?? id, frames: 72 + i, ...(shotId && { shotId }) }))
const readOut = (id: string) => cut.flatMap((clip) => (clip.id === id ? `${clip.name}，${clip.frames} 帧` : []))[0]!

function filmStore() {
  const episode = emptyEpisode('episode', '第 1 集')
  episode.story.shots = ['s1', 's2', 's3', 's4'].map((id) => ({ ...newShot({ action: id }), id }))
  episode.cuts = [storedCut({ ...emptyCut('cut'), clips: cut })]
  const film: Film = { ...readFilm({}).film, episodes: [episode] }
  const picture = { recipe: null, results: [], current: 0, size: 320 }
  const nodes = [
    ...filmEdit(readFilm({}).film, film, {}, 1).put.map(({ id, params }) => ({ id, type: filmPlace(id)!.type, params })),
    ...cards.map(([id, shotId]) => ({ id, type: IMAGE, params: { ...picture, name: id, ...(shotId && { shotId }) } })),
  ]
  const session = {
    documentId: 'document',
    document: { nodes: Object.fromEntries(nodes.map((node) => [node.id, { ...node, position: { x: 0, y: 0 } }])), edges: {} },
    rev: 0,
    history: {},
    project: { name: '潮汐来信', dir: '/projects/tide' },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    backend: { models: [], backends: [], runsOn: {} },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { name: '小林', kind: 'person', scopes: ['view', 'edit', 'own'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

const NONE = new Map<string, never>()
const view = new View()
let selectCards: (ids: ReadonlySet<string>) => void = () => undefined
/** The canvas as far as its selection goes. */
function Canvas({ store }: { store: Store }) {
  const [selection, setSelection] = useSelection(store)
  const doc = useStore(store, (s) => s.doc)
  const { selected, byId } = useScene(doc, null, selection, view, NONE, [])
  useKeepSelection(store, selected, byId)
  selectCards = setSelection
  return null
}

function Page({ store }: { store: Store }) {
  const workspace = useStore(store, (s) => s.workspace)
  if (workspace === 'canvas') return <Canvas store={store} />
  if (workspace === 'edit') return <FilmWorkspace store={store} />
  return <StoryEditor key="story" store={store} mode={workspace} />
}

type Shown = ReturnType<typeof mount>
/** How something is chosen on each page, and with no id let go of, and what shows selected there. */
const pages: Record<Workspace, { choose(shown: Shown, id: string): Promise<void>; selected(shown: Shown, store: Store): string[] }> = {
  canvas: {
    choose: async (_, id) => act(() => selectCards(new Set(id ? [id] : []))),
    selected: (_, store) => [...store.state.selected],
  },
  script: {
    choose: (shown, id) => shown.click(shown.said().find((name) => name.includes(id))!),
    selected: (shown) => shown.tagged('button').flatMap((b, i) => (b.class?.endsWith(' lit') ? [shown.said()[i]!.match(/s\d/)![0]] : [])),
  },
  board: {
    choose: (shown, id) => shown.click(`镜头 ${id.slice(1)}`),
    selected: (shown) => shown.tagged('article').flatMap((row, i) => (row.class?.includes(' selected') ? [`s${i + 1}`] : [])),
  },
  edit: {
    choose: (shown, id) => (id ? shown.click(readOut(id)) : shown.fire('pointerdown', 'film-lane')),
    selected: (shown) => shown.tagged('button').flatMap((b) => (b.class?.endsWith(' selected') ? [b['data-film-clip'] ?? '?'] : [])),
  },
}

it.each<[string, string[], string[][]]>([
  [
    'nothing is selected until something is chosen, but for the first shot on 分镜 and the clip under the playhead in 剪辑',
    ['canvas', 'script', 'board', 'edit', 'canvas'],
    [[], [], ['s1'], ['k1'], []],
  ],
  [
    'a card chosen on the canvas has its shot selected on every page',
    ['canvas:c2', 'script', 'board', 'edit', 'canvas'],
    [['c2'], ['s2'], ['s2'], ['k2'], ['c2']],
  ],
  [
    'a shot chosen in 剧本 is selected on every page',
    ['script:s2', 'board', 'edit', 'canvas', 'script'],
    [['s2'], ['s2'], ['k2'], ['c2'], ['s2']],
  ],
  [
    'a shot chosen on 分镜 is selected on every page',
    ['board:s2', 'edit', 'canvas', 'script', 'board'],
    [['s2'], ['k2'], ['c2'], ['s2'], ['s2']],
  ],
  [
    'a clip chosen in 剪辑 has its shot selected on every page',
    ['edit:k2', 'canvas', 'script', 'board', 'edit'],
    [['k2'], ['c2'], ['s2'], ['s2'], ['k2']],
  ],
  [
    'of a shot with two cards and two clips, the ones chosen stay so',
    ['canvas:c5', 'edit:k5', 'board', 'canvas', 'edit'],
    [['c5'], ['k5'], ['s2'], ['c5'], ['k5']],
  ],
  [
    'a shot without a card stays selected while the canvas shows none for it',
    ['board:s3', 'canvas', 'edit', 'board'],
    [['s3'], [], ['k3'], ['s3']],
  ],
  [
    'a shot not cut in yet stays selected while 剪辑 shows none for it',
    ['board:s4', 'edit', 'canvas', 'board'],
    [['s4'], [], ['c4'], ['s4']],
  ],
  [
    'a clip of no shot selects nothing on the other pages, and still is when one comes back',
    ['edit:still', 'canvas', 'script', 'board', 'edit'],
    [['still'], [], [], [], ['still']],
  ],
  [
    'a card of no shot selects nothing on the other pages, and still is when one comes back',
    ['canvas:photo', 'edit', 'board', 'canvas'],
    [['photo'], [], [], ['photo']],
  ],
  ['a shot let go of on the canvas is on every page', ['board:s2', 'canvas:', 'board', 'edit'], [['s2'], [], [], []]],
  ['a shot let go of in 剪辑 is on every page', ['canvas:c2', 'edit:', 'canvas', 'board'], [['c2'], [], [], []]],
])('%s', async (_, steps, seen) => {
  const store = filmStore()
  const shown = mount(<Page store={store} />)
  const selected: string[][] = []
  for (const step of steps) {
    const [workspace, id] = step.split(':') as [Workspace, string?]
    await shown.settle(() => store.set({ workspace }))
    if (id !== undefined) await pages[workspace].choose(shown, id)
    selected.push(pages[workspace].selected(shown, store))
  }
  expect(selected).toEqual(seen)
})

it('keeps a fast script edit readable, then reveals the updated seventh shot and the caption in a folded inspector', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const frames: FrameRequestCallback[] = []
  const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((draw) => frames.push(draw))
  onTestFinished(() => {
    raf.mockRestore()
    vi.useRealTimers()
  })
  const store = filmStore()
  store.set({ panels: { edit: { right: false } }, agentLine: true })
  const subscriptions = vi.spyOn(api, 'on')
  function Film() {
    useFollowEdits(store)
    return <Page store={store} />
  }
  const shown = mount(<Film />)
  const hear = subscriptions.mock.calls.find(([channel]) => channel === 'activity')![1] as (news: ActivityNews) => void
  const paint = () => shown.settle(() => frames.splice(0).forEach((draw) => draw(performance.now())))
  const pass = (ms: number) => shown.settle(() => void vi.advanceTimersByTime(ms))
  vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 't' })
  await act(async () => {
    await askAgent(store, '完成第七镜')
  })
  const { nodes } = store.state.doc
  const story = nodes['story/episode']!
  const cut = nodes['cut/episode/cut']!
  const script = '薄雾散开，灯塔出现。'
  const shots = Array.from({ length: 7 }, (_, n) => ({ ...newShot({ action: n === 6 ? '灯塔出现' : '薄雾' }), id: `s${n + 1}` }))
  const captions = [{ id: 'cue', start: 72, frames: 48, text: '你看，灯塔。' }]
  const edit = (id: string, node: string, field: string, piece?: string, backup?: string) =>
    hear({
      entry: {
        id,
        turn: 't',
        actor: 'agent:builtin',
        title: id,
        tool: id,
        kind: 'tool',
        at: 1,
        outcome: 'done',
        targets: [{ id: node, name: node, ...(piece && { piece }) }, ...(backup ? [{ id: backup, name: '旧版' }] : [])],
        changes: [{ node, field }, ...(backup ? [{ node: backup, field: 'card', after: { value: true } }] : [])],
      },
    })
  await shown.settle(() => {
    store.set({
      doc: {
        nodes: {
          ...nodes,
          [story.id]: { ...story, params: { ...story.params, script, shots } },
          [cut.id]: { ...cut, params: { ...cut.params, captions } },
        },
        edges: {},
      },
    })
    edit('write_script', story.id, 'script', undefined, 'story-version/episode/old')
    edit('first_shot', story.id, 'shots', 's1')
    edit('edit_shots', story.id, 'shots', 's7')
    edit('edit_captions_and_sound', cut.id, 'captions', 'cue')
  })
  await paint()
  await pass(LINGER_MS - 1)
  expect([shown.valueOf('剧本'), store.state.agentLine, shown.focused()]).toEqual([script, true, undefined])
  await pass(1)
  expect(pages.board.selected(shown, store)).toEqual(['s7'])
  expect(shown.scrolled().map((s) => s.attrs.class)).toContain('story-shot board-cell selected')
  await paint()
  await pass(LINGER_MS)
  expect(shown.valueOf('字幕文字')).toBe('你看，灯塔。')
  expect(shown.scrolled().map((s) => s.attrs['aria-label'])).toContain('字幕文字')
  expect(shown.focused()).toBeUndefined()
  // The caption starts at the first frame of the second shot. Its missing-picture controls act on that shot, not the cue.
  vi.spyOn(api, 'listProjects').mockResolvedValue([])
  await shown.click('选择画面')
  expect(pages.edit.selected(shown, store)).toEqual(['k2'])
  await shown.click('查看分镜')
  expect(pages.board.selected(shown, store)).toEqual(['s2'])
})

it('a shot deleted from its menu leaves another that is selected as it is', async () => {
  const store = filmStore()
  store.set({ workspace: 'board', focusShot: 's1' })
  const shown = mount(<Page store={store} />)
  await shown.click('镜头 3 更多操作')
  await shown.click('删除镜头')
  expect([shown.text().includes('删除镜头 3，同时删除 1 个剪辑片段？'), pages.board.selected(shown, store)]).toEqual([true, ['s1']])
})

it('the wall keeps a shot chosen in the strip, and the switch reopens that shot', async () => {
  const store = filmStore()
  store.set({ workspace: 'board', focusShot: 's2' })
  const shown = mount(<Page store={store} />)
  expect(pages.board.selected(shown, store)).toEqual(['s2'])
  await shown.click('单镜')
  expect([shown.headings(), shown.valueOf('画面')]).toEqual([['镜头 2'], 's2'])
  await shown.click('切换到镜头 3')
  await shown.click('总览')
  expect(pages.board.selected(shown, store)).toEqual(['s3'])
  await shown.click('单镜')
  expect([shown.headings(), shown.valueOf('画面')]).toEqual([['镜头 3'], 's3'])
})

it('choosing outside the filtered wall in the strip makes the selection visible on return', async () => {
  const store = filmStore()
  store.set({ workspace: 'board', focusShot: 's2' })
  const shown = mount(<Page store={store} />)
  await shown.click('更多')
  await shown.click('已上画布')
  await shown.click('单镜')
  await shown.click('下一镜')
  expect(shown.valueOf('画面')).toBe('s4')
  await shown.click('切换到镜头 3')
  await shown.click('总览')
  expect(shown.text()).not.toContain('筛选：已上画布')
  expect(pages.board.selected(shown, store)).toEqual(['s3'])
  expect(shown.focused()).toBe('镜头 3')
})

it.each<[string, Workspace, string]>([
  ['剧本', 'script', 'script-shot-item lit'],
  ['分镜', 'board', 'story-shot board-cell selected'],
  ['剪辑', 'edit', 'film-item film-video selected'],
])('%s opens with the shot chosen on another page brought into sight', (_, workspace, shot) => {
  const store = filmStore()
  store.set({ workspace, focusShot: 's3' })
  expect(
    mount(<Page store={store} />)
      .scrolled()
      .map(({ attrs }) => attrs.class),
  ).toEqual([shot])
})

it('has the passage for 小派 follow a rewrite of it, and lets go of it when more changes or nothing is left', async () => {
  const store = filmStore()
  const id = filmId('story', 'episode')
  const write = (script: string) => {
    const { doc, rev } = store.state
    const story = doc.nodes[id]!
    store.set({ doc: { ...doc, nodes: { ...doc.nodes, [id]: { ...story, params: { ...story.params, script } } } }, rev: rev + 1 })
  }
  write('潮水退去。')
  store.set({ workspace: 'script', passageGoes: true })
  const shown = mount(<Page store={store} />)
  await shown.fire('mouseup', 'script-editor', {}, { value: '潮水退去。', selectionStart: 0, selectionEnd: 5 })
  await shown.settle(() => write('潮水退去。\n船笛响起。'))
  expect(store.state.scriptSelection).toEqual({ start: 0, end: 5, text: '潮水退去。' })
  await shown.settle(() => write('海面起雾，灯塔亮了。\n船笛响起。'))
  expect(store.state.scriptSelection).toMatchObject({ start: 0, end: 10, text: '海面起雾，灯塔亮了。' })
  expect(shown.tagged('mark')).toHaveLength(1)
  await shown.settle(() => write('夜。\n海面起雾，灯塔亮了。\n船笛响起。'))
  expect(store.state.scriptSelection).toMatchObject({ start: 3, end: 13, text: '海面起雾，灯塔亮了。' })
  await shown.settle(() => write('灯塔亮了。\n船笛停了。'))
  expect([store.state.scriptSelection, shown.tagged('mark').length]).toEqual([null, 0])
  await shown.fire('mouseup', 'script-editor', {}, { value: '灯塔亮了。\n船笛停了。', selectionStart: 0, selectionEnd: 5 })
  await shown.settle(() => write('\n船笛停了。'))
  expect(store.state.scriptSelection).toBeNull()
  await shown.fire('mouseup', 'script-editor', {}, { value: '\n船笛停了。', selectionStart: 1, selectionEnd: 6 })
  await shown.type('剧本', '\n船')
  expect(store.state.scriptSelection).toBeNull()
})
