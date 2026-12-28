import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@picreation/kernel/shared/api'
import { emptyEpisode, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { FilmIssue, FilmJob } from '@picreation/kernel/shared/filmExport'
import { Store } from '../store'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { CANVAS } from '../places/places'
import { keep, toast } from '../toast'
import { ExportDialog } from './ExportDialog'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(() => 1), keep: vi.fn() }))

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
const app = vi.hoisted(() => ({ shell: undefined as object | undefined }))
vi.mock(import('../shell'), async (original) => {
  const real = await original()
  return {
    ...real,
    get shell() {
      return app.shell as typeof real.shell
    },
    pickPath: () => Promise.resolve('/home/me/成片'),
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
    preferences: { aiMark: false },
    filmJob: null,
    principal: { scopes: ['view', 'own', 'edit'] },
  }
  store = new Store(session as unknown as Session, { state: 'idle' })
})
afterEach(() => {
  app.shell = undefined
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
  const done = async () => {
    page.show(dialog([exportRecord()]))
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
  expect(page.text()).toContain('刚导出')
  expect(page.said()).toEqual(expect.arrayContaining(['下载视频', '下载 SRT']))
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
