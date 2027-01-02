import { assetUrl, type Session } from '@picreation/kernel/shared/api'
import { cutChanges } from '@picreation/kernel/shared/cutChanges'
import { activeCut, emptyEpisode, filmEdit, filmPlace, readFilm, type Film, type FilmExport } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import { storedCut } from '@picreation/kernel/shared/followCut'
import { emptyCut, type FilmSource } from '@picreation/kernel/shared/timeline'
import { clientViewSchema } from '@picreation/kernel/shared/view'
import { act, type ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { View } from '../canvas/view'
import { useViewReport } from '../canvas/viewReport'
import { AskPanel } from '../chrome/AskPanel'
import { Header } from '../chrome/Header'
import { Sidebar } from '../chrome/Sidebar'
import { mount } from '../fakeDom'
import { goTo } from '../pages'
import { openPanel } from '../panels'
import { Store } from '../store'
import { toast } from '../toast'
import { saveAll } from '../unsaved'
import { makePicture } from './assemble'
import { ExportRecord } from './ExportDialog'
import { followExports } from './exports'
import { FilmWorkspace } from './FilmWorkspace'
import { MonitorAudio } from './monitorAudio'
import { timelineFitScale } from './Timeline'
import { LABEL } from './TimelineMarks'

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
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return (key: string, modifiers: Partial<KeyboardEvent> = {}) => {
    let stopped = false
    const event = {
      key,
      ...modifiers,
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      stopImmediatePropagation: () => (stopped = true),
    }
    for (const [listener] of [...heard].sort(([, a], [, b]) => Number(b) - Number(a))) {
      listener(event)
      if (stopped) break
    }
  }
})
vi.mock('../chrome/Flyout', () => ({ Flyout: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(() => 1) }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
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
  const cuts = [{ ...emptyCut('cut'), name: '初剪', clips: [clip, { ...clip, id: 'ferry', name: '渡轮', source: record.video }] }]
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
  output: { episodeId: 'episode', cutId: 'cut', format: 'webm', captions: 'srt', mark: true },
  ...over,
})

/** Why an export failed, as the kernel tells it. */
const failed = job({ state: 'failed', error: '镜头「灯塔」无法读取', detail: 'moov atom not found' })

/** What a device keeps for its pages. */
const device = () => {
  const kept = new Map<string, string>()
  return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) }
}

/** A page of the owner's, loaded while the film job of the project in `dir` is `filmJob`: under way, unless it ended before. */
function page(filmJob = job(), dir = '/projects/tide') {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  vi.spyOn(api, 'filmCache').mockResolvedValue({ bytes: 0, limit: 2 * 1024 ** 3, proxies: [], renders: [] })
  vi.mocked(toast).mockClear()
  const session = {
    documentId: 'document',
    document: documentOf(film()),
    rev: 0,
    project: { name: '潮汐来信', dir },
    history: {},
    runs: [],
    downloads: { downloads: [] },
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    backend: { models: [], backends: [], runsOn: {} },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    llmSpent: [],
    spent: [],
    filmJob,
    saved: { state: 'saved' },
    principal: { name: '小林', kind: 'person', scopes: ['view', 'edit', 'run', 'own'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it('stores a new rate in the cut alone, whose comments stay at their time', async () => {
  const [store, commented] = [page(job({ state: 'done' })), film()]
  const comment = { id: 'note', cutId: 'cut', created: 1, time: 0.5, text: '太暗', author: '导演', assignee: '', status: 'open' as const }
  commented.episodes[0]!.reviews = [comment]
  store.set({ doc: documentOf(commented) })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: null })
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('剪辑设置')
  await shown.fire('change', '帧率', {}, { value: '48' })
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ args: { put: [expect.objectContaining({ id: 'cut/episode/cut' })], remove: [] } }),
  )
})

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
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.settle(() => openPanel(store, 'left', true))
  await shown.click('添加音频')
  await shown.click('潮声')
  expect(shown.valueOf('时长')).toBe('29')
})

it('detaches the sound of a clip as soon as its video is known to have one', async () => {
  const store = page()
  const edited = film()
  edited.episodes[0]!.cuts[0]!.clips[0]!.source = record.video
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const filmHasSound = vi.spyOn(api, 'filmHasSound').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('灯塔，48 帧')
  await shown.click('分离音频')
  expect(filmHasSound).toHaveBeenCalledWith(record.video.asset, true)
  expect(shown.text()).toContain('视频没有原声')
  expect(shown.headings()).not.toContain('混音')
  await shown.click('分离音频')
  expect(shown.headings()).toContain('混音')
})

it.each([
  ['a video with a sound', 'ferry', true, []],
  ['a video without one', 'ferry', false, ['待复核', '声音待复核：画面没有原声']],
  ['a still', 'shot', true, ['待复核', '声音待复核：画面没有原声']],
])('marks a detached sound for review while its clip shows %s', async (_, clip, heard, said) => {
  const store = page()
  const edited = film()
  const plain = { track: 'effects', volume: 1, fadeIn: 0, fadeOut: 0 } as const
  edited.episodes[0]!.cuts[0]!.sounds.push({ ...plain, id: 'own', start: [clip, 0, 'cut', 'own'], frames: 24 })
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  vi.spyOn(api, 'filmHasSound').mockResolvedValue(heard)
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.settle()
  const marks = () => shown.text().match(/(声音)?待复核(：画面没有原声)?/g) ?? []
  expect(marks()).toEqual(said.slice(0, 1))
  await shown.fire('click', 'film-sound')
  expect(marks().toSorted()).toEqual(said.toSorted())
})

it('marks no detached sound while the kernel has nothing to look with, and asks again as the cut changes', async () => {
  const store = page()
  const edited = film()
  const cut = edited.episodes[0]!.cuts[0]!
  const plain = { track: 'effects', volume: 1, fadeIn: 0, fadeOut: 0 } as const
  cut.sounds.push({ ...plain, id: 'own', start: ['ferry', 0, 'cut', 'own'], frames: 24 })
  store.set({ doc: documentOf(edited) })
  const filmHasSound = vi.spyOn(api, 'filmHasSound').mockResolvedValueOnce(null).mockResolvedValue(false)
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.settle()
  expect(shown.text()).not.toContain('待复核')
  cut.sounds[0] = { ...cut.sounds[0]!, volume: 0.5 }
  await shown.settle(() => store.set({ doc: documentOf(edited) }))
  expect(shown.text()).toContain('待复核')
  // Never to be fetched for a cut that is only open.
  expect(filmHasSound.mock.calls.map(([, fetch]) => fetch)).toEqual([undefined, undefined])
})

it('opens the sound of a clip that detaching has brought back', async () => {
  const store = page()
  const edited = film()
  const cut = edited.episodes[0]!.cuts[0]!
  cut.clips[0]!.source = record.video
  const plain = { track: 'effects', volume: 1, fadeIn: 0, fadeOut: 0 } as const
  cut.sounds.push({ ...plain, id: 'lost', start: [cut.clips[0]!.id, 60, 'cut', 'own'], frames: 5 })
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  vi.spyOn(api, 'filmHasSound').mockResolvedValue(true)
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('灯塔，48 帧')
  await shown.click('分离音频')
  expect(shown.headings()).toContain('混音')
})

it('says of an export that waits for others that it is queued, with no measure of it, and lets it be cancelled', async () => {
  const cancelFilm = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const shown = mount(<FilmWorkspace store={page(job({ state: 'queued', progress: 0 }))} />)
  await shown.click('排队中')
  expect(shown.tagged('section').map((section) => section['aria-label'])).toContain('排队中')
  expect(shown.tagged('span').filter((span) => span.role === 'progressbar')).toEqual([])
  await shown.click('取消')
  expect(cancelFilm).toHaveBeenCalledWith('render')
})

it('says an export is done while its dialog is closed, and shows its record over what the window is at', async () => {
  const store = page()
  followExports(store, device())
  const shown = mount(<ExportRecord store={store} />)
  await shown.settle(() => store.set({ doc: documentOf(film([record])), filmJob: job({ state: 'done', progress: 100 }) }))
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action?.label]).toEqual(['已导出「初剪」', '查看'])
  await shown.settle(() => action?.run())
  expect(shown.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('b', 'mp4')}`])
  expect(store.state.workspace).toBe('canvas')
})

it.each<[string, FilmJob | null, string]>([
  ['failed', failed, '导出「初剪」失败：镜头「灯塔」无法读取'],
  ['was cut off as the kernel stopped', null, '导出「初剪」已中断'],
])('says that an export %s, and starts it again of the cut as it is by then', async (_, ended, said) => {
  const store = page()
  const exportFilm = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  followExports(store, device())
  store.set({ filmJob: ended })
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action?.label]).toEqual([said, '重试'])
  const edited = film()
  edited.episodes[0]!.cuts[0]!.clips[0]!.frames = 24
  store.set({ doc: documentOf(edited) })
  action?.run()
  const cut = edited.episodes[0]!.cuts[0]
  expect(exportFilm).toHaveBeenCalledWith({
    documentId: 'document',
    episodeId: 'episode',
    cut,
    format: 'webm',
    captions: 'srt',
    mark: true,
  })
})

it.each([
  ['it is done and the open dialog shows it', job({ state: 'done' }), 'owner', true],
  ['it was cancelled', job({ state: 'cancelled' }), 'owner', false],
  ['another person started it', failed, 'ann', false],
])('says nothing of an export when %s, nor does the next page that loads', (_, ended, id, open) => {
  const by = { id, name: id }
  const [store, storage] = [page(job({ by })), device()]
  store.set({ exportDialog: open ? {} : null })
  followExports(store, storage)
  store.set({ filmJob: { ...ended, by } })
  expect(toast).not.toHaveBeenCalled()
  followExports(page({ ...ended, by }), storage)
  expect(toast).not.toHaveBeenCalled()
})

it('tells of an export that failed while no page was open as the next one loads, once on the device', () => {
  const storage = device()
  followExports(page(failed), storage)
  const [text, , action, detail] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action?.label, detail]).toEqual(['导出「初剪」失败：镜头「灯塔」无法读取', '重试', 'moov atom not found'])
  followExports(page(failed), storage)
  expect(toast).not.toHaveBeenCalled()
})

it('offers whoever may edit a project on a server to detach a video’s sound', async () => {
  const store = page(failed)
  const principal = { ...store.state.principal, scopes: ['view' as const, 'edit' as const] }
  store.set({ server: { name: '书房', role: 'member' }, principal, workspace: 'edit' })
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('渡轮，48 帧')
  expect(shown.said()).toContain('分离音频')
})

it('does not tell again of the failures of two projects as the device goes from one to the other', () => {
  const storage = device()
  const tide = () => followExports(page(failed), storage)
  const harbour = () => followExports(page({ ...failed, id: 'render-2' }, '/projects/harbour'), storage)
  for (const opens of [tide, harbour]) {
    opens()
    expect(toast).toHaveBeenCalledOnce()
  }
  for (const opens of [tide, harbour]) {
    opens()
    expect(toast).not.toHaveBeenCalled()
  }
})

it.each([
  ['a toast', null],
  ['the open dialog', {}],
])('does not tell again as a page loads of a failure that %s told', (_, exportDialog) => {
  const [store, storage] = [page(), device()]
  store.set({ exportDialog })
  followExports(store, storage)
  store.set({ filmJob: failed })
  followExports(page(failed), storage)
  expect(toast).not.toHaveBeenCalled()
})

it('tells of an export that the opening of another project ended once the page has loaded on that project', () => {
  const ended = job({ state: 'interrupted' })
  const [store, storage] = [page(), device()]
  followExports(store, storage)
  store.set({ filmJob: ended })
  expect(toast).not.toHaveBeenCalled()
  followExports(page(ended), storage)
  const [text, , action] = vi.mocked(toast).mock.lastCall ?? []
  expect([text, action]).toEqual(['导出「初剪」已中断', undefined])
})

/** 剪辑 opened at shot `focusShot`, with the shots s1, s3 and s8 cut in, three seconds of each, and a second episode. */
function cutPage(focusShot: string) {
  const shots = film()
  const clips = ['s1', 's3', 's8'].map((shotId) => ({ ...makePicture(24), shotId }))
  shots.episodes[0]!.cuts = [storedCut({ ...emptyCut('cut'), clips })]
  shots.episodes.push(emptyEpisode('second', '第 2 集'))
  const store = page(job({ state: 'done' }))
  store.set({ doc: documentOf(shots), workspace: 'edit', focusShot })
  const shown = mount(<FilmWorkspace store={store} />)
  return { store, shown, clips, playhead: () => shown.tagged('div').find((d) => d.role === 'slider')?.['aria-valuenow'] }
}

it('follows an editing target once and leaves the selection and playhead alone when the page becomes read-only', async () => {
  const { store, shown, clips, playhead } = cutPage('s1')
  const target = { episodeId: 'episode', cutId: 'cut', clip: clips[1]!.id, frame: 90, rev: store.state.rev }
  await shown.settle(() => store.set({ agentSeek: target }))
  expect(store.state.focusClip).toBe(target.clip)
  expect(playhead()).toBe(90)
  await shown.settle(() => press('ArrowRight'))
  const { principal } = store.state
  const agentSeek = { ...target, clip: clips[2]!.id, frame: 150 }
  await shown.settle(() => store.set({ principal: { ...principal, scopes: ['view'] }, agentSeek }))
  await shown.settle(() => store.set({ principal }))
  expect(store.state.focusClip).toBe(target.clip)
  expect(playhead()).toBe(91)
})

/** The project's replies to cut writes arrive immediately, so reopening the record sees the saved edit. */
function saveEdits(store: Store, saving?: Promise<void>) {
  let rev = 0
  return vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => {
    if (saving) await saving
    const { put } = args as { put: { id: string; params: Record<string, unknown> }[] }
    const saved = put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }])
    store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, ...Object.fromEntries(saved) } }, rev: ++rev })
    return { ok: true, rev, result: null }
  })
}

function editing(edited: Film) {
  const store = page(job({ state: 'done' }))
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  saveEdits(store)
  const shown = mount(<FilmWorkspace store={store} />)
  const cut = () => activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!)
  const playhead = () => shown.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow']
  return { store, shown, cut, playhead }
}

it.each(['镜头保护', '画面轨锁定', '仅查看'] as const)('keeps the take and duration fixed under %s in 对比画面', async (restriction) => {
  const project = film()
  const initial = project.episodes[0]!.cuts[0]!
  if (restriction === '镜头保护') initial.clips[0]!.protected = true
  if (restriction === '画面轨锁定') initial.locked = ['picture']
  const alternate = { ...picture, asset: asset('c', 'png'), name: '夜景' }
  project.materials = [{ id: 'night', source: alternate, tags: [], collection: '', origin: '导入', created: 1 }]
  const { store, shown, cut } = editing(project)
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  if (restriction === '仅查看') await shown.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view'] } }))
  for (const name of ['缩短一秒', '延长一秒', '替换画面']) {
    expect(shown.tagged('button').find((item) => item['aria-label'] === name)).toMatchObject({ disabled: '' })
  }
  await shown.click('返回剪辑')
  expect(cut().clips[0]).toMatchObject({ frames: 48, source: picture })
  expect(api.execute).not.toHaveBeenCalled()
})

/** The film of `film()` with a video to compare its first shot with. */
function withAlternate() {
  const project = film()
  const alternate = { ...record.video, asset: asset('c', 'mp4'), name: '夜景' }
  project.materials = [{ id: 'night', source: alternate, tags: [], collection: '', origin: '导入', created: 1 }]
  return { project, alternate, cut: project.episodes[0]!.cuts[0]! }
}

it('compares two takes within the frame of a portrait film', async () => {
  const { project, alternate, cut } = withAlternate()
  Object.assign(cut, { width: 1080, height: 1920 })
  const { shown } = editing(project)
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  expect(shown.styleOf('proof-frame')).toMatchObject({ '--film-aspect': '1080 / 1920' })
})

async function comparingVideos() {
  const { project, alternate, cut } = withAlternate()
  cut.clips[0]!.source = { ...record.video, asset: asset('d', 'mp4'), name: '灯塔' }
  Object.assign(cut.clips[1]!, {
    shotId: 'ferry',
    source: { ...record.video, name: '渡轮', duration: 6 },
    transition: 'dissolve',
    transitionFrames: 12,
    speed: 2,
    inFrame: 6,
    trims: { [alternate.asset]: 2 },
  })
  project.materials[0]!.source = { ...alternate, duration: undefined }
  const { shown, store } = editing(project)
  await shown.click('渡轮，48 帧')
  await shown.click('对比画面')
  const videos: HTMLVideoElement[] = []
  const create = document.createElement
  vi.spyOn(document, 'createElement').mockImplementation((tag) => {
    if (tag !== 'video') return create(tag)
    const video = Object.assign(create('video'), { currentTime: 0, readyState: 2, duration: 6 })
    videos.push(video)
    return video
  })
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  await shown.fire('loadeddata', '夜景')
  const seek = async (frame: number) => {
    await shown.fire('focus', '播放位置', {}, { valueAsNumber: frame })
    await shown.type('播放位置', String(frame))
  }
  return { shown, store, seek, alternate, times: () => videos.slice(-2).map((video) => video.currentTime) }
}

it('scrubs both trimmed videos within their shot, holding the last available frame of a shorter take after a busy seek', async () => {
  const { shown, seek, times } = await comparingVideos()
  await shown.fire('loadedmetadata', '夜景', {}, { duration: 1 })
  await seek(54)
  expect(times()).toEqual([18 / 24, 14 / 24])
  await shown.fire('seeking', '夜景', {}, { seeking: true })
  await seek(56)
  await seek(72)
  expect(times()).toEqual([18 / 24, 14 / 24])
  await shown.fire('seeked', '夜景', {}, { seeking: false })
  expect(times()).toEqual([54 / 24, 22 / 24])
  expect(shown.valueOf('在用与备选的分割线')).toBe('50')
  expect(shown.said()).not.toContain('返回对比')
  for (const outside of [47, 96]) {
    await seek(outside)
    expect(shown.said()).toContain('返回对比')
    await seek(48)
    expect(times()).toEqual([6 / 24, 2 / 24])
  }
  expect(api.execute).not.toHaveBeenCalled()
})

it('steps both originals through a dissolve without decoder drift when switching which take is heard', async () => {
  const { shown, store, seek, times, alternate } = await comparingVideos()
  await shown.click('并排')
  await seek(54)
  const paint = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1)
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  const tick = (time: number) => shown.settle(() => paint.mock.lastCall![0](time))
  const audio = () => shown.tagged('audio').map(({ src }) => src)
  await shown.settle(() => press(' '))
  expect(audio()).toEqual([assetUrl(alternate.asset)])
  await tick(1209)
  expect(times()).toEqual([28 / 24, 24 / 24])
  await tick(1250)
  expect(shown.valueOf('播放位置')).toBe('60')
  expect(times()).toEqual([30 / 24, 26 / 24])
  await shown.click('在用')
  expect(audio()).toEqual([assetUrl(record.video.asset)])
  await tick(1292)
  expect(times()).toEqual([32 / 24, 28 / 24])
  expect(shown.said()).toContain('滑动对比')
  await shown.settle(() => store.set({ focusClip: 'shot' }))
  expect(shown.valueOf('播放位置')).toBe('0')
  expect(shown.said()).not.toContain('暂停')
  expect(audio()).toEqual([])
  expect(store.state.filmPlays).toBe(false)
  expect(api.execute).not.toHaveBeenCalled()
})

it('auditions one side when scrubbing an image against a video', async () => {
  const { project, alternate } = withAlternate()
  const { shown } = editing(project)
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  await shown.fire('focus', '播放位置', {}, { valueAsNumber: 12 })
  await shown.type('播放位置', '12')
  expect(shown.said()).toContain('返回对比')
  expect(shown.said()).not.toContain('并排')
})

it('keeps the words typed and the work running in the panels while comparing takes', async () => {
  const { project, cut } = withAlternate()
  cut.captions = [{ id: 'cue', text: '潮水来了', start: 18, frames: 16 }]
  const { shown } = editing(project)
  const cancelFilm = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const composed = Promise.withResolvers<Awaited<ReturnType<typeof api.composeFilm>>>()
  vi.spyOn(api, 'composeFilm').mockReturnValue(composed.promise)
  const editor = () => shown.tagged('main').find((main) => main['aria-label'] === '剪辑')
  await shown.click('灯塔，48 帧')
  await shown.click('AI 工具')
  await shown.click('配音')
  await shown.type('目标语言', '英语')
  await shown.click('对比画面')
  expect(editor()).toHaveProperty('inert')
  await shown.click('返回剪辑')
  expect(editor()).not.toHaveProperty('inert')
  expect(shown.valueOf('目标语言')).toBe('英语')
  await shown.click('修整')
  await shown.click('节奏')
  await shown.click('预览节奏优化')
  await shown.click('对比画面')
  await shown.settle(() => composed.resolve({ cut: { ...emptyCut('cut', '初剪'), clips: [] }, notices: ['收紧停顿'], points: [] }))
  await shown.click('返回剪辑')
  expect(cancelFilm).not.toHaveBeenCalled()
  expect(shown.text()).toContain('收紧停顿')
})

it('stops a sound played from the library as the takes are compared', async () => {
  const { project } = withAlternate()
  const source = { asset: asset('d', 'wav'), kind: 'audio' as const, name: '潮声', duration: 2 }
  project.materials.push({ id: 'tide', source, tags: [], collection: '', origin: '', created: 1 })
  const { store, shown } = editing(project)
  await shown.settle(() => openPanel(store, 'left', true))
  const pause = vi.fn()
  await shown.fire('play', '试听 潮声', {}, { pause })
  await shown.click('对比画面')
  expect(pause).toHaveBeenCalled()
})

it('waits for the alternate with every way to play, but not once the monitor has taken over from its still', async () => {
  const { project, alternate } = withAlternate()
  const { shown } = editing(project)
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  const waits = () => shown.tagged('button').filter((button) => button['data-tip'] === '正在加载备选')
  expect(waits().map((button) => button['aria-label'])).toEqual(['从头播放', '播放', '备选', '连看前后', '替换画面'])
  await shown.settle(() => press(' '))
  expect(shown.said()).not.toContain('暂停')
  await shown.click('后一镜 / 02初剪')
  expect(shown.said()).toContain('返回对比')
  expect(waits()).toEqual([])
  await shown.settle(() => press(' '))
  expect(shown.said()).toContain('暂停')
})

it('says that a take cannot be loaded and does not let it replace the picture', async () => {
  const { project, alternate } = withAlternate()
  const { shown } = editing(project)
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  await shown.fire('error', '夜景')
  const reason = '备选画面加载失败，请检查素材或选择其他版本'
  expect(shown.text()).toContain(reason)
  expect(shown.tagged('button').find((button) => button['aria-label'] === '替换画面')).toMatchObject({ disabled: '', 'data-tip': reason })
})

it('lengthens only the compared clip, by a second', async () => {
  const { shown, cut } = editing(withAlternate().project)
  await shown.click('对比画面')
  await shown.click('延长一秒')
  expect(cut().clips.map((clip) => clip.frames)).toEqual([72, 48])
})

it('offers the same take again once its use is undone', async () => {
  const { project, alternate } = withAlternate()
  const { store, shown, cut } = editing(project)
  const { doc } = store.state
  const replace = async () => {
    await shown.fire('loadeddata', '夜景')
    await shown.click('替换画面')
    await act(() => saveAll())
    expect(cut().clips[0]!.source).toEqual(alternate)
    expect(shown.text()).toContain('在用 · 夜景')
    expect(shown.said()).toContain('替换画面')
  }
  await shown.click('对比画面')
  await shown.fire('change', '备选画面', {}, { value: alternate.asset })
  await replace()
  await shown.settle(() => store.set({ doc }))
  expect(shown.text()).toContain('在用 · 灯塔')
  await replace()
})

it('keeps the focus and the way of comparing from shot to shot, and gives the focus back as it closes', async () => {
  const { project, alternate } = withAlternate()
  const { store, shown } = editing(project)
  const compare = () => shown.fire('change', '备选画面', {}, { value: alternate.asset })
  await shown.click('对比画面')
  expect(shown.focused()).toBe('第 1 镜，灯塔，48 帧')
  await compare()
  await shown.fire('focus', '在用与备选的分割线', {}, { valueAsNumber: 30 })
  await shown.type('在用与备选的分割线', '30')
  await shown.click('并排')
  await shown.settle(() => store.set({ focusClip: 'ferry' }))
  expect(shown.text()).toContain('第 2 镜在用 · 初剪')
  expect(shown.focused()).toBe('第 1 镜，灯塔，48 帧')
  expect(shown.said()).not.toContain('替换画面')
  await compare()
  expect(shown.tagged('input').map((input) => input['aria-label'])).not.toContain('在用与备选的分割线')
  await shown.click('滑动对比')
  expect(shown.valueOf('在用与备选的分割线')).toBe('30')
  await shown.click('返回剪辑')
  expect(shown.focused()).toBe('对比画面')
})

it('returns to the same clip without applying a hidden timeline shortcut while comparing takes', async () => {
  const { shown, store, cut } = editing(film())
  await shown.click('渡轮，48 帧')
  await shown.click('对比画面')
  await shown.settle(() => press('Delete'))
  await shown.settle(() => press('Escape'))
  expect(shown.said()).toContain('对比画面')
  expect(store.state.focusClip).toBe('ferry')
  expect(cut().clips.map((clip) => clip.id)).toEqual(['shot', 'ferry'])
})

it('opens the existing draft and sends the displayed frame, box, selection and exclusive out point only on Enter', async () => {
  const store = page(job({ state: 'done' }))
  const edited = film()
  const episode = edited.episodes[0]!
  episode.cuts.push({ ...episode.cuts[0]!, id: 'alternate', name: '另一版' })
  store.set({ doc: documentOf(edited), home: false, workspace: 'edit' })
  const report = vi.spyOn(api, 'reportView').mockResolvedValue(undefined)
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  const scope = () => clientViewSchema.parse(report.mock.lastCall?.[0]).cut
  const view = new View()
  function Reporting() {
    useViewReport({ store, view, selected: store.state.selected, free: () => null })
    return <FilmWorkspace store={store} />
  }
  const shown = mount(null)
  Object.assign(document, { hasFocus: () => true })
  shown.show(
    <>
      <Reporting />
      <AskPanel store={store} />
    </>,
  )
  await shown.click('指哪改哪')
  await shown.type('对小派说', '把这里调亮')
  await shown.fire('click', '渡轮，48 帧', { shiftKey: true })
  for (const name of ['下一个切点', '设置入点', '下一个切点', '设置出点', '框选画面']) await shown.click(name)
  const screen = { getBoundingClientRect: () => ({ left: 100, top: 100, width: 400, height: 200 }) }
  await shown.fire('pointerdown', '框选画面区域', { pointerId: 1, button: 0, clientX: 100, clientY: 150 }, screen)
  await shown.fire('pointerup', '框选画面区域', { pointerId: 1, clientX: 300, clientY: 300 })
  expect(shown.focused()).toBe('对小派说')
  expect(shown.valueOf('对小派说')).toBe('把这里调亮')
  expect(prompt).not.toHaveBeenCalled()
  await shown.press('对小派说', 'Enter')
  const marked = {
    episodeId: 'episode',
    cutId: 'cut',
    frame: 95,
    range: { start: 48, end: 96 },
    selectedIds: ['shot', 'ferry'],
    box: [0, 0.25, 0.5, 1],
  }
  const pointed = expect.objectContaining({ cut: { ...marked, fps: 24 } })
  expect(prompt).toHaveBeenCalledExactlyOnceWith('把这里调亮', undefined, undefined, pointed)
  expect(scope()).toEqual(marked)
  await shown.fire('change', '剪辑版本', {}, { value: 'alternate' })
  await shown.type('对小派说', '检查声音')
  await shown.press('对小派说', 'Enter')
  expect(scope()).toEqual({ episodeId: 'episode', cutId: 'alternate', frame: 95, selectedIds: ['ferry'] })
})

it('boxes the visible picture after scrubbing and discards the box on leaving the frame', async () => {
  const { shown, store } = editing(film())
  await shown.click('灯塔，48 帧')
  await shown.click('下一个切点')
  await shown.click('框选画面')
  await shown.key('Enter')
  expect(store.state.focusClip).toBe('ferry')
  expect(shown.said()).toContain('清除画面选框')
  await shown.click('上一个切点')
  await shown.click('下一个切点')
  expect(shown.said()).not.toContain('清除画面选框')
})

it('withdraws the box and scoped prompt controls on losing permission', async () => {
  const { shown, store } = editing(film())
  await shown.click('框选画面')
  await shown.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view'] } }))
  expect(shown.said().filter((name) => name.includes('框选') || name === '指哪改哪')).toEqual([])
})

it('seeks an open finding at its current picture and opens that review in the one right panel', async () => {
  const edited = film()
  const issue = {
    id: 'light',
    cutId: 'cut',
    created: 1,
    time: 0,
    clip: { id: 'ferry', file: record.video.asset, time: 0.25, second: 0.25 },
    text: '逆光',
    author: '小派',
    assignee: '',
    status: 'open' as const,
    finding: { code: 'light' as const, item: 'ferry' },
  }
  edited.episodes[0]!.reviews = [
    issue,
    { ...issue, id: 'ignored', finding: { ...issue.finding, ignored: true } },
    { ...issue, id: 'fixed', status: 'changed' },
    { ...issue, id: 'elsewhere', cutId: 'elsewhere' },
  ]
  const { shown, playhead, store } = editing(edited)
  await shown.click('定位问题 00:02:06 逆光')
  expect([playhead(), store.state.focusClip]).toEqual([54, 'ferry'])
  expect(shown.tagged('aside').map((panel) => panel['aria-label'])).toEqual(['AI 工具'])
  expect(shown.said()).toContain('定位 逆光')
})

it('keeps the creation panel while choosing a clip and opens an explicit transcript correction in the inspector', async () => {
  const edited = film()
  edited.episodes[0]!.cuts[0]!.captions = [{ id: 'cue', text: '潮水来了', start: 18, frames: 16 }]
  const { shown, playhead, store } = editing(edited)
  await shown.click('AI 工具')
  await shown.click('修整')
  await shown.click('渡轮，48 帧')
  await shown.click('定位字幕 00:00:00:18 潮水来了')
  expect([playhead(), store.state.focusClip]).toEqual([18, 'ferry'])
  await shown.click('校对字幕 00:00:00:18 潮水来了')
  const seen = shown.tagged('aside').filter((panel) => !('hidden' in panel))
  expect(seen.map((panel) => panel['aria-label'])).toEqual(['检视器'])
  expect(store.state.focusClip).toBe('cue')
})

it('keeps a preview nobody confirmed, or a job, from 匹配切换 of 检视器, and says what waits', async () => {
  const { shown } = editing(film())
  const compose = vi.spyOn(api, 'composeFilm')
  const trailer = { ...emptyCut('preview', '潮汐预告'), clips: [{ ...makePicture(24, picture), frames: 24 }] }
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.composeFilm>>>()
  compose.mockReturnValueOnce(pending.promise)
  const match = async () => {
    await shown.click('检视器')
    await shown.fire('change', '转场', {}, { value: 'match' })
  }
  await shown.click('渡轮，48 帧')
  await shown.click('AI 工具')
  await shown.click('预告片')
  await shown.click('预览预告片')
  await match()
  expect(toast).toHaveBeenLastCalledWith('请先等「预告片」完成')
  await shown.settle(() => pending.resolve({ cut: trailer, notices: [], points: [] }))
  await match()
  expect(toast).toHaveBeenLastCalledWith('「预告片」待确认，请先应用或返回')
  expect(shown.said()).toContain('新建预告片')
  await shown.click('返回')
  expect(shown.said()).toContain('预览预告片')
  expect(compose).toHaveBeenCalledOnce()
})

it('auditions the proposed cut separately, seeks its evidence in the original and commits the preview once', async () => {
  const { shown, cut, playhead } = editing(film())
  const first = cut()
  const changed = { ...emptyCut('cut', '初剪'), clips: [{ ...makePicture(24, picture), frames: 36 }] }
  const compose = vi.spyOn(api, 'composeFilm').mockResolvedValue({
    cut: changed,
    notices: ['收紧停顿'],
    points: [{ frame: 48, label: '转场' }],
  })
  await shown.click('AI 工具')
  await shown.click('修整')
  await shown.click('节奏')
  await shown.click('预览节奏优化')
  await shown.type('方案播放头', '9')
  expect(playhead()).toBe(0)
  await shown.click('定位 转场')
  expect(playhead()).toBe(48)
  expect(cut()).toEqual(first)
  await shown.click('应用到当前剪辑')
  expect(cut()).toEqual(storedCut(changed))
  expect(compose).toHaveBeenCalledOnce()
  expect(api.execute).toHaveBeenCalledOnce()
})

it('adds a trailer as a separate editable version, leaving the original open for comparison', async () => {
  const { store, shown, cut } = editing(film())
  const before = cut()
  const trailer = { ...emptyCut('preview', '潮汐预告'), clips: [{ ...makePicture(24, picture), frames: 24 }] }
  vi.spyOn(api, 'composeFilm').mockResolvedValue({ cut: trailer, notices: [], points: [] })
  await shown.click('AI 工具')
  await shown.click('预告片')
  await shown.type('新版本名称', trailer.name)
  await shown.click('预览预告片')
  const versions = () => readFilm(store.state.doc.nodes).film.episodes[0]!.cuts
  expect(versions()).toEqual([before])
  await shown.click('新建预告片')
  expect(versions()).toEqual([before, storedCut(trailer)])
  expect(store.state.opened.cuts.episode).not.toBe(trailer.id)
  await shown.click('对比版本')
  expect(shown.text()).toContain('B · 潮汐预告')
  await shown.click('切到 B')
  expect(store.state.opened.cuts.episode).toBe(trailer.id)
  await shown.settle(() => press('ArrowRight'))
  await shown.settle(() => press(']'))
  expect(versions()[0]).toEqual(before)
  expect(versions()[1]?.clips[0]?.frames).toBe(1)
})

it('keeps comparison on A’s clock, leaving comparison on a switch of A or closing the panel', async () => {
  const edited = film()
  const episode = edited.episodes[0]!
  episode.cuts.push({ ...episode.cuts[0]!, id: 'alternate', name: '另一版', fps: 48 })
  const { shown, playhead } = editing(edited)
  const comparing = () => shown.tagged('div').some((div) => div['aria-label'] === '版本对比')
  await shown.click('版本')
  await shown.click('分屏对比')
  await shown.click('下一个切点')
  expect([comparing(), playhead()]).toEqual([true, 48])
  expect(shown.text()).toContain('B · 已结束')
  await shown.click('切到 B')
  expect([comparing(), playhead()]).toEqual([false, 96])
  await shown.click('滑动对比')
  expect(comparing()).toBe(true)
  await shown.click('关闭版本')
  expect(comparing()).toBe(false)
})

it('refuses a ripple through a protected picture until the editor unprotects it', async () => {
  const { shown, cut } = editing(film())
  await shown.click('渡轮，48 帧')
  await shown.click('保护镜头')
  await shown.click('灯塔，48 帧')
  await shown.settle(() => press('Delete'))
  expect(cut().clips).toMatchObject([{ id: 'shot' }, { id: 'ferry', protected: true }])
  await shown.click('渡轮，48 帧')
  await shown.click('解除保护')
  await shown.click('灯塔，48 帧')
  await shown.settle(() => press('Delete'))
  expect(cut().clips.map((clip) => clip.id)).toEqual(['ferry'])
})

it('reuses an inclusive source selection for an overlay and a main-track insertion without moving the programme playhead', async () => {
  const edited = film()
  edited.materials = [{ id: 'sea', source: record.video, tags: [], collection: '', origin: '', created: 1 }]
  const { store, shown, cut, playhead } = editing(edited)
  await shown.settle(() => press('ArrowRight'))
  await shown.settle(() => openPanel(store, 'left', true))
  await shown.click('选段 初剪')
  await shown.type('源播放头', '6')
  await shown.click('设置源入点')
  await shown.type('源播放头', '11')
  await shown.click('设置源出点')
  expect(playhead()).toBe(1)
  await shown.click('叠加画面')
  const segment = { inFrame: 6, frames: 6, source: record.video }
  expect(cut().overlays).toMatchObject([{ ...segment, start: 1, lane: 1, volume: 0 }])
  expect(cut().clips.map((c) => c.id)).toEqual(['shot', 'ferry'])
  await shown.click('素材')
  await shown.click('选段 初剪')
  await shown.click('插入')
  expect(cut().clips).toMatchObject([{ frames: 1 }, segment, { frames: 47 }, { id: 'ferry' }])
  expect(playhead()).toBe(1)
})

it.each([
  ['picture', 24],
  ['picture', 132],
  ['overlay', 24],
  ['overlay', 132],
] as const)('fits a ramped %s to the 60 source frames marked from frame %i', async (track, inFrame) => {
  const edited = film()
  const current = edited.episodes[0]!.cuts[0]!
  const original = { ...record.video, asset: asset('c', 'mp4'), name: '涨潮', duration: 5 }
  const curve = [
    { frame: 0, speed: 1 },
    { frame: 60, speed: 3 },
  ]
  const clip = { ...current.clips[1]!, id: 'tide', name: original.name, source: original, inFrame: 0, frames: 60, retime: { curve } }
  if (track === 'overlay') current.overlays = [{ ...clip, start: 8, lane: 1 }]
  else current.clips[1] = clip
  const source = { ...record.video, asset: asset('d', 'mp4'), name: '海面', duration: 8 }
  edited.materials = [{ id: 'sea', source, tags: [], collection: '', origin: '', created: 1 }]
  const { store, shown, cut } = editing(edited)
  await shown.click('涨潮，60 帧')
  await shown.settle(() => openPanel(store, 'left', true))
  await shown.click('选段 海面')
  await shown.type('源播放头', String(inFrame))
  await shown.click('设置源入点')
  await shown.type('源播放头', String(inFrame + 59))
  await shown.click('设置源出点')
  await shown.click('替换所选')
  await act(() => saveAll())
  const replaced = track === 'overlay' ? cut().overlays?.[0] : cut().clips[1]
  expect(replaced).toMatchObject({ source, inFrame, frames: 37, retime: { curve } })
})

it.each(['小派改动', '批注'])('keeps the source and %s preview mutually exclusive without moving the programme', async (panel) => {
  const edited = film()
  const source = { asset: asset('c', 'wav'), kind: 'audio' as const, name: '潮声', duration: 2 }
  edited.materials = [{ id: 'sea', source, tags: [], collection: '', origin: '', created: 1 }]
  const clip = makePicture(24, record.video)
  const before = { ...emptyCut('cut', '初剪'), clips: [clip] }
  const after = { ...before, clips: [{ ...clip, volume: 0.5 }] }
  const groups = cutChanges(before, after)
  const visit = {
    id: 'change',
    episodeId: 'episode',
    cutId: 'cut',
    name: '初剪',
    title: '调整音量',
    reason: '留出旁白',
    rev: 0,
    state: 'applied' as const,
    groups,
    applied: groups.map((group) => group.id),
  }
  const { store, shown, playhead } = editing(edited)
  const turn = 'turn'
  if (panel === '小派改动') {
    vi.spyOn(api, 'agentCutDesk').mockResolvedValue({ documentId: store.state.documentId, turn, version: 1, visits: [visit] })
    vi.spyOn(api, 'agentCutPreview').mockResolvedValue({ before, after })
    const model = { spent: { currency: 'USD', amount: 0 }, cap: { currency: 'USD', amount: 1 } }
    const running = [{ turn, client, label: '剪辑', status: '剪辑中', spent: [], model, desk: { version: 1, pending: false } }]
    await shown.settle(() => store.set({ agent: { providers: [], running, receipts: [] } }))
  } else {
    vi.spyOn(api, 'agentReviewHistory').mockResolvedValue({ notes: [], records: [{ id: 'old', at: 1, turn, visit }] })
    vi.spyOn(api, 'agentReviewPreview').mockResolvedValue({ before, after })
  }
  await shown.click(panel)
  if (panel === '批注') await shown.click('只看改动')
  await shown.click(panel === '小派改动' ? '预览已应用' : '回放改动')
  await shown.settle(() => openPanel(store, 'left', true))
  await shown.click('选段 潮声')
  const play = vi.fn().mockResolvedValue(undefined)
  const pause = vi.fn()
  await shown.fire('loadedmetadata', '源素材 潮声', {}, { play, pause, duration: 2 })
  await shown.click('播放选段')
  await shown.fire('play', '源素材 潮声')
  expect(play).toHaveBeenCalledOnce()
  const routes = vi.spyOn(MonitorAudio.prototype, 'set')
  await shown.click('播放预览')
  expect(pause).toHaveBeenCalledOnce()
  await shown.fire('pause', '源素材 潮声')
  const preview = routes.mock.lastCall![0]
  expect(preview.muted).toBe(false)
  await shown.click('播放选段')
  expect(play).toHaveBeenCalledTimes(2)
  expect(preview.muted).toBe(true)
  expect(shown.said()).toContain('播放预览')
  expect(playhead()).toBe(0)
})

it('uses the source interval on a new audio lane and lets a title play past it with no main picture', async () => {
  const edited = film()
  const sound = { asset: asset('c', 'wav'), kind: 'audio' as const, name: '潮声', duration: 2 }
  edited.materials = [{ id: 'sea', source: sound, tags: [], collection: '', origin: '', created: 1 }]
  edited.episodes[0]!.cuts[0]!.clips = []
  const { store, shown, cut, playhead } = editing(edited)
  await shown.settle(() => openPanel(store, 'left', true))
  await shown.click('选段 潮声')
  await shown.type('源播放头', '12')
  await shown.click('设置源入点')
  await shown.fire('change', '目标音轨', {}, { value: 'music' })
  await shown.click('新建音轨')
  expect(cut().sounds).toMatchObject([{ inFrame: 12, frames: 36, start: 0, lane: 1, track: 'music' }])
  await shown.click('下一个切点')
  expect(playhead()).toBe(36)
  await shown.click('标题')
  await shown.enter('标题文字', '潮起')
  await shown.click('下一个切点')
  expect(playhead()).toBe(84)
  await shown.click('导出')
  const exported = vi.mocked(api.checkFilm).mock.lastCall?.[0].cut
  expect(exported?.captions).toMatchObject([{ start: 36, frames: 48, text: '潮起', lane: 1 }])
  expect(exported?.clips).toEqual([])
})

it('splits the selected overlay at local time instead of cutting the shot below', async () => {
  const edited = film()
  const layer = { ...makePicture(24, record.video), source: record.video, start: 8, inFrame: 3, frames: 20, lane: 1 }
  edited.episodes[0]!.cuts[0]!.overlays = [layer]
  const { shown, cut, playhead } = editing(edited)
  await shown.click('初剪，20 帧')
  expect(playhead()).toBe(8)
  for (const key of ['ArrowRight', 'ArrowRight', 'c']) await shown.settle(() => press(key))
  expect(cut().clips.map((clip) => clip.id)).toEqual(['shot', 'ferry'])
  expect(cut().overlays).toMatchObject([
    { start: 8, inFrame: 3, frames: 2 },
    { start: 10, inFrame: 5, frames: 18 },
  ])
})

it('changes a selected overlay at its local keyframe without overwriting its gain or the picture beneath it', async () => {
  const edited = film()
  const layer = { ...makePicture(24, picture), source: picture, start: 8, frames: 20, lane: 1 }
  edited.episodes[0]!.cuts[0]!.overlays = [
    {
      ...layer,
      keyframes: [
        { frame: 0, x: 0.2 },
        { frame: 2, volume: 0.5 },
      ],
    },
  ]
  const { shown, cut, playhead } = editing(edited)
  await shown.click('下一个切点')
  await shown.settle(() => press('ArrowRight'))
  await shown.settle(() => press('ArrowRight'))
  await shown.click('选择画面「灯塔」')
  expect(playhead()).toBe(10)
  await shown.fire('keydown', '缩放画面', { key: 'ArrowRight' })
  expect(cut().overlays?.[0]?.keyframes).toEqual([
    { frame: 0, x: 0.2 },
    { frame: 2, scale: 1.01, volume: 0.5 },
  ])
  expect(cut().clips[0]?.transform).toBeUndefined()
})

it('keeps the original gain and eased pan after scaling a freeze frame and unfreezing it', async () => {
  const edited = film()
  const first = { frame: 0, x: 0, ease: 'smooth' as const, volume: 0.2 }
  const last = { frame: 47, x: 0.5, volume: 1 }
  edited.episodes[0]!.cuts[0]!.clips[1]!.keyframes = [first, { frame: 1, volume: 0.7 }, last]
  const { shown, cut } = editing(edited)
  await shown.click('渡轮，48 帧')
  await shown.click('定格')
  expect(cut().clips[1]?.retime?.freeze).toBe(true)
  await shown.settle(() => press('ArrowRight'))
  await shown.fire('keydown', '缩放画面', { key: 'ArrowRight' })
  await shown.click('定格')
  expect(cut().clips[1]?.retime?.freeze).toBeFalsy()
  expect(cut().clips[1]?.keyframes).toEqual([first, { frame: 1, volume: 0.7, scale: 1.01 }, last])
})

it('groups a shift selection, duplicates the whole group, then deletes only the copies', async () => {
  const { shown, cut } = editing(film())
  await shown.click('灯塔，48 帧')
  await shown.fire('click', '渡轮，48 帧', { shiftKey: true })
  await shown.settle(() => press('g', { ctrlKey: true }))
  await shown.click('灯塔，48 帧')
  await shown.click('复制片段')
  const grouped = cut().clips.slice(0, 2)
  const copied = cut().clips.slice(2)
  expect(grouped[0]!.group).toBeTruthy()
  expect(grouped[1]!.group).toBe(grouped[0]!.group)
  expect(copied.map((clip) => clip.source)).toEqual(grouped.map((clip) => clip.source))
  expect(copied[0]!.group).not.toBe(grouped[0]!.group)
  await shown.settle(() => press('Delete'))
  expect(cut().clips).toEqual(grouped)
  await shown.click('灯塔，48 帧')
  await shown.click('取消编组')
  await shown.click('导出')
  expect(cut().clips.every((clip) => !clip.group)).toBe(true)
})

it('starts loop playback at the marked in-point when the playhead is outside the range', async () => {
  const { shown, playhead } = editing(film())
  for (const key of ['ArrowRight', 'i', 'ArrowRight', 'o', 'ArrowDown']) await shown.settle(() => press(key))
  expect(playhead()).toBe(48)
  await shown.click('循环播放')
  await shown.click('播放')
  expect(playhead()).toBe(1)
  expect(shown.text()).toContain('00:00:00:01 – 00:00:00:03')
})

/** 剪辑 on the cut an episode starts with, which nobody has edited, of shots of 3 s. */
function followingPage(saving?: Promise<void>) {
  const shot = (id: string, duration = '3s', sound = '') => {
    const empty = { number: '', source: '', people: '', scene: '', references: '' }
    return { id, action: id, ...empty, sound, duration, imageIds: [] }
  }
  const store = page(job({ state: 'done' }))
  /** The storyboard as somebody has it by now. */
  const says = (...shots: ReturnType<typeof shot>[]) => {
    const episode = { ...emptyEpisode('episode', '第 1 集'), story: { title: '', script: '', shots } }
    const { nodes, edges } = documentOf({ ...readFilm({}).film, episodes: [episode] })
    const cut = Object.fromEntries(Object.entries(store.state.doc.nodes).filter(([id]) => id.startsWith('cut/episode/')))
    store.set({ doc: { nodes: { ...nodes, ...cut }, edges } })
  }
  store.set({ doc: { nodes: {}, edges: {} }, workspace: 'edit' })
  says(shot('s1'), shot('s2'), shot('s3'))
  const execute = saveEdits(store, saving)
  const shown = mount(<FilmWorkspace store={store} />)
  const clips = () => shown.said().filter((name) => name.endsWith(' 帧'))
  return { store, shown, shot, says, execute, clips }
}

it('keys the selected clip at the playhead and seeks the cut from the inspector', async () => {
  const { store, shown } = followingPage()
  const playhead = () => shown.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow']
  await shown.click('s2，72 帧')
  await shown.settle(() => press('ArrowRight'))
  await shown.click('添加画面关键帧')
  await act(() => saveAll())
  const cut = activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!)
  expect(cut.clips[1]!.keyframes).toMatchObject([{ frame: 1 }])
  await shown.type('片段帧', '12')
  await shown.fire('change', '片段帧')
  expect(playhead()).toBe(84)
  await shown.click('上一个关键帧')
  expect(playhead()).toBe(73)
})

async function dropPage() {
  const { shown, store, execute } = followingPage()
  const audio = { asset: asset('c', 'wav'), kind: 'audio' as const, name: '潮声', duration: 1 }
  const materials = [picture, audio].map((source) => ({ id: source.kind, source, tags: [], collection: '', origin: '', created: 1 }))
  await shown.settle(() => store.set({ doc: documentOf({ ...readFilm(store.state.doc.nodes).film, materials }) }))
  const cut = () => activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!)
  const drag = (source: FilmSource) => ({
    clientX: LABEL + 24 * timelineFitScale(216, 960),
    dataTransfer: { types: ['application/x-picreation-media'], getData: () => JSON.stringify(source) },
  })
  return { shown, store, execute, cut, drag, audio }
}

it('drops a picture once on the chosen overlay at the pointer without appending to the main track', async () => {
  const { shown, store, execute, cut, drag } = await dropPage()
  await shown.click('添加画面叠加轨')
  await shown.fire('dragover', 'V2 叠加 轨道', drag(picture))
  expect(shown.text()).not.toContain('追加到末尾')
  await shown.fire('drop', 'V2 叠加 轨道', drag(picture))
  await act(() => saveAll())
  expect(cut().overlays).toMatchObject([{ source: picture, start: 24, lane: 1, volume: 0 }])
  expect(cut().clips.map((clip) => clip.shotId)).toEqual(['s1', 's2', 's3'])
  expect(store.state.focusClip).toBe(cut().overlays![0]!.id)
  expect(execute).toHaveBeenCalledOnce()
})

it('puts sound on the dropped audio lane rather than at the playhead on a free track', async () => {
  const { shown, cut, drag, audio } = await dropPage()
  await shown.click('显示其他音轨')
  await shown.click('添加A4 配乐 音轨')
  await shown.fire('drop', 'A4.1 配乐 轨道', drag(audio))
  await act(() => saveAll())
  expect(cut().sounds).toMatchObject([{ source: audio, start: 24, track: 'music', lane: 1 }])
})

it('does not append a picture rejected by the target lane or missing from the project', async () => {
  const { shown, execute, drag } = await dropPage()
  await shown.fire('drop', 'T1 字幕 轨道', drag(picture))
  await shown.click('添加画面叠加轨')
  await shown.fire('drop', 'V2 叠加 轨道', drag(record.video))
  await act(() => saveAll())
  expect(toast).toHaveBeenCalledWith('请先将素材加入当前项目')
  expect(execute).not.toHaveBeenCalled()
})

it('offers the timeline I/O range for export and invalidates it when the cut changes', async () => {
  const store = page(job({ state: 'done' }))
  const edited = film()
  const { cuts } = edited.episodes[0]!
  cuts.push({ ...cuts[0]!, id: 'other', name: '复剪' })
  store.set({ doc: documentOf(edited), workspace: 'edit' })
  const shown = mount(<FilmWorkspace store={store} />)
  for (const key of ['ArrowRight', 'i', 'ArrowRight', 'o']) await shown.settle(() => press(key))
  await shown.click('导出')
  await shown.type('导出范围 入点到出点', '')
  expect(vi.mocked(api.checkFilm).mock.lastCall![0]).toMatchObject({ cut: { id: 'cut' }, range: { start: 1, end: 3 } })
  await shown.settle(() => store.set({ opened: { episode: 'episode', cuts: { episode: 'other' } } }))
  expect(shown.text()).toContain('区间已失效')
})

it.each([
  ['stays on the cut', true],
  ['leaves and returns to the same cut', false],
] as const)('opens export after saving only on the original visit: the editor %s', async (_, opens) => {
  const saved = Promise.withResolvers<void>()
  const { store, shown } = followingPage(saved.promise)
  for (const key of ['ArrowRight', ']']) await shown.settle(() => press(key))
  await shown.click('导出')
  expect(shown.headings()).not.toContain('导出成片')
  if (!opens) {
    await shown.settle(() => goTo(store, { workspace: 'board' }))
    await shown.settle(() => goTo(store, { workspace: 'edit' }))
  }
  await shown.settle(() => saved.resolve())
  expect([store.state.rev, shown.headings().includes('导出成片')]).toEqual([1, opens])
})

it('says that a cut follows the storyboard until somebody edits it, and has it follow again on 重新跟随分镜', async () => {
  const { shown, shot, says, execute, clips } = followingPage()
  const follows = () => [shown.text().includes('跟随分镜'), shown.said().includes('更多')]
  expect([clips(), follows()]).toEqual([
    ['s1，72 帧', 's2，72 帧', 's3，72 帧'],
    [true, false],
  ])
  for (const key of ['ArrowRight', 'ArrowRight', ']']) await shown.settle(() => press(key))
  await shown.settle(() => says(shot('s3'), shot('s1'), shot('s2')))
  expect([clips(), follows()]).toEqual([
    ['s1，2 帧', 's2，72 帧', 's3，72 帧'],
    [false, true],
  ])
  await shown.click('更多')
  await shown.click('重新跟随分镜')
  await shown.click('重新跟随分镜')
  expect([clips(), follows()]).toEqual([
    ['s3，72 帧', 's1，72 帧', 's2，72 帧'],
    [true, false],
  ])
  expect(execute).toHaveBeenCalledTimes(2)
})

/** The page of a cut of three shots of 3 s somebody has edited: its first clip has `change`, and so much was put in. */
async function editedPage(change: object, inserted = 0, sounds = 0, captions = 0) {
  const page = followingPage()
  const { store, shown } = page
  for (const key of ['ArrowRight', 'ArrowRight', ']']) await shown.settle(() => press(key))
  const some = <T,>(count: number, item: T) => Array.from({ length: count }, (_, i) => ({ ...item, id: `${count}-${i}` }))
  const { doc } = store.state
  const cut = doc.nodes['cut/episode/cut-1']!
  const [first, ...more] = cut.params['clips'] as { shotId?: string }[]
  const { shotId: _shot, ...black } = { ...first, name: '黑场', inFrame: 0 }
  const source = { asset: asset('c', 'wav'), kind: 'audio' as const, name: '潮声', duration: 9 }
  const wave = { source, track: 'music', start: 0, inFrame: 0, frames: 24, volume: 1, fadeIn: 0, fadeOut: 0 }
  const params = {
    ...cut.params,
    edited: true,
    clips: [{ ...first, frames: 72, ...change }, ...more, ...some(inserted, black)],
    sounds: some(sounds, wave),
    captions: some(captions, { start: 0, frames: 24, text: '起雾了' }),
  }
  await shown.settle(() => store.set({ doc: { ...doc, nodes: { ...doc.nodes, [cut.id]: { ...cut, params } } } }))
  const follow = async () => {
    await shown.click('更多')
    await shown.click('重新跟随分镜')
  }
  return { ...page, follow }
}

const protectedShot = { name: picture.name, source: picture, inFrame: 0, protected: true }

it.each([
  ['适配', 'select', 'contain', { fit: 'contain' }],
  ['缩放', 'input', '150', { zoom: 1.5 }],
] as const)('disables %s until the editor lifts protection', async (field, tag, value, expected) => {
  const { shown, store } = await editedPage(protectedShot)
  await shown.click('灯塔，72 帧')
  const control = () => shown.tagged(tag).find((item) => item['aria-label'] === field)
  expect(control()).toMatchObject({ disabled: '' })
  await shown.click('解除保护')
  expect(control()).not.toHaveProperty('disabled')
  if (tag === 'input') await shown.type(field, value)
  else await shown.fire('change', field, {}, { value })
  await act(() => saveAll())
  expect(activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!).clips[0]).toMatchObject(expected)
})

it.each([
  ['分辨率', '1280x720'],
  ['帧率', '48'],
] as const)('refuses a change to %s reaching a protected cut without interrupting playback', async (field, value) => {
  const { shown, execute } = await editedPage(protectedShot)
  execute.mockClear()
  await shown.click('灯塔，72 帧')
  await shown.click('剪辑设置')
  expect(shown.tagged('select').find((item) => item['aria-label'] === field)).toMatchObject({ disabled: '' })
  for (const key of ['ArrowRight', ' ']) await shown.settle(() => press(key))
  await shown.fire('change', field, {}, { value })
  expect(toast).toHaveBeenCalledWith('镜头「灯塔」已保护，请先解除保护')
  expect(execute).not.toHaveBeenCalled()
  expect(shown.said()).toContain('暂停')
  expect(shown.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow']).toBe(1)
})

it('keeps the selected picture when protection refuses a split', async () => {
  const { shown, store, execute } = await editedPage(protectedShot)
  await shown.click('灯塔，72 帧')
  for (const key of ['ArrowRight', 'c']) await shown.settle(() => press(key))
  expect(toast).toHaveBeenCalledWith('镜头「灯塔」已保护，请先解除保护')
  expect(store.state.focusClip).toBe('s1')
  expect(execute).toHaveBeenCalledOnce()
})

it('can still lock and unlock the picture track without lifting a shot’s protection', async () => {
  const { shown, store } = await editedPage(protectedShot)
  for (const locked of [['picture'], []]) {
    await shown.click('V1 画面 锁定')
    const cut = activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!)
    expect(cut.locked).toEqual(locked)
    expect(cut.clips[0]).toMatchObject(protectedShot)
  }
})

it('discards a field left as another editor protects its picture', async () => {
  const { shown, store } = editing(film())
  await shown.type('横移', '0.5')
  await shown.settle(() => {
    const edited = film()
    edited.episodes[0]!.cuts[0]!.clips[0]!.protected = true
    store.set({ doc: documentOf(edited) })
    openPanel(store, 'right', false)
  })
  expect(toast).toHaveBeenCalledWith('剪辑已变更，请重试')
  expect(api.execute).not.toHaveBeenCalled()
})

it.each<[string, ...Parameters<typeof editedPage>]>([
  ['放弃剪辑中的修改，删除 1 段插入的画面、3 段声音和 2 条字幕', { speed: 2 }, 1, 3, 2],
  ['删除 1 条字幕', {}, 0, 0, 1],
  ['放弃剪辑中的修改', { transition: 'fade', transitionFrames: 6 }],
])('asks before 重新跟随分镜 takes from a cut what somebody has made of it: %s', async (lost, ...made) => {
  const { shown, execute, clips, follow } = await editedPage(...made)
  const [had, question] = [clips(), `重新跟随分镜，同时${lost}？`]
  await follow()
  expect(shown.text()).toContain(question)
  await shown.click('取消')
  expect([shown.text().includes(question), clips(), execute.mock.calls.length]).toEqual([false, had, 1])
  await follow()
  await shown.click('重新跟随分镜')
  const now = ['s1，72 帧', 's2，72 帧', 's3，72 帧']
  expect([shown.text().includes(question), clips(), execute.mock.calls.length]).toEqual([false, now, 2])
})

it('keeps an adjustment layer as the only edit until returning to the storyboard is confirmed', async () => {
  const { shown, store } = followingPage()
  const layers = () => activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!).adjustments
  await shown.click('调整图层')
  await shown.click('在此片段添加调整图层')
  await act(() => saveAll())
  await shown.click('更多')
  await shown.click('重新跟随分镜')
  expect(shown.text()).toContain('重新跟随分镜，同时删除 1 个调整图层？')
  await shown.click('取消')
  expect(layers()).toMatchObject([{ start: 0, frames: 72 }])
  await shown.click('更多')
  await shown.click('重新跟随分镜')
  await shown.click('重新跟随分镜')
  expect(layers()).toBeUndefined()
  expect(shown.text()).toContain('跟随分镜')
})

it('withdraws a pending return to the storyboard if a shot is protected before confirmation', async () => {
  const { shown, follow, clips, store } = await editedPage({ source: picture, inFrame: 0 })
  await follow()
  expect(shown.said()).toContain('重新跟随分镜')
  await shown.click('保护镜头')
  expect(shown.said()).not.toContain('重新跟随分镜')
  await follow()
  const action = shown.tagged('button')[shown.said().indexOf('重新跟随分镜')]
  expect(action?.['aria-disabled']).toBe('true')
  expect(clips()).toEqual(['s1，72 帧', 's2，72 帧', 's3，72 帧'])
  // Pinning also writes the shot's name. Flush that debounced edit while this page still owns its save handler.
  await act(() => saveAll())
  expect(readFilm(store.state.doc.nodes).film.episodes[0]!.cuts[0]!.clips[0]?.protected).toBe(true)
})

it('asks nothing before 重新跟随分镜 where the cut is as the storyboard has it', async () => {
  const { shown, execute, follow } = await editedPage({})
  await follow()
  expect([shown.text().includes('重新跟随分镜'), execute.mock.calls.length]).toEqual([false, 2])
})

it('plays on, with its marks, as a shot of a cut that follows gets longer', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  const { shown, shot, says, clips } = followingPage()
  for (const key of ['ArrowRight', 'i', ' ']) await shown.settle(() => press(key))
  await shown.settle(() => says(shot('s1', '5s'), shot('s2'), shot('s3')))
  expect(clips()[0]).toBe('s1，120 帧')
  expect(shown.said()).toEqual(expect.arrayContaining(['暂停']))
  expect(shown.text()).toContain('00:00:00:01 – 00:00:11:00')
})

it('shuttles back from the playhead with J, forward from there with L and stops on K', async () => {
  const { shown, playhead } = cutPage('s3')
  const paint = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1)
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  const frames = [playhead()]
  for (const key of ['j', 'l']) {
    await shown.settle(() => press(key))
    await shown.settle(() => paint.mock.lastCall?.[0](1250))
    frames.push(playhead())
  }
  await shown.settle(() => press('k'))
  expect(frames).toEqual([72, 66, 72])
  expect(shown.said()).toContain('播放')
})

it('loops between I and O in both directions until Shift+L is pressed again', async () => {
  const { shown, playhead } = cutPage('s3')
  const paint = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1)
  vi.spyOn(performance, 'now').mockReturnValue(1000)
  for (const key of ['i', 'ArrowRight', 'o']) await shown.settle(() => press(key))
  const toggle = () => shown.settle(() => press('L', { shiftKey: true }))
  const step = async (key: string) => {
    await shown.settle(() => press(key))
    await shown.settle(() => paint.mock.lastCall![0](1050))
    return playhead()
  }
  await toggle()
  expect(await step('l')).toBe(72)
  expect(await step('j')).toBe(73)
  await toggle()
  expect(await step('l')).toBe(74)
})

it('opens the board on the clip under the playhead without first changing the selection in the editor', async () => {
  const { store, shown, clips } = cutPage('s1')
  await shown.click('下一个切点')
  const seen = new Set<string>()
  const stop = store.subscribe(() => {
    const { workspace, focusShot, focusClip } = store.state
    seen.add(`${workspace}:${focusShot}:${focusClip}`)
  })
  await shown.click('查看分镜')
  stop()
  expect([...seen]).toEqual([`board:s3:${clips[1]!.id}`])
})

it('opening the board from an empty cut leaves the previous shot and clip selected', async () => {
  const store = page()
  const empty = film()
  empty.episodes[0]!.cuts = [storedCut(emptyCut('cut'))]
  store.set({ doc: documentOf(empty), workspace: 'edit', focusShot: 's3', focusClip: 'k3' })
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('查看分镜')
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 's3', focusClip: 'k3' })
})

it('opens at the shot asked for once, and an episode opened again where its playhead was left', async () => {
  const { store, shown, playhead } = cutPage('s3')
  const asked = playhead()
  await shown.click('下一个切点')
  for (const episode of ['second', 'episode']) await shown.settle(() => store.set({ opened: { episode, cuts: {} } }))
  expect([asked, playhead()]).toEqual([72, 144])
})

it.each(['画布', '首页'])('hands the shot it was opened at on to %s while nobody moved the playhead', async (way) => {
  const { store, shown } = cutPage('s9')
  shown.show(
    <>
      <Header store={store} />
      <Sidebar store={store} />
      <FilmWorkspace store={store} />
    </>,
  )
  await shown.click(way)
  expect(store.state).toMatchObject({ workspace: 'canvas', focusShot: 's9' })
})

it('has one panel at the right: the clip selected, the settings of the cut with none, or what its head opens', async () => {
  const { shown } = cutPage('s3')
  const panels = () => shown.tagged('aside').map((aside) => aside['aria-label'])
  const seen = [panels()]
  for (const press of ['版本', '关闭版本', '检视器', '剪辑设置']) {
    await shown.click(press)
    seen.push(panels())
  }
  await shown.click('关闭剪辑设置')
  await shown.click('检视器')
  await shown.fire('pointerdown', 'film-lane')
  expect([...seen, panels()]).toEqual([['检视器'], ['版本'], [], ['检视器'], ['剪辑设置'], ['剪辑设置']])
})

it('keeps a caption being typed, whose caret it follows letter by letter', async () => {
  const store = page()
  store.set({ workspace: 'edit' })
  vi.spyOn(api, 'execute').mockReturnValue(new Promise(() => undefined))
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('字幕')
  await shown.enter('字幕文字', '雾散了')
  expect(shown.valueOf('字幕文字')).toBe('雾散了')
})

it('begins each new caption of a shot with the next line said in it, without who says it and how', async () => {
  const { shown, shot, says } = followingPage()
  await shown.settle(() => says(shot('s1', '3s', '雨声\n陈伯：（低声）这么晚了\n林夏：还有船吗'), shot('s2')))
  const written: unknown[] = []
  for (let n = 0; n < 3; n++) {
    await shown.click('字幕')
    written.push(shown.valueOf('字幕文字'))
  }
  expect(written).toEqual(['这么晚了', '还有船吗', ''])
})

it('takes a caption nothing was written in out again once another clip is chosen, in one edit', async () => {
  const { store, shown, execute } = followingPage()
  const captions = () => activeCut(readFilm(store.state.doc.nodes).film.episodes[0]!).captions.map(({ text }) => text)
  await shown.click('字幕')
  expect(captions()).toEqual([''])
  execute.mockClear()
  await shown.click('s2，72 帧')
  await shown.settle()
  expect([captions(), execute.mock.calls.length]).toEqual([[], 1])
})

it('leaves a caption an undo made blank while a redo can bring its words back', async () => {
  const { store, shown, execute } = followingPage()
  await shown.click('字幕')
  await shown.settle(() => store.set({ history: { redo: '编辑剪辑' } }))
  execute.mockClear()
  await shown.click('s2，72 帧')
  await shown.settle()
  expect(execute).not.toHaveBeenCalled()
})

it('sets the size and the height of the captions in 剪辑设置 too, of a cut that has any', async () => {
  const store = page(job({ state: 'done' }))
  const shown = mount(<FilmWorkspace store={store} />)
  await shown.click('剪辑设置')
  expect(shown.text()).not.toContain('全部字幕')
  const captioned = film()
  captioned.episodes[0]!.cuts[0]!.captions = [{ id: 'line', start: 0, frames: 24, text: '潮水' }]
  await shown.settle(() => store.set({ doc: documentOf(captioned) }))
  expect(shown.valueOf('字幕大小')).toBe('4.4')
  await shown.type('字幕高度', '40')
  await shown.fire('change', '字幕高度')
  expect(shown.valueOf('字幕高度')).toBe('40')
})
