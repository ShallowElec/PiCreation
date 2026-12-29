import { emptyCut, type Cut, type SoundClip } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { makePicture } from './assemble'
import { CreateRhythm } from './CreateRhythm'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const music = (id: string, start: number): SoundClip => ({
  id,
  track: 'music',
  start,
  frames: 48,
  volume: 1,
  inFrame: 0,
  fadeIn: 0,
  fadeOut: 0,
  source: { kind: 'audio', asset: `${'a'.repeat(64)}.wav`, name: id },
})
const cut: Cut = {
  ...emptyCut('rough'),
  clips: ['a', 'b', 'c'].map((id) => ({
    ...makePicture(24, { kind: 'video', asset: `${id.repeat(64)}.mp4`, duration: 2, name: id }),
    id,
  })),
  sounds: [music('开场', 0), music('间奏', 48), { ...music('静音', 48), volume: 0 }, music('尾声', 96)],
  captions: [{ id: 'cue', start: 26, frames: 17, text: '下雨了。' }],
}
const range = { start: 24, end: 96 }
function open() {
  const props = { cut, range, busy: false, readOnly: false, selectedIds: ['cue', 'b', 'c'], onSeek: vi.fn(), propose: vi.fn() }
  return { props, page: mount(<CreateRhythm {...props} />) }
}

it('uses just the chosen audible music, pause and motion signals in the marked frames, and rejects fractional shifts', async () => {
  const { page, props } = open()
  expect(page.text()).not.toMatch(/静音|尾声/)
  await page.fire('change', '配乐片段', {}, { value: '间奏' })
  await page.click('定位配乐')
  expect(props.onSeek).toHaveBeenCalledWith(48)
  await page.click('对白停顿')
  await page.click('运动变化')
  await page.type('剪辑点最多移动（帧）', '2.5')
  await page.click('分析并预览卡点')
  expect(props.propose).not.toHaveBeenCalled()
  await page.type('剪辑点最多移动（帧）', '3')
  await page.click('分析并预览卡点')
  expect(props.propose).toHaveBeenCalledWith({ type: 'beats', range, music: '间奏', dialogue: true, motion: true, tolerance: 3 })
})

it('does not substitute another track when music becomes inaudible and still lets captions drive the edit', async () => {
  const { page, props } = open()
  page.show(<CreateRhythm {...props} cut={{ ...cut, muted: ['music', 'dialogue'] }} />)
  await page.click('分析并预览卡点')
  expect(props.propose).not.toHaveBeenCalled()
  await page.fire('change', '配乐片段', {}, { value: '' })
  await page.click('对白停顿')
  await page.click('分析并预览卡点')
  expect(props.propose).toHaveBeenCalledWith({ type: 'beats', range, dialogue: true, motion: false })
})

it('limits reports to selected main clips in scope and never offers optimization on a locked picture track', async () => {
  const { page, props } = open()
  await page.click('仅分析所选镜头 · 1')
  await page.click('查看节奏报告')
  await page.fire('change', '创作范围', {}, { value: 'all' })
  await page.click('预览节奏优化')
  page.show(<CreateRhythm {...props} cut={{ ...cut, locked: ['picture'] }} />)
  await page.click('预览节奏优化')
  await page.click('查看节奏报告')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'pacing', optimize: false, range, ids: ['b'] }],
    [{ type: 'pacing', optimize: true, ids: ['b', 'c'] }],
    [{ type: 'pacing', optimize: false, ids: ['b', 'c'] }],
  ])
})
