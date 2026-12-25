/** What is selected goes along between the pages of a film: the canvas, 剧本, 分镜 and 剪辑. */
import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film } from '@picreation/kernel/shared/film'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { IMAGE } from '@picreation/kernel/shared/image'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { act, type ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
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
    choose: async (shown, id) => {
      await shown.click(`镜头 ${id.slice(1)} 更多操作`)
      await shown.click('编辑详情')
    },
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

it('a shot deleted from its menu leaves another that is selected as it is', async () => {
  const store = filmStore()
  store.set({ workspace: 'board', focusShot: 's1' })
  const shown = mount(<Page store={store} />)
  await shown.click('镜头 3 更多操作')
  await shown.click('删除镜头')
  expect([shown.text().includes('删除镜头 3，同时删除 1 个剪辑片段？'), pages.board.selected(shown, store)]).toEqual([true, ['s1']])
})

it('× closes the details of a shot on 分镜, which stays selected, and the head opens them again', async () => {
  const store = filmStore()
  store.set({ workspace: 'board', focusShot: 's2' })
  const shown = mount(<Page store={store} />)
  const details = () => [shown.headings().includes('镜头 2'), ...pages.board.selected(shown, store)]
  const seen = [details()]
  for (const press of ['关闭镜头详情', '镜头详情']) {
    await shown.click(press)
    seen.push(details())
  }
  expect(seen).toEqual([
    [true, 's2'],
    [false, 's2'],
    [true, 's2'],
  ])
})

it.each<[string, Workspace, string]>([
  ['剧本', 'script', 'script-shot-item lit'],
  ['分镜', 'board', 'story-shot board-row selected'],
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
