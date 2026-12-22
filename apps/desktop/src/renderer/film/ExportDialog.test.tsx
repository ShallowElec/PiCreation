import { expect, it, vi } from 'vitest'
import { emptyEpisode, type Episode, type FilmExport } from '@picreation/kernel/shared/film'
import type { Store } from '../store'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { ExportDialog } from './ExportDialog'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
const store = { state: { documentId: 'document', principal: { scopes: ['view', 'own', 'edit'] } } } as Store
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
  warnings: [{ code: 'silence', message: '检测到无声片段', start: 1, end: 1.3 }],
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
  await page.click('找不到镜头媒体 · 定位')
  expect(onClose).toHaveBeenCalledOnce()
  expect(onSelect).toHaveBeenCalledWith('shot')
})

it('fills the preflight side with current cut media and output details before a file exists', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()

  expect(page.text()).toContain('待导出预检')
  expect(page.text()).toContain('初剪')
  expect(page.text()).toContain('0:02 · 1 个画面 · 0 段音频 · 不导出字幕')
  expect(page.text()).toContain('预检通过')
  expect(page.tagged('video')).toEqual([])
  expect(page.tagged('img').map((image) => image.src)).toEqual([`assets/${asset('a', 'png')}`])
})

it('names the codec beside the format, and warns when old devices may not play it', async () => {
  const warning = '本机没有 H.264 编码器，将使用 AV1，旧设备可能无法播放'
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

it('shows only a completed kernel export with its real video, inspection frames and downloads', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  vi.spyOn(api, 'exportFilm').mockResolvedValue(exportRecord())
  vi.spyOn(api, 'on').mockReturnValue(vi.fn())
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  await page.click('导出')
  await page.settle()

  expect(api.exportFilm).toHaveBeenCalledOnce()
  expect(page.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('v', 'mp4')}`])
  expect(page.tagged('img').map((image) => image.src)).toEqual([
    `assets/${asset('0', 'png')}`,
    `assets/${asset('1', 'png')}`,
    `assets/${asset('2', 'png')}`,
  ])
  expect(page.text()).toContain('检测到 1 段黑场，请核对。')
  expect(page.text()).toContain('检测到无声片段')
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

it('returns from a completed file to the current preflight when export options change', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  vi.spyOn(api, 'exportFilm').mockResolvedValue(exportRecord())
  vi.spyOn(api, 'on').mockReturnValue(vi.fn())
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={vi.fn()} onSelect={vi.fn()} />)
  await page.settle()
  await page.click('导出')
  await page.settle()
  expect(page.tagged('video')).toHaveLength(1)

  await page.type('字幕 烧录字幕', '')
  await page.settle()
  expect(page.tagged('video')).toEqual([])
  expect(page.text()).toContain('待导出预检')
  expect(page.text()).toContain('烧录 0 段')
})

it('closes the export dialog with Escape', async () => {
  vi.spyOn(api, 'checkFilm').mockResolvedValue({ durationFrames: 48, errors: [], warnings: [] })
  const onClose = vi.fn()
  const page = mount(<ExportDialog store={store} episode={episode()} onClose={onClose} onSelect={vi.fn()} />)
  await page.settle()

  await page.key('Escape')

  expect(onClose).toHaveBeenCalledOnce()
})
