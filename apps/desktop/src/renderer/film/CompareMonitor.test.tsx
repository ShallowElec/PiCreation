import type { PlayedCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { CompareMonitor } from './CompareMonitor'
import { MonitorAudio } from './monitorAudio'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => vi.restoreAllMocks())

const cut = (id: string, fps: number, frames: number): PlayedCut => ({
  id,
  name: id,
  fps,
  width: 1920,
  height: 1080,
  clips: [],
  sounds: [
    {
      id: 'voice',
      source: { asset: `${id.repeat(64)}.wav`, kind: 'audio', name: '对白' },
      track: 'dialogue',
      start: 0,
      inFrame: 0,
      frames,
      speed: 1,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ],
  captions: [],
  muted: [],
  solo: [],
})

const props = () => ({
  left: cut('a', 24, 48),
  right: cut('b', 30, 30),
  playing: false,
  frame: 0,
  resolution: 1,
  onSeek: vi.fn(),
  onPause: vi.fn(),
})

it('shows B at the same instant across rates, defaults to A’s audio and clears B at its exclusive end', () => {
  const view = props()
  view.right.captions = [
    { id: 'a', start: 3, frames: 1, text: '渡轮' },
    { id: 'b', start: 4, frames: 26, text: '海港' },
  ]
  const page = mount(<CompareMonitor {...view} mode="split" frame={3} playing />)
  expect(page.text()).toContain('渡轮')
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${'a'.repeat(64)}.wav`])
  page.show(<CompareMonitor {...view} mode="wipe" frame={23} />)
  expect(page.text()).toContain('海港')
  page.show(<CompareMonitor {...view} mode="wipe" frame={24} />)
  expect(page.text()).not.toContain('海港')
  expect(page.text()).toContain('B · 已结束')
  expect(view.onPause).not.toHaveBeenCalled()
  page.show(<CompareMonitor {...view} mode="wipe" frame={24} playing loop={{ start: 3, end: 12 }} />)
  expect(page.text()).toContain('渡轮')
})

it('hears one mix on A’s clock across a rate change, B’s end and the loop back into B', async () => {
  const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  const cancel = vi.fn()
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const routed = vi.spyOn(MonitorAudio.prototype, 'set')
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const view = { ...props(), playing: true, frame: 6 }
  const page = mount(<CompareMonitor {...view} mode="split" />)
  const a = routed.mock.lastCall![0]
  await page.click('试听 B 版')
  const b = routed.mock.lastCall![0]
  expect(a.muted).toBe(true)
  expect(b.muted).toBe(false)
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${'b'.repeat(64)}.wav`])
  expect(request).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledOnce()
  await page.settle(() => request.mock.lastCall![0](1250))
  expect(view.onSeek).toHaveBeenLastCalledWith(12)
  page.show(<CompareMonitor {...view} frame={24} mode="wipe" />)
  expect(b.muted).toBe(true)
  expect(page.tagged('audio')).toEqual([])
  await page.settle(() => request.mock.lastCall![0](2000))
  expect(view.onSeek).toHaveBeenLastCalledWith(30)
  expect(view.onPause).not.toHaveBeenCalled()
  page.show(<CompareMonitor {...view} mode="wipe" frame={24} loop={{ start: 3, end: 9 }} />)
  now.mockRestore()
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${'b'.repeat(64)}.wav`])
  await page.settle(() => request.mock.lastCall![0](1250))
  expect(view.onSeek).toHaveBeenLastCalledWith(3)
  await page.click('试听 A 版')
  expect(page.tagged('audio').map(({ src }) => src)).toEqual([`assets/${'a'.repeat(64)}.wav`])
})

it('keeps embedded video sound connected when switching back and cancels the old decoder before each switch', async () => {
  const view = props()
  for (const cut of [view.left, view.right]) {
    cut.sounds = []
    cut.clips = [
      {
        id: 'scene',
        name: '港口',
        start: 0,
        frames: 48,
        inFrame: 0,
        source: { asset: `${cut.id.repeat(64)}.mp4`, name: '港口', kind: 'video' },
        speed: 1,
        volume: 1,
        fit: 'cover',
        transition: 'cut',
        transitionFrames: 0,
      },
    ]
  }
  const route = vi.spyOn(MonitorAudio.prototype, 'set')
  const release = vi.spyOn(MonitorAudio.prototype, 'release')
  const page = mount(<CompareMonitor {...view} mode="wipe" playing />)
  const a = route.mock.lastCall![0]
  const pauseA = vi.spyOn(a, 'pause')
  await page.click('试听 B 版')
  const b = route.mock.lastCall![0]
  expect(pauseA).toHaveBeenCalled()
  expect([a.muted, b.muted]).toEqual([true, false])
  const pauseB = vi.spyOn(b, 'pause')
  await page.click('试听 A 版')
  expect(pauseB).toHaveBeenCalled()
  expect(route.mock.lastCall![0]).toBe(a)
  expect([a.muted, b.muted]).toEqual([false, true])
  expect(release).not.toHaveBeenCalled()
})

it.each(['split', 'wipe'] as const)('moves the %s divider by captured drag and keyboard without seeking', async (mode) => {
  const view = props()
  const page = mount(<CompareMonitor {...view} mode={mode} />)
  const handle = '调整对比分界线'
  const value = () => Number(page.tagged('div').find((node) => node.role === 'separator')?.['aria-valuenow'])
  await page.fire('resize', 'film-compare', {}, { getBoundingClientRect: () => ({ left: 100, width: 400 }) })
  let captured: number | undefined
  await page.fire(
    'pointerdown',
    handle,
    { button: 0, pointerId: 2 },
    {
      setPointerCapture: (id: number) => (captured = id),
      hasPointerCapture: (id: number) => id === captured,
    },
  )
  await page.fire('pointermove', handle, { pointerId: 2, clientX: 400 })
  expect(value()).toBe(75)
  await page.fire('keydown', handle, { key: 'ArrowLeft' })
  expect(value()).toBe(74)
  await page.fire('keydown', handle, { key: 'End' })
  expect(value()).toBe(mode === 'wipe' ? 100 : 90)
  await page.fire('dblclick', handle)
  expect(value()).toBe(50)
  expect(view.onSeek).not.toHaveBeenCalled()
})
