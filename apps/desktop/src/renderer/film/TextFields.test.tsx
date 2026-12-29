import { expect, it, vi } from 'vitest'
import { placeCaption } from '@picreation/kernel/shared/textAnimation'
import { emptyCut, playedCut, type Cut, type PlayedCaption } from '@picreation/kernel/shared/timeline'
import { mount } from '../fakeDom'
import { MonitorCaptions } from './MonitorCaptions'
import { TextFields } from './TextFields'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const cue: PlayedCaption = { id: 'words', start: 10, frames: 13, text: '潮水，hold on!' }
const title: PlayedCaption = { ...cue, lane: 2, id: 'title', style: { size: 10, y: 60 } }

it('edits the selected cue only, rejects oversized entrances and removes animation without losing the title style', async () => {
  const change = vi.fn<(next: Cut) => void>()
  const fail = vi.fn<(message: string) => void>()
  const cut = { ...emptyCut('cut'), captions: [cue, title] }
  const fields = (value: Cut, disabled = false) => (
    <TextFields cut={value} caption={playedCut(value).captions[1]} disabled={disabled} change={change} fail={fail} />
  )
  const page = mount(fields(cut))
  const next = () => change.mock.lastCall![0]
  const select = (value: string) => page.fire('change', '文字动画', {}, { value })
  await select('rise')
  page.show(fields(next()))
  const length = async (value: string) => {
    await page.type('进出场各用帧数', value)
    await page.fire('change', '进出场各用帧数')
  }
  await length('7')
  expect(fail).toHaveBeenCalledWith(expect.stringContaining('1 到 6'))
  await length('3')
  expect(next().captions).toEqual([cue, { ...title, animation: { type: 'rise', frames: 3 } }])
  page.show(fields(next()))
  await select('highlight')
  page.show(fields(next()))
  await page.type('高亮颜色', '#123456')
  expect(next().captions[1]?.animation).toEqual({ type: 'highlight', color: '#123456' })
  page.show(fields(next(), true))
  expect(page.tagged('select')).toContainEqual(expect.objectContaining({ 'aria-label': '文字动画', disabled: '' }))
  await select('')
  expect(next().captions[1]?.animation?.color).toBe('#123456')
  page.show(fields(next()))
  await select('')
  expect(next().captions).toEqual(cut.captions)
})

it('seeks in both directions without restarting a title, and keeps a short cue readable', () => {
  const monitor = (frame: number, frames = 13) => (
    <MonitorCaptions
      cut={playedCut({ ...emptyCut('cut'), captions: [{ ...title, frames, animation: { type: 'rise', frames: 4 } }] })}
      frame={frame}
    />
  )
  const page = mount(monitor(20))
  const style = () => page.styleOf('film-monitor-text')!
  expect(Number(style().opacity)).toBe(0.5)
  expect(style().transform).toContain('translateY(-5cqh)')
  page.show(monitor(12))
  expect(style().transform).toContain('translateY(5cqh)')
  page.show(monitor(15))
  expect(Number(style().opacity)).toBe(1)
  page.show(monitor(10, 1))
  expect(page.text()).toBe(title.text)
  expect(style().opacity).toBeFalsy()
  page.show(monitor(11, 1))
  expect(page.text()).toBe('')
})

it('keeps a highlighted subtitle literal, with its chosen accent, and hides it on mute', () => {
  const cut = playedCut({ ...emptyCut('cut'), captions: [{ ...cue, animation: { type: 'highlight', color: '#123456' } }] })
  const page = mount(<MonitorCaptions cut={cut} frame={17} />)
  expect(page.text()).toBe(cue.text)
  expect(page.styleOf('film-monitor-highlight')?.color).toBe('#123456')
  page.show(<MonitorCaptions cut={{ ...cut, muted: ['captions'] }} frame={17} />)
  expect(page.text()).toBe('')
})

const positions = [
  { frame: 2, x: 0.25, y: 0.5 },
  { frame: 10, x: 0.75, y: 0.75 },
]

it('seeks to measured words, holds before and after tracking, and never estimates speech in a pause', () => {
  const line: PlayedCaption = {
    ...cue,
    positions,
    style: { x: 5, y: 10, background: '#252525' },
    animation: { type: 'highlight', color: '#FFFF00' },
    timings: [
      { from: 0, to: 1, start: 1, end: 3 },
      { from: 3, to: 7, start: 9, end: 11 },
      { from: 8, to: 10, start: 9, end: 12 },
    ],
  }
  const cut = playedCut({ ...emptyCut('cut'), captions: [line] })
  const page = mount(<MonitorCaptions cut={cut} frame={19} />)
  expect(page.tagged('span')).toHaveLength(2)
  expect(page.text()).toBe(cue.text)
  expect(page.styleOf('film-monitor-text')?.background).toBe('#252525')
  page.show(<MonitorCaptions cut={cut} frame={16} />)
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ left: '50%', bottom: '37.5%' })
  expect(page.styleOf('film-monitor-highlight')).toBeUndefined()
  page.show(<MonitorCaptions cut={cut} frame={11} />)
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ left: '25%', bottom: '50%' })
  expect(page.styleOf('film-monitor-highlight')?.color).toBe('#FFFF00')
  page.show(<MonitorCaptions cut={cut} frame={22} />)
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ left: '75%', bottom: '25%' })
  expect(page.styleOf('film-monitor-highlight')).toBeUndefined()
  page.show(<MonitorCaptions cut={{ ...cut, captions: [{ ...line, timings: [] }] }} frame={11} />)
  expect(page.styleOf('film-monitor-highlight')).toBeUndefined()
})

it('previews a track drag at the current sample, discards it on seek and translates the whole path on release', async () => {
  const line = { ...cue, positions }
  let cut: Cut = { ...emptyCut('cut'), captions: [line] }
  const height = vi.fn()
  const monitor = (frame: number) => (
    <MonitorCaptions
      cut={playedCut(cut)}
      frame={frame}
      onCaptionHeight={height}
      onCaptionPosition={(id, y, x, delta) => {
        cut = { ...cut, captions: cut.captions.map((item) => (item.id === id ? placeCaption(item, { x, y }, delta) : item)) }
      }}
    />
  )
  const page = mount(monitor(16))
  const block = 'film-monitor-captions'
  const drag = async () => {
    const box = { offsetParent: { clientHeight: 400, clientWidth: 800 }, offsetHeight: 20 }
    await page.fire('pointerdown', block, { button: 0, pointerId: 2, clientX: 300, clientY: 200 }, box)
    await page.fire('pointermove', block, { buttons: 1, pointerId: 2, clientX: 380, clientY: 240 })
  }
  await drag()
  expect(page.styleOf(block)).toMatchObject({ left: '60%', bottom: '27.5%' })
  page.show(monitor(12))
  await page.fire('pointerup', block, { pointerId: 2 })
  expect(cut.captions[0]).toBe(line)
  page.show(monitor(16))
  await drag()
  expect(cut.captions[0]).toBe(line)
  await page.fire('pointerup', block, { pointerId: 2 })
  expect(height).not.toHaveBeenCalled()
  expect(cut.captions[0]?.positions).toEqual([
    { frame: 2, x: 0.35, y: 0.6 },
    { frame: 10, x: 0.85, y: 0.85 },
  ])
  page.show(monitor(16))
  expect(page.styleOf(block)).toMatchObject({ left: '60%', bottom: '27.5%' })
})

it('keeps the credit roll in control of height while following and dragging its horizontal anchor', async () => {
  const line = { ...title, positions, animation: { type: 'credits' as const } }
  const cut = playedCut({ ...emptyCut('cut'), captions: [line] })
  const move = vi.fn()
  const page = mount(<MonitorCaptions cut={cut} frame={16} onCaptionPosition={move} />)
  const block = 'film-monitor-captions'
  expect(page.styleOf(block)).toMatchObject({ left: '50%', bottom: '40%' })
  expect(page.styleOf('film-monitor-text')?.transform).toContain('translateY(-4cqh)')
  const box = { offsetParent: { clientHeight: 400, clientWidth: 800 }, offsetHeight: 48 }
  await page.fire('pointerdown', block, { button: 0, pointerId: 1, clientX: 400, clientY: 200 }, box)
  await page.fire('pointermove', block, { buttons: 1, pointerId: 1, clientX: 480, clientY: 280 })
  await page.fire('pointerup', block, { pointerId: 1 })
  expect(move).toHaveBeenCalledExactlyOnceWith(title.id, 60, 60, { x: 10, y: 0 })
})

it('edits a tracked title by its first key and limits the shift without flattening motion at the edge', async () => {
  const cut = { ...emptyCut('cut'), captions: [{ ...title, positions }] }
  const change = vi.fn<(next: Cut) => void>()
  const page = mount(<TextFields cut={cut} caption={playedCut(cut).captions[0]} disabled={false} change={change} fail={vi.fn()} />)
  await page.type('水平起点', '70')
  await page.fire('change', '水平起点')
  expect(change.mock.lastCall![0].captions[0]).toEqual({
    ...title,
    positions: [
      { frame: 2, x: 0.5, y: 0.5 },
      { frame: 10, x: 1, y: 0.75 },
    ],
  })
})
