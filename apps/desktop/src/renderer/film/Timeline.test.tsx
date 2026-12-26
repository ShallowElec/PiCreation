import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { snapToTimeline, timelineFitScale, timelineMoveIndex, timelineRulerTime, Timeline } from './Timeline'
import type { Cut } from '@picreation/kernel/shared/timeline'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const asset = `${'a'.repeat(64)}.png`
const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'shot-1',
      name: '防波堤',
      source: { asset, kind: 'image', name: '防波堤' },
      inFrame: 0,
      frames: 120,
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
      start: 100,
      frames: 80,
      track: 'dialogue',
      source: { asset, kind: 'audio', name: '父亲录音' },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ],
  captions: [{ id: 'caption', start: 100, frames: 50, text: '等潮水退去。' }],
  locked: [],
  muted: [],
  solo: [],
  sync: ['dialogue'],
}
const render = (over: Partial<ComponentProps<typeof Timeline>> = {}) => {
  const props = {
    cut,
    frame: 0,
    selected: undefined,
    onSelect: vi.fn(),
    onSeek: vi.fn(),
    onEdit: vi.fn(),
    onChange: vi.fn(),
    readOnly: false,
    ...over,
  }
  return { props, page: mount(<Timeline {...props} />) }
}

it('keeps unused sound tracks collapsed while retaining picture, captions, dialogue and overflow repair', () => {
  const { page } = render()
  expect(page.text()).toContain('V1 画面')
  expect(page.text()).toContain('T1 字幕')
  expect(['A1 对白', '父亲录音', '越界', '显示其他音轨'].every((text) => page.text().includes(text))).toBe(true)
  expect(page.text()).not.toContain('A2 环境')
  expect(page.text()).not.toContain('空轨')
})

it('shows populated audio tracks and lets the editor toggle subtitles separately from solo audio', async () => {
  const sound = { ...cut.sounds[0]!, id: 'music', track: 'music' as const, source: { ...cut.sounds[0]!.source!, name: '片尾曲' } }
  const { page, props } = render({ cut: { ...cut, sounds: [sound] } })
  expect(page.text()).toContain('片尾曲')
  expect(page.said()).not.toContain('T1 字幕 独奏')
  await page.click('隐藏预览字幕')
  expect(props.onChange).toHaveBeenCalledWith(expect.objectContaining({ muted: ['captions'] }))
})

it('leaves a file too large for the page to hold without a waveform', async () => {
  vi.stubGlobal(
    'AudioContext',
    class {
      decodeAudioData = async () => ({ sampleRate: 1, getChannelData: () => new Float32Array(9) })
      close = async () => undefined
    },
  )
  const labels = async (name: string, bytes: number) => {
    const headers = new Headers({ 'content-length': `${bytes}` })
    vi.stubGlobal('fetch', async () => ({ headers, arrayBuffer: async () => new ArrayBuffer(0) }))
    const { page } = render({ audioUrl: () => name })
    await page.settle()
    return page.tagged('span').flatMap((span) => (span.class?.startsWith('film-wave') ? [span['aria-label']] : []))
  }
  expect(await labels('voice.wav', 2_000_000)).toEqual(['声音波形'])
  expect(await labels('film.mp4', 2_000_000_000)).toEqual(['未读取波形'])
})

it('repairs an overflowing recording by moving it to the prior cut or extending the final picture', async () => {
  const { props, page } = render()
  await page.click('移到前一切点')
  await page.click('延长末镜')
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'moveSound', sound: 'voice', start: 0 })
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'fixOverflow', sound: 'voice', fix: 'extendPicture' })
})

it('draws what is left out with its clip as it draws the clip', () => {
  const clips = [
    { ...cut.clips[0]!, excluded: true },
    { ...cut.clips[0]!, id: 'shot-2' },
  ]
  const sounds: Cut['sounds'] = [
    { ...cut.sounds[0]!, start: ['shot-1', 20, 'picture'] },
    { ...cut.sounds[0]!, id: 'later', start: ['shot-2', 20] },
  ]
  const captions: Cut['captions'] = [
    { ...cut.captions[0]!, start: ['shot-1', 30] },
    { ...cut.captions[0]!, id: 'over', start: ['shot-1', 100] },
  ]
  const { page } = render({ cut: { ...cut, clips, sounds, captions } })
  const out = (name: string) =>
    page.tagged('button').flatMap(({ class: names = '' }) => (names.includes(name) ? names.includes('excluded') : []))
  expect(['film-video', 'film-sound', 'film-caption'].map(out)).toEqual([
    [true, false],
    [true, false],
    [true, false],
  ])
})

it('snaps within eight screen pixels to the playhead or a cut and keeps a 5.5s to 3s drag exact', () => {
  const fps = 24
  const from = 5.5 * fps
  const to = 3 * fps
  expect(snapToTimeline(to + 2, [to], 3)).toBe(to)
  expect(snapToTimeline(to + 3, [to], 3)).toBe(to + 3)
  expect(snapToTimeline(to + 2, [to], 3, true)).toBe(to + 2)
  expect(snapToTimeline(to, [to], 8) - from).toBe(-60)
})

it('maps a picture drag to the full insertion slot after removing its own duration', () => {
  const clips = ['shot-1', 'shot-2', 'shot-3', 'shot-4'].map((id) => ({ ...cut.clips[0]!, id, name: id, frames: 24 }))
  const sequence = { ...cut, clips: [...clips.slice(0, 2), { ...clips[2]!, excluded: true }, clips[3]!] }
  expect(timelineMoveIndex(sequence, 'shot-1', 70)).toBe(3)
  expect(timelineMoveIndex(sequence, 'shot-4', 1)).toBe(0)
  expect(timelineMoveIndex(sequence, 'missing', 70)).toBeUndefined()
  const full = { ...cut, clips: ['a', 'b', 'c', 'd'].map((id) => ({ ...cut.clips[0]!, id, frames: 60 })) }
  expect(timelineMoveIndex(full, 'b', 180)).toBe(2)
})

it('reorders a picture across multiple clips and rolls an adjacent cut from its end handle', async () => {
  const clips = ['shot-1', 'shot-2', 'shot-3', 'shot-4'].map((id) => ({ ...cut.clips[0]!, id, name: id, frames: 60 }))
  const { page, props } = render({ cut: { ...cut, clips } })

  await page.fire('pointerdown', 'film-video', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-video', { clientX: 1_000, pointerId: 1 })
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'moveClip', clip: 'shot-1', to: 3 })

  const scale = timelineFitScale(240, 960)
  await page.fire('pointerdown', 'film-handle', { clientX: 100, pointerId: 2 })
  await page.fire('pointerup', 'film-handle', { clientX: 100 + 10 * scale, pointerId: 2 })
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'roll', left: 'shot-1', frames: 10 })
})

it('says on a clip how much of its video its shot is too short for', () => {
  const source = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video' as const, name: '灯塔', duration: 4 }
  const clip = { ...cut.clips[0]!, shotId: 'shot', source, inFrame: 0, frames: 3 * cut.fps }
  const { page } = render({ cut: { ...cut, clips: [clip], board: [{ id: 'shot', frames: clip.frames }] } })
  expect(page.text()).toContain('少 1s')
})

it('makes the last picture longer from its end handle', async () => {
  const { page, props } = render()
  const scale = timelineFitScale(Math.max(cut.fps * 8, cut.sounds[0]!.frames), 960)
  await page.fire('pointerdown', 'film-handle', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-handle', { clientX: 100 + 10 * scale, pointerId: 1 })
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith({ type: 'rippleTrim', clip: 'shot-1', frames: cut.clips[0]!.frames + 10 })
})

it('does not start a picture drag when the picture track is locked', async () => {
  const { page, props } = render({ cut: { ...cut, locked: ['picture'] } })
  await page.fire('pointerdown', 'film-video', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-video', { clientX: 1_000, pointerId: 1 })
  expect(props.onEdit).not.toHaveBeenCalled()
})

it('fits a twelve-second cut to the available lane and labels ruler time as minutes and seconds', () => {
  expect(timelineFitScale(12 * 24, 1436)).toBeCloseTo((1436 - 188 - 36) / (12 * 24))
  expect(timelineRulerTime(2 * 24, 24)).toBe('0:02')
})

it.each([
  { fps: 24, fit: 2, smaller: 3 },
  { fps: 25, fit: 5, smaller: 5 },
  { fps: 30, fit: 2, smaller: 3 },
  { fps: 48, fit: 4, smaller: 6 },
  { fps: 50, fit: 5, smaller: 10 },
  { fps: 60, fit: 4, smaller: 6 },
])('subdivides each second into whole frames at $fps fps as the scale changes', async ({ fps, fit, smaller }) => {
  const { page } = render({ cut: { ...cut, fps } })
  expect(page.text()).toContain(`每格 ${fit} 帧`)
  await page.click('缩小时间线')
  expect(page.text()).toContain(`每格 ${smaller} 帧`)
})

it('reads the unsnapped frame under a stationary pointer as the cut scrolls and the playhead advances', async ({ onTestFinished }) => {
  const animation = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((draw) => {
    queueMicrotask(() => draw(0))
    return 1
  })
  onTestFinished(() => animation.mockRestore())
  const { page, props } = render({ frame: 72, readOnly: true })
  const scale = timelineFitScale(8 * cut.fps, 960)
  const viewport = {
    getBoundingClientRect: () => ({ left: 10, top: 100 }),
    clientWidth: 600,
    clientHeight: 200,
    scrollLeft: 0,
  }
  const point = { clientX: 10 + 188 + 71 * scale, clientY: 120 }
  await page.fire('pointermove', 'film-timeline-scroll', point, viewport)
  expect(page.text()).toContain('指针00:02:23-1 帧')
  await page.fire('scroll', 'film-timeline-scroll', {}, { scrollLeft: 2 * scale })
  expect(page.text()).toContain('指针00:03:01+1 帧')
  expect(props.onSeek).not.toHaveBeenCalled()
  await page.fire('keydown', 'film-ruler', { key: 'ArrowRight' })
  expect(props.onSeek).toHaveBeenCalledExactlyOnceWith(73)
  page.show(<Timeline {...props} frame={73} />)
  expect(page.text()).toContain('指针00:03:010 帧')

  await page.fire('pointerdown', 'film-timeline-scroll', point)
  expect(page.text()).not.toContain('指针')
  await page.fire('pointermove', 'film-timeline-scroll', { ...point, buttons: 1 })
  expect(page.text()).not.toContain('指针')
  await page.fire('pointermove', 'film-timeline-scroll', { ...point, pointerType: 'touch' })
  expect(page.text()).not.toContain('指针')
  await page.fire('pointermove', 'film-timeline-scroll', { ...point, clientX: 197 })
  expect(page.text()).not.toContain('指针')
  await page.fire('pointermove', 'film-timeline-scroll', point)
  expect(page.text()).toContain('指针')
  await page.fire('pointerleave', 'film-timeline-scroll')
  expect(page.text()).not.toContain('指针')
})

it('keeps editing controls disabled for viewers', () => {
  const { page } = render({ readOnly: true })
  const muted = page.tagged('button').find((button) => button['aria-label'] === 'A1 对白 静音')
  expect(muted).toEqual(expect.objectContaining({ disabled: '' }))
})

it('shows compact track controls and an accessible frame ruler', () => {
  const { page } = render()
  expect(page.tagged('div').some((attrs) => attrs.role === 'slider' && attrs['aria-label'] === '播放头')).toBe(true)
  expect(page.said()).toEqual(expect.arrayContaining(['A1 对白 锁定', 'A1 对白 静音', 'A1 对白 独奏', 'A1 对白 同步']))
  expect(page.tagged('button').find((button) => button['data-film-clip'] === 'shot-1')).toBeDefined()
  expect(page.styleOf('film-playhead')?.left).toBe('188px')
})

it('renders workspace tools and states the precise audio overflow', () => {
  const { page } = render({ tools: <button type="button">分割</button> })
  expect(page.text()).toContain('分割')
  expect(page.text()).toContain('声音超出 2.50 秒')
})

it('reserves 未生成 for a missing source and falls back from an unreadable video', async () => {
  const video: Cut = { ...cut, clips: [{ ...cut.clips[0]!, source: { asset, kind: 'video', name: '海面' } }] }
  const { page } = render({ cut: video })
  expect(page.tagged('video')).toHaveLength(1)
  await page.fire('error', 'film-thumb')
  expect(page.text()).toContain('视频')

  const missing: Cut = { ...cut, clips: [{ ...cut.clips[0]!, source: undefined }] }
  expect(render({ cut: missing }).page.text()).toContain('未生成')
})

it('brings into sight what is chosen elsewhere, and leaves what was pressed in it where it is', async () => {
  const { props, page } = render()
  const scrolled = []
  await page.fire('pointerdown', 'film-video', { clientX: 100, pointerId: 1 })
  for (const selected of ['shot-1', 'voice']) {
    page.show(<Timeline {...props} selected={selected} />)
    scrolled.push(page.scrolled().map(({ attrs }) => attrs.class))
  }
  expect(scrolled).toEqual([[], ['film-item film-sound selected overflow']])
})

it('does not select an audio clip again after a real drag', async () => {
  const { props, page } = render()
  await page.fire('pointerdown', 'film-sound', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-sound', { clientX: 112, pointerId: 1 })
  await page.click('父亲录音声音超出 2.50 秒')
  expect(props.onSelect).toHaveBeenCalledTimes(1)
})
