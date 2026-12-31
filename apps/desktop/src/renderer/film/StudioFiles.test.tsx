import { creationMedia, refOf } from '@picreation/kernel/shared/creationMedia'
import { exchangeSchema, OTIO_LIMIT } from '@picreation/kernel/shared/exchange'
import { activeCut, activeEpisode, emptyEpisode, filmEdit, readFilm, type Episode } from '@picreation/kernel/shared/film'
import { followCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type StoredCut } from '@picreation/kernel/shared/timeline'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { saveFilm } from './fakeFilm'
import type { StudioTab } from './productionJob'
import { useFilm } from './project'
import { StudioFiles } from './StudioFiles'

const desktop = vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return { enabled: false, pick: vi.fn<() => Promise<string | null>>() }
})
vi.mock(import('../shell'), async (original) => {
  const real = await original()
  const local: Partial<NonNullable<typeof real.shell>> = { pickPath: desktop.pick }
  return {
    ...real,
    get shell() {
      return desktop.enabled ? (local as typeof real.shell) : undefined
    },
    pickPath: desktop.pick,
  }
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => {
  desktop.enabled = false
  desktop.pick.mockReset()
  vi.restoreAllMocks()
})

const asset = (key: string) => `${key.repeat(64)}.png`
const image = (name: string) => new File([name], `${name}.png`, { type: 'image/png' })
const main: StoredCut = {
  ...emptyCut('main'),
  clips: ['a', 'b'].map((id, index) => ({
    id,
    shotId: id,
    name: id,
    inFrame: 0,
    frames: 24,
    volume: 1,
    speed: 1,
    fit: 'contain',
    transition: 'cut',
    transitionFrames: 0,
    source: { kind: 'image', name: index ? '灯2' : '灯10', asset: asset(id) },
  })),
  chapters: [
    { id: 'one', kind: 'marker', start: 2, frames: 1, name: '进港' },
    { id: 'two', kind: 'marker', start: 20, frames: 7, name: '靠岸' },
    { id: 'chapter', kind: 'chapter', start: 8, frames: 22, name: '上岸' },
  ],
}
const range = { start: 10, end: 40 }
function open(version = main, remote = false) {
  const { store, saves, nodes, others } = openProject([saveFilm], undefined, {
    project: { dir: '/projects/film', name: '港口' },
    principal: { id: 'alice', scopes: ['view', 'own', 'edit'] },
    ...(remote && { server: {} }),
    backend: NOTHING_OFFERED,
    preferences: defaultPreferences('1'),
  })
  const episode: Episode = {
    ...emptyEpisode('port', '第一集'),
    activeCut: version.id,
    cuts: [version],
    story: {
      title: '',
      script: '',
      shots: ['a', 'b'].map((id) => ({ ...emptyShot(id), id, scene: '海港', action: id, imageIds: [] })),
    },
  }
  const film = () => readFilm(nodes()).film
  const replace = (ep: Episode) => others('film.save', filmEdit(film(), { ...film(), episodes: [ep] }, nodes(), 1))
  replace(episode)
  store.set({ workspace: 'edit', opened: { episode: 'port', cuts: { port: version.id } } })
  const propose = vi.fn<StudioTab['propose']>()
  const onHandoff = vi.fn()
  const onSeek = vi.fn()
  function Page({ readOnly = false, busy = false }: { readOnly?: boolean; busy?: boolean }) {
    const editor = useFilm(store)
    const active = activeEpisode(editor.film)
    const [said, say] = useState('')
    return (
      <>
        {said}
        <StudioFiles
          store={store}
          editor={editor}
          episode={active}
          cut={followCut(editor.doc, active, activeCut(active), store.state.backend)}
          media={creationMedia(editor.doc, editor.film, store.state.backend)}
          frame={0}
          range={range}
          selectedIds={[]}
          busy={busy}
          readOnly={readOnly}
          propose={propose}
          onHandoff={onHandoff}
          onSeek={onSeek}
          onRange={vi.fn()}
          onZoom={vi.fn()}
          onInspect={vi.fn()}
          ask={vi.fn()}
          task={(work) => void work(new AbortController().signal, vi.fn()).then((made) => 'type' in made && say(made.message))}
          present={vi.fn()}
        />
      </>
    )
  }
  const page = mount(<Page />)
  return {
    page,
    Page,
    propose,
    onHandoff,
    onSeek,
    saves,
    film,
    store,
    change: () => replace({ ...episode, name: '同伴改名' }),
    pick: (where: string, ...files: File[]) => page.fire('change', where, {}, { type: 'file', files }),
    choose: (where: string, value: string) => page.fire('change', where, {}, { value }),
  }
}

it('uses the displayed mark intersections, preserves transparency and only opens a handoff when requested', async () => {
  const { page, choose, propose, onHandoff, onSeek } = open()
  await choose('分段方式', 'marker')
  await choose('文件格式', 'alpha')
  expect(page.text()).toContain('2 段 · 17 帧')
  await page.click('1. 进港 · 00:00:00:10 · 10 帧')
  expect(onSeek).toHaveBeenCalledWith(10)
  await page.click('生成 ZIP')
  expect(propose).toHaveBeenCalledWith({ type: 'frameFiles', action: 'export', split: 'marker', format: 'alpha', range })
  await choose('分段方式', 'scene')
  expect(page.text()).toContain('1 段 · 30 帧')
  await choose('分段方式', 'clip')
  expect(page.text()).toContain('2 段 · 30 帧')
  await choose('分段方式', 'chapter')
  expect(page.text()).toContain('1 段 · 20 帧')
  await choose('创作范围', 'all')
  await choose('文件格式', 'mp4')
  await page.click('生成 ZIP')
  expect(propose.mock.lastCall).toEqual([{ type: 'frameFiles', action: 'export', split: 'chapter', format: 'mp4' }])
  await page.click('导出 OTIO 交接包')
  expect(onHandoff).toHaveBeenCalledOnce()
})

it('sends a desktop folder only on selection for the unchanged cut', async () => {
  desktop.enabled = true
  const { page, change, propose, choose } = open()
  const folder = Promise.withResolvers<string>()
  desktop.pick.mockResolvedValueOnce(null).mockResolvedValueOnce('/exports').mockReturnValueOnce(folder.promise)
  await choose('文件格式', 'png')
  await page.click('保存 ZIP')
  expect(propose).not.toHaveBeenCalled()
  await page.click('保存 ZIP')
  expect(propose).toHaveBeenCalledWith({ type: 'frameFiles', action: 'export', format: 'png', range }, '/exports')
  await page.click('保存 ZIP')
  change()
  await page.settle(() => folder.resolve('/different'))
  expect(propose).toHaveBeenCalledOnce()
  expect(page.text()).toContain('已变更')
})

it('imports only confirmed images, preserves repeated frames through bin deduplication and orders numbered filenames naturally', async () => {
  const { page, pick, choose, film, propose, saves } = open()
  const upload = vi
    .spyOn(api, 'importImage')
    .mockResolvedValueOnce(asset('c'))
    .mockResolvedValueOnce(asset('c'))
    .mockResolvedValueOnce(asset('d'))
  await pick('选择本机图片', image('灯10'), image('灯2'), image('灯3'))
  expect(upload).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
  vi.spyOn(Math, 'random').mockReturnValueOnce(0.9).mockReturnValueOnce(0.5).mockReturnValueOnce(0.1)
  await page.click('导入到项目')
  expect(upload.mock.calls.map(([bytes]) => new TextDecoder().decode(bytes))).toEqual(['灯2', '灯3', '灯10'])
  expect(film().materials.map(({ source }) => source.asset)).toEqual([asset('c'), asset('d')])
  expect(saves).toHaveBeenCalledOnce()
  expect(propose).not.toHaveBeenCalled()
  await page.type('每张帧数', '1.5')
  await page.click('预览图片序列')
  expect(propose).not.toHaveBeenCalled()
  await page.type('每张帧数', '3')
  await choose('序列画面适配', 'cover')
  await page.click('预览图片序列')
  expect(propose).toHaveBeenCalledWith({
    type: 'frameFiles',
    action: 'import',
    refs: ['c', 'c', 'd'].map((id) => refOf(asset(id))),
    hold: 3,
    fit: 'cover',
  })
})

it('stops a local sequence before a partial save or another upload once the project changed', async () => {
  const { page, pick, saves, change, film } = open()
  const first = Promise.withResolvers<string>()
  const upload = vi.spyOn(api, 'importImage').mockReturnValueOnce(first.promise)
  await pick('选择本机图片', image('a'), image('b'))
  await page.click('导入到项目')
  change()
  await page.settle(() => first.resolve(asset('c')))
  expect(upload).toHaveBeenCalledOnce()
  expect(saves).not.toHaveBeenCalled()
  expect(film().materials).toEqual([])
  expect(page.text()).toContain('已变更')
})

it('blocks sequence changes on locked tracks, unavailable ranges and read-only or busy views', async () => {
  const { page, Page, choose, propose } = open({ ...main, locked: ['picture'], chapters: [] })
  expect(page.text()).toContain('画面轨已锁定')
  await choose('分段方式', 'marker')
  expect(page.text()).toContain('没有可导出的标记')
  await choose('分段方式', 'clip')
  page.show(<Page readOnly />)
  await page.click('生成 ZIP')
  page.show(<Page busy />)
  await page.click('生成 ZIP')
  expect(propose).not.toHaveBeenCalled()
})

const timeline = () =>
  new File(
    [
      JSON.stringify({
        OTIO_SCHEMA: 'Timeline.1',
        name: '潮汐',
        tracks: {
          OTIO_SCHEMA: 'Stack.1',
          children: [
            {
              OTIO_SCHEMA: 'Track.1',
              kind: 'Video',
              children: [`media/${asset('a')}`, 'file:///private/take.png', 'https://invalid.example/original.png'].map(
                (target_url, i) => ({
                  OTIO_SCHEMA: 'Clip.1',
                  name: `镜头 ${i + 1}`,
                  media_reference: { OTIO_SCHEMA: 'ExternalReference.1', target_url },
                  source_range: {
                    OTIO_SCHEMA: 'TimeRange.1',
                    start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 0 },
                    duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 24, value: 24 },
                  },
                  ...(i === 1 && { effects: [{ OTIO_SCHEMA: 'Effect.1' }] }),
                }),
              ),
            },
          ],
        },
      }),
    ],
    'timeline.otio',
  )

it('checks losses locally, requires all originals and hands only redacted OTIO and saved refs to the new-version preview', async () => {
  const { page, pick, choose, propose, saves, film } = open()
  const upload = vi.spyOn(api, 'importImage').mockResolvedValueOnce(asset('e'))
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'))
  await pick('选择 OTIO 文件', timeline())
  expect(page.text()).toContain('第三方效果')
  expect(page.text()).toContain('已匹配 1 / 3')
  await choose('匹配项目素材', refOf(asset('b')))
  await page.click('预览 OTIO 导入')
  expect(propose).not.toHaveBeenCalled()
  await page.click('下一个待匹配')
  await pick('选择本机原片', image('原件'))
  expect(upload).not.toHaveBeenCalled()
  await page.click('导入到项目')
  expect(saves).toHaveBeenCalledOnce()
  expect(film().materials.map(({ source }) => source.asset)).toEqual([asset('e')])
  await page.type('OTIO 新版本名称', '  回传  ')
  await page.click('预览 OTIO 导入')
  const op = exchangeSchema.parse(propose.mock.lastCall?.[0])
  expect(op.name).toBe('回传')
  expect(op.mapping).toEqual(['a', 'b', 'e'].map((id, index) => ({ key: `m${index + 1}`, ref: refOf(asset(id)) })))
  expect(op.timeline).not.toMatch(/private|invalid\.example|file:|https:/)
  expect(fetch).not.toHaveBeenCalled()
  expect(film().episodes[0]?.cuts).toHaveLength(1)
})

it('accepts an explicit project sequence in selection order, including the same picture twice', async () => {
  const { page, choose, propose, saves } = open()
  for (const id of ['b', 'b', 'a']) await choose('追加项目图片', refOf(asset(id)))
  await page.click('倒序')
  await page.click('预览图片序列')
  expect(propose).toHaveBeenCalledWith(expect.objectContaining({ refs: ['a', 'b', 'b'].map((id) => refOf(asset(id))) }))
  expect(saves).not.toHaveBeenCalled()
})

it('uploads a WebM only after explicit server consent, keeping the source dimensions and duration in the bin', async () => {
  const { page, pick, film, propose } = open(main, true)
  const upload = vi.spyOn(api, 'importMedia').mockResolvedValue(`${'c'.repeat(64)}.webm`)
  const create = document.createElement.bind(document)
  const video = Object.assign(create('video'), { duration: 1.5, videoWidth: 1280, videoHeight: 720 })
  vi.spyOn(document, 'createElement').mockImplementation((tag) => (tag === 'video' ? video : create(tag)))
  await pick('选择 WebM 视频', new File(['webm'], '雾.webm', { type: 'video/webm' }))
  expect(page.text()).toContain('上传完整文件到项目服务器')
  expect(upload).not.toHaveBeenCalled()
  await page.click('上传到项目')
  await page.settle(() => video.onloadedmetadata?.(new Event('loadedmetadata')))
  expect(film().materials[0]?.source).toMatchObject({ name: '雾', kind: 'video', width: 1280, height: 720, duration: 1.5 })
  expect(propose).not.toHaveBeenCalled()
})

it('refuses oversized or malformed timelines locally and never uploads incompatible originals', async () => {
  const { page, pick, saves } = open()
  const large = Object.defineProperty(new File([], 'big.json'), 'size', { value: OTIO_LIMIT + 1 })
  const text = vi.spyOn(large, 'text')
  await pick('选择 OTIO 文件', large)
  expect(text).not.toHaveBeenCalled()
  expect(page.text()).toContain('8 MiB')
  await pick('选择 OTIO 文件', new File(['{'], 'broken.otio'))
  expect(page.text()).toContain('无法解析')
  await pick('选择 OTIO 文件', timeline())
  await pick('选择本机原片', new File(['test'], 'take.wav', { type: 'audio/wav' }))
  expect(page.text()).toContain('请选择图片或视频')
  await pick('选择 WebM 视频', new File(['test'], 'take.mp4', { type: 'video/mp4' }))
  expect(page.text()).toContain('请选择WebM 视频')
  expect(saves).not.toHaveBeenCalled()
})
