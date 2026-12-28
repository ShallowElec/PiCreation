import { expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { playedCut, type Cut, type FilmClip } from '@picreation/kernel/shared/timeline'
import { mount } from '../fakeDom'
import { Monitor } from './Monitor'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const asset = (letter: string, extension: string) => `${letter.repeat(64)}.${extension}`
const stored = (): Cut => ({
  id: 'cut',
  name: '剪辑',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'picture',
      name: '海面',
      source: { asset: asset('a', 'mp4'), kind: 'video', duration: 5, name: '海面' },
      inFrame: 0,
      frames: 48,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
  ],
  sounds: [
    {
      id: 'voice',
      start: 0,
      frames: 48,
      track: 'dialogue',
      source: { asset: asset('b', 'wav'), kind: 'audio', duration: 5, name: '旁白' },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ],
  captions: [{ id: 'caption', start: 6, frames: 24, text: '潮水正在上涨' }],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
})
const cut = () => playedCut(stored())
/** The cut with its clip once for each of `changes`. */
const cutOf = (...changes: Partial<FilmClip>[]) => {
  const { clips, ...rest } = stored()
  return playedCut({ ...rest, clips: changes.map((change) => ({ ...clips[0]!, ...change })) })
}

it('uses project asset URLs for real visual and audio media and places captions in the programme safe area', () => {
  const page = mount(<Monitor cut={cut()} frame={12} playing={false} onSeek={vi.fn()} onPause={vi.fn()} />)
  expect(page.tagged('section')).toEqual([expect.objectContaining({ 'aria-label': '节目监视器' })])
  expect(page.tagged('video').map((video) => video.src)).toEqual([`assets/${asset('a', 'mp4')}`])
  expect(page.tagged('audio').map((audio) => audio.src)).toEqual([`assets/${asset('b', 'wav')}`])
  expect(page.text()).toContain('潮水正在上涨')
})

it('magnifies the chosen crop at its anchor and centres the full source when fitting', () => {
  const edit = cut()
  edit.clips[0] = { ...edit.clips[0]!, zoom: 1.25, panX: -0.5, panY: -1 }
  const props = { cut: edit, frame: 0, playing: false, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} />)
  expect(page.styleOf('film-monitor-picture')).toMatchObject({ transformOrigin: '25% 0%', transform: 'scale(1.25)' })
  page.show(<Monitor {...props} cut={{ ...edit, clips: [{ ...edit.clips[0]!, fit: 'contain' }] }} />)
  expect(page.styleOf('film-monitor-picture')).toMatchObject({ objectPosition: '50% 50%' })
  expect(page.styleOf('film-monitor-picture')?.transform).toBeFalsy()
})

it('shows a legible animatic card for an unmade shot instead of inventing media', () => {
  const withoutMedia = cutOf({ name: '父亲走向码头，海浪盖过录音。', source: undefined })
  const page = mount(<Monitor cut={withoutMedia} frame={0} playing={false} onSeek={vi.fn()} onPause={vi.fn()} />)
  expect(page.text()).toContain('镜头 01')
  expect(page.text()).toContain('父亲走向码头，海浪盖过录音。')
  expect(page.text()).toContain('待补画面')
  expect(page.text()).not.toContain('没有媒体')
  expect(page.tagged('video')).toEqual([])
})

it('updates the animatic card as transport moves through unmade shots', () => {
  const animatic = cutOf({ name: '阿遥转身。', source: undefined }, { id: 'second', name: '渡轮靠岸。', source: undefined })
  const props = { cut: animatic, frame: 0, playing: false, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} />)
  expect(page.text()).toContain('阿遥转身。')
  page.show(<Monitor {...props} frame={48} />)
  expect(page.text()).toContain('渡轮靠岸。')
})

it('surfaces an HTML media error without replacing the selected clip', async () => {
  const page = mount(<Monitor cut={cut()} frame={12} playing={false} onSeek={vi.fn()} onPause={vi.fn()} />)
  await page.fire('error', 'film-monitor-picture', {}, { error: { message: 'PIPELINE_ERROR_DECODE' } })
  expect(page.text()).toContain('「海面」无法播放')
  expect(page.text()).not.toContain('PIPELINE_ERROR_DECODE')
  await page.click('详情')
  expect(page.text()).toContain('PIPELINE_ERROR_DECODE')
})

it('keeps Web Audio routes mounted across a monitor render', () => {
  const source = { connect: vi.fn(), disconnect: vi.fn() }
  const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } }
  class Context {
    state = 'running' as AudioContextState
    destination = {} as AudioDestinationNode
    createMediaElementSource = vi.fn(() => source as unknown as MediaElementAudioSourceNode)
    createGain = vi.fn(() => gain as unknown as GainNode)
    resume = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
  }
  vi.stubGlobal('AudioContext', Context)
  const props = { cut: cut(), frame: 12, playing: true, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} />)
  page.show(<Monitor {...props} />)
  expect(source.disconnect).not.toHaveBeenCalled()
  expect(gain.disconnect).not.toHaveBeenCalled()
})

it('plays picture and sound at their own speeds and follows their local ramps', () => {
  const node = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } }
  const routed = vi.fn((_media: HTMLMediaElement) => node)
  class Context {
    state = 'running'
    createMediaElementSource = routed
    createGain = () => node
    close = async () => undefined
  }
  vi.stubGlobal('AudioContext', Context)
  const edit = cut()
  edit.sounds[0]!.speed = 0.5
  const props = { cut: edit, playing: true, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={12} />)
  expect(routed.mock.calls.map(([media]) => [media.tagName, media.playbackRate])).toEqual([
    ['VIDEO', 1],
    ['AUDIO', 0.5],
  ])
  const curve = [
    { frame: 0, speed: 1 },
    { frame: 24, speed: 3 },
  ]
  edit.clips[0]!.retime = { curve, preservePitch: false }
  edit.sounds[0]!.start = 6
  edit.sounds[0]!.retime = { curve }
  page.show(<Monitor {...props} frame={18} />)
  expect(routed.mock.calls.map(([media]) => [media.playbackRate, media.preservesPitch])).toEqual([
    [2.5, false],
    [2, true],
  ])
})

it.each([0, 48])('does not step back from frame %i when playback starts during a paint', (frame) => {
  const firstPaint = performance.now() - 1
  const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  const onSeek = vi.fn()
  const edit = cutOf({}, { id: 'next', source: undefined })
  mount(<Monitor cut={edit} frame={frame} playing onSeek={onSeek} onPause={vi.fn()} />)
  request.mock.calls[0]![0](firstPaint)
  expect(onSeek).toHaveBeenCalledWith(frame)
  request.mock.calls[1]![0](performance.now() + 250)
  expect(onSeek.mock.lastCall?.[0]).toBeGreaterThan(frame)
})

it('continues on the next shot when the previous media finishes cancelling its play request', async () => {
  const onPause = vi.fn()
  const edit = cutOf({}, { id: 'second', source: undefined })
  const props = { cut: edit, frame: 47, playing: false, onPause, onSeek: vi.fn() }
  const page = mount(<Monitor {...props} />)
  let interrupt!: () => void
  const play = vi.fn(
    () =>
      new Promise<void>((_, reject) => {
        interrupt = () => reject(new DOMException('Interrupted', 'AbortError'))
      }),
  )
  await page.fire('loadedmetadata', 'film-monitor-picture', {}, { play })
  page.show(<Monitor {...props} playing />)
  expect(play).toHaveBeenCalledOnce()
  page.show(<Monitor {...props} frame={48} playing />)
  interrupt()
  await Promise.resolve()
  expect(onPause).not.toHaveBeenCalled()
})

it('plays continuously across frames after React checks the mounted refs twice', async () => {
  const props = { cut: cut(), onSeek: vi.fn(), onPause: vi.fn() }
  const monitor = (frame: number) => (
    <StrictMode>
      <Monitor {...props} frame={frame} playing={frame > 0} />
    </StrictMode>
  )
  const page = mount(monitor(0))
  const play = vi.fn().mockResolvedValue(undefined)
  const pause = vi.fn()
  await page.fire('loadedmetadata', 'film-monitor-picture', {}, { play, pause })
  page.show(monitor(1))
  page.show(monitor(2))
  page.show(monitor(3))
  expect(play).toHaveBeenCalledOnce()
  expect(pause).not.toHaveBeenCalled()
})

it('stays on the last picture of a video that ends before its clip, which played there would begin again', async () => {
  const source = { ...stored().clips[0]!.source!, duration: 1 }
  const props = { cut: cutOf({ source }), onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={30} playing={false} />)
  const [play, times] = [vi.fn().mockResolvedValue(undefined), [] as number[]]
  const pause = function (this: HTMLMediaElement) {
    times.push(this.currentTime)
  }
  await page.fire('loadedmetadata', 'film-monitor-picture', {}, { play, pause, currentTime: 0 })
  for (const frame of [30, 31, 32]) page.show(<Monitor {...props} frame={frame} playing />)
  expect([play.mock.calls.length, new Set(times)]).toEqual([0, new Set([23 / 24])])
  page.show(<Monitor {...props} frame={0} playing />)
  expect(play).toHaveBeenCalledOnce()
})

it.each([
  { retime: { freeze: true }, frames: 240, at: [0, 24, 120], expected: [12, 12, 12] },
  { retime: { reverse: true }, frames: 48, at: [0, 24, 47], expected: [59, 35, 12] },
])('seeks a $retime picture silently without playing it forwards', async ({ retime, frames, at, expected }) => {
  const props = { cut: cutOf({ frames, inFrame: 12, retime }), onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={0} playing={false} />)
  const play = vi.fn().mockResolvedValue(undefined)
  const times: [number, boolean][] = []
  const pause = function (this: HTMLMediaElement) {
    times.push([this.currentTime, this.muted])
  }
  await page.fire('loadedmetadata', 'film-monitor-picture', {}, { play, pause, currentTime: 0 })
  for (const frame of at) page.show(<Monitor {...props} frame={frame} playing />)
  expect(times).toEqual(expected.map((frame) => [frame / 24, true]))
  expect(play).not.toHaveBeenCalled()
  expect(props.onPause).not.toHaveBeenCalled()
})

it('seeks a paused video even when moving just one frame', async () => {
  const props = { cut: cut(), playing: false, onPause: vi.fn(), onSeek: vi.fn() }
  const page = mount(<Monitor {...props} frame={0} />)
  await page.fire('loadedmetadata', 'film-monitor-picture', {}, { currentTime: 0 })
  const times: number[] = []
  await page.fire(
    'timeupdate',
    'film-monitor-picture',
    {},
    {
      pause(this: HTMLMediaElement) {
        times.push(this.currentTime)
      },
    },
  )
  page.show(<Monitor {...props} frame={1} />)
  expect(times.at(-1)).toBeCloseTo(1 / 24)
})

it.each([
  ['up', 100, 0, 33],
  ['down past the foot', 100, 10_000, 0],
  ['up until the text meets the top', 100, -10_000, 80],
])('drags the captions %s, and tells their height once they are let go', async (_, from, to, height) => {
  const onCaptionHeight = vi.fn()
  const page = mount(
    <Monitor cut={cut()} frame={12} playing={false} onSeek={vi.fn()} onPause={vi.fn()} onCaptionHeight={onCaptionHeight} />,
  )
  const box = { offsetParent: { clientHeight: 400 }, offsetHeight: 80 }
  await page.fire('pointerdown', 'film-monitor-captions', { button: 0, pointerId: 1, clientY: from })
  await page.fire('pointermove', 'film-monitor-captions', { pointerId: 1, buttons: 1, clientY: to }, box)
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ bottom: `${height}%` })
  expect(onCaptionHeight).not.toHaveBeenCalled()
  await page.fire('pointerup', 'film-monitor-captions', { pointerId: 1 })
  expect(onCaptionHeight).toHaveBeenCalledExactlyOnceWith(height)
})

/** A page whose captions the person has begun to drag, with their box as tall as `share` of the picture. */
async function dragging() {
  const onCaptionHeight = vi.fn()
  const at = (frame: number, over: Partial<ReturnType<typeof cut>> = {}) => (
    <Monitor
      cut={{ ...cut(), ...over }}
      frame={frame}
      playing={false}
      onSeek={vi.fn()}
      onPause={vi.fn()}
      onCaptionHeight={onCaptionHeight}
    />
  )
  const page = mount(at(12))
  const box = { offsetParent: { clientHeight: 400 }, offsetHeight: 80 }
  await page.fire('pointerdown', 'film-monitor-captions', { button: 0, pointerId: 1, clientY: 100 }, box)
  return { page, at, onCaptionHeight }
}

it('ends a drag where the captions are gone before they are let go', async () => {
  const { page, at, onCaptionHeight } = await dragging()
  page.show(at(40))
  page.show(at(12))
  await page.fire('pointermove', 'film-monitor-captions', { pointerId: 1, buttons: 1, clientY: 0 })
  await page.fire('pointerup', 'film-monitor-captions', { pointerId: 1 })
  expect(onCaptionHeight).not.toHaveBeenCalled()
})

it('ends a drag once the pointer moves with no button held', async () => {
  const { page, onCaptionHeight } = await dragging()
  await page.fire('pointermove', 'film-monitor-captions', { pointerId: 1, buttons: 0, clientY: 0 })
  await page.fire('pointerup', 'film-monitor-captions', { pointerId: 1 })
  expect(onCaptionHeight).not.toHaveBeenCalled()
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ bottom: '8%' })
})

it('shows captions too tall for their height only as high as all their lines have room', async () => {
  const { page, at } = await dragging()
  await page.fire('pointerup', 'film-monitor-captions', { pointerId: 1 })
  page.show(at(12, { captionHeight: 90 }))
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ bottom: '80%' })
})
