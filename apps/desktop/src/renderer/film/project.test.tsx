import type { Actor, ProjectDocument } from '@picreation/core'
import {
  activeEpisode,
  emptyEpisode,
  filmEdit,
  readFilm,
  replaceEpisode,
  type Episode,
  type Film,
  type FilmEdit,
} from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { withNextJoined } from '@picreation/kernel/shared/shotEdits'
import { boardClips, emptyCut } from '@picreation/kernel/shared/timeline'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Stays } from '../actions/commands'
import { projects } from '../actions/projects'
import { api } from '../bridge'
import { CopyWords } from '../chrome/CopyWords'
import { LeaveQuestion } from '../chrome/LeaveQuestion'
import { mount } from '../fakeDom'
import { FULL, openProject } from '../fakeProject'
import { goTo } from '../pages'
import { saveToLeave } from '../leave'
import { keepOpened, type State } from '../store'
import { toast } from '../toast'
import { left, reopen } from '../unsaved'
import { saveFilm } from './fakeFilm'
import { cardsSaved, resumeEdits, useFilm, type FilmEditor } from './project'
import { SaveProblem } from './SaveProblem'

/** All the editors share one window. Its event target stands in for the connected field. */
const emit = vi.hoisted(() => {
  const target = Object.assign(new EventTarget(), { HTMLIFrameElement: class {}, isConnected: true })
  vi.stubGlobal('window', target)
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return (type: string) => target.dispatchEvent(new Event(type))
})
vi.mock('../toast', () => ({ toast: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const shot = (id: string, action = '') => {
  return { id, action, number: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
}
const twoEpisodes: Film = {
  ...readFilm({}).film,
  episodes: [
    { ...emptyEpisode('episode-1', '第 1 集'), story: { title: '', script: '灯塔亮了。', shots: [shot('s1', '灯亮着'), shot('s2')] } },
    { ...emptyEpisode('two', '第 2 集'), cuts: [emptyCut('cut-1'), emptyCut('cut-2', '预告片')] },
  ],
}
const inEpisode = (at: number, change: Partial<Episode>) => (film: Film) => replaceEpisode(film, { ...film.episodes[at]!, ...change })
const storyIn = (film: Film) => film.episodes[0]!.story
const nameIn = (film: Film) => film.episodes[0]!.cuts[0]!.name
/** Names the first cut of the first episode. */
const named = (name: string) => (film: Film) => inEpisode(0, { cuts: [{ ...film.episodes[0]!.cuts[0]!, name }] })(film)
const written = (script: string) => (film: Film) => inEpisode(0, { story: { ...storyIn(film), script } })(film)
/** Has the first episode's shot `id` show `action`. */
const pictured = (id: string, action: string) => (film: Film) =>
  inEpisode(0, { story: { ...storyIn(film), shots: storyIn(film).shots.map((shot) => (shot.id === id ? { ...shot, action } : shot)) } })(
    film,
  )

/** A page on a project others work in too, and the project's kernel. */
function open({ scopes = ['view', 'edit'], dir = '/projects/tide', nodes: cards = {} as ProjectDocument['nodes'] } = {}) {
  const session = { principal: { scopes }, project: { dir, name: '潮汐' } }
  const { nodes, others: ask, ...project } = openProject([saveFilm], { nodes: cards, edges: {} }, session)
  const stored = () => readFilm(nodes()).film
  const write = (args: FilmEdit, actor?: Actor) => ask('film.save', args, actor)
  /** Stores what someone else changes. */
  const others = (change: (film: Film) => Film, actor?: Actor) => write(filmEdit(stored(), change(stored()), nodes(), 1), actor)
  others(() => twoEpisodes)
  let editor!: FilmEditor
  function Page() {
    editor = useFilm(project.store)
    return null
  }
  const { show } = mount(<Page />)
  /** Edits the film; whether the edit was taken. */
  const edit = async (change: (film: Film) => Film) => {
    let taken = false
    await act(async () => void (taken = await editor.change((open) => ({ ...open, ...change(open) }))))
    return taken
  }
  return { ...project, write, others, stored, node: (id: string) => nodes()[id], edit, close: () => show(null), read: () => editor }
}

const source = { asset: `${'a'.repeat(64)}.png`, kind: 'image' as const, name: '海面' }
const made = { created: 1, cutId: 'cut-1', name: '成片', video: source, frames: 1, fps: 24, stills: [source, source, source] }
const proposal = { id: 'g1', created: 1, by: 'external:claude', title: '', source: '', shots: [], notes: '' }

it.each<[string, (film: Film) => Film, (film: Film) => unknown, unknown]>([
  [
    'writes another episode',
    inEpisode(1, { story: { title: '', script: '起雾了。', shots: [] } }),
    (film) => film.episodes[1]!.story.script,
    '起雾了。',
  ],
  [
    'adds another cut to the episode',
    (film) => inEpisode(0, { cuts: [...film.episodes[0]!.cuts, emptyCut('cut-2')] })(film),
    (film) => film.episodes[0]!.cuts.length,
    2,
  ],
  [
    'exports the cut',
    inEpisode(0, { exports: [{ id: 'x1', ...made, audio: false, black: [] }] }),
    (film) => film.episodes[0]!.exports.map((item) => item.id),
    ['x1'],
  ],
  [
    'proposes a storyboard',
    inEpisode(0, { suggestions: [proposal] }),
    (film) => film.episodes[0]!.suggestions?.map((item) => item.id),
    ['g1'],
  ],
])('an edit on its way stays and is saved while someone %s, which shows at once', async (_, change, read, theirs) => {
  const page = open()
  const release = page.hold()
  await page.edit(named('粗剪'))
  await page.pass(400)
  page.others(change)
  expect([nameIn(page.read().film), read(page.read().film), page.read().status]).toEqual(['粗剪', theirs, 'saving'])
  await release()
  expect([nameIn(page.stored()), read(page.stored()), page.read().status]).toEqual(['粗剪', theirs, 'saved'])
})

/** A page where someone else changed the words of the first shot that wait there, and put words into the second one. */
async function asked() {
  const page = open()
  const release = page.hold()
  await page.edit(pictured('s1', '灯灭着'))
  await page.pass(400)
  page.others(pictured('s1', '灯闪着'))
  page.others(pictured('s2', '起雾了'))
  await release()
  const actions = (film: Film) => storyIn(film).shots.map(({ action }) => action)
  return { ...page, shown: () => actions(page.read().film), kept: () => actions(page.stored()) }
}

it('asks where both changed the same words, one’s own on the screen, and saves everything else', async () => {
  const page = await asked()
  expect(page.read()).toMatchObject({ status: 'conflict', error: '「第 1 集」的镜头 1 的画面 两边都改了' })
  expect([page.shown(), page.kept()]).toEqual([
    ['灯灭着', '起雾了'],
    ['灯闪着', '起雾了'],
  ])
  await page.edit(pictured('s2', '起雾了。'))
  await page.edit(inEpisode(0, { name: '启航' }))
  await page.pass(400)
  expect([page.kept(), page.stored().episodes[0]!.name]).toEqual([['灯闪着', '起雾了。'], '启航'])
})

it.each([
  ['mine', '灯灭着'],
  ['theirs', '灯闪着'],
] as const)('has %s stand once the person says so', async (whose, words) => {
  const page = await asked()
  act(() => page.read().answer(whose, page.read().asked))
  await page.pass()
  expect([page.shown(), page.kept(), page.read().status]).toEqual([[words, '起雾了'], [words, '起雾了'], 'saved'])
})

const script = { write: written, read: (film: Film) => storyIn(film).script }
const picture = { write: (words: string) => pictured('s1', words), read: (film: Film) => storyIn(film).shots[0]!.action }

/** A page where, of the words `inFront` of `rest`, someone else changed the same as the person there. */
async function askedOf({ write, read }: typeof script, [was, mine, theirs]: [string, string, string], rest: string) {
  const page = open()
  page.others(write(was + rest))
  const release = page.hold()
  await page.edit(write(mine + rest))
  await page.pass(400)
  page.others(write(theirs + rest))
  await release()
  expect(page.read().asked).toHaveLength(1)
  return { ...page, words: () => [read(page.read().film), read(page.stored())] }
}
const LIGHT: [string, string, string] = ['灯灭着', '灯亮着', '灯闪着']

it.each([
  ['one types on in the same field', picture, '，船来了', 'edit', '，船来了。雾起了'],
  ['one types on in the next paragraph', script, '\n\n船来了。', 'edit', '\n\n船来了。雾起了。'],
  ['the other writes on in the next paragraph', script, '\n\n船来了。', 'others', '\n\n船来了。远处有钟声。'],
] as const)('gives up no other word for an answer when %s before it', async (_, field, rest, who, more) => {
  for (const [whose, words] of [
    ['mine', '灯亮着'],
    ['theirs', '灯闪着'],
  ] as const) {
    const page = await askedOf(field, LIGHT, rest)
    await page[who](field.write((who === 'edit' ? '灯亮着' : '灯闪着') + more))
    await page.pass(2000)
    expect(page.words()).toEqual(['灯亮着' + more, '灯闪着' + more])
    act(() => page.read().answer(whose, page.read().asked))
    await page.pass()
    expect([page.words(), page.read().status]).toEqual([[words + more, words + more], 'saved'])
  }
})

it('keeps what one types beside the words a question is about where it was typed', async () => {
  const page = await askedOf(script, ['灯灭了，', '灯又灭了，', ''], '船来了。')
  await page.edit(written('灯又灭了，夜里，船来了。'))
  await page.pass(2000)
  expect(page.words()).toEqual(['灯又灭了，夜里，船来了。', '船来了。'])
  act(() => page.read().answer('mine', page.read().asked))
  await page.pass()
  expect([page.words(), page.read().status]).toEqual([['灯又灭了，夜里，船来了。', '灯又灭了，夜里，船来了。'], 'saved'])
})

it('keeps the caret where one types as that ends a question and the others’ words come in', async () => {
  const page = await askedOf(script, LIGHT, '\n\n船来了。')
  const setSelectionRange = vi.fn()
  const field = { selectionStart: 3, selectionEnd: 3, setSelectionRange }
  Object.defineProperty(field, 'value', { get: () => page.words()[0] })
  vi.stubGlobal('document', { ...document, activeElement: field })
  await page.edit(written('灯灭着\n\n船来了。'))
  expect([page.words()[0], page.read().asked, setSelectionRange.mock.lastCall]).toEqual(['灯闪着\n\n船来了。', [], [3, 3, undefined]])
})

it('shows in the question what one types into the words it is about, and takes no answer to it as it was before', async () => {
  const page = await askedOf(picture, ['灯灭着，船来了', '灯亮着，船来了', '雾很大'], '')
  const [before] = page.read().asked
  await page.edit(pictured('s1', '灯亮着，远处有钟声，船来了'))
  await page.pass(2000)
  expect(page.read().asked.map(({ clash }) => [clash.mine, clash.theirs])).toEqual([['灯亮着，远处有钟声，船来了', '雾很大']])
  act(() => page.read().answer('theirs', [before!]))
  await page.pass()
  expect([page.words(), page.read().status]).toEqual([['灯亮着，远处有钟声，船来了', '雾很大'], 'conflict'])
  act(() => page.read().answer('mine', page.read().asked))
  await page.pass()
  expect([page.words()[1], page.read().status]).toEqual(['灯亮着，远处有钟声，船来了', 'saved'])
})

it('asks about a shot too while a question about the script it is stored with is open', async () => {
  const page = open()
  page.others(written('钟响了。'))
  page.others(pictured('s1', '灯灭了，船来了。'))
  page.disconnect()
  await page.edit(written('钟鸣了。'))
  page.others(written('钟停了。'))
  page.connect()
  await page.pass()
  const release = page.hold()
  await page.edit(pictured('s1', '灯亮了，船来了。'))
  await page.pass(400)
  page.others(pictured('s1', '风起了，船来了。'))
  await page.edit(pictured('s1', '灯亮着了，船来了。'))
  await release()
  await page.pass(3000)
  expect([page.read().asked.map(({ clash }) => clash.theirs), storyIn(page.stored()).shots[0]!.action]).toEqual([
    ['钟停了。', '风起了，船来了。'],
    '风起了，船来了。',
  ])
})

describe('two shots made one without a connection', () => {
  const shotsIn = (film: Film) => storyIn(film).shots.map(({ id, action }) => [id, action])
  async function joined() {
    const page = open()
    page.others(pictured('s2', '雾散了'))
    page.disconnect()
    const card = { id: 'a', type: 'image', position: { x: 0, y: 0 }, params: { name: '镜头 2', shotId: 's2' } }
    const { doc } = page.store.state
    act(() => page.store.set({ doc: { ...doc, nodes: { ...doc.nodes, a: card } } }))
    await act(async () => void (await page.read().changeEpisode((doc, episode) => withNextJoined(doc, episode, 's1'))))
    return page
  }
  const one = [['s1', '灯亮着\n雾散了']]
  const goes = { shot: 's2', to: 's1' }

  it('are one on the screen at once, with their cards, and are saved as one step beside what others wrote', async () => {
    const page = await joined()
    const { film, doc, error } = page.read()
    expect([shotsIn(film), doc.nodes['a']?.params['shotId'], error]).toEqual([one, 's1', '未连接，改动已保留'])
    page.others(written('钟响了。'))
    page.connect()
    await page.pass()
    expect(page.saves.mock.calls.map(([{ args }]) => (args as FilmEdit).joined)).toEqual([[goes]])
    expect([shotsIn(page.stored()), storyIn(page.stored()).script, page.read().status]).toEqual([one, '钟响了。', 'saved'])
  })

  const cutThere = (film: Film) => {
    const clips = boardClips(['s1', 's2'].map((id) => ({ id, frames: 48 })))
    return inEpisode(0, { cuts: [{ ...film.episodes[0]!.cuts[0]!, edited: true, clips }] })(film)
  }
  const joinedThere = (film: Film) => replaceEpisode(film, withNextJoined({ nodes: {}, edges: {} }, film.episodes[0]!, 's1').episode)
  it.each([
    ['here, and somebody else edits the cut', joinedThere, cutThere],
    ['by somebody else, and the cut is edited here', cutThere, joinedThere],
  ])('have the clip of either, and nobody is asked, as they are made one %s', async (_, mine, theirs) => {
    const page = open()
    page.disconnect()
    await page.edit(mine)
    page.others(theirs)
    page.connect()
    await page.pass(400)
    const { film, doc, asked, status } = page.read()
    const [episode] = film.episodes
    const { clips } = followCut(doc, episode!, episode!.cuts[0]!, NOTHING_OFFERED)
    expect([clips.map(({ id, shotId }) => [id, shotId]), asked, status]).toEqual([
      [
        ['s1', 's1'],
        ['s2', 's1'],
      ],
      [],
      'saved',
    ])
  })

  /** Has the first shot be one with the one after it, whose picture is the card `a`. */
  const joining = (film: Film) => {
    const { episode } = withNextJoined({ nodes: {}, edges: {} }, film.episodes[0]!, 's1')
    const shots = episode.shots.map((record) => ({ ...record, joined: record.joined!.map((one) => ({ card: 'a', ...one })) }))
    return replaceEpisode(film, { ...episode, shots })
  }
  const withThird = (film: Film) =>
    inEpisode(0, { story: { ...storyIn(film), shots: [...storyIn(film).shots, { ...storyIn(film).shots[1]!, id: 's3' }] } })(film)
  type Page = Awaited<ReturnType<typeof open>>
  it.each<[string, (page: Page) => void, (film: Film) => Film, (page: Page) => void, string[], string[]]>([
    ['undo theirs as the next is joined here', (page) => page.others(joining), joining, (page) => page.undoTheirs(), ['s1', 's2'], ['s3']],
    [
      'join the next to them too as they are joined here',
      () => undefined,
      joining,
      (page) => (page.others(joining), page.others(joining)),
      ['s1'],
      ['s3', 's2'],
    ],
  ])('are a question to nobody where others %s', async (_, before, mine, theirs, shots, joined) => {
    const page = open()
    page.others(withThird)
    before(page)
    page.disconnect()
    await page.edit(mine)
    theirs(page)
    page.connect()
    await page.pass(400)
    expect([page.read().asked, page.read().status]).toEqual([[], 'saved'])
    const [{ story, shots: records }] = page.stored().episodes as [Film['episodes'][number]]
    expect([
      story.shots.map(({ id }) => id),
      page.read().film.episodes[0]!.shots.map((one) => one.joined?.map(({ shot }) => shot)),
    ]).toEqual([shots, [joined]])
    expect(records).toHaveLength(1)
  })

  it('are two again with the picture of either where one’s own words in the second stand', async () => {
    const card = { id: 'a', type: 'image', position: { x: 0, y: 0 }, params: { name: '镜头 2', shotId: 's1' } }
    const page = open({ nodes: { a: card } })
    page.disconnect()
    await page.edit(pictured('s2', '起雾了'))
    page.others(joining)
    page.connect()
    await page.pass(400)
    const shotOf = () => page.read().doc.nodes['a']?.params['shotId']
    expect([page.read().asked.map(({ clash }) => clash.path), shotOf()]).toEqual([[['shots', 's2']], 's2'])
    act(() => page.read().answer('mine', page.read().asked))
    await page.pass(400)
    expect([shotsIn(page.stored()).map(([id]) => id), shotOf(), page.read().status]).toEqual([['s1', 's2'], 's2', 'saved'])
  })

  it('wait as a whole for whoever made them so where others wrote in one of them, and are two again with the others’', async () => {
    const page = await joined()
    page.others(pictured('s2', '起雾了'))
    const two = shotsIn(page.stored())
    page.connect()
    await page.pass(400)
    expect([page.saves.mock.calls.length, page.read().asked.map(({ clash }) => clash.path)]).toEqual([0, [['shots', 's2']]])
    act(() => page.read().answer('theirs', page.read().asked))
    await page.pass(400)
    expect([shotsIn(page.read().film), shotsIn(page.stored()), page.read().status]).toEqual([two, two, 'saved'])
    act(() => vi.mocked(toast).mock.lastCall![2]!.run())
    await page.pass(400)
    expect([shotsIn(page.stored()), (page.saves.mock.lastCall![0].args as FilmEdit).joined]).toEqual([one, [goes]])
  })
})

it('leaves the question about a cut open as one about the script is answered', async () => {
  const clip = { source, inFrame: 0, frames: 30, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 } as const
  const edited = (words: string, id: string, start: number) => (film: Film) =>
    inEpisode(0, {
      story: { ...storyIn(film), script: words },
      cuts: [
        storedCut({
          ...film.episodes[0]!.cuts[0]!,
          clips: [{ ...clip, id, name: id }],
          captions: [{ id: 'k', start, frames: 9, text: '海' }],
        }),
      ],
    })(film)
  const page = open()
  page.others(edited('灯灭着', 'sea', 3))
  const release = page.hold()
  // The caption goes with the clip one put in, and for the other with the one that is gone.
  await page.edit(edited('灯亮着', 'boat', 5))
  page.others(edited('灯闪着', 'sea', 7))
  await release()
  await page.pass(400)
  const [about, cut] = page.read().asked
  act(() => page.read().answer('mine', [about!]))
  expect([about!.clash.path, cut!.clash.path, page.read().asked]).toEqual([['script'], [], [cut]])
})

const sea = { source, inFrame: 0, frames: 48, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 } as const
/** Has the first cut show `names`, with a comment on the clip `sea` that stands at `time` when that is not there. */
const cutTo = (names: string[], time: number) => (film: Film) => {
  const note = { id: 'note', cutId: 'cut-1', created: 1, text: '太暗', author: '', assignee: '', status: 'open' as const }
  return inEpisode(0, {
    cuts: [storedCut({ ...film.episodes[0]!.cuts[0]!, clips: names.map((name) => ({ ...sea, id: name, name })) })],
    reviews: [{ ...note, time, clip: { id: 'sea', file: source.asset, time: 0.5 } }],
  })(film)
}
const empty = (film: Film) => inEpisode(0, { cuts: [{ ...film.episodes[0]!.cuts[0]!, clips: [] }] })(film)
const uncommented = inEpisode(0, { reviews: [] })
it.each<[string, (film: Film) => Film, (film: Film) => Film, number[]]>([
  ['where it was shown last as two people have taken out its clip', empty, cutTo([], 1), [2.5]],
  ['deleted as somebody else had it, though its clip was taken out here', empty, uncommented, []],
  ['deleted as it was here, though somebody else has taken out its clip', uncommented, cutTo([], 1), []],
])('asks nobody about a comment, and has it %s', async (_, mine, theirs, times) => {
  const page = open()
  page.others(cutTo(['sea'], 0))
  page.others((film) =>
    inEpisode(0, { cuts: [{ ...film.episodes[0]!.cuts[0]!, clips: [{ ...sea, id: 'boat', name: 'boat' }, ...clipsIn(film)] }] })(film),
  )
  page.disconnect()
  await page.edit(mine)
  page.others(theirs)
  page.connect()
  await page.pass(400)
  const { asked, status } = page.read()
  expect([asked, status, page.stored().episodes[0]!.reviews.map(({ time }) => time)]).toEqual([[], 'saved', times])
})
const clipsIn = (film: Film) => film.episodes[0]!.cuts[0]!.clips

/** A page where someone else changed the picture of the first shot and the second’s as the person there did, as shown. */
async function askedTwice() {
  const page = open()
  page.others(pictured('s2', '雾散了'))
  page.disconnect()
  await page.edit(pictured('s1', '灯灭着'))
  await page.edit(pictured('s2', '起雾了'))
  page.others(pictured('s1', '灯闪着'))
  page.others(pictured('s2', '下雨了'))
  page.connect()
  await page.pass(400)
  return { ...page, notice: mount(<SaveProblem store={page.store} />), kept: () => storyIn(page.stored()).shots.map((s) => s.action) }
}

it('shows what each has where both changed the same, over the project page too, and saves the one that is clicked', async () => {
  const { store, notice, kept, pass } = await askedTwice()
  act(() => store.set({ home: true }))
  expect(notice.said()).toEqual(['全部用我的', '全部用对方的', '我的灯灭着', '对方的灯闪着', '我的起雾了', '对方的下雨了'])
  await notice.click('我的起雾了')
  await pass()
  expect([kept(), notice.said()]).toEqual([
    ['灯闪着', '起雾了'],
    ['我的灯灭着', '对方的灯闪着'],
  ])
  await notice.click('对方的灯闪着')
  await pass()
  expect([kept(), notice.said()]).toEqual([['灯闪着', '起雾了'], []])
})

it('names the agent that changed the same, there and once its words were taken', async () => {
  const gemini = 'external:gemini' as const
  const page = open()
  page.store.set({ agents: [{ id: gemini, actor: gemini, name: 'Gemini', colour: 0, runs: 0, spent: [] }] })
  // It wrote while the person typed, which the page hears of as it is.
  await page.edit(pictured('s1', '灯灭着'))
  page.others(pictured('s1', '灯闪着'), gemini)
  await page.pass(400)
  const notice = mount(<SaveProblem store={page.store} />)
  expect(notice.said()).toEqual(['我的灯灭着', 'Gemini 的灯闪着'])
  await notice.click('Gemini 的灯闪着')
  expect(vi.mocked(toast).mock.lastCall?.[0]).toBe('已改用 Gemini 的')
})

it.each<[string, Partial<State>]>([
  [
    'only now heard of',
    { agents: [{ id: 'external:gemini', actor: 'external:gemini', name: 'Gemini', colour: 0, runs: 0, spent: [] }] as never },
  ],
  ['gone by now', { results: [{ end: { actor: 'external:gemini', name: 'Gemini' } }] as never }],
])('names the agent that changed the same, though it was %s', async (_, known) => {
  const page = open()
  await page.edit(pictured('s1', '灯灭着'))
  page.others(pictured('s1', '灯闪着'), 'external:gemini')
  await page.pass(400)
  const notice = mount(<SaveProblem store={page.store} />)
  act(() => page.store.set(known))
  expect(notice.said()).toEqual(['我的灯灭着', 'Gemini 的灯闪着'])
})

it.each([
  ['全部用我的', ['灯灭着', '起雾了']],
  ['全部用对方的', ['灯闪着', '下雨了']],
])('%s answers all at once', async (all, words) => {
  const { notice, kept, pass } = await askedTwice()
  await notice.click(all)
  await pass()
  expect([kept(), notice.said()]).toEqual([words, []])
})

it('asks before another project opens while words are not saved, and keeps them or gives them up', async () => {
  const { store, edit, disconnect, read } = open()
  const opens = vi.spyOn(api, 'openProject').mockResolvedValue(null)
  const page = mount(<LeaveQuestion />)
  disconnect()
  await edit(written('灯塔灭了。'))
  store.set({ home: true })
  const refused = projects.open('/projects/other').catch((error: unknown) => error)
  await page.settle()
  expect(page.text()).toBe('有修改没有保存「第 1 集」的剧本：未连接放弃并打开复制文字取消')
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  await page.click('复制文字')
  expect(writeText.mock.lastCall).toEqual([expect.stringContaining('灯塔灭了。')])
  await page.click('取消')
  expect([await refused, opens.mock.calls, page.said()]).toEqual([expect.any(Stays), [], []])
  expect([storyIn(read().film).script, read().error]).toEqual(['灯塔灭了。', '未连接，改动已保留'])

  const opened = projects.open('/projects/other')
  await page.settle()
  await page.click('放弃并打开')
  await opened
  expect([opens.mock.calls, page.said()]).toEqual([[['/projects/other']], []])
})

it.each([
  { choice: '取消', result: expect.any(Stays), visits: [] },
  { choice: '放弃并打开', result: undefined, visits: [['/p/other/']] },
])('asks about words typed while a server opens a project and respects $choice', async ({ choice, result, visits }) => {
  const { edit, disconnect, read } = open()
  const page = mount(<LeaveQuestion />)
  const assign = vi.fn()
  const locationBefore = location
  vi.stubGlobal('location', { ...location, assign })
  const reply = Promise.withResolvers<{ navigate: string }>()
  vi.spyOn(api, 'openProject').mockReturnValueOnce(reply.promise)
  try {
    const opened = projects.open('/projects/other').catch((error: unknown) => error)
    await page.settle()
    disconnect()
    await edit(written('潮水退去了。'))
    reply.resolve({ navigate: '/p/other/' })
    await page.settle()
    expect(page.text()).toContain('「第 1 集」的剧本：未连接')
    expect(assign).not.toHaveBeenCalled()
    await page.click(choice)
    expect(await opened).toEqual(result)
    expect(assign.mock.calls).toEqual(visits)
    expect(storyIn(read().film).script).toBe('潮水退去了。')
  } finally {
    emit('pagehide')
    vi.stubGlobal('location', locationBefore)
  }
})

it('saves what was typed right before another project opens, and asks nothing', async () => {
  const { edit, stored, saves } = open()
  const opens = vi.spyOn(api, 'openProject').mockResolvedValue(null)
  const page = mount(<LeaveQuestion />)
  await edit(written('灯塔灭了。'))
  await act(() => projects.open('/projects/other'))
  expect([storyIn(stored()).script, page.said()]).toEqual(['灯塔灭了。', []])
  expect(opens.mock.invocationCallOrder[0]).toBeGreaterThan(saves.mock.invocationCallOrder[0]!)
})

it('brings back what was given up for the others’', async () => {
  const page = await asked()
  act(() => page.read().answer('theirs', page.read().asked))
  const [text, , action] = vi.mocked(toast).mock.lastCall!
  expect([text, action?.label]).toEqual(['已改用对方的', '撤销'])
  act(() => action!.run())
  await page.pass(400)
  expect([page.kept(), page.read().status]).toEqual([['灯灭着', '起雾了'], 'saved'])
})

it.each(['no answer', 'no news'] as const)(
  'takes no words of one’s own for another’s when %s comes of two saves in a row',
  async (trouble) => {
    const page = open()
    page.troubles.push(trouble, trouble)
    await page.edit(written('灯塔亮了。船'))
    await page.pass(400)
    expect(page.read().status).toBe('offline')
    await page.edit(written('灯塔亮了。渡船'))
    page.connect()
    await page.pass()
    page.connect()
    await page.edit(written('灯塔亮了。渡轮'))
    await page.pass(400)
    expect([storyIn(page.stored()).script, page.read().status, page.troubles]).toEqual(['灯塔亮了。渡轮', 'saved', []])
  },
)

it.each<[string, (page: ReturnType<typeof open>) => void, string]>([
  ['writes on both sides of it', (page) => page.others(written('夜里，灯塔亮了。大船来了。')), '夜里，灯塔亮了。大船来了。'],
  ['deletes it again', (page) => page.others(written('灯塔亮了。')), '灯塔亮了。'],
])('has once what the project took without saying so, or could not write to its file, when another %s', async (_, meanwhile, words) => {
  for (const [trouble, status, shown] of [
    ['no answer', 'offline', '灯塔亮了。船来了。'],
    ['disk full', 'failed', words],
  ] as const) {
    const page = open()
    page.troubles.push(trouble)
    await page.edit(written('灯塔亮了。船来了。'))
    await page.pass(400)
    expect([storyIn(page.stored()).script, page.read().status]).toEqual(['灯塔亮了。船来了。', status])
    meanwhile(page)
    expect(storyIn(page.read().film).script).toBe(shown)
    page.connect()
    await page.pass(2000)
    expect([storyIn(page.read().film).script, storyIn(page.stored()).script, page.read().status]).toEqual([words, words, 'saved'])
  }
})

it('leaves a text on the screen as it was sent until an answer comes, where the others’ version does not tell what came of it', async () => {
  const page = open()
  page.others(written('灯塔。船来了。'))
  page.troubles.push('no answer')
  await page.edit(written('灯塔亮了。船来了。'))
  await page.pass(400)
  page.others(written('灯塔亮船来了。'))
  const answer = page.hold()
  page.connect()
  expect(storyIn(page.read().film).script).toBe('灯塔亮了。船来了。')
  await answer()
  await page.pass()
  expect([storyIn(page.read().film).script, page.read().status]).toEqual(['灯塔亮船来了。', 'saved'])
})

it('goes by the document where the project no longer knows whether it took a save', async () => {
  for (const [theirs, asks] of [
    ['夜里，灯塔亮了。大船来了。', []],
    ['灯塔亮了。船走了。', ['灯塔亮了。船来了。']],
  ] as const) {
    const page = open()
    page.troubles.push('no answer', 'forgotten')
    await page.edit(written('灯塔亮了。船来了。'))
    await page.pass(400)
    page.others(written(theirs))
    page.connect()
    await page.pass(2000)
    expect([page.read().asked.map(({ clash }) => clash.mine), storyIn(page.stored()).script]).toEqual([asks, theirs])
  }
})

it.each([
  ['mine', '灯塔亮了。船来了。雾起了。'],
  ['theirs', '灯塔亮了。船走了。雾起了。'],
] as const)(
  'asks whether %s stand where another wrote and, after a restart, nothing tells if the project had the words',
  async (whose, words) => {
    const page = open()
    page.troubles.push('no answer')
    await page.edit(written('灯塔亮了。船来了。'))
    await page.pass(400)
    await page.edit(written('灯塔亮了。船来了。雾起了。'))
    page.others(written('灯塔亮了。船走了。'))
    page.restart()
    page.connect()
    await page.pass(2000)
    expect([page.read().asked.map(({ clash }) => [clash.mine, clash.theirs]), storyIn(page.stored()).script]).toEqual([
      [['灯塔亮了。船来了。雾起了。', '灯塔亮了。船走了。雾起了。']],
      '灯塔亮了。船走了。雾起了。',
    ])
    act(() => page.read().answer(whose, page.read().asked))
    await page.pass()
    expect([storyIn(page.read().film).script, storyIn(page.stored()).script, page.read().status]).toEqual([words, words, 'saved'])
  },
)

it.each(['no answer', 'disk full'] as const)(
  'sends a save again without what is being composed, and leaves that alone as it is answered, after %s',
  async (trouble) => {
    const page = open()
    page.troubles.push(trouble)
    await page.edit(written('灯塔亮了。船来了。'))
    await page.pass(400)
    page.disconnect()
    page.others(written('灯塔亮了。'))
    const answer = page.hold()
    page.connect()
    // Without an answer the page cannot tell that its words were saved and then deleted.
    const shown = storyIn(page.read().film).script
    emit('compositionstart')
    await page.edit(written(`ye${shown}`))
    await answer()
    await page.pass(2000)
    const [first, second] = page.saves.mock.calls.map(([request]) => request)
    expect([page.saves.mock.calls.length, second, storyIn(page.read().film).script]).toEqual([2, first, `ye${shown}`])
    await page.edit(written(`夜，${shown}`))
    emit('compositionend')
    await page.pass(2000)
    const words = '夜，灯塔亮了。'
    expect([storyIn(page.read().film).script, storyIn(page.stored()).script, page.read().status]).toEqual([words, words, 'saved'])
  },
)

it.each([
  ['the project', () => undefined],
  ['a kernel that started again', (page: ReturnType<typeof open>) => page.restart()],
])('keeps what is done without a connection, and saves it by itself once %s is back', async (_, meanwhile) => {
  const page = open()
  page.disconnect()
  await page.edit(written('灯塔灭了。'))
  await page.edit(named('粗剪'))
  await page.pass(5000)
  expect(page.read()).toMatchObject({ status: 'offline', error: '未连接，改动已保留' })
  const left = saveToLeave(page.store)
  await page.pass(4000)
  expect(await left).toContain('「第 1 集」的剧本、剪辑「粗剪」：未连接')
  meanwhile(page)
  page.others(pictured('s2', '起雾了'))
  page.connect()
  await page.pass()
  expect([storyIn(page.stored()), nameIn(page.stored())]).toMatchObject([
    { script: '灯塔灭了。', shots: [{}, { action: '起雾了' }] },
    '粗剪',
  ])
  expect(page.read()).toMatchObject({ status: 'saved', error: '' })
})

it('sends a kernel started again at once what the one before never answered, however late that shows', async () => {
  const page = open()
  page.saves.mockImplementationOnce(() => new Promise((_, fail) => setTimeout(() => fail(new Error('connection lost')), 1000)))
  await page.edit(named('粗剪'))
  await page.pass(400)
  page.disconnect()
  page.restart()
  page.connect()
  await page.pass(1000)
  expect([page.saves.mock.calls.length, nameIn(page.stored()), page.read().status]).toEqual([2, '粗剪', 'saved'])
})

it('says nothing more of a connection lost once the kernel started again has what was not answered', async () => {
  const page = open()
  page.troubles.push('no answer')
  await page.edit(named('粗剪'))
  await page.pass(400)
  page.restart()
  page.connect()
  await page.edit(written('灯塔灭了。'))
  expect(page.read()).toMatchObject({ status: 'saving', error: '' })
})

it('saves nothing of one project in another, and says so', async () => {
  const page = open()
  page.disconnect()
  await page.edit(named('粗剪'))
  page.restart()
  page.connect('/projects/other')
  await page.pass(400)
  expect([page.saves.mock.calls, nameIn(page.read().film)]).toEqual([[], '剪辑 1'])
  expect(toast).toHaveBeenCalledWith('项目已切换，未保存的改动已丢弃')
})

it('tries a save that failed again after longer and longer pauses, and at once when asked', async () => {
  const page = open()
  page.troubles.push('disk full', 'disk full', 'disk full', 'disk full')
  await page.edit(named('粗剪'))
  await page.pass(400 + 7000)
  expect(page.times.map((time) => time - page.times[0]!)).toEqual([0, 1000, 3000, 7000])
  expect(page.read().status).toBe('failed')
  expect(await act(page.read().flush)).toBe(true)
  expect([nameIn(page.stored()), page.read().status]).toEqual(['粗剪', 'saved'])
})

it.each<[string, string, (page: ReturnType<typeof open>) => unknown]>([
  ['the project’s file cannot be written', FULL.message, (page) => page.troubles.push('disk full')],
  [
    'the kernel fails at it',
    '保存失败：操作未完成，请重试',
    (page) => page.saves.mockRejectedValueOnce(new KernelError('internal', '操作未完成，请重试', { detail: FULL.detail })),
  ],
])('says why an edit is not saved where %s, with what the system said behind 详情', async (_, why, fail) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const page = open()
  const notice = mount(<SaveProblem store={page.store} />)
  fail(page)
  await page.edit(named('粗剪'))
  await page.pass(400)
  expect([notice.text().includes(why), notice.text().includes(FULL.detail), notice.said()]).toEqual([true, false, ['重试', '详情']])
  await notice.click('详情')
  expect(notice.text()).toContain(FULL.detail)
  await page.pass(1000)
  expect([notice.text(), nameIn(page.stored())]).toEqual(['', '粗剪'])
})

it('saves the rest while the project refuses one edit, which it is asked again after a pause', async () => {
  const page = open()
  page.troubles.push('refused')
  await page.edit(named('粗剪'))
  await page.edit(written('灯塔灭了。'))
  await page.pass(400)
  expect([nameIn(page.stored()), storyIn(page.stored()).script]).toEqual(['剪辑 1', '灯塔灭了。'])
  expect(page.read()).toMatchObject({ status: 'failed', error: '保存失败，请重试' })
  await page.pass(1000)
  expect([nameIn(page.stored()), page.read().status]).toEqual(['粗剪', 'saved'])
})

it('saves within two seconds what someone types without a pause, while another changes the next shot every second', async () => {
  const page = open()
  for (let keys = 1; keys <= 60; keys++) {
    await page.edit(written('灯塔亮了。' + '船'.repeat(keys)))
    if (keys % 10 === 0) page.others(pictured('s2', `雾 ${keys}`))
    await page.pass(100)
  }
  expect(storyIn(page.stored()).script.length).toBeGreaterThan(40)
  await page.pass(400)
  expect(storyIn(page.stored())).toMatchObject({ script: '灯塔亮了。' + '船'.repeat(60), shots: [{}, { action: '雾 60' }] })
  expect(page.read().status).toBe('saved')
})

it('neither sends text that is being composed nor shows what others wrote until it is done', async () => {
  const page = open()
  emit('compositionstart')
  await page.edit(written('灯塔亮了。chuan'))
  page.others(pictured('s2', '起雾了'))
  await page.pass(5000)
  expect(await act(page.read().flush)).toBe(false)
  expect([page.saves.mock.calls.length, storyIn(page.read().film).shots[1]!.action]).toEqual([0, ''])
  emit('compositionend')
  await page.edit(written('灯塔亮了。船'))
  await page.pass(400)
  expect(storyIn(page.stored())).toMatchObject({ script: '灯塔亮了。船', shots: [{}, { action: '起雾了' }] })
  expect(storyIn(page.read().film).shots[1]!.action).toBe('起雾了')
})

it('shows a text as it is composed, also where that ends a question, and what others wrote in it once it is done', async () => {
  const page = open()
  page.disconnect()
  await page.edit(written('灯塔灭了。'))
  page.others(written('灯塔闪着。'))
  page.connect()
  const asked = page.read().asked.length
  emit('compositionstart')
  await page.edit(written('灯塔亮了。'))
  expect([asked, page.read().asked.length, storyIn(page.read().film).script]).toEqual([1, 0, '灯塔亮了。'])
  emit('compositionend')
  await page.pass()
  expect([storyIn(page.read().film).script, page.read().status]).toEqual(['灯塔闪着。', 'saved'])
})

function refuseStorage(reason: 'SecurityError' | 'QuotaExceededError') {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  const refused = new DOMException('Storage blocked', reason)
  const refuse = () => {
    throw refused
  }
  vi.stubGlobal('sessionStorage', { getItem: reason === 'SecurityError' ? refuse : () => null, setItem: refuse })
  onTestFinished(() => {
    if (before) Object.defineProperty(globalThis, 'sessionStorage', before)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  })
  return refused
}

it('opens without session storage but does not reload over unsaved words it cannot keep', async () => {
  const refused = refuseStorage('SecurityError')
  const page = open()
  const leave = resumeEdits(page.store)
  page.disconnect()
  await page.edit(written('灯塔灭了。'))
  page.close()
  leave()
  await expect(reopen()).rejects.toBe(refused)
  page.connect()
  await page.pass()
  expect(storyIn(page.stored()).script).toBe('灯塔灭了。')
})

it.each(['SecurityError', 'QuotaExceededError'] as const)('keeps edits for their author alone after a handover with %s', async (reason) => {
  const refused = refuseStorage(reason)
  const page = open()
  const signIn = (id: string) => act(() => page.store.set({ principal: { ...page.store.state.principal, id }, online: true }))
  signIn('me')
  page.disconnect()
  emit('compositionstart')
  await page.edit(written('灯塔灭了。'))
  signIn('another')
  await page.pass(400)
  expect([storyIn(page.read().film).script, page.saves.mock.calls, left()]).toEqual(['灯塔亮了。', [], []])
  expect(mount(<CopyWords className="pill" />).said()).toEqual([])
  expect(await saveToLeave(page.store)).toEqual([expect.stringContaining('切回原账号')])
  await expect(reopen()).rejects.toBe(refused)

  await page.edit(named('粗剪'))
  await page.pass(400)
  expect([nameIn(page.stored()), storyIn(page.stored()).script]).toEqual(['粗剪', '灯塔亮了。'])
  signIn('me')
  await page.pass()
  expect([nameIn(page.stored()), storyIn(page.stored()).script, await saveToLeave(page.store)]).toEqual(['粗剪', '灯塔灭了。', []])
})

it('saves for the next person without waiting for the previous person’s answer or applying their failure', async () => {
  refuseStorage('QuotaExceededError')
  const page = open()
  const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.execute>>>()
  page.saves.mockReturnValueOnce(answer.promise)
  await page.edit(written('灯塔灭了。'))
  await page.pass(400)
  act(() => page.store.set({ principal: { ...page.store.state.principal, id: 'another' } }))
  await page.edit(named('粗剪'))
  await page.pass(400)
  expect([nameIn(page.stored()), storyIn(page.stored()).script]).toEqual(['粗剪', '灯塔亮了。'])

  await page.edit(named('精剪'))
  answer.resolve({ ok: false, code: 'unsaved', rev: 1, ...FULL })
  await page.pass(400)
  expect([nameIn(page.stored()), page.read().status]).toEqual(['精剪', 'saved'])
})

it('keeps a closed editor’s offline words for saving without waiting for the next editor’s input method', async () => {
  const page = open()
  page.disconnect()
  await page.edit(written('灯塔灭了。'))
  const ready = vi.fn()
  void cardsSaved(page.store, [], true).then(ready)
  page.close()
  emit('compositionstart')
  expect(await saveToLeave(page.store)).toEqual(['「第 1 集」的剧本：未连接'])
  page.connect()
  await page.pass()
  expect(storyIn(page.stored()).script).toBe('灯塔灭了。')
  expect(ready).toHaveBeenCalledOnce()
  expect(await saveToLeave(page.store)).toEqual([])
})

it('keeps the input method active until the last view leaves', async () => {
  const page = open()
  const notice = mount(<SaveProblem store={page.store} />)
  notice.show(null)
  emit('compositionstart')
  await page.edit(written('灯塔liang'))
  await page.pass(400)
  expect(page.saves).not.toHaveBeenCalled()
  emit('compositionend')
  await page.edit(written('灯塔亮。'))
  page.close()
  await page.pass(400)
  expect(storyIn(page.stored()).script).toBe('灯塔亮。')
})

it('saves what was typed after its page was left', async () => {
  const page = open()
  await page.edit(written('灯塔灭了。'))
  page.close()
  await page.pass(400)
  expect(storyIn(page.stored()).script).toBe('灯塔灭了。')
})

it('sends a command at once, after what was typed before it', async () => {
  const page = open()
  await page.edit(written('灯塔灭了。'))
  await page.edit((film) => inEpisode(0, { story: { ...storyIn(film), shots: storyIn(film).shots.slice(1) } })(film))
  await page.pass()
  const stories = page.saves.mock.calls.map(([{ args }]) => (args as FilmEdit).put[0]!.params)
  expect(stories).toMatchObject([
    { script: '灯塔灭了。', shots: [{ id: 's1' }, { id: 's2' }] },
    { script: '灯塔灭了。', shots: [{ id: 's2' }] },
  ])
})

it('goes on with an edit not saved yet once its page is left, says so there, and saves it with the connection back', async () => {
  const page = open()
  const notice = mount(<SaveProblem store={page.store} />)
  act(() => page.store.set({ workspace: 'edit' }))
  page.disconnect()
  await page.edit(named('粗剪'))
  act(() => goTo(page.store, {}))
  page.close()
  expect([page.store.state.workspace, notice.text(), nameIn(page.stored())]).toEqual(['canvas', '未连接，改动已保留', '剪辑 1'])
  page.connect()
  await page.pass()
  expect([notice.text(), nameIn(page.stored())]).toEqual(['', '粗剪'])
})

it('takes the cut as unchanged while others change the rest of the film, as a transcription that lands asks', () => {
  const page = open()
  const { film } = page.read()
  page.others(inEpisode(0, { suggestions: [proposal] }))
  expect(page.read().isCurrent(film)).toBe(true)
  page.others(named('粗剪'))
  expect(page.read().isCurrent(film)).toBe(false)
})

it('names a record it cannot read, saves nothing in its place, and saves the rest', async () => {
  const page = open()
  const damaged = { id: 'cut/episode-1/cut-1', params: { name: '预告片' } }
  page.write({ put: [damaged], remove: [] })
  expect(page.read().error).toBe('无法读取剪辑「预告片」')
  expect(await page.edit(named('粗剪'))).toBe(false)
  expect(await page.edit(inEpisode(0, { name: '启航' }))).toBe(true)
  await page.pass(400)
  expect([page.node(damaged.id)?.params, page.stored().episodes[0]!.name]).toEqual([damaged.params, '启航'])
})

it('puts away on × what only tells of something, and still says what is not saved', async () => {
  const page = open()
  page.write({ put: [{ id: 'cut/episode-1/cut-1', params: { name: '预告片' } }], remove: [] })
  const notice = mount(<SaveProblem store={page.store} />)
  const told = notice.text()
  await notice.click('关闭提示')
  const closed = notice.text()
  page.disconnect()
  await page.edit(inEpisode(0, { name: '启航' }))
  expect([told, closed, notice.text(), notice.said()]).toEqual(['无法读取剪辑「预告片」', '', '未连接，改动已保留', []])
})

it('opens an episode and a cut without touching the project, and again after a restart, in this project', async () => {
  const kept = new Map<string, string>()
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
  const page = open()
  keepOpened(page.store, storage)
  await act(async () => void (await page.read().open('two')))
  await act(async () => void (await page.read().change((film) => replaceEpisode(film, { ...activeEpisode(film), activeCut: 'cut-2' }))))
  expect(page.saves).not.toHaveBeenCalled()
  const reopened = (dir?: string) => {
    const page = open(dir === undefined ? {} : { dir })
    act(() => keepOpened(page.store, storage))
    const episode = activeEpisode(page.read().film)
    return [episode.id, episode.activeCut]
  }
  expect([reopened(), reopened('/projects/other')]).toEqual([
    ['two', 'cut-2'],
    ['episode-1', 'cut-1'],
  ])
})

it('lets a person who may only view open another episode, and change nothing', async () => {
  const page = open({ scopes: ['view'] })
  await act(async () => {
    expect(await page.read().open('two')).toBe(true)
  })
  expect(await page.edit(named('粗剪'))).toBe(false)
  expect([page.read().film.activeEpisode, nameIn(page.read().film), page.saves.mock.calls]).toEqual(['two', '剪辑 1', []])
})

it('opens the first episode when someone takes away the one open, and stays there when it comes back', async () => {
  const page = open()
  await act(async () => void (await page.read().open('two')))
  page.others((film) => ({ ...film, episodes: film.episodes.slice(0, 1) }))
  expect(page.read().film.activeEpisode).toBe('episode-1')
  page.others((film) => ({ ...film, episodes: [film.episodes[0]!, twoEpisodes.episodes[1]!] }))
  expect(page.read().film.activeEpisode).toBe('episode-1')
})

it('keeps the first words someone writes in a blank caption as it is tidied away, and asks nobody', async () => {
  const page = open()
  const captioned = (...texts: string[]) => {
    const captions = texts.map((text) => ({ id: 'line', start: 0, frames: 24, text }))
    return (film: Film) => inEpisode(0, { cuts: [{ ...film.episodes[0]!.cuts[0]!, captions }] })(film)
  }
  const texts = (film: Film) => film.episodes[0]!.cuts[0]!.captions.map(({ text }) => text)
  page.others(captioned(''))
  const release = page.hold()
  await act(async () => void (await page.read().change((film) => ({ ...film, ...captioned()(film) }), { yields: true })))
  await page.pass(400)
  page.others(captioned('船来了'))
  await release()
  expect([texts(page.stored()), texts(page.read().film), page.read().status]).toEqual([['船来了'], ['船来了'], 'saved'])
})
