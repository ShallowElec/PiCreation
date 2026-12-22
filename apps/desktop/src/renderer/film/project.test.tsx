import type { Session } from '@picreation/kernel/shared/api'
import {
  activeEpisode,
  emptyEpisode,
  filmEdit,
  filmPlace,
  readFilm,
  replaceEpisode,
  type Episode,
  type Film,
  type FilmEdit,
} from '@picreation/kernel/shared/film'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { goTo } from '../pages'
import { keepOpened, Store } from '../store'
import { useFilm, type FilmEditor } from './project'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const twoEpisodes: Film = {
  ...readFilm({}).film,
  episodes: [
    { ...emptyEpisode('episode-1', '第 1 集'), story: { title: '', script: '灯塔亮了。', shots: [] } },
    { ...emptyEpisode('two', '第 2 集'), cuts: [emptyCut('cut-1'), emptyCut('cut-2', '预告片')] },
  ],
}
const inEpisode = (at: number, change: Partial<Episode>) => (film: Film) => replaceEpisode(film, { ...film.episodes[at]!, ...change })
/** Names the first cut of the first episode. */
const named = (name: string) =>
  function <F extends Film>(film: F): F {
    const [episode] = film.episodes
    return replaceEpisode(film, { ...episode!, cuts: [{ ...episode!.cuts[0]!, name }] })
  }
const nameIn = (film: Film) => film.episodes[0]!.cuts[0]!.name

/** A page on a project others work in too, whose kernel stores a film record by record and refuses what is behind. */
function open({ scopes = ['view', 'edit'], dir = '/projects/tide' } = {}) {
  const session = {
    documentId: 'opening',
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    principal: { scopes },
    project: { dir, name: '潮汐' },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const written = new Map<string, number>()
  const write = ({ put, remove }: FilmEdit) => {
    const rev = store.state.rev + 1
    const nodes = { ...store.state.doc.nodes }
    for (const { id, params } of put) nodes[id] = { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }
    for (const id of remove) delete nodes[id]
    for (const id of [...put.map((record) => record.id), ...remove]) written.set(id, rev)
    store.set({ doc: { ...store.state.doc, nodes }, rev })
    return { ok: true as const, rev, result: null }
  }
  const stored = () => readFilm(store.state.doc.nodes).film
  /** Stores what someone else changes. */
  const others = (change: (film: Film) => Film) => act(() => void write(filmEdit(stored(), change(stored()), store.state.doc.nodes, 1)))
  let answered = Promise.resolve()
  /** Holds back the kernel's answers until the function it returns is called. */
  const hold = () => {
    let release!: () => void
    answered = new Promise((resolve) => (release = resolve))
    return release
  }
  const saves = vi.spyOn(api, 'execute').mockImplementation(async ({ args, baseRev }) => {
    await answered
    const edit = args as FilmEdit
    const behind = [...edit.put.map((record) => record.id), ...edit.remove].some((id) => (written.get(id) ?? 0) > baseRev!)
    return behind ? { ok: false, code: 'stale', rev: store.state.rev, message: '' } : write(edit)
  })
  others(() => twoEpisodes)
  let editor!: FilmEditor
  function Page() {
    editor = useFilm(store)
    return null
  }
  mount(<Page />)
  /** Edits the film and sends the edit; the function it resolves with waits for the answer: whether the project has it. */
  const edit = async (change: (film: Film) => Film) => {
    let saved!: Promise<boolean>
    await act(async () => void (saved = editor.change((open) => ({ ...open, ...change(open) }))))
    return () => act(async () => saved)
  }
  return { store, write, others, stored, hold, saves, edit, read: () => editor }
}

const source = { asset: `${'a'.repeat(64)}.png`, kind: 'image' as const, name: '海面' }
const made = { created: 1, cutId: 'cut-1', name: '成片', video: source, frames: 1, fps: 24, stills: [source, source, source] }
const proposal = { id: 'g1', created: 1, by: 'external:claude', title: '', source: '', shots: [], notes: '' }

it.each<[string, (film: Film) => Film, (film: Film) => unknown, unknown]>([
  [
    'someone writes another episode',
    inEpisode(1, { story: { title: '', script: '起雾了。', shots: [] } }),
    (film) => film.episodes[1]!.story.script,
    '起雾了。',
  ],
  [
    'an export finishes',
    inEpisode(0, { exports: [{ id: 'x1', ...made, audio: false, black: [] }] }),
    (film) => film.episodes[0]!.exports.map((item) => item.id),
    ['x1'],
  ],
  [
    'an agent proposes a storyboard',
    inEpisode(0, { suggestions: [proposal] }),
    (film) => film.episodes[0]!.suggestions?.map((item) => item.id),
    ['g1'],
  ],
])('an edit on its way stays and is saved while %s, which shows at once', async (_, change, read, theirs) => {
  const page = open()
  const release = page.hold()
  const saved = await page.edit(named('粗剪'))
  page.others(change)
  expect([nameIn(page.read().film), read(page.read().film), page.read().status]).toEqual(['粗剪', theirs, 'saving'])
  release()
  expect(await saved()).toBe(true)
  expect([nameIn(page.stored()), read(page.stored()), page.read().status]).toEqual(['粗剪', theirs, 'saved'])
})

it('keeps an edit of what someone else has changed on screen, unsaved, and saves edits of anything else', async () => {
  const page = open()
  const release = page.hold()
  const saved = await page.edit(named('我的粗剪'))
  page.others(named('别人的粗剪'))
  release()
  expect(await saved()).toBe(false)
  expect(page.read()).toMatchObject({ status: 'conflict', error: '剪辑「别人的粗剪」已在其他窗口修改' })
  expect(await (await page.edit(named('再改')))()).toBe(false)
  expect(await (await page.edit(inEpisode(0, { name: '启航' })))()).toBe(true)
  expect([nameIn(page.read().film), nameIn(page.stored()), page.stored().episodes[0]!.name]).toEqual(['我的粗剪', '别人的粗剪', '启航'])
  act(() => page.read().reload())
  expect([nameIn(page.read().film), page.read().status]).toEqual(['别人的粗剪', 'saved'])
})

it('saves what is changed again during a save after it, all at once', async () => {
  const page = open()
  const release = page.hold()
  const edits = [await page.edit(named('一')), await page.edit(named('二')), await page.edit(named('三'))]
  release()
  for (const saved of edits) expect(await saved()).toBe(true)
  expect([page.saves.mock.calls.length, nameIn(page.stored())]).toEqual([2, '三'])
})

it.each<[string, (page: ReturnType<typeof open>) => void, string]>([
  ['the connection is lost', ({ store }) => store.set({ online: false }), '未连接，已保留改动'],
  [
    // The kernel's document then has the edit all the same.
    'the disk is full',
    ({ saves, write }) =>
      void saves.mockImplementationOnce(async ({ args }) => ({ ...write(args as FilmEdit), ok: false, code: 'failed', message: '' })),
    '保存失败，请重试',
  ],
])('keeps an edit when %s, and saves it when asked again', async (_, trouble, error) => {
  const page = open()
  act(() => trouble(page))
  expect(await (await page.edit(named('粗剪')))()).toBe(false)
  expect([nameIn(page.read().film), page.read().status, page.read().error]).toEqual(['粗剪', 'failed', error])
  await act(async () => {
    page.store.set({ online: true })
    expect(await page.read().flush()).toBe(true)
  })
  expect([nameIn(page.stored()), page.read().status, page.read().error]).toEqual(['粗剪', 'saved', ''])
})

it.each([
  ['leaves the page once an edit is saved', true, 'canvas', '粗剪'],
  ['stays on the page while an edit cannot be saved', false, 'edit', '剪辑 1'],
])('%s', async (_, online, workspace, stored) => {
  const page = open()
  act(() => page.store.set({ workspace: 'edit', online }))
  await page.edit(named('粗剪'))
  await act(async () => void (await goTo(page.store, {})))
  expect([page.store.state.workspace, nameIn(page.stored())]).toEqual([workspace, stored])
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
  act(() => void page.write({ put: [damaged], remove: [] }))
  expect(page.read().error).toBe('无法读取剪辑「预告片」')
  expect(await (await page.edit(named('粗剪')))()).toBe(false)
  expect(await (await page.edit(inEpisode(0, { name: '启航' })))()).toBe(true)
  expect([page.store.state.doc.nodes[damaged.id]?.params, page.stored().episodes[0]!.name]).toEqual([damaged.params, '启航'])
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
  expect(await (await page.edit(named('粗剪')))()).toBe(false)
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
