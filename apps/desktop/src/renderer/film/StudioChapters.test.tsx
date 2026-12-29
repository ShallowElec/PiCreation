import { emptyEpisode, type Episode } from '@picreation/kernel/shared/film'
import type { Chapter, TemplateLink } from '@picreation/kernel/shared/productionFields'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { makePicture } from './assemble'
import type { StudioTab } from './productionJob'
import { StudioChapters } from './StudioChapters'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const intro: Chapter = { id: 'in', name: '入港', kind: 'chapter', start: 0, frames: 48 }
const source: Cut = {
  ...emptyCut('rough', '粗剪'),
  clips: ['a', 'b', 'c'].map((id) => ({
    ...makePicture(24, { kind: 'image', asset: `${id.repeat(64)}.png`, name: id }),
    id,
    shotId: id,
    frames: 48,
  })),
  chapters: [intro, { id: 'bell', name: '钟响', kind: 'marker', start: 72, frames: 1 }],
  captions: [
    { id: 'line', start: 12, frames: 12, text: '出发' },
    { id: 'title', start: 32, frames: 16, lane: 1, text: '潮水' },
  ],
  cast: [{ speaker: '船长', model: 'reader', voice: 'deep' }],
  sounds: [
    {
      id: 'sea',
      track: 'ambience',
      start: 0,
      frames: 24,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      source: { kind: 'audio', asset: `${'d'.repeat(64)}.wav`, name: '海浪' },
    },
  ],
}
const episode = emptyEpisode('one', '第一集')
episode.story.shots.push({
  id: 'a',
  number: '1',
  action: '',
  source: '',
  people: '',
  scene: '海边',
  sound: '',
  duration: '',
  references: '',
  imageIds: [],
})
const link: TemplateLink = { id: 'linked', source: episode.id, sourceCut: source.id, items: ['a'], part: 'intro', stamp: 'a'.repeat(43) }
const second: Episode = {
  ...emptyEpisode('two', '第二集'),
  activeCut: 'other',
  cuts: [emptyCut('other', '粗剪'), { ...emptyCut('synced', '精剪'), templateLinks: [link] }, { ...emptyCut('fast', '高帧率'), fps: 60 }],
}
const third: Episode = { ...emptyEpisode('three', '第三集'), activeCut: 'other', cuts: [emptyCut('other', '初稿')] }

function open() {
  const editor = { film: { episodes: [episode, second, third], entities: [], materials: [] }, closed: new Set<string>() }
  const props = {
    cut: source,
    episode,
    editor,
    range: { start: 48, end: 96 },
    frame: 52,
    selectedIds: ['a'],
    readOnly: false,
    busy: false,
    propose: vi.fn<StudioTab['propose']>(),
    onRange: vi.fn(),
    onSeek: vi.fn(),
    onZoom: vi.fn(),
  }
  const page = mount(<StudioChapters {...props} />)
  const choose = (field: string, value: string) => page.fire('change', field, {}, { value })
  return { props, page, choose }
}

it('adds a whole I/O interval with an inclusive last frame and prevents an overlap with the preceding chapter', async () => {
  const { page, props } = open()
  await page.click('新建章节')
  expect(page.valueOf('末帧（含）')).toBe('95')
  await page.type('章节或标记名称', '  出港 ')
  await page.type('起始帧', '47')
  await page.click('预览添加章节')
  expect(page.text()).toContain('章节不能重叠')
  await page.click('读取入出点')
  await page.click('预览添加章节')
  expect(props.propose.mock.calls).toEqual([[{ type: 'chapters', action: 'add', kind: 'chapter', name: '出港', start: 48, frames: 48 }]])
  page.show(<StudioChapters {...props} cut={{ ...source, chapters: [intro, { ...intro, id: 'out', name: '出港', start: 48 }] }} />)
  await page.click('定位')
  expect(props.onSeek).toHaveBeenCalledWith(48)
})

it('does not apply a stale rename over a chapter changed during the edit', async () => {
  const { page, props } = open()
  await page.click('修改')
  await page.type('章节或标记名称', '入海')
  page.show(<StudioChapters {...props} cut={{ ...source, chapters: [{ ...intro, name: '离港' }] }} />)
  await page.click('预览修改')
  await page.click('预览移除')
  expect(page.text()).toContain('章节或标记已变更')
  expect(props.propose).not.toHaveBeenCalled()
})

it('keeps marker edits and removal separate from edits to footage', async () => {
  const { page, props, choose } = open()
  await page.click('新建标记')
  await page.type('章节或标记名称', '风起')
  await page.click('预览添加标记')
  await page.click('返回列表')
  await choose('章节和标记', 'bell')
  await page.click('修改')
  await page.type('末帧（含）', '78')
  await page.click('预览修改')
  await page.click('预览移除')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'chapters', action: 'add', kind: 'marker', name: '风起', start: 52, frames: 1 }],
    [{ type: 'chapters', action: 'update', id: 'bell', kind: 'marker', name: '钟响', start: 72, frames: 7 }],
    [{ type: 'chapters', action: 'remove', id: 'bell' }],
  ])
})

it('zooms and marks in read-only mode, then only ripples frames strictly inside a writable chapter', async () => {
  const { page, props } = open()
  page.show(<StudioChapters {...props} readOnly range={{ start: 12, end: 36 }} />)
  await page.click('聚焦选段')
  expect(props.onRange).toHaveBeenCalledWith({ start: 0, end: 48 })
  expect(props.onZoom).toHaveBeenCalledWith({ start: 0, end: 48 })
  await page.click('预览修剪本章')
  page.show(<StudioChapters {...props} range={{ start: 12, end: 49 }} />)
  await page.click('预览修剪本章')
  page.show(<StudioChapters {...props} range={{ start: 12, end: 36 }} />)
  expect(page.text()).toContain('剪去两端共 24 帧')
  await page.click('预览修剪本章')
  await page.click('按场景提取')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'chapters', action: 'trim', id: 'in', start: 12, end: 36 }],
    [{ type: 'chapters', action: 'extract' }],
  ])
})

it('only links complete edge selections and names the chosen version in each episode', async () => {
  const { page, props, choose } = open()
  await choose('目标版本 · 第二集', 'other')
  await choose('目标版本 · 第三集', 'other')
  page.show(<StudioChapters {...props} selectedIds={['a', 'c']} />)
  await page.click('预览建立联动')
  page.show(<StudioChapters {...props} range={{ start: 0, end: 100 }} />)
  await choose('联动来源范围', 'range')
  expect(page.text()).toContain('第二集 / 粗剪、第三集 / 初稿')
  await page.click('预览建立联动')
  await choose('联动内容', 'outro')
  await page.click('预览建立联动')
  page.show(<StudioChapters {...props} selectedIds={['c']} />)
  await choose('目标版本 · 第二集', 'other')
  await page.click('预览建立联动')
  expect(props.propose.mock.calls).toEqual([
    [
      {
        type: 'templates',
        action: 'apply',
        part: 'intro',
        items: ['a', 'b'],
        targets: [
          { episodeId: 'two', cutId: 'other' },
          { episodeId: 'three', cutId: 'other' },
        ],
      },
    ],
    [{ type: 'templates', action: 'apply', part: 'outro', items: ['c'], targets: [{ episodeId: 'two', cutId: 'other' }] }],
  ])
})

it('does not silently retarget a changed or removed version or reselect media when updating a link', async () => {
  const { page, props, choose } = open()
  await choose('联动操作', 'update')
  await choose('目标版本 · 第二集', 'synced')
  page.show(<StudioChapters {...props} selectedIds={['c']} />)
  await page.click('预览同步更新')
  const changed = { ...second, cuts: [{ ...emptyCut('synced'), templateLinks: [{ ...link, sourceCut: 'new' }] }] }
  for (const episodes of [
    [episode, changed],
    [episode, third],
  ]) {
    page.show(<StudioChapters {...props} editor={{ ...props.editor, film: { ...props.editor.film, episodes } }} />)
    await page.click('预览同步更新')
  }
  page.show(<StudioChapters {...props} selectedIds={[]} />)
  await choose('联动操作', 'unlink')
  await choose('目标版本 · 第二集', 'synced')
  await page.click('预览解除联动')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'templates', action: 'update', part: 'intro', targets: [{ episodeId: 'two', cutId: 'synced' }] }],
    [{ type: 'templates', action: 'unlink', part: 'intro', targets: [{ episodeId: 'two', cutId: 'synced' }] }],
  ])
})

it('keeps default subtitle styling distinct from copying cues, even across different edit rates', async () => {
  const { page, props, choose } = open()
  await choose('联动内容', 'subtitles')
  await choose('目标版本 · 第二集', 'fast')
  await page.click('预览建立联动')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'templates', action: 'apply', part: 'subtitles', targets: [{ episodeId: 'two', cutId: 'fast' }] }],
  ])
})

it.each([
  { part: 'titles', items: ['line', 'title'] },
  { part: 'sound', items: ['sea'] },
  { part: 'subtitles', items: ['line'] },
  { part: 'cast', items: [] },
])('only sends the source items appropriate for $part and checks media frame rates', async ({ part, items }) => {
  const { page, props, choose } = open()
  page.show(<StudioChapters {...props} selectedIds={items} />)
  await choose('联动内容', part)
  if (part === 'subtitles') await choose('联动来源范围', 'selected')
  const media = part === 'titles' || part === 'sound'
  await choose('目标版本 · 第二集', 'fast')
  await page.click('预览建立联动')
  if (media) {
    await choose('目标版本 · 第二集', 'other')
    await page.click('预览建立联动')
  }
  expect(props.propose.mock.calls).toEqual([
    [
      {
        type: 'templates',
        action: 'apply',
        part,
        ...(items.length && { items }),
        targets: [{ episodeId: 'two', cutId: media ? 'other' : 'fast' }],
      },
    ],
  ])
})
