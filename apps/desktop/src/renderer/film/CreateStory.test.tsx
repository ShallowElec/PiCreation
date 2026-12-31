import { emptyEpisode } from '@picreation/kernel/shared/film'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { makePicture } from './assemble'
import type { CreateTab } from './creationJob'
import { CreateBroll, CreateTrailer } from './CreateStory'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const cut: Cut = {
  ...emptyCut('rough', '初剪'),
  clips: ['a', 'b', 'c', 'd'].map((id) => ({
    ...makePicture(24, { kind: 'image', asset: `${id.repeat(64)}.png`, name: id }),
    id,
    frames: 48,
  })),
  captions: [{ id: 'line', start: 36, frames: 24, text: '风雨来了。' }],
}
const range = { start: 24, end: 192 }
const CreateStory = (view: Parameters<typeof CreateTrailer>[0]) => (
  <>
    <CreateTrailer {...view} />
    <CreateBroll {...view} />
  </>
)
function open() {
  const props = {
    cut,
    range,
    frame: 144,
    episode: emptyEpisode('one', '第 1 集'),
    readOnly: false,
    busy: false,
    media: [{ ref: 'rain', description: '雨', source: { kind: 'image' as const, asset: `${'e'.repeat(64)}.png`, name: '雨' }, uses: [] }],
    onSeek: vi.fn(),
    propose: vi.fn<CreateTab['propose']>(),
    assist: vi.fn<CreateTab['assist']>(),
  }
  return { props, page: mount(<CreateStory {...props} />) }
}

it('keeps the approved story scope independent of seeking and previews ranked clips only after review', async () => {
  const { page, props } = open()
  await page.type('新版本名称', '  雨前  ')
  await page.type('目标时长（秒）', '3.5')
  await page.fire('change', '防剧透', {}, { value: 'frame' })
  await page.click('请小派选镜')
  expect(props.assist).not.toHaveBeenCalled()
  await page.click('设为播放头 · 00:00:06:00')
  await page.click('请小派选镜')
  const [task, accept] = props.assist.mock.calls[0]!
  expect(task).toEqual({ type: 'story', range, frames: 84, spoilerFrom: 144 })
  await page.settle(() => accept({ type: 'story', picks: ['b', 'a'], avoid: ['c'], reason: '倒叙不揭晓结局。' }))
  expect(page.text()).toContain('倒叙不揭晓结局。')
  expect(page.said()).toContain('定位 00:00:04:00 · c')
  await page.click('定位 00:00:01:00 · a')
  expect(props.onSeek).toHaveBeenCalledWith(24)
  page.show(<CreateStory {...props} frame={24} />)
  expect(props.propose).not.toHaveBeenCalled()
  await page.click('预览预告片')
  expect(props.propose).toHaveBeenCalledWith({
    type: 'trailer',
    name: '雨前',
    range,
    frames: 84,
    spoilerFrom: 144,
    picks: ['b', 'a'],
    avoid: ['c'],
  })
})

it('allows local editorial choices without a model, excluding later shots and refusing to reuse stale decisions', async () => {
  const { page, props } = open()
  page.show(<CreateStory {...props} blocked="未登录" />)
  await page.click('请小派选镜')
  await page.fire('change', '防剧透', {}, { value: 'frame' })
  await page.type('避开起点（帧）', '96')
  await page.click('手动选镜')
  expect(page.text()).not.toContain('00:00:04:00 · c')
  await page.fire('change', '取舍 00:00:01:00 · a', {}, { value: 'picks' })
  await page.fire('change', '取舍 00:00:02:00 · b', {}, { value: 'avoid' })
  await page.click('预览预告片')
  expect(props.propose).toHaveBeenCalledWith(expect.objectContaining({ picks: ['a'], avoid: ['b'], spoilerFrom: 96 }))
  page.show(<CreateStory {...props} cut={{ ...cut, clips: cut.clips.slice(1) }} range={{ start: 0, end: 96 }} />)
  await page.click('预览预告片')
  expect(props.propose).toHaveBeenCalledTimes(1)
  expect(props.assist).not.toHaveBeenCalled()
  await page.click('清空选镜')
  await page.click('预览预告片')
  expect(props.propose.mock.lastCall?.[0]).toEqual({
    type: 'trailer',
    name: '预告片 · 初剪',
    frames: 360,
    spoilerFrom: 96,
    range: { start: 0, end: 96 },
  })
})

it('matches B-roll to timed dialogue or a trimmed prompt, without requiring trailer footage or sending media', async () => {
  const { page, props } = open()
  const audio = { ...props, cut: { ...cut, clips: [] }, range: { start: 24, end: 60 } }
  page.show(<CreateStory {...audio} />)
  expect(page.text()).toContain('请先在主轨添加画面。')
  await page.click('预览补充画面')
  await page.type('画面描述', '  落雨的屋檐  ')
  await page.click('预览补充画面')
  page.show(<CreateStory {...audio} media={[]} />)
  await page.click('预览补充画面')
  page.show(<CreateStory {...audio} cut={{ ...audio.cut, locked: ['picture'] }} />)
  await page.click('预览补充画面')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'broll', range: audio.range }],
    [{ type: 'broll', range: audio.range, query: '落雨的屋檐' }],
  ])
  expect(props.assist).not.toHaveBeenCalled()
})
