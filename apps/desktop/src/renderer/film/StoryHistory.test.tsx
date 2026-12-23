import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film, type FilmEdit } from '@picreation/kernel/shared/film'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { StoryEditor } from '../storyboard/StoryEditor'
import { Store } from '../store'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

/** 剧本 of an episode with one version kept, whose kernel stores what it is sent. */
function scriptPage() {
  const told = (script: string) => ({ title: '', script, shots: [] })
  const kept = { id: 'v1', name: '第一版', created: 1, story: told('灯塔。') }
  const film: Film = { ...readFilm({}).film, episodes: [{ ...emptyEpisode('one', '第 1 集'), story: told('灯塔亮了。'), history: [kept] }] }
  const session = {
    documentId: 'document',
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    project: { name: '潮汐来信', dir: '/projects/tide' },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const write = ({ put, remove }: FilmEdit) => {
    const nodes = { ...store.state.doc.nodes }
    for (const { id, params } of put) nodes[id] = { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }
    for (const id of remove) delete nodes[id]
    const rev = store.state.rev + 1
    store.set({ doc: { ...store.state.doc, nodes }, rev })
    return { ok: true as const, rev, result: null }
  }
  write(filmEdit(readFilm({}).film, film, {}, 1))
  store.set({ workspace: 'script' })
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => write(args as FilmEdit))
  return { store, stored: () => readFilm(store.state.doc.nodes).film.episodes[0]! }
}

it('restoring a version keeps what was typed beside the panel just before as a version of its own', async () => {
  const { store, stored } = scriptPage()
  const page = mount(<StoryEditor store={store} mode="script" />)
  await page.click('版本与建议')
  await page.type('剧本', '灯塔亮了，船来了。')
  await page.click('恢复')
  await page.click('确认')
  expect([stored().story.script, ...stored().history.map((version) => version.story.script)]).toEqual([
    '灯塔。',
    '灯塔。',
    '灯塔亮了，船来了。',
  ])
  expect([page.valueOf('剧本'), page.tagged('div').filter((div) => div.role === 'alert')]).toEqual(['灯塔。', []])
})
