import { createRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@picreation/kernel/shared/api'
import { exportIntentKey } from '@picreation/kernel/shared/exportIntent'
import { neutralGrade } from '@picreation/kernel/shared/finish'
import { emptyEpisode, filmEdit, filmPlace, readFilm, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { FilmIssue, FilmJob } from '@picreation/kernel/shared/filmExport'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { PromptLine } from '../agent/PromptLine'
import * as act from '../actions'
import { Store } from '../store'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { CANVAS } from '../places/places'
import { keep, toast } from '../toast'
import { register } from '../unsaved'
import { ExportDialog, ExportRecord } from './ExportDialog'
import { changeFilm } from './project'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(() => 1), keep: vi.fn() }))
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

/** What listens for keys on the window. */
const keys = vi.hoisted(() => {
  const heard = new Set<(event: object) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event: object) => void) => type === 'keydown' && heard.add(listener),
    removeEventListener: (_: string, listener: (event: object) => void) => heard.delete(listener),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})

/** The desktop app's own window, while a test has one. */
const app = vi.hoisted(() => ({ shell: undefined as object | undefined, folder: Promise.resolve('/home/me/成片') }))
vi.mock(import('../shell'), async (original) => {
  const real = await original()
  return {
    ...real,
    get shell() {
      return app.shell as typeof real.shell
    },
    pickPath: () => app.folder,
  }
})

const asset = (letter: string, extension: string) => `${letter.repeat(64)}.${extension}`
const episode = (): Episode => ({
  ...emptyEpisode('episode', '第 1 集'),
  cuts: [
    {
      id: 'cut',
      name: '初剪',
      fps: 24,
      width: 1920,
      height: 1080,
      clips: [
        {
          id: 'shot',
          name: '灯塔',
          source: { asset: asset('a', 'png'), kind: 'image', name: '灯塔' },
          inFrame: 0,
          frames: 48,
          speed: 1,
          fit: 'cover',
          transition: 'cut',
          transitionFrames: 0,
          volume: 1,
        },
      ],
      sounds: [],
      captions: [],
      locked: [],
      muted: [],
      solo: [],
      sync: [],
    },
  ],
  activeCut: 'cut',
})
let store: Store
beforeEach(() => {
  const session = {
    documentId: 'document',
    document: { nodes: {}, edges: {} },
    runs: [],
    asks: [],
    questions: [],
    plugins: { plugins: [] },
    contributions: { entries: [] },
    preferences: defaultPreferences('1'),
    filmJob: null,
    principal: { scopes: ['view', 'own', 'edit'] },
  }
  store = new Store(session as unknown as Session, { state: 'idle' })
})
afterEach(() => {
  app.shell = undefined
  app.folder = Promise.resolve('/home/me/成片')
  vi.restoreAllMocks()
})
const job = (over: Partial<FilmJob> = {}): FilmJob => ({
  id: 'render',
  kind: 'export',
  cut: '初剪',
  by: { id: 'owner', name: '所有者' },
  state: 'running',
  progress: 0,
  output: { episodeId: 'episode', cutId: 'cut', format: 'mp4', captions: 'none', mark: false },
  ...over,
})
const exportRecord = (): FilmExport => ({
  id: 'render',
  created: 1,
  cutId: 'cut',
  name: '初剪',
  frames: 48,
  fps: 24,
  audio: true,
  black: [{ start: 0, end: 0.3 }],
  video: { asset: asset('v', 'mp4'), kind: 'video', name: '初剪', width: 1920, height: 1080, duration: 2, poster: asset('s', 'png') },
  stills: [0, 1, 2].map((index) => ({
    asset: asset(String(index), 'png'),
    kind: 'image' as const,
    name: ['首帧', '中间帧', '尾帧'][index]!,
  })),
  subtitles: '1\n00:00:00,000 --> 00:00:01,000\n潮水正在上涨\n',
  warnings: [
    { code: 'silence', message: '检测到无声片段', start: 1, end: 1.3 },
    { code: 'black', message: '检测到黑场', start: 0, end: 0.3 },
  ],
})

/** The tips of what the dialog greys. */
const greyed = (page: ReturnType<typeof mount>) =>
  page.tagged('button').flatMap((button) => (button['aria-disabled'] === 'true' ? [button['data-tip']] : []))

it('checks nothing for someone who may only look, and has them ask the owner', async () => {
  store.set({ principal: { ...store.state.principal, scopes: ['view', 'own'] } })
  const checkFilm = vi.spyOn(api, 'checkFilm')
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(checkFilm).not.toHaveBeenCalled()
  expect(page.text()).not.toMatch(/正在检查|预检通过/)
  expect(greyed(page)).toEqual(['仅查看：向所有者申请编辑'])
})

it('says that a check did not go through, not the browser’s words for it, and checks anew on 导出', async () => {
  const checkFilm = vi.spyOn(api, 'checkFilm').mockRejectedValueOnce(new TypeError('Failed to fetch'))
  const exportFilm = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text()).toContain('检查失败，请重试')
  expect(page.text()).not.toContain('Failed to fetch')

  checkFilm.mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  await page.click('导出')
  expect(exportFilm).toHaveBeenCalledOnce()
})

it('blocks export on kernel preflight errors and closes only to locate the real offending item', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({
    durationFrames: 48,
    errors: [{ code: 'missing-media', message: '找不到镜头媒体', item: 'shot' }],
    warnings: [],
  })
  const exportFilm = vi.spyOn(api, 'exportFilm')
  const onClose = vi.fn()
  const onSelect = vi.fn()
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={onClose} onSelect={onSelect} />)
  await page.settle()

  expect(page.text()).toContain('找不到镜头媒体')
  expect(page.text()).not.toContain('预检通过')
  await page.click('导出')
  expect(exportFilm).not.toHaveBeenCalled()
  await page.click('找不到镜头媒体定位')
  expect(onClose).toHaveBeenCalledOnce()
  expect(onSelect).toHaveBeenCalledWith('shot')
})

describe('a check that fails for the machine, not the cut', () => {
  const onClose = vi.fn()
  /** The dialog, whose first check finds `code` and every later one nothing. */
  async function finds(code: FilmIssue['code'], message: string) {
    const checked = { durationFrames: 48, errors: [], warnings: [] }
    vi.spyOn(api, 'checkFilm')
      .mockResolvedValue(checked)
      .mockResolvedValueOnce({ ...checked, errors: [{ code, message }] })
    const page = mount(<ExportDialog store={store} episode={episode()} onClose={onClose} onSelect={vi.fn()} />)
    await page.settle()
    return page
  }
  it('leaves 导出 on offer for a full disk, which is looked at again as it is pressed', async () => {
    const exportFilm = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
    const page = await finds('room', '服务器磁盘空间不足，请所有者腾出空间')
    expect(page.text()).toContain('服务器磁盘空间不足，请所有者腾出空间')
    await page.click('导出')
    expect(exportFilm).toHaveBeenCalledOnce()
  })

  it('greys 导出 while the server is away, and checks again once it is back', async () => {
    store.set({ serverState: { online: false, view: null } })
    const page = await finds('disconnected', '连不上服务器')
    expect(greyed(page)).toEqual(['未连接：连不上服务器'])
    await page.settle(() => store.set({ serverState: { online: true, view: null } }))
    expect(greyed(page)).toEqual([])
    expect(page.text()).toContain('预检通过')
  })

  it('leads the machine’s owner to FFmpeg’s row when there is none', async () => {
    store.set({ principal: { ...store.state.principal, scopes: ['view', 'own', 'edit', 'admin'] } })
    store.set({ backend: { backends: [], models: [], runsOn: {} }, components: [], contributions: { entries: [] } })
    const page = await finds('uninstalled', '没有可用的 FFmpeg')
    expect(greyed(page)).toEqual(['未安装：没有可用的 FFmpeg'])
    await page.click('去引擎与平台')
    expect(onClose).toHaveBeenCalledOnce()
    expect(store.state.place).toEqual({ place: 'engines', section: 'engine', setting: 'ffmpeg', from: CANVAS })
  })

  it('has anyone else ask the owner to install FFmpeg', async () => {
    const page = await finds('uninstalled', '没有可用的 FFmpeg')
    expect(greyed(page)).toEqual(['仅所有者：请所有者安装 FFmpeg', '未安装：没有可用的 FFmpeg'])
  })
})

it('fills the preflight side with current cut media and output details before a file exists', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()

  expect(page.text()).toContain('待导出预检')
  expect(page.text()).toContain('初剪')
  expect(page.text()).toContain('时长0:02画面1音频0字幕不导出')
  expect(page.text()).toContain('预检通过')
  expect(page.tagged('video')).toEqual([])
  expect(page.tagged('img').map((image) => image.src)).toEqual([`assets/${asset('a', 'png')}`])
})

it('previews the graded output canvas at project time and steps only through the selected shots, one decoder at a time', async () => {
  const story = episode()
  const cut = story.cuts[0]!
  const clip = cut.clips[0]!
  cut.clips = ['a', 'b', 'c'].map((id) => ({
    ...clip,
    id,
    source: { asset: asset(id, 'mp4'), kind: 'video' as const, name: id, duration: 2 },
    grade: { ...neutralGrade, exposure: -1 },
    zoom: 1.5,
    panX: -0.5,
    keyframes: [
      { frame: 0, rotation: 0 },
      { frame: 24, rotation: 20 },
    ],
  }))
  const range = { start: 12, end: 96 }
  const check = vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 144, errors: [], warnings: [] })
  const page = mount(<ExportDialog store={store} episode={story} range={range} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  const sources = () => page.tagged('video').map(({ src }) => src)
  expect(page.text()).toContain('预览')
  expect(sources()).toEqual([`assets/${asset('a', 'mp4')}`])
  await page.click('预览下一镜')
  await page.click('预览下一镜')
  expect(sources()).toEqual([`assets/${asset('c', 'mp4')}`])
  await page.fire('change', '平台预设', {}, { value: '1080 × 1920' })
  await page.type('导出范围 入点到出点', '')
  expect(sources()).toEqual([`assets/${asset('a', 'mp4')}`])
  expect(page.styleOf('film-monitor-screen')?.['--film-aspect']).toBe('1080 / 1920')
  expect(page.styleOf('film-monitor-layer')?.transform).toContain('rotate(10deg)')
  expect(page.styleOf('film-monitor-picture')).toMatchObject({ transform: 'scale(1.5)', transformOrigin: '25% 50%' })
  expect(page.tagged('fecolormatrix')[0]?.values?.split(' ')[0]).toBe('0.5')
  const checked = check.mock.calls.length
  await page.click('预览下一镜')
  expect(sources()).toEqual([`assets/${asset('b', 'mp4')}`])
  expect(page.tagged('button').find((b) => b['aria-label'] === '预览下一镜')?.disabled).toBe('')
  await page.click('预览上一镜')
  expect(page.tagged('input').find((input) => input['aria-label'] === '预览帧')?.['aria-valuetext']).toBe('00:00:00:12')
  await page.type('预览帧', '95')
  expect(sources()).toEqual([`assets/${asset('b', 'mp4')}`])
  expect(check.mock.calls.length).toBe(checked)
})

it('previews titles over black, including the credits, but only burns dialogue when requested', async () => {
  const story = episode()
  const cut = story.cuts[0]!
  cut.clips = []
  cut.captions = [
    { id: 'title', lane: 1, start: 0, frames: 24, text: '片头 · 远航' },
    { id: 'line', start: 0, frames: 48, text: '船来了', positions: [{ frame: 0, x: 0.25, y: 0.5 }] },
    { id: 'credits', lane: 1, start: 24, frames: 24, text: '片尾 · 鸣谢' },
  ]
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const props = { store, episode: story, onClose: vi.fn(), onSelect: vi.fn() }
  const page = mount(<ExportDialog {...props} />)
  await page.settle()
  expect(page.tagged('img')).toEqual([])
  expect(page.text()).toContain('片头 · 远航')
  expect(page.text()).toContain('船来了')
  for (const option of ['单独 SRT', '内嵌字幕', '不导出']) {
    await page.type(`字幕 ${option}`, '')
    expect(page.text()).not.toContain('船来了')
    expect(page.text().includes('对白字幕动画仅在烧录时保留')).toBe(option !== '不导出')
    expect(page.text()).toContain('片头 · 远航')
  }
  await page.click('预览下一镜')
  expect(page.text()).toContain('片尾 · 鸣谢')
  expect(page.text()).not.toContain('片头 · 远航')
  page.show(<ExportDialog {...props} episode={{ ...story, cuts: [{ ...cut, muted: ['captions'] }] }} />)
  await page.settle()
  expect(page.text()).not.toContain('片尾 · 鸣谢')
})

it('checks and exports the same portrait interval without changing the project or presenting a rendered preview', async () => {
  const story = episode()
  const cut = story.cuts[0]!
  const source = { asset: asset('b', 'png'), kind: 'image' as const, name: '海面' }
  cut.overlays = [{ ...cut.clips[0]!, name: source.name, id: 'sea', inFrame: 0, source, start: 48, frames: 24, lane: 1 }]
  cut.captions = [
    { id: 'spoken', start: 12, frames: 36, text: '船来了' },
    { id: 'title', start: 48, frames: 24, text: '尾声', lane: 1 },
  ]
  const range = { start: 48, end: 72 }
  const check = vi.spyOn(api, 'checkFilm').mockImplementation(async ({ range }) => ({
    durationFrames: range ? range.end - range.start : 72,
    errors: [],
    warnings: [],
  }))
  const run = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  const page = mount(<ExportDialog store={store} episode={story} range={range} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text()).toContain('时长0:03画面2音频0字幕1烧录文字1')
  await page.type('格式 WebM', '')
  await page.fire('change', '平台预设', {}, { value: '1080 × 1920' })
  expect(page.text()).toContain('画幅已改变')
  await page.type('质量 高质量', '')
  await page.type('导出范围 入点到出点', '')
  expect(page.text()).toContain('时长0:01画面1音频0字幕不导出烧录文字1')
  expect(page.text()).toContain('尾声')
  expect(page.text()).not.toContain('船来了')
  expect(page.tagged('img').map(({ src }) => src)).toEqual([`assets/${source.asset}`])
  expect(page.tagged('video')).toEqual([])
  const last = check.mock.lastCall![0]
  expect(last).toMatchObject({ format: 'mp4', size: { width: 1080, height: 1920 }, quality: 'high', range, captions: 'none' })
  await page.click('导出')
  expect(check).toHaveBeenLastCalledWith(last)
  expect(run).toHaveBeenCalledWith({ ...last, mark: false })
  expect(cut).toMatchObject({ width: 1920, height: 1080, clips: [{ frames: 48 }] })
  await page.type('导出范围 整片', '')
  await page.fire('change', '分辨率', {}, { value: '1280 × 720' })
  expect(check.mock.lastCall![0].range).toBeUndefined()
  expect(check.mock.lastCall![0].size).toEqual({ width: 1280, height: 720 })
})

it('does not silently fall back to exporting the entire cut when the marked range is lost', async () => {
  const story = episode()
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 12, errors: [], warnings: [] })
  const run = vi.spyOn(api, 'exportFilm')
  const props = { store, episode: story, onClose: vi.fn(), onSelect: vi.fn() }
  const page = mount(<ExportDialog {...props} range={{ start: 6, end: 18 }} />)
  await page.settle()
  await page.type('导出范围 入点到出点', '')
  page.show(<ExportDialog {...props} />)
  await page.settle()
  expect(page.text()).toContain('区间已失效')
  expect(page.tagged('img')).toEqual([])
  await page.click('导出')
  expect(run).not.toHaveBeenCalled()
})

it('names the codec beside the format, and warns when old devices may not play it', async () => {
  const warning = '没有可用的 H.264 编码器，将使用 AV1，旧设备可能无法播放'
  vi.spyOn(api, 'checkFilm').mockResolvedValue({
    durationFrames: 48,
    codec: 'AV1',
    errors: [],
    warnings: [{ code: 'encoder', message: warning }],
  })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()

  expect(page.text()).toContain('MP4AV1')
  expect(page.text()).toContain(warning)
})

/** The dialog once the export started in it is under way, and what the kernel tells as it ends with its record in the film. */
async function exporting() {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  const dialog = (exports: FilmExport[]) => (
    <ExportDialog store={store} episode={{ ...episode(), exports }} onClose={vi.fn()} onSelect={vi.fn()} />
  )
  const page = mount(dialog([]))
  await page.settle()
  await page.click('导出')
  await page.settle(() => store.set({ filmJob: job({ progress: 42 }) }))
  const done = async (record = exportRecord()) => {
    page.show(dialog([record]))
    await page.settle(() => store.set({ filmJob: job({ state: 'done', progress: 100 }) }))
  }
  return { page, done }
}

it('shows only a completed kernel export with its real video, inspection frames and downloads', async () => {
  const { page, done } = await exporting()
  expect(api.exportFilm).toHaveBeenCalledOnce()
  expect(page.text()).toContain('42%')
  expect(page.tagged('video')).toEqual([])

  await done()
  expect(page.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('v', 'mp4')}`])
  expect(page.tagged('img').map((image) => image.src)).toEqual([
    `assets/${asset('0', 'png')}`,
    `assets/${asset('1', 'png')}`,
    `assets/${asset('2', 'png')}`,
  ])
  expect(page.text()).toContain('有长静音，请核对0:01.0–0:01.3有黑场，请核对0:00.0–0:00.3')
  expect(page.text()).not.toContain('未检测到黑场')
  expect(page.text()).toContain('刚导出')
  expect(page.said()).toEqual(expect.arrayContaining(['下载视频', '下载 SRT']))
})

it('shows the black frame result alongside the AV1 compatibility warning after export', async () => {
  const { page, done } = await exporting()
  const message = '视频使用 AV1 编码，旧设备可能无法播放'
  await done({ ...exportRecord(), black: [], warnings: [{ code: 'encoder', message }] })
  expect(page.text()).toContain(message)
  expect(page.text()).toContain('未检测到黑场。')
})

it('keeps export records with their own cut until the user chooses one to review', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const first = exportRecord()
  const second: FilmExport = {
    ...exportRecord(),
    id: 'render-2',
    cutId: 'cut-2',
    name: '精剪',
    video: { ...exportRecord().video, asset: asset('w', 'mp4'), name: '精剪' },
  }
  const firstCut = episode()
  firstCut.exports = [first, second]
  const page = mount(<ExportDialog store={store} episode={firstCut} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()

  expect(page.tagged('video')).toEqual([])
  await page.fire('change', '导出记录', {}, { value: first.id })
  expect(page.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('v', 'mp4')}`])
  expect(page.text()).toContain('历史')

  const secondCut: Episode = {
    ...firstCut,
    activeCut: 'cut-2',
    cuts: [...firstCut.cuts, { ...firstCut.cuts[0]!, id: 'cut-2', name: '精剪' }],
  }
  page.show(<ExportDialog store={store} episode={secondCut} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()

  expect(page.tagged('video')).toEqual([])
  await page.fire('change', '导出记录', {}, { value: second.id })
  expect(page.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('w', 'mp4')}`])
})

/** The dialog's AI 标识. */
const mark = (page: ReturnType<typeof mount>) => page.tagged('button').find((button) => button['aria-label'] === 'AI 标识')

it('exports with 「AI 生成」 once AI 标识 is on, which needs no new check of the cut', async () => {
  const check = vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const exportFilm = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  const checked = check.mock.calls.length
  await page.click('AI 标识')
  expect([mark(page)?.['aria-checked'], save.mock.calls, check.mock.calls.length]).toEqual([true, [[{ aiMark: true }]], checked])
  await page.click('导出')
  expect(exportFilm).toHaveBeenCalledWith(expect.objectContaining({ mark: true }))
})

it('shows of an export under way whether it has 「AI 生成」, whatever the next one will have', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  store.set({ filmJob: job({ output: { ...job().output!, mark: true } }) })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(mark(page)).toMatchObject({ 'aria-checked': true, disabled: '' })
})

it('returns from a completed file to the current preflight when export options change', async () => {
  const { page, done } = await exporting()
  await done()
  expect(page.tagged('video')).toHaveLength(1)

  await page.type('字幕 烧录字幕', '')
  await page.settle()
  expect(page.tagged('video')).toEqual([])
  expect(page.text()).toContain('待导出预检')
  expect(page.text()).toContain('字幕0')
})

it.each([
  { kind: 'a split voice line', linked: true, count: 2 },
  { kind: 'independent repetitions', linked: false, count: 3 },
])('shows the exported cue count for $kind', async ({ linked, count }) => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const spoken = episode()
  const cut = spoken.cuts[0]!
  const source = { asset: asset('b', 'wav'), kind: 'audio' as const, name: '对白', duration: 2 }
  cut.sounds = [0, 10].map((start) => ({
    id: `voice-${start}`,
    track: 'dialogue',
    source,
    start,
    inFrame: start,
    frames: 10,
    volume: 1,
    fadeIn: 0,
    fadeOut: 0,
  }))
  cut.captions = [0, 10, 30].map((start) => ({
    id: `line-${start}`,
    text: '船来了',
    ...(linked && start < 20
      ? { soundId: `voice-${start}`, start: [`voice-${start}`, -start] as [string, number], frames: 20 }
      : { start, frames: 10 }),
  }))
  const page = mount(<ExportDialog store={store} episode={spoken} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text()).toContain(`字幕${count}`)
})

it('burns the captions in unless the person chose otherwise for this cut, also once it is opened again', async () => {
  const check = vi.spyOn(api, 'checkFilm').mockReset().mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const spoken = episode()
  spoken.cuts[0]!.captions = [{ id: 'line', start: 0, frames: 10, text: '船来了' }]
  const open = async (of = spoken) => {
    const page = mount(<ExportDialog store={store} episode={of} onClose={vi.fn()} onSelect={vi.fn()} />)
    await page.settle()
    return page
  }
  const page = await open()
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ captions: 'burn' }))
  await page.type('字幕 不导出', '')
  await open()
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ captions: 'none' }))
  await open({ ...spoken, id: 'other' })
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ captions: 'burn' }))
})

it('closes the export dialog with Escape', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const onClose = vi.fn()
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={onClose} onSelect={vi.fn()} />)
  await page.settle()

  // The button pressed last may be gone, so the window hears the key, not the dialog.
  await page.settle(() => keys.forEach((heard) => heard({ key: 'Escape' })))

  expect(onClose).toHaveBeenCalledOnce()
})

it('says why an export failed, and offers it again', async () => {
  const { page } = await exporting()
  await page.settle(() => store.set({ filmJob: job({ state: 'failed', error: '镜头「灯塔」无法读取', detail: 'moov atom not found' }) }))
  expect(page.text()).toContain('导出失败：镜头「灯塔」无法读取')
  await page.click('详情')
  expect(page.text()).toContain('moov atom not found')
  await page.click('导出')
  expect(api.exportFilm).toHaveBeenCalledTimes(2)
})

it.each([
  ['why the last export failed when that was of its cut', {}, true],
  ['nothing of a failure when that was of another cut', { cutId: 'cut-2' }, false],
  ['nothing of a failure when that was of the cut of the same id in another episode', { episodeId: 'episode-2' }, false],
])('says as it opens %s', async (_, of, says) => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const output = { ...job().output!, ...of }
  store.set({ filmJob: job({ state: 'failed', error: '镜头「灯塔」无法读取', output }) })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text().includes('导出失败：镜头「灯塔」无法读取')).toBe(says)
})

it.each([
  ['the person who started it', 'owner', true],
  ['nobody else', 'ann', false],
])('lets an export under way be stopped by %s', async (_, by, stops) => {
  store.set({ filmJob: job({ by: { id: by, name: by } }) })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text()).toContain('正在导出')
  expect(page.said().includes('取消')).toBe(stops)
})

it('saves the film into a folder in the desktop app, and then says where it is and shows it there', async () => {
  const reveal = vi.fn(() => Promise.resolve())
  app.shell = { reveal }
  const { page, done } = await exporting()
  await done()
  const save = vi.spyOn(api, 'saveFilm').mockResolvedValue({ files: 2, bytes: 2048, folder: '/home/me/成片' })
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  await page.click('保存视频')
  await page.settle()
  expect(save).toHaveBeenCalledWith('render', '/home/me/成片')
  expect(page.text()).toContain('/home/me/成片')
  await page.click('在文件夹中显示')
  expect(reveal).toHaveBeenCalledWith('/home/me/成片')
})

it('says that a film was saved, and shows it there, when the dialog was closed as it was copied', async () => {
  const reveal = vi.fn(() => Promise.resolve())
  app.shell = { reveal }
  const { page, done } = await exporting()
  await done()
  const copy = Promise.withResolvers<{ files: number; bytes: number; folder: string }>()
  vi.spyOn(api, 'saveFilm').mockReturnValue(copy.promise)
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  await page.click('保存视频')
  await page.settle(() => page.show(null))
  vi.mocked(toast).mockClear()
  await page.settle(() => copy.resolve({ files: 2, bytes: 2048, folder: '/home/me/成片' }))
  const [text, , action] = vi.mocked(toast).mock.calls[0]!
  expect([text, action?.label, vi.mocked(keep).mock.calls]).toEqual(['已保存「初剪」', '在文件夹中显示', [[1]]])
  action!.run()
  expect(reveal).toHaveBeenCalledWith('/home/me/成片')
})

it('reports a title that cannot be drawn even when subtitle export is off', async () => {
  const story = episode()
  story.cuts[0]!.captions = [{ id: 'title', start: 0, frames: 24, text: '潮声', lane: 1 }]
  vi.spyOn(api, 'checkFilm').mockResolvedValue({
    durationFrames: 48,
    errors: [{ code: 'caption-font', message: '缺少文字字体' }],
    warnings: [],
  })
  const page = mount(<ExportDialog store={store} episode={story} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(page.text()).toContain('缺少文字字体')
  expect(page.text()).not.toContain('正在检查')
})

it('embeds the captions where they cannot be burnt in, unless the person asks for that', async () => {
  const check = vi.spyOn(api, 'checkFilm').mockReset()
  const message = '当前 FFmpeg 不支持烧录字幕，请改用「内嵌字幕」或「单独 SRT」'
  check.mockImplementation(async ({ captions }) => ({
    durationFrames: 48,
    errors: captions === 'burn' ? [{ code: 'caption-burn', message }] : [],
    warnings: [],
  }))
  const spoken = { ...episode(), id: 'unburnt' }
  spoken.cuts[0]!.captions = [{ id: 'line', start: 0, frames: 10, text: '船来了' }]
  const page = mount(<ExportDialog store={store} episode={spoken} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  expect(check).toHaveBeenLastCalledWith(expect.objectContaining({ captions: 'embedded' }))
  expect(page.text()).toContain('预检通过')
  await page.type('字幕 烧录字幕', '')
  await page.settle()
  expect(page.text()).toContain(message)
})

const ready = { durationFrames: 48, errors: [], warnings: [] }
const report = { files: 1, bytes: 2_000_000, errors: [], warnings: [], missing: [] }

function savedDocument(story: Episode) {
  const empty = readFilm({}).film
  const records = filmEdit(empty, { ...empty, episodes: [story] }, {}, 1)
  return {
    nodes: Object.fromEntries(
      records.put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }]),
    ),
    edges: {},
  }
}

const warningSpan = '00:00:00:07–00:00:01:07'

function inspectHistory() {
  const story = episode()
  story.cuts[0]!.clips[0]!.frames = 144
  const record: FilmExport = {
    ...exportRecord(),
    id: 'earlier',
    range: { start: 96, end: 144 },
    black: [],
    video: { ...exportRecord().video, asset: asset('b', 'mp4'), poster: asset('c', 'png') },
    warnings: [
      { code: 'black-border', message: '疑似持续黑边', start: 7 / 24, end: 31 / 24 },
      { code: 'subject-crop', message: '可能裁掉主体', start: 0, end: 1 },
      { code: 'caption-cover', message: '字幕可能遮挡主体', start: 1, end: 2 },
      { code: 'visual-unchecked', message: '部分画面未能检查' },
    ],
  }
  story.exports = [{ ...record, id: 'latest', created: 2, video: { ...record.video, asset: asset('d', 'mp4') } }, record]
  store.set({
    workspace: 'edit',
    doc: savedDocument(story),
    rev: 7,
    agent: {
      providers: [
        { id: 'sea', name: '海风', auth: ['api_key'], loggedIn: 'api_key', billing: 'metered', latest: 'eye', models: ['eye', 'other'] },
      ],
      running: [],
      receipts: [],
    },
    agentDraft: '私密草稿',
    exportDialog: { record },
  })
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'review' })
  const page = mount(<ExportRecord store={store} />)
  return { record, story, page, prompt }
}

const markBorder = `标为创作意图：疑似持续黑边 ${warningSpan}`
const undoBorder = `撤销创作意图标记：疑似持续黑边 ${warningSpan}`
const cutPoint = { frame: 103, reason: '请确认明暗变化', intentKey: 'light-cut' }
const markPoint = '标为创作意图：第 104 帧：请确认明暗变化 00:00:00:07'

it('seeks the first unresolved point on reopening, keeping a confirmed cut reversible and an unkeyed risk read-only', async () => {
  const { page, record, prompt } = inspectHistory()
  const reviewPoints = [cutPoint, { frame: 120, reason: '请核对字幕位置' }]
  await page.settle(() => store.set({ exportDialog: null }))
  await page.settle(() =>
    store.set({ agent: { ...store.state.agent!, exportIntents: [cutPoint.intentKey] }, exportDialog: { record, reviewPoints } }),
  )
  let position: (() => number) | undefined
  await page.fire(
    'loadedmetadata',
    '已导出成片',
    {},
    {
      pause(this: HTMLVideoElement) {
        position = () => this.currentTime
      },
    },
  )
  expect(position?.()).toBe(1)
  expect(page.said().filter((name) => name.includes('创作意图') && name.includes('帧'))).toEqual([
    '撤销创作意图标记：第 104 帧：请确认明暗变化 00:00:00:07',
  ])
  expect(page.text()).toContain('第 121 帧：请核对字幕位置')
  await page.click('定位成片 00:00:00:07')
  expect(position?.()).toBe(7 / 24)
  expect(prompt).not.toHaveBeenCalled()
})

it('keeps a pending intent exclusive across two records of the same output and respects a newer channel decision', async () => {
  const { page, story, record } = inspectHistory()
  const identical = { ...record, id: 'again' }
  const key = exportIntentKey(story.id, record, record.warnings![0]!)!
  await page.settle(() => store.set({ doc: savedDocument({ ...story, exports: [record, identical] }) }))
  const answer = Promise.withResolvers<void>()
  const decide = vi.spyOn(api, 'agentExportDecision').mockReturnValue(answer.promise)
  await page.click(markBorder)
  expect(page.text()).toContain('保存中')
  await page.settle(() => store.set({ exportDialog: { record: identical } }))
  await page.click(markBorder)
  await page.settle(() => store.set({ agent: { ...store.state.agent!, exportIntents: [key] } }))
  expect(page.said()).toContain(undoBorder)
  await page.click(undoBorder)
  expect(decide).toHaveBeenCalledOnce()
  await page.settle(() => store.set({ agent: { ...store.state.agent!, exportIntents: [] } }))
  await page.settle(() => answer.resolve())
  expect(page.said()).toContain(markBorder)
  expect(page.said()).not.toContain(undoBorder)
})

it('exposes every interval of a legacy export even when only the first six fit', async () => {
  const { page, story, record } = inspectHistory()
  const black = Array.from({ length: 7 }, (_, i) => ({ start: i / 4, end: i / 4 + 0.125 }))
  const legacy = { ...record, warnings: [], black }
  await page.settle(() => store.set({ doc: savedDocument({ ...story, exports: [legacy] }), exportDialog: { record: legacy } }))
  await page.click('展开另外 1 段黑场')
  expect(page.said().filter((name) => name.startsWith('标为创作意图：黑场'))).toHaveLength(7)
  expect(page.said()).toContain('定位成片 0:01.5–0:01.625')
})

it('keeps the measurement and offers a retry when saving an intent fails', async () => {
  const { page, prompt } = inspectHistory()
  vi.spyOn(api, 'agentExportDecision').mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(undefined)
  await page.click(markBorder)
  expect(page.text()).toContain('未能保存创作意图，请重试')
  expect(page.said()).not.toContain(undoBorder)
  await page.click(markBorder)
  expect(page.text()).not.toContain('未能保存创作意图')
  expect(page.said()).toContain(undoBorder)
  expect(page.said()).toContain(`定位成片 ${warningSpan}`)
  expect(page.text()).toContain('部分画面未能检查')
  expect(prompt).not.toHaveBeenCalled()
})

it.each(['owner', 'editor', 'project', 'account', 'record', 'workspace', 'connection'])(
  'leaves evidence available but refuses an intent after a change of %s',
  async (change) => {
    const { page, story, record, prompt } = inspectHistory()
    await page.settle(() => store.set({ exportDialog: { record, reviewPoints: [cutPoint] } }))
    const decide = vi.spyOn(api, 'agentExportDecision')
    expect(page.said()).toContain(markBorder)
    expect(page.said()).toContain(markPoint)
    await page.settle(() => {
      const { principal } = store.state
      if (change === 'owner') store.set({ principal: { ...principal, scopes: ['view', 'edit'] } })
      if (change === 'editor') store.set({ principal: { ...principal, scopes: ['view', 'own'] } })
      if (change === 'project') store.set({ documentId: 'other' })
      if (change === 'account') store.set({ principal: { ...principal, account: 'other' } })
      if (change === 'record') store.set({ doc: savedDocument({ ...story, exports: [{ ...record, warnings: [] }] }), rev: 8 })
      if (change === 'workspace') store.set({ workspace: 'script' })
      if (change === 'connection') store.set({ online: false })
    })
    await page.click(markBorder)
    await page.click(markPoint)
    expect(decide).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(page.said()).toContain(`定位成片 ${warningSpan}`)
    expect(page.said()).toContain('定位成片 00:00:00:07')
  },
)

it('seeks the actual historical file in its own timebase, without involving the agent', async () => {
  const { page, prompt } = inspectHistory()
  let position: (() => number) | undefined
  await page.fire(
    'loadedmetadata',
    '已导出成片',
    {},
    {
      pause(this: HTMLVideoElement) {
        position = () => this.currentTime
      },
    },
  )
  expect(page.text()).toContain('本地估算')
  expect(page.text()).toContain('部分画面未能检查')
  expect(page.text()).toContain('未检测到黑场。')
  expect(page.text()).not.toContain('验收通过')
  expect(page.said()).toContain('定位成片 00:00:00:00–00:00:01:00')
  expect(page.said()).toContain('定位成片 00:00:01:00–00:00:02:00')
  await page.click(`定位成片 ${warningSpan}`)
  expect(position?.()).toBe(7 / 24)
  expect(page.focused()).toBe('已导出成片')
  expect(page.tagged('video')[0]?.src).toBe(`assets/${asset('b', 'mp4')}`)
  await page.click(`小派看这段 ${warningSpan}`)
  expect(page.focused()).toBe('确认验片请求')
  await page.click('取消')
  expect(page.focused()).toBe(`小派看这段 ${warningSpan}`)
  expect(page.text()).toContain('疑似持续黑边')
  expect(prompt).not.toHaveBeenCalled()
})

it.each([
  ['小派看画面', {}],
  [`小派看这段 ${warningSpan}`, { range: { start: 103, end: 127 } }],
] as const)(
  'confirms a text-only request for the exact saved export via %s, with stills awaiting separate approval',
  async (button, scope) => {
    const { page, prompt } = inspectHistory()
    await page.click(button)
    expect(page.text()).toContain('海风 · eye')
    expect(page.text()).toContain('按模型用量计费')
    expect(page.text()).toContain('另行同意')
    expect(prompt).not.toHaveBeenCalled()
    await page.click('发送验片请求')
    expect(prompt).toHaveBeenCalledOnce()
    const text = prompt.mock.calls[0]![0]
    expect(text).toContain('audit_cut')
    expect(text).not.toMatch(/私密草稿|疑似持续黑边|\.png|\.mp4|潮水正在上涨|data:/)
    expect(JSON.parse(text.split('\n').at(-1)!)).toEqual({
      documentId: 'document',
      rev: 7,
      episodeId: 'episode',
      cutId: 'cut',
      exportId: 'earlier',
      includeStills: true,
      ...scope,
    })
    expect(store.state).toMatchObject({
      agentDraft: '私密草稿',
      agentPrompts: [{ turn: 'review', text }],
      openAgent: true,
      exportDialog: null,
    })
  },
)

it('reopens the exact inspected record from the conversation even when a newer export exists', async () => {
  vi.spyOn(api, 'agentRecoveries').mockResolvedValue([])
  const { page, record } = inspectHistory()
  await page.settle(() =>
    store.set({
      exportDialog: null,
      agentPrompts: [{ turn: 'review', text: '验片' }],
      talk: [
        {
          turn: 'review',
          at: 1,
          parts: [
            { is: 'asked', text: '验片' },
            { is: 'said', text: '已完成。' },
          ],
          ended: { at: 2, outcome: 'unverified', exportId: record.id, message: '黑边仍需复核' },
        },
      ],
      agent: {
        ...store.state.agent!,
        receipts: [
          {
            turn: 'review',
            client,
            label: '验片',
            at: 1,
            outcome: 'unverified',
            exportId: record.id,
            message: '黑边仍需复核',
            reply: '已完成。',
            total: [],
            entries: [],
            counts: { changed: 0, created: 0, generated: 0 },
            wrote: false,
          },
        ],
      },
    }),
  )
  page.show(
    <>
      <PromptLine store={store} open close={vi.fn()} covered={false} field={createRef()} />
      <ExportRecord store={store} />
    </>,
  )
  expect(page.text()).toContain('黑边仍需复核')
  expect(page.text()).toContain('已完成。')
  await page.settle(() => store.set({ workspace: 'script' }))
  await page.click('处理验片问题')
  expect(store.state).toMatchObject({ workspace: 'edit', opened: { episode: 'episode', cuts: { episode: 'cut' } }, openAgent: true })
  await page.click('查看成片')
  expect(page.tagged('video')[0]?.src).toBe(`assets/${record.video.asset}`)
  expect(page.text()).toContain(warningSpan)
})

it.each(['owner', 'model', 'film', 'record'])('does not send an export review after the %s changes', async (change) => {
  const { page, prompt, story } = inspectHistory()
  await page.click('小派看画面')
  expect(page.said()).toContain('发送验片请求')
  await page.settle(() => {
    if (change === 'owner') store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] } })
    if (change === 'film') store.set({ rev: 8, doc: savedDocument({ ...story, name: '改名' }) })
    if (change === 'record') store.set({ doc: savedDocument({ ...story, exports: story.exports.slice(0, 1) }) })
    if (change === 'model') {
      const { preferences } = store.state
      store.set({ preferences: { ...preferences, agent: { ...preferences.agent, provider: 'sea', model: 'other' } } })
    }
  })
  await page.click('发送验片请求')
  expect(prompt).not.toHaveBeenCalled()
  expect(page.text()).toContain('疑似持续黑边')
})

it('sends an export review that a picture finished on the canvas meanwhile has nothing to do with', async () => {
  const { page, prompt } = inspectHistory()
  await page.click('小派看画面')
  await page.settle(() => store.set({ rev: 8 }))
  await page.click('发送验片请求')
  expect(prompt).toHaveBeenCalledOnce()
})

it('drops the consent when the inspection closes before saving finishes', async () => {
  const { page, prompt } = inspectHistory()
  const save = Promise.withResolvers<boolean>()
  const forget = register({ left: () => '正在保存', save: () => save.promise })
  try {
    await page.click('小派看画面')
    await page.click('发送验片请求')
    expect(store.state.agentSending).not.toBeNull()
    await page.click('关闭')
    await page.settle(() => save.resolve(true))
    expect(store.state.agentSending).toBeNull()
    expect(prompt).not.toHaveBeenCalled()
  } finally {
    forget()
  }
})

async function delivery(story = episode()) {
  store.set({ doc: savedDocument(story), rev: 7, backend: { backends: [], models: [], runsOn: {} } })
  const check = vi.spyOn(api, 'checkFilm').mockResolvedValue(ready)
  const dialog = <ExportDialog store={store} episode={story} onClose={vi.fn()} onSelect={vi.fn()} />
  const page = mount(dialog)
  await page.settle()
  check.mockClear()
  return { page, dialog, check }
}

it('marks and undoes only the final black interval of the selected file without pausing playback or sending a prompt', async () => {
  const story = episode()
  const file = exportRecord()
  const fade = { code: 'black' as const, message: '检测到黑场', start: 1.75, end: 2 }
  const record: FilmExport = {
    ...file,
    video: { ...file.video, asset: asset('b', 'mp4'), poster: asset('c', 'png') },
    black: [
      { start: 0, end: 0.25 },
      { start: fade.start, end: fade.end },
    ],
    warnings: [
      fade,
      { code: 'silence', message: '检测到长静音', start: 1, end: 2 },
      { code: 'duration-drift', message: '时长不符', start: 0, end: 2 },
      { code: 'visual-unchecked', message: '画面未能检查', start: 1, end: 2 },
    ],
  }
  story.exports = [record, { ...record, id: 'other', video: { ...record.video, asset: asset('a', 'mp4') } }]
  store.set({ workspace: 'edit', agent: { providers: [], receipts: [], running: [] }, agentDraft: '保留草稿' })
  const prompt = vi.spyOn(api, 'agentPrompt')
  const decide = vi.spyOn(api, 'agentExportDecision').mockResolvedValue(undefined)
  const { page, check } = await delivery(story)
  const select = (value: string) => page.fire('change', '导出记录', {}, { value })
  await select(record.id)
  const pause = vi.fn()
  await page.fire('loadedmetadata', '已导出成片', {}, { pause })
  const actions = () => page.said().filter((name) => name.includes('创作意图'))
  const first = '标为创作意图：黑场 0:00.0–0:00.25'
  const quiet = '标为创作意图：长静音 0:01.0–0:02.0'
  const mark = '标为创作意图：黑场 0:01.75–0:02.0'
  const undo = '撤销创作意图标记：黑场 0:01.75–0:02.0'
  expect(actions()).toEqual([quiet, first, mark])
  expect(page.text()).toContain('保留检测结果')
  await page.click(mark)
  const target = { documentId: 'document', rev: 7, episodeId: story.id, exportId: record.id, key: exportIntentKey(story.id, record, fade) }
  expect(decide).toHaveBeenCalledExactlyOnceWith({ ...target, intentional: true })
  expect(actions()).toEqual([quiet, first, undo])
  expect(page.text()).toContain('时长不符')
  expect(page.text()).toContain('画面未能检查')
  expect(pause).not.toHaveBeenCalled()
  await page.click('定位成片 0:01.75–0:02.0')
  expect(pause).toHaveBeenCalledOnce()
  await select('other')
  expect(actions()).toEqual([quiet, first, mark])
  await select(record.id)
  await page.click(undo)
  expect(decide).toHaveBeenLastCalledWith({ ...target, intentional: false })
  expect(actions()).toEqual([quiet, first, mark])
  expect(store.state.agentDraft).toBe('保留草稿')
  expect(prompt).not.toHaveBeenCalled()
  expect(check).not.toHaveBeenCalled()
})

it('discloses full originals, reports both OTIO limitations and errors, and lets the user locate missing originals', async () => {
  const missing = [asset('a', 'png')]
  const handoff = vi.spyOn(api, 'handoffFilm')
  const inspect = vi.spyOn(api, 'checkHandoff').mockResolvedValue({
    ...report,
    missing,
    warnings: ['外部软件无法还原遮罩'],
    errors: ['原片已丢失'],
  })
  const { page } = await delivery()
  await page.click('交接包')
  expect(page.text()).toContain('未剪入成片的内容也会交付')
  expect(page.text()).toContain('外部软件无法还原遮罩')
  expect(page.text()).toContain('原片已丢失')
  await page.click('下载 ZIP')
  expect(handoff).not.toHaveBeenCalled()
  await page.click('重连缺失素材（1）')
  expect(inspect.mock.lastCall![0].options).toEqual({ project: true })
  expect(page.text()).toContain('本版缺失 1')
  expect(page.text()).toContain('灯塔')
})

it('saves the chosen files and stems as a ZIP only for the checked cut and revision, even after an out-of-order check', async () => {
  const reveal = vi.fn(() => Promise.resolve())
  app.shell = { reveal }
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const first = Promise.withResolvers<typeof report>()
  const inspect = vi.spyOn(api, 'checkHandoff').mockReturnValueOnce(first.promise).mockResolvedValue(report)
  const path = '/home/me/成片/初剪.zip'
  const pack = vi.spyOn(api, 'handoffFilm').mockResolvedValue({ name: '初剪.zip', path })
  const story = episode()
  const { page } = await delivery(story)
  await page.click('交接包')
  await page.click('保存 ZIP')
  expect(pack).not.toHaveBeenCalled()
  await page.type('交接内容 可编辑工程 · .picreation', '')
  await page.type('交接内容 对白字幕 · SRT', '')
  await page.type('交接内容 参考成片 · MP4', '')
  await page.type('分轨音频 · WAV 配乐', '')
  await page.settle(() => store.set({ rev: 8, doc: savedDocument({ ...story, name: '改名' }) }))
  await page.settle(() => first.resolve({ ...report, bytes: 0 }))
  expect(page.text()).toContain('2 MB')
  const request = {
    documentId: 'document',
    rev: 8,
    episodeId: story.id,
    cut: story.cuts[0],
    options: {
      otio: true,
      project: true,
      subtitles: true,
      reference: true,
      stems: ['music'],
    },
  }
  expect(inspect).toHaveBeenLastCalledWith(request)
  await page.click('保存 ZIP')
  expect(pack).toHaveBeenCalledWith({ ...request, folder: '/home/me/成片' }, expect.any(String))
  expect(page.text()).toContain(path)
  await page.click('在文件夹中显示')
  expect(reveal).toHaveBeenCalledWith(path)
})

it('packs nothing where the cut came to differ from the one checked while the folder was chosen', async () => {
  const folder = Promise.withResolvers<string>()
  app.shell = {}
  app.folder = folder.promise
  const inspect = vi.spyOn(api, 'checkHandoff').mockResolvedValue(report)
  const pack = vi.spyOn(api, 'handoffFilm')
  const story = episode()
  const { page } = await delivery(story)
  await page.click('交接包')
  await page.click('保存 ZIP')
  await page.settle(() => store.set({ rev: 8, doc: savedDocument({ ...story, name: '改名' }) }))
  await page.settle(() => folder.resolve('/home/me/成片'))
  expect(pack).not.toHaveBeenCalled()
  expect(page.text()).toContain('剪辑已变更，请核对后重新打包')
  expect(inspect).toHaveBeenLastCalledWith(expect.objectContaining({ rev: 8 }))
})

it('downloads a prepared ZIP in the browser without sending a local path or claiming the file was saved', async () => {
  vi.spyOn(api, 'checkHandoff').mockResolvedValue(report)
  const pack = vi.spyOn(api, 'handoffFilm').mockResolvedValue({ name: '初剪.zip', download: 'download/one' })
  const download = vi.spyOn(act, 'download').mockImplementation(() => undefined)
  const { page } = await delivery()
  await page.click('交接包')
  await page.click('下载 ZIP')
  expect(pack.mock.calls[0]![0]).not.toHaveProperty('folder')
  expect(download).toHaveBeenCalledWith('download/one', '初剪.zip')
  expect(page.text()).not.toContain('已保存')
})

it('checks the distinct versions, sizes and qualities, then runs them one at a time across closing and reopening the dialog', async () => {
  const story = episode()
  story.cuts.push({ ...story.cuts[0]!, id: 'english', language: 'en', name: '译制' })
  const before = structuredClone(story)
  const { page, dialog, check } = await delivery(story)
  let n = 0
  const start = vi.spyOn(api, 'exportFilm').mockImplementation(async () => job({ id: String(++n) }))
  await page.click('批量导出')
  await page.type('版本与语言 译制 · en', '')
  await page.type('平台与分辨率 B 站 / YouTube · 16:9', '')
  await page.type('平台与分辨率 抖音 / 视频号 · 9:16', '')
  await page.type('质量 高质量', '')
  await page.click('批量预检')
  expect(check).toHaveBeenCalledTimes(8)
  expect(start).not.toHaveBeenCalled()
  await page.click('开始批量导出')
  await page.settle(() => store.set({ filmJob: job({ id: '1', state: 'queued' }) }))
  expect(start).toHaveBeenCalledOnce()
  page.show(null)
  const finish = (i: number) =>
    page.settle(() => store.set({ filmJob: job({ id: String(i), state: 'done' }), rev: 7 + i, doc: savedDocument(story) }))
  await finish(1)
  page.show(dialog)
  expect(page.text()).toContain('已完成 1 / 8')
  expect(start).toHaveBeenCalledTimes(2)
  for (let i = 2; i <= 8; i++) {
    await finish(i)
    expect(start).toHaveBeenCalledTimes(Math.min(i + 1, 8))
  }
  expect(start.mock.lastCall![0]).toMatchObject({
    cut: story.cuts[1],
    quality: 'high',
    size: { width: 1080, height: 1920 },
    name: expect.stringContaining('译制-en-1080×1920-高质量'),
  })
  expect(page.text()).toContain('批量导出完成')
  expect(story).toEqual(before)
})

it('stops the whole batch even when cancellation precedes the first job id', async () => {
  const { page } = await delivery()
  const first = Promise.withResolvers<FilmJob>()
  const start = vi.spyOn(api, 'exportFilm').mockReturnValue(first.promise)
  const stop = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  await page.click('批量导出')
  await page.type('质量 草稿', '')
  await page.click('批量预检')
  await page.click('开始批量导出')
  await page.click('取消批量导出')
  await page.settle(() => first.resolve(job()))
  expect(stop).toHaveBeenCalledWith('render')
  await page.settle(() => store.set({ filmJob: job({ state: 'cancelled' }) }))
  expect(start).toHaveBeenCalledOnce()
  expect(page.text()).toContain('已取消')
})

it('does not send a later batch output after its edit changed during a previous render', async () => {
  const story = episode()
  const { page } = await delivery(story)
  const start = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  await page.click('批量导出')
  await page.type('质量 草稿', '')
  await page.click('批量预检')
  await page.click('开始批量导出')
  const changed = savedDocument({ ...story, cuts: [{ ...story.cuts[0]!, width: 1280 }] })
  await page.settle(() => store.set({ filmJob: job({ state: 'done' }), doc: changed, rev: 9 }))
  expect(start).toHaveBeenCalledOnce()
  expect(page.text()).toContain('已变更，请重新预检')
})

it.each([
  ['composition', '正在输入'],
  ['pending text', '正在保存'],
  ['conflict', '两边都改了'],
])('stops before the next version with %s even after closing the dialog', async (change, reason) => {
  vi.useFakeTimers()
  try {
    const story = episode()
    const version = (text: string) => ({
      ...story.cuts[0]!,
      id: 'next',
      name: '预告',
      captions: [{ id: 'title', start: 0, frames: 12, text }],
    })
    story.cuts.push(version('灯塔'))
    const { page, dialog } = await delivery(story)
    const start = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
    await page.click('批量导出')
    await page.type('版本与语言 预告', '')
    await page.click('批量预检')
    await page.click('开始批量导出')
    page.show(null)
    const changed = (text: string) => ({ ...story, cuts: [story.cuts[0]!, version(text)] })
    if (change === 'composition') await page.tell('compositionstart', { target: { isConnected: true } })
    else {
      await changeFilm(store, (film) => ({ ...film, episodes: [changed('落日')] }))
      if (change === 'conflict') store.set({ doc: savedDocument(changed('潮汐')), rev: 8 })
    }
    await page.settle(() => store.set({ filmJob: job({ state: 'done' }) }))
    expect(toast).toHaveBeenCalledWith(expect.stringContaining(reason))
    page.show(dialog)
    await page.click('批量导出')
    expect(page.text()).toContain('批量导出已停止 · 已完成 1 / 2')
    expect(page.text()).toContain(reason)
    expect(page.text()).toContain('重新预检')
    expect(start).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('checks even the first saved cut against the version shown at preflight', async () => {
  const story = episode()
  const { page } = await delivery(story)
  const start = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  await page.click('批量导出')
  await page.click('批量预检')
  await page.settle(() => store.set({ doc: savedDocument({ ...story, cuts: [{ ...story.cuts[0]!, width: 1280 }] }) }))
  await page.click('开始批量导出')
  expect(start).not.toHaveBeenCalled()
  expect(page.text()).toContain('已变更，请重新预检')
})

it.each(['lost reply', 'missing job', 'reconnect'])('does not resend or advance an uncertain batch after a %s', async (change) => {
  const { page, dialog } = await delivery()
  const first = Promise.withResolvers<FilmJob>()
  const start = vi.spyOn(api, 'exportFilm').mockReturnValue(first.promise)
  await page.click('批量导出')
  await page.type('质量 草稿', '')
  await page.click('批量预检')
  await page.click('开始批量导出')
  page.show(null)
  if (change === 'lost reply') first.reject(new TypeError('Failed to fetch'))
  else {
    await page.settle(() => {
      store.set({ filmJob: job() })
      first.resolve(job())
    })
    if (change === 'missing job') store.set({ filmJob: null })
    else {
      store.set({ online: false })
      store.set({ online: true })
    }
  }
  await page.settle(() => store.set({ filmJob: job({ state: 'done' }) }))
  page.show(dialog)
  await page.click('批量导出')
  expect(page.text()).toContain('核对导出记录')
  expect(page.text()).toContain('已完成 0 / 2')
  expect(start).toHaveBeenCalledOnce()
})

it('does not start any output when a later size fails preflight, and shows non-blocking findings too', async () => {
  const { page, check } = await delivery()
  const start = vi.spyOn(api, 'exportFilm')
  check
    .mockResolvedValueOnce({ ...ready, warnings: [{ code: 'caption-review', message: '字幕待复核' }] })
    .mockResolvedValueOnce({ ...ready, errors: [{ code: 'encoder', message: '变换后的画面过大' }] })
  await page.click('批量导出')
  await page.type('平台与分辨率 抖音 / 视频号 · 9:16', '')
  await page.click('批量预检')
  expect(page.text()).toContain('字幕待复核')
  expect(page.text()).toContain('变换后的画面过大')
  expect(page.said()).not.toContain('开始批量导出')
  expect(start).not.toHaveBeenCalled()
})

it('saves only finished records and stops before copying the next file', async () => {
  app.shell = {}
  const { page } = await delivery()
  const first = Promise.withResolvers<{ files: number; bytes: number; folder: string }>()
  const copy = vi.spyOn(api, 'saveFilm').mockReturnValue(first.promise)
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  vi.spyOn(api, 'exportFilm')
    .mockResolvedValueOnce(job({ id: 'one' }))
    .mockResolvedValueOnce(job({ id: 'two' }))
  await page.click('批量导出')
  await page.type('质量 草稿', '')
  await page.click('批量预检')
  await page.click('开始批量导出')
  for (const id of ['one', 'two']) await page.settle(() => store.set({ filmJob: job({ state: 'done', id }) }))
  await page.click('保存全部成片')
  await page.click('停止保存剩余成片')
  await page.settle(() => first.resolve({ files: 2, bytes: 3000, folder: '/home/me/成片' }))
  expect(copy).toHaveBeenCalledExactlyOnceWith('one', '/home/me/成片')
  expect(page.text()).toContain('已保存 2 个文件')
})

it('can cancel a handoff by its own id and never starts a download after cancellation', async () => {
  const { page } = await delivery()
  vi.spyOn(api, 'checkHandoff').mockResolvedValue(report)
  const waiting = Promise.withResolvers<{ name: string; download: string }>()
  const pack = vi.spyOn(api, 'handoffFilm').mockReturnValue(waiting.promise)
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const download = vi.spyOn(act, 'download')
  await page.click('交接包')
  await page.click('下载 ZIP')
  const id = pack.mock.lastCall![1]
  const task = job({ kind: 'handoff', id, progress: 18, output: undefined })
  await page.settle(() => store.set({ filmJob: task }))
  expect(page.text()).toContain('18%')
  await page.click('取消打包')
  expect(cancel).toHaveBeenCalledWith(id)
  await page.settle(() => {
    store.set({ filmJob: { ...task, state: 'cancelled' } })
    waiting.reject(new Error('已取消'))
  })
  expect(page.text()).toContain('已取消打包')
  expect(download).not.toHaveBeenCalled()
})

it('lets an ordinary export take priority over another person’s cache without granting manual cancellation', async () => {
  store.set({ filmJob: job({ kind: 'cache', output: undefined, by: { id: 'other', name: '他人' } }) })
  const { page } = await delivery()
  const start = vi.spyOn(api, 'exportFilm').mockResolvedValue(job())
  expect(page.text()).toContain('导出时会停止')
  expect(page.said()).not.toContain('停止缓存')
  await page.click('导出')
  expect(start).toHaveBeenCalledOnce()
})
