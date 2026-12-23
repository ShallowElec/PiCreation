import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Film, type FilmExport } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { toast } from '../toast'
import { ExportRecord } from './ExportDialog'
import { followExports } from './exports'
import { FilmWorkspace } from './FilmWorkspace'

/** Presses a key as the window's listeners hear it: those that capture it first. */
const press = vi.hoisted(() => {
  const heard = new Map<(event: object) => void, boolean>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void, capture = false) =>
      type === 'keydown' && heard.set(listener, capture),
    removeEventListener: (_: string, listener: (event: object) => void) => heard.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return (key: string) => {
    const event = { key, preventDefault: () => undefined, stopPropagation: () => undefined }
    for (const [listener] of [...heard].sort(([, a], [, b]) => Number(b) - Number(a))) listener(event)
  }
})
vi.mock('../chrome/Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(() => 1) }))
afterEach(() => vi.restoreAllMocks())

const asset = (digit: string, extension: string) => `${digit.repeat(64)}.${extension}`
const picture = { asset: asset('a', 'png'), kind: 'image' as const, name: '灯塔' }
const record: FilmExport = {
  id: 'render',
  created: 1,
  cutId: 'cut',
  name: '初剪',
  frames: 48,
  fps: 24,
  audio: false,
  black: [],
  video: { asset: asset('b', 'mp4'), kind: 'video', name: '初剪', width: 1920, height: 1080, duration: 2 },
  stills: [picture, picture, picture],
}
const film = (exports: FilmExport[] = []): Film => {
  const clip = {
    id: 'shot',
    name: '灯塔',
    source: picture,
    inFrame: 0,
    frames: 48,
    speed: 1,
    fit: 'cover' as const,
    transition: 'cut' as const,
    transitionFrames: 0,
    volume: 1,
  }
  const cuts = [{ ...emptyCut('cut'), name: '初剪', clips: [clip] }]
  return { ...readFilm({}).film, episodes: [{ ...emptyEpisode('episode', '第 1 集'), cuts, activeCut: 'cut', exports }] }
}
const documentOf = (value: Film) => ({
  nodes: Object.fromEntries(
    filmEdit(readFilm({}).film, value, {}, 1).put.map(({ id, params }) => [
      id,
      { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params },
    ]),
  ),
  edges: {},
})
const job = (over: Partial<FilmJob> = {}): FilmJob => ({
  id: 'render',
  kind: 'export',
  cut: '初剪',
  by: { id: 'owner', name: '所有者' },
  state: 'running',
  progress: 42,
  output: { episodeId: 'episode', cutId: 'cut', format: 'webm', captions: 'srt' },
  ...over,
})

/** A page of the owner's on a project whose film is being exported. */
function page() {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  vi.mocked(toast).mockClear()
  const session = {
    documentId: 'document',
    document: documentOf(film()),
    rev: 0,
    project: { name: '潮汐来信', dir: '/projects/tide' },
    runs: [],
    asks: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    backend: { models: [], backends: [], runsOn: {} },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    filmJob: job(),
    saved: { state: 'saved' },
    principal: { name: '小林', kind: 'person', scopes: ['view', 'edit', 'run', 'own'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

type Shown = ReturnType<typeof mount>
it.each<[string, (shown: Shown) => Promise<void>]>([
  ['×', (shown) => shown.click('关闭')],
  ['Escape', (shown) => shown.settle(() => press('Escape'))],
  ['a press outside it', (shown) => shown.fire('pointerdown', 'film-export-backdrop')],
])('closes the dialog over an export under way with %s, and the export button shows it and opens on it again', async (_, close) => {
  const store = page()
  const cancelFilm = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const shown = mount(<FilmWorkspace store={store} />)
  const dialogs = () => shown.tagged('section').filter((section) => section.role === 'dialog')
  await shown.click('正在导出 42%')
  expect(dialogs()).toHaveLength(1)
  await close(shown)
  expect(dialogs()).toEqual([])
  await shown.settle(() => store.set({ filmJob: job({ progress: 43 }) }))
  await shown.click('正在导出 43%')
  await shown.click('取消')
  expect(cancelFilm).toHaveBeenCalledWith('render')
})

it('cuts off a clip’s beginning up to the playhead with [ and goes back to where the clip begins', async () => {
  const store = page()
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const shown = mount(<FilmWorkspace store={store} />)
  for (const key of ['ArrowRight', 'ArrowRight', '[', 'ArrowRight']) await shown.settle(() => press(key))
  expect(shown.tagged('button').map((button) => button['aria-label'])).toContain('灯塔，46 帧')
  await shown.settle(() => press('['))
  expect(shown.tagged('button').map((button) => button['aria-label'])).toContain('灯塔，45 帧')
})

it('adds a sound to the cut to its last whole frame', async () => {
  const store = page()
  const source = { asset: asset('c', 'wav'), kind: 'audio' as const, name: '潮声', duration: 1.16 }
  const edited = { ...film(), materials: [{ id: 'tide', source, tags: [], collection: '', origin: '', created: 1 }] }
  edited.episodes[0]!.cuts[0]!.fps = 25
  store.set({ doc: documentOf(edited) })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('素材')
  await shown.click('添加音频')
  await shown.click('潮声')
  expect(shown.valueOf('时长')).toBe('29')
})

it('detaches the sound of a clip as soon as its video is known to have one', async () => {
  const store = page()
  const edited = film()
  edited.episodes[0]!.cuts[0]!.clips[0]!.source = record.video
  store.set({ doc: documentOf(edited) })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const filmHasSound = vi.spyOn(api, 'filmHasSound').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('灯塔，48 帧')
  await shown.click('分离音频')
  expect(filmHasSound).toHaveBeenCalledWith(record.video.asset)
  expect(shown.text()).toContain('视频没有原声')
  expect(shown.headings()).not.toContain('混音')
  await shown.click('分离音频')
  expect(shown.headings()).toContain('混音')
})

it('says an export is done while its dialog is closed, and shows its record over what the window is at', async () => {
  const store = page()
  followExports(store)
  const shown = mount(<ExportRecord store={store} />)
  await shown.settle(() => store.set({ doc: documentOf(film([record])), filmJob: job({ state: 'done', progress: 100 }) }))
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action?.label]).toEqual(['已导出「初剪」', '查看'])
  await shown.settle(() => action?.run())
  expect(shown.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('b', 'mp4')}`])
  expect(store.state.workspace).toBe('canvas')
})

it.each<[string, FilmJob | null, string]>([
  ['failed', job({ state: 'failed', error: '镜头「灯塔」无法读取' }), '导出「初剪」失败：镜头「灯塔」无法读取'],
  ['was cut off as the kernel stopped', null, '导出「初剪」已中断'],
])('says that an export %s, and starts it again of the cut as it is by then', async (_, ended, said) => {
  const store = page()
  const exportFilm = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  followExports(store)
  store.set({ filmJob: ended })
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action?.label]).toEqual([said, '重试'])
  const edited = film()
  edited.episodes[0]!.cuts[0]!.clips[0]!.frames = 24
  store.set({ doc: documentOf(edited) })
  action?.run()
  const cut = edited.episodes[0]!.cuts[0]
  expect(exportFilm).toHaveBeenCalledWith({ documentId: 'document', episodeId: 'episode', cut, format: 'webm', captions: 'srt' })
})

it.each([
  ['it is done and the open dialog shows it', job({ state: 'done' }), 'owner', true],
  ['it was cancelled', job({ state: 'cancelled' }), 'owner', false],
  ['another person started it', job({ state: 'done' }), 'ann', false],
])('says nothing of an export when %s', (_, ended, id, open) => {
  const store = page()
  const by = { id, name: id }
  store.set({ filmJob: job({ by }), exportDialog: open ? {} : null })
  followExports(store)
  store.set({ filmJob: { ...ended, by } })
  expect(toast).not.toHaveBeenCalled()
})
