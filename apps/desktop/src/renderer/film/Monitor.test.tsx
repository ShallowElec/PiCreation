import { expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { neutralGrade, type Box } from '@picreation/kernel/shared/finish'
import { identity } from '@picreation/kernel/shared/motion'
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

it('continues the clock and audio on black after the last picture, stopping at the longest track', () => {
  const edit = cut()
  edit.sounds[0]!.frames = 72
  const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  const [onSeek, onPause] = [vi.fn(), vi.fn()]
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const page = mount(<Monitor cut={edit} frame={48} playing onSeek={onSeek} onPause={onPause} />)
  clock.mockRestore()
  expect(page.tagged('video')).toEqual([])
  expect(page.text()).toBe('')
  expect(page.tagged('audio').map((audio) => audio.src)).toEqual([`assets/${asset('b', 'wav')}`])
  request.mock.calls[0]![0](1500)
  expect(onSeek).toHaveBeenCalledWith(60)
  expect(onPause).not.toHaveBeenCalled()
  request.mock.calls[1]![0](2000)
  expect(onSeek).toHaveBeenLastCalledWith(72)
  expect(onPause).toHaveBeenCalledOnce()
})

it('wraps at the exclusive out point without losing time to delayed paints or starting outside the selection', async () => {
  const request = vi.fn<(callback: FrameRequestCallback) => number>(() => 1)
  vi.stubGlobal('requestAnimationFrame', request)
  const [onSeek, onPause] = [vi.fn(), vi.fn()]
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000)
  const page = mount(<Monitor cut={cut()} frame={0} playing loop={{ start: 12, end: 18 }} onSeek={onSeek} onPause={onPause} />)
  clock.mockRestore()
  for (const time of [1000, 1249, 1250, 2100]) await page.settle(() => request.mock.calls.at(-1)![0](time))
  expect(onSeek.mock.calls.map(([frame]) => frame)).toEqual([12, 17, 12, 14])
  expect(onPause).not.toHaveBeenCalled()
})

it('reduces the actual video raster while keeping the same video at the project frame', async () => {
  const props = { cut: cut(), playing: false, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={0} resolution={0.5} />)
  const drawImage = vi.fn()
  await page.fire('resize', 'film-monitor-raster', {}, { getContext: () => ({ drawImage, clearRect: vi.fn() }) })
  const times: number[] = []
  const video = {
    currentTime: 0,
    readyState: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    pause(this: HTMLMediaElement) {
      times.push(this.currentTime)
    },
  }
  await page.fire('loadeddata', 'film-monitor-picture', {}, video)
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 960, 540)
  page.show(<Monitor {...props} frame={12} resolution={0.25} />)
  expect(page.tagged('canvas')).toEqual([expect.objectContaining({ width: 480, height: 270 })])
  expect(drawImage).toHaveBeenLastCalledWith(expect.anything(), 0, 0, 480, 270)
  expect(times.at(-1)).toBe(0.5)
  page.show(<Monitor {...props} frame={13} resolution={1} />)
  expect(page.tagged('canvas')).toEqual([])
  expect(times.at(-1)).toBe(13 / 24)
})

it.each([1, 0.25])('applies an sRGB exposure stop to the picture at resolution %s, not to the captions', (resolution) => {
  const edit = cutOf({ grade: { ...neutralGrade, exposure: 1 } })
  const props = { frame: 12, playing: false, onSeek: vi.fn(), onPause: vi.fn(), resolution }
  const page = mount(<Monitor {...props} cut={edit} />)
  const filter = page.tagged('filter')[0]!
  expect(filter['color-interpolation-filters']).toBe('sRGB')
  expect(page.styleOf('film-monitor-layer')?.filter).toBe(`url(#${filter.id})`)
  const matrix = page.tagged('fecolormatrix')[0]!.values!.split(' ').map(Number)
  expect([matrix[0], matrix[6], matrix[12], matrix[18]]).toEqual([2, 2, 2, 1])
  expect(page.styleOf('film-monitor-captions')?.filter).toBeFalsy()
  page.show(<Monitor {...props} cut={cut()} />)
  expect(page.styleOf('film-monitor-layer')?.filter).toBeFalsy()
})

it('the silent comparison seeks through a busy decoder to the last available source frame without advancing transport', async () => {
  const request = vi.fn()
  vi.stubGlobal('requestAnimationFrame', request)
  const edit = cutOf({ inFrame: 3, source: { ...stored().clips[0]!.source!, duration: undefined } })
  const props = { cut: edit, passive: true, onSeek: vi.fn(), onPause: vi.fn(), onSelect: vi.fn(), resolution: 0.5 }
  const page = mount(<Monitor {...props} frame={12} playing />)
  const frames: [number, boolean][] = []
  const drawImage = (video: HTMLVideoElement) => frames.push([video.currentTime, video.muted])
  await page.fire('resize', 'film-monitor-raster', {}, { getContext: () => ({ drawImage, clearRect: vi.fn() }) })
  const play = vi.fn()
  await page.fire(
    'loadedmetadata',
    'film-monitor-picture',
    {},
    {
      currentTime: 0,
      videoWidth: 640,
      videoHeight: 360,
      readyState: 2,
      duration: 1,
      play,
    },
  )
  await page.fire('loadeddata', 'film-monitor-picture')
  expect(frames.at(-1)).toEqual([15 / 24, true])
  await page.fire('seeking', 'film-monitor-picture', {}, { seeking: true })
  page.show(<Monitor {...props} frame={15} playing />)
  page.show(<Monitor {...props} frame={47} playing={false} />)
  await page.fire('seeked', 'film-monitor-picture', {}, { seeking: false })
  await page.fire('seeked', 'film-monitor-picture')
  expect(frames.at(-1)).toEqual([23 / 24, true])
  expect(page.tagged('audio')).toEqual([])
  expect(page.said()).not.toContain('选择画面「海面」')
  expect(play).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

const target = '框选画面区域'
const screen = { getBoundingClientRect: () => ({ left: 100, top: 20, width: 400, height: 200 }) }
const choosing = () => ({
  cut: cut(),
  frame: 12,
  playing: false,
  onSeek: vi.fn(),
  onPause: vi.fn(),
  onSelect: vi.fn(),
  boxing: true,
  onBox: vi.fn(),
})

it('clips a backwards drag to the displayed programme, not the preview raster or the transformed picture', async () => {
  const props = choosing()
  props.cut.clips[0]!.transform = { ...identity, scale: 2, x: 0.1 }
  const page = mount(<Monitor {...props} resolution={0.25} />)
  expect(page.said()).not.toContain('选择画面「海面」')
  await page.fire('pointerdown', target, { button: 0, pointerId: 1, clientX: 400, clientY: 170 }, screen)
  await page.fire('pointermove', target, { buttons: 1, pointerId: 1, clientX: 50, clientY: 70 })
  expect(page.styleOf('film-box-area')).toMatchObject({ left: '0%', top: '25%', width: '75%', height: '50%' })
  expect(props.onBox).not.toHaveBeenCalled()
  await page.fire('pointerup', target, { pointerId: 1, clientX: 50, clientY: 70 })
  expect(props.onBox).toHaveBeenCalledExactlyOnceWith([0, 0.25, 0.75, 0.75])
  expect(props.onSelect).not.toHaveBeenCalled()
})

it('keeps the committed box after cancelling a resize and discards a drag when the frame changes', async () => {
  const box: Box = [0.25, 0.25, 0.75, 0.75]
  const props = { ...choosing(), box }
  const page = mount(<Monitor {...props} />)
  await page.fire('resize', target, {}, screen)
  const grab = { button: 0, pointerId: 2, clientX: 200, clientY: 70 }
  await page.fire('pointerdown', 'nw', grab)
  await page.fire('pointermove', target, { buttons: 1, pointerId: 2, clientX: 100, clientY: 20 })
  expect(page.styleOf('film-box-area')).toMatchObject({ left: '0%', top: '0%' })
  await page.key('Escape')
  expect(page.styleOf('film-box-area')).toMatchObject({ left: '25%', top: '25%' })
  await page.fire('pointerdown', 'film-box-area', grab)
  page.show(<Monitor {...props} frame={13} />)
  await page.fire('pointerup', target, { pointerId: 2, clientX: 300, clientY: 100 })
  expect(props.onBox).not.toHaveBeenCalled()
  page.show(<Monitor {...props} boxing={false} />)
  expect(page.said()).not.toContain(target)
  await page.click('清除画面选框')
  expect(props.onBox).toHaveBeenCalledExactlyOnceWith(undefined)
})

it('lets the keyboard position and size a box, but hides it while playing or comparing', async () => {
  const props = choosing()
  const page = mount(<Monitor {...props} />)
  await page.key('ArrowRight')
  await page.fire('keydown', target, { key: 'ArrowUp', shiftKey: true })
  await page.key('Enter')
  const box: Box = [0.26, 0.25, 0.76, 0.74]
  expect(props.onBox).toHaveBeenCalledExactlyOnceWith(box)
  page.show(<Monitor {...props} box={box} playing />)
  expect(page.styleOf('film-box-area')).toBeUndefined()
  page.show(<Monitor {...props} box={box} passive />)
  expect(page.styleOf('film-box-area')).toBeUndefined()
})

it('plays a styled title on its own track and commits its bottom centre independently of subtitle height', async () => {
  const edit = cut()
  edit.clips = []
  edit.sounds = []
  edit.captions = [
    {
      id: 'title',
      lane: 1,
      text: '码头',
      start: 0,
      frames: 48,
      style: { font: 'mono', size: 10, color: '#FFF0BE', background: '#252525', x: 20, y: 50 },
    },
  ]
  const [onCaptionPosition, onCaptionHeight] = [vi.fn(), vi.fn()]
  const props = { frame: 12, playing: false, onSeek: vi.fn(), onPause: vi.fn(), onCaptionPosition, onCaptionHeight }
  const page = mount(<Monitor {...props} cut={edit} />)
  expect(page.text()).toBe('码头')
  expect(page.styleOf('film-monitor-captions')).toMatchObject({ bottom: '50%', left: '20%' })
  expect(page.styleOf('film-monitor-text')).toMatchObject({ color: '#FFF0BE', background: '#252525', fontSize: '10cqh' })
  const box = { offsetParent: { clientHeight: 400, clientWidth: 800 }, offsetHeight: 80 }
  await page.fire('pointerdown', 'film-monitor-captions', { button: 0, pointerId: 2, clientX: 160, clientY: 200 }, box)
  await page.fire('pointermove', 'film-monitor-captions', { buttons: 1, pointerId: 2, clientX: 400, clientY: 300 })
  expect(onCaptionPosition).not.toHaveBeenCalled()
  await page.fire('pointerup', 'film-monitor-captions', { pointerId: 2 })
  expect(onCaptionPosition).toHaveBeenCalledExactlyOnceWith('title', 75, 50)
  expect(onCaptionHeight).not.toHaveBeenCalled()
  page.show(<Monitor {...props} cut={{ ...edit, muted: ['captions'] }} />)
  expect(page.text()).toBe('')
})

it.each([
  ['film-monitor-target', 100, 100, 140, 50, { x: 0.1, y: -0.25 }],
  ['film-monitor-corner', 0, 0, 100, 50, { scale: 0.5 }],
  ['旋转画面', 100, 10, 145, 10, { rotation: 45 }],
  ['不透明度', 200, 10, 175, 10, { opacity: 0.75 }],
] as const)(
  'previews the %s gesture on the selected picture, committing only at release',
  async (target, x, y, clientX, clientY, change) => {
    const onTransform = vi.fn()
    const props = { cut: cut(), selected: 'picture', frame: 0, playing: false, onSeek: vi.fn(), onPause: vi.fn(), onTransform }
    const page = mount(<Monitor {...props} />)
    await page.fire('resize', 'film-monitor-controls', {}, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }) })
    const before = { ...page.styleOf('film-monitor-layer') }
    await page.fire('pointerdown', target, { button: 0, pointerId: 1, clientX: x, clientY: y })
    await page.fire('pointermove', target, { buttons: 1, pointerId: 1, clientX, clientY })
    expect(page.styleOf('film-monitor-layer')).not.toMatchObject(before)
    expect(onTransform).not.toHaveBeenCalled()
    await page.fire('pointerup', target, { pointerId: 1, clientX, clientY })
    expect(onTransform).toHaveBeenCalledExactlyOnceWith('picture', { ...identity, ...change })
  },
)

it('selects a moving overlay without seeking and discards a cancelled gesture', async () => {
  const edit = cut()
  const clip = edit.clips[0]!
  edit.overlays = [
    {
      ...clip,
      id: 'detail',
      source: { kind: 'image', name: '小船', asset: asset('c', 'png') },
      start: 48,
      lane: 1,
      name: '小船',
      keyframes: [
        { frame: 0, rotation: 0 },
        { frame: 12, rotation: 20 },
      ],
    },
  ]
  const [onSelect, onTransform, onSeek] = [vi.fn(), vi.fn(), vi.fn()]
  const props = { cut: edit, playing: false, frame: 54, onSelect, onTransform, onSeek, onPause: vi.fn() }
  const page = mount(<Monitor {...props} />)
  expect(page.styleOf('film-monitor-layer')?.transform).toContain('rotate(10deg)')
  await page.click('选择画面「小船」')
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('detail')
  expect(onSeek).not.toHaveBeenCalled()
  page.show(<Monitor {...props} selected="detail" />)
  await page.fire('resize', 'film-monitor-controls', {}, { getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }) })
  await page.fire('pointerdown', '旋转画面', { button: 0, pointerId: 1, clientX: 100 })
  await page.fire('pointermove', '旋转画面', { buttons: 1, pointerId: 1, clientX: 130 })
  expect(page.styleOf('film-monitor-layer')?.transform).toContain('rotate(40deg)')
  await page.fire('pointercancel', '旋转画面', { pointerId: 1 })
  await page.fire('pointerup', '旋转画面', { pointerId: 1 })
  expect(onTransform).not.toHaveBeenCalled()
  expect(page.styleOf('film-monitor-layer')?.transform).toContain('rotate(10deg)')
  await page.fire('keydown', '旋转画面', { key: 'ArrowRight' })
  expect(onTransform).toHaveBeenCalledExactlyOnceWith('detail', { ...identity, rotation: 11 })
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

it('keeps Web Audio routes mounted across a monitor render and releases them when their clips end', async () => {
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
  page.show(<Monitor {...props} frame={48} />)
  await Promise.resolve()
  expect(source.disconnect).toHaveBeenCalledTimes(2)
  expect(gain.disconnect).toHaveBeenCalledTimes(2)
})

it('keeps separate master levels for the picture sound and the independent dialogue', () => {
  const gains: { value: number }[] = []
  class Context {
    state = 'running'
    createMediaElementSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    createGain() {
      const gain = { value: 0 }
      gains.push(gain)
      return { connect: vi.fn(), disconnect: vi.fn(), gain }
    }
    close = async () => undefined
  }
  vi.stubGlobal('AudioContext', Context)
  const edit = cutOf({ volume: 0.5, master: { gain: 0.25, denoise: false, enhance: false } })
  edit.sounds[0]!.master = { gain: 2, denoise: false, enhance: false }
  mount(<Monitor cut={edit} frame={12} playing onSeek={vi.fn()} onPause={vi.fn()} />)
  expect(gains.map(({ value }) => value)).toEqual([0.125, 2])
})

it('pans each source on its own clip clock and clears the route on undo or unmount', async () => {
  const gains: { value: number }[] = []
  const panners: { pan: { value: number }; disconnect: ReturnType<typeof vi.fn> }[] = []
  class Context {
    state = 'running'
    destination = {}
    createMediaElementSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
    createGain() {
      const gain = { value: 0 }
      gains.push(gain)
      return { connect: vi.fn(), disconnect: vi.fn(), gain }
    }
    createStereoPanner() {
      const node = { pan: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() }
      panners.push(node)
      return node
    }
    close = async () => undefined
  }
  vi.stubGlobal('AudioContext', Context)
  const spatial = { pan: -1, distance: 0, keys: [{ frame: 12, pan: 1, distance: 1 }] }
  const edit = cutOf({ spatial })
  edit.sounds[0]!.start = 6
  edit.sounds[0]!.spatial = spatial
  const props = { cut: edit, playing: true, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={9} />)
  expect(panners.map((node) => node.pan.value)).toEqual([0.5, -0.5])
  page.show(<Monitor {...props} frame={12} />)
  expect(panners.map((node) => node.pan.value)).toEqual([1, 0])
  expect(gains[0]!.value).toBeCloseTo(10 ** (-18 / 20) / 2)
  expect(gains[1]!.value).toBeCloseTo(10 ** (-9 / 20))
  page.show(<Monitor {...props} cut={cut()} frame={13} />)
  expect(panners.map((node) => node.pan.value)).toEqual([0, 0])
  expect(gains.map(({ value }) => value)).toEqual([1, 1])
  page.show(<Monitor {...props} frame={60} />)
  await Promise.resolve()
  for (const panner of panners) expect(panner.disconnect).toHaveBeenCalledOnce()
})

it('plays a sound at its own speed', () => {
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
  mount(<Monitor cut={edit} frame={12} playing onSeek={vi.fn()} onPause={vi.fn()} />)
  expect(routed.mock.calls.map(([media]) => [media.tagName, media.playbackRate])).toEqual([
    ['VIDEO', 1],
    ['AUDIO', 0.5],
  ])
})

it('follows each speed ramp in clip-local time and restores pitch preservation when it is no longer disabled', () => {
  const media: HTMLMediaElement[] = []
  const node = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } }
  class Context {
    state = 'running'
    createMediaElementSource(element: HTMLMediaElement) {
      media.push(element)
      return node
    }
    createGain = () => node
    close = async () => undefined
  }
  vi.stubGlobal('AudioContext', Context)
  const curve = [
    { frame: 0, speed: 1 },
    { frame: 24, speed: 3 },
  ]
  const edit = cutOf({ retime: { curve, preservePitch: false } })
  edit.sounds[0]!.start = 6
  edit.sounds[0]!.retime = { curve }
  const props = { cut: edit, playing: true, onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={12} />)
  const rates = () => media.map(({ playbackRate, preservesPitch }) => [playbackRate, preservesPitch])
  expect(rates()).toEqual([
    [2, false],
    [1.5, true],
  ])
  page.show(<Monitor {...props} frame={18} />)
  expect(rates()).toEqual([
    [2.5, false],
    [2, true],
  ])
  page.show(<Monitor {...props} cut={cut()} frame={19} />)
  expect(rates()).toEqual([
    [1, true],
    [1, true],
  ])
})

it('seeks a reverse or frozen picture without playing it forwards, and signals when audio needs a render', async () => {
  const props = { cut: cutOf({ inFrame: 3, retime: { reverse: true } }), onSeek: vi.fn(), onPause: vi.fn() }
  const page = mount(<Monitor {...props} frame={0} playing={false} />)
  const play = vi.fn().mockResolvedValue(undefined)
  const times: [number, boolean][] = []
  await page.fire(
    'loadedmetadata',
    'film-monitor-picture',
    {},
    {
      play,
      currentTime: 0,
      pause(this: HTMLMediaElement) {
        times.push([this.currentTime, this.muted])
      },
    },
  )
  page.show(<Monitor {...props} frame={0} playing />)
  expect(times.at(-1)).toEqual([50 / 24, true])
  page.show(<Monitor {...props} frame={24} playing />)
  expect(times.at(-1)).toEqual([26 / 24, true])
  page.show(<Monitor {...props} frame={47} playing />)
  expect(times.at(-1)).toEqual([3 / 24, true])
  page.show(<Monitor {...props} frame={12} playing />)
  expect(times.at(-1)).toEqual([38 / 24, true])
  expect(page.text()).toContain('需预渲染才能试听')
  await page.fire('seeking', 'film-monitor-picture', {}, { seeking: true })
  page.show(<Monitor {...props} frame={13} playing />)
  expect(times.at(-1)).toEqual([38 / 24, true])
  page.show(<Monitor {...props} frame={13} playing={false} />)
  expect(times.at(-1)).toEqual([37 / 24, true])
  await page.fire('seeked', 'film-monitor-picture', {}, { seeking: false })
  const frozen = cutOf({ inFrame: 3, frames: 240, retime: { freeze: true } })
  for (const frame of [13, 0, 24, 120]) {
    page.show(<Monitor {...props} cut={frozen} frame={frame} playing />)
    expect(times.at(-1)).toEqual([3 / 24, true])
  }
  expect(page.text()).not.toContain('需预渲染才能试听')
  expect(play).not.toHaveBeenCalled()
  expect(props.onPause).not.toHaveBeenCalled()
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
