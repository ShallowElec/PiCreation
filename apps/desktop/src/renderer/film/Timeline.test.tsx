import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { rulerInterval, snapToTimeline, timelineFitScale, timelineMoveIndex, timelineRulerTime, Timeline } from './Timeline'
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

it('keeps unused sound tracks collapsed and shows a black tail instead of treating longer layers as errors', () => {
  const { page } = render()
  expect(page.text()).toContain('V1 画面')
  expect(page.text()).toContain('T1 字幕')
  expect(['A1 对白', '父亲录音', '主轨补黑 2.50 秒', '显示其他音轨'].every((text) => page.text().includes(text))).toBe(true)
  expect(page.text()).not.toContain('越界')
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

// Widths as Inter sets them at 13 px: a digit 8.43, the colon 3.5, and 6 for the line and padding before them.
it.each([
  { minutes: 1, label: 3 * 8.43 + 9.5 },
  { minutes: 59, label: 4 * 8.43 + 9.5 },
  { minutes: 130, label: 5 * 8.43 + 9.5 },
])('keeps the ruler times of a $minutes-minute film apart at every zoom', ({ minutes, label }) => {
  for (let scale = 0.01; scale < 24; scale *= 1.05) {
    const unit = 24 * Math.max(1, Math.ceil(6 / (24 * scale)))
    expect(rulerInterval(minutes * 60 * 24, 24, scale, unit) * scale).toBeGreaterThan(label)
  }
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

it('zooms review flags with the ruler and opens the chosen review without selecting a clip', async () => {
  const onFinding = vi.fn()
  const { page, props } = render({
    findings: [
      { id: 'caption', frame: 30, text: '字幕超出安全区' },
      { id: 'light', frame: 24, text: '逆光' },
    ],
    onFinding,
    readOnly: true,
  })
  expect(page.said()).toContain('00:01:00 附近 2 个问题')
  await page.click('放大时间线')
  expect(page.styleOf('film-finding')?.left).toBe(`${188 + 24 * (timelineFitScale(192, 960) + 1)}px`)
  await page.click('定位问题 00:01:06 字幕超出安全区')
  expect(onFinding).toHaveBeenCalledExactlyOnceWith('caption')
  expect(props.onSeek).not.toHaveBeenCalled()
  expect(props.onSelect).not.toHaveBeenCalled()
})

it('keeps both findings at the same frame reachable by their own labels', async () => {
  const onFinding = vi.fn()
  const { page } = render({
    onFinding,
    findings: [
      { id: 'c', frame: 0, text: '台词挡住面部' },
      { id: 'a', frame: 0, text: '配乐盖住人声' },
    ],
  })
  await page.click('00:00:00 附近 2 个问题')
  await page.click('00:00:00 · 配乐盖住人声')
  expect(onFinding).toHaveBeenCalledExactlyOnceWith('a')
})

it('navigates chapters and coincident markers without touching the cut or changing the clip selection', async () => {
  const onRange = vi.fn()
  const onChapters = vi.fn()
  const { props, page } = render({
    cut: {
      ...cut,
      chapters: [
        { id: 'outro', kind: 'chapter', name: '落幕', start: 120, frames: 60 },
        { id: 'bell', kind: 'marker', name: '钟响', start: 24, frames: 1 },
        { id: 'sound', kind: 'marker', name: '余音', start: 24, frames: 32 },
        { id: 'opening', kind: 'chapter', name: '起航', start: 0, frames: 100 },
      ],
    },
    frame: 50,
    readOnly: true,
    onRange,
    onChapters,
  })
  await page.click('管理章节和标记')
  expect(onChapters).toHaveBeenCalledOnce()
  await page.click('上一章')
  await page.click('下一章')
  await page.click('00:01:00 附近 2 个标记')
  await page.click('00:01:00 · 余音')
  expect(onRange.mock.calls).toEqual([[{ start: 0, end: 100 }], [{ start: 120, end: 180 }], [{ start: 24, end: 56 }]])
  expect(props.onSeek).toHaveBeenLastCalledWith(24)
  expect(props.onSelect).not.toHaveBeenCalled()
  expect(props.onChange).not.toHaveBeenCalled()
})

it('fits a long chapter at its absolute start and restores the whole-film overview', async () => {
  const range = { start: 3000, end: 5400 }
  const { props, page } = render({
    cut: {
      ...cut,
      clips: [{ ...cut.clips[0]!, frames: 7200 }],
      chapters: [{ id: 'sea', kind: 'chapter', name: '海面', start: 3000, frames: 2400 }],
    },
    range,
    frame: range.start,
  })
  await page.fire('scroll', 'film-timeline-scroll', {}, { clientWidth: 960, scrollLeft: 0 })
  page.show(<Timeline {...props} zoom={range} />)
  expect(page.styleOf('film-in-out')?.width).toBe('736px')
  expect(page.styleOf('film-chapter')?.left).toBe(`${188 + 3000 * (736 / 2400)}px`)
  await page.fire('pointerdown', 'film-ruler', { clientX: 188 + 18, altKey: true })
  expect(props.onSeek).toHaveBeenCalledWith(3000)
  await page.click('适配时间线')
  expect(parseFloat(String(page.styleOf('film-in-out')?.width))).toBeCloseTo(736 / 3)
  await page.click('适配选段')
  expect(page.styleOf('film-in-out')?.width).toBe('736px')
})

it('snaps the ruler to chapter edges independently of the clip edges and leaves Alt precise', async () => {
  const { props, page } = render({ cut: { ...cut, chapters: [{ id: 'sea', kind: 'chapter', name: '海面', start: 30, frames: 30 }] } })
  const scale = timelineFitScale(192, 960)
  for (const altKey of [false, true]) await page.fire('pointerdown', 'film-ruler', { clientX: 188 + 59 * scale, altKey })
  expect(vi.mocked(props.onSeek).mock.calls).toEqual([[60], [59]])
})

it('shows compact track controls and an accessible frame ruler', () => {
  const { page } = render()
  expect(page.tagged('div').some((attrs) => attrs.role === 'slider' && attrs['aria-label'] === '播放头')).toBe(true)
  expect(page.said()).toEqual(expect.arrayContaining(['A1 对白 锁定', 'A1 对白 静音', 'A1 对白 独奏', 'A1 对白 同步']))
  expect(page.tagged('button').find((button) => button['data-film-clip'] === 'shot-1')).toBeDefined()
  expect(page.styleOf('film-playhead')?.left).toBe('188px')
})

it('renders workspace tools and measures the black background from the main track to the longest playable overlay', () => {
  const overlay = { ...cut.clips[0]!, id: 'v', source: cut.clips[0]!.source!, start: 120, frames: 240, lane: 2 }
  const { page } = render({
    tools: <button type="button">分割</button>,
    cut: { ...cut, overlays: [overlay, { ...overlay, id: 'gone', excluded: true, frames: 500 }] },
  })
  expect(page.text()).toContain('分割')
  expect(page.text()).toContain('主轨补黑 10.00 秒')
  expect(page.text()).toContain('V3 叠加')
  expect(page.styleOf('film-tail')?.width).toBe(`${240 * timelineFitScale(620, 960)}px`)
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
  expect(scrolled).toEqual([[], ['film-item film-sound selected']])
})

it('does not select an audio clip again after a real drag', async () => {
  const { props, page } = render()
  await page.fire('pointerdown', 'film-sound', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-sound', { clientX: 112, pointerId: 1 })
  await page.click('父亲录音')
  expect(props.onSelect).toHaveBeenCalledTimes(1)
})

it('lets titles and extra audio define the film without any main picture', () => {
  const { page } = render({
    cut: {
      ...cut,
      clips: [],
      captions: [{ ...cut.captions[0]!, lane: 1, start: 48, frames: 240 }],
      sounds: [{ ...cut.sounds[0]!, lane: 3 }],
    },
  })
  expect(page.text()).toContain('T2 标题')
  expect(page.text()).toContain('A1.3 对白')
  expect(page.text()).toContain('主轨补黑 12.00 秒')
  expect(page.said()).not.toContain('延长末镜')
  expect(Number(page.tagged('div').find((attrs) => attrs['aria-label'] === '播放头')?.['aria-valuemax'])).toBe(288)
})

it('drops a library item at the snapped frame of the chosen layer and leaves picture replacement to the workspace', async () => {
  const onDropSource = vi.fn()
  const { page } = render({ onDropSource, frame: 20 })
  const drop = (at: string, source: unknown) =>
    page.fire('drop', at, {
      clientX: 188 + 21 * timelineFitScale(192, 960),
      dataTransfer: { types: ['application/x-picreation-media'], getData: () => JSON.stringify(source) },
    })
  await page.click('添加画面叠加轨')
  await page.click('添加A1 对白 音轨')
  await drop('V2 叠加 轨道', cut.clips[0]!.source)
  await drop('A1.1 对白 轨道', cut.sounds[0]!.source)
  await drop('film-video', cut.clips[0]!.source)
  await drop('T1 字幕 轨道', cut.clips[0]!.source)
  await drop('V2 叠加 轨道', { kind: 'image' })
  expect(onDropSource.mock.calls).toEqual([
    [cut.clips[0]!.source, 20, { kind: 'overlay', lane: 1 }],
    [cut.sounds[0]!.source, 20, { kind: 'audio', lane: 1, track: 'dialogue' }],
  ])
})

it('toggles a clip once on a modified press, then drags the entire selection without collapsing it', async () => {
  const onToggle = vi.fn()
  const onMoveItems = vi.fn()
  const { page, props } = render({ selected: 'voice', selectedIds: ['voice', 'caption'], onToggle, onMoveItems })
  await page.fire('pointerdown', 'film-video', { ctrlKey: true, pointerId: 1 })
  await page.fire('click', 'film-video', { ctrlKey: true })
  expect(onToggle).toHaveBeenCalledExactlyOnceWith('shot-1')
  await page.fire('pointerdown', 'film-caption', { pointerId: 2, clientX: 100 })
  await page.fire('pointerup', 'film-caption', { pointerId: 2, clientX: 100 + 10 * timelineFitScale(192, 960) })
  await page.click('等潮水退去。')
  expect(onMoveItems).toHaveBeenCalledExactlyOnceWith(['voice', 'caption'], 10)
  expect(props.onSelect).not.toHaveBeenCalled()
})

it('keeps explicit groups together when the user begins on a single member', async () => {
  const onMoveItems = vi.fn()
  const { page } = render({
    cut: { ...cut, sounds: [{ ...cut.sounds[0]!, group: 'tide' }], captions: [{ ...cut.captions[0]!, group: 'tide' }] },
    onMoveItems,
  })
  await page.fire('pointerdown', 'film-sound', { clientX: 80, pointerId: 1 })
  await page.fire('pointerup', 'film-sound', { clientX: 80 - 20 * timelineFitScale(192, 960), pointerId: 1 })
  expect(onMoveItems).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(['voice', 'caption']), -20)
})

it('moves a caption to a title layer and an audio clip to a new lane without resetting its source or timing', async () => {
  const { page, props } = render()
  await page.click('添加标题轨')
  await page.fire('keydown', 'film-caption', { key: 'ArrowUp', ctrlKey: true })
  expect(props.onChange).toHaveBeenCalledWith(expect.objectContaining({ captions: [{ ...cut.captions[0]!, lane: 1 }] }))
  await page.click('添加A1 对白 音轨')
  await page.fire('keydown', 'film-sound', { key: 'ArrowDown', metaKey: true })
  expect(props.onChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ sounds: [{ ...cut.sounds[0]!, start: ['shot-1', 100], lane: 1 }] }),
  )
})

it('commits a diagonal drag to another overlay lane as one time and layer change', async () => {
  const overlay = { ...cut.clips[0]!, source: cut.clips[0]!.source!, id: 'v', name: '云', lane: 1, start: 48 }
  const { page, props } = render({ cut: { ...cut, overlays: [overlay] } })
  await page.click('添加画面叠加轨')
  const destination = { dataset: { lane: 'picture-2' } }
  Object.assign(document, { elementFromPoint: () => ({ closest: () => destination }) })
  await page.fire('scroll', 'film-timeline-scroll', {}, { contains: (node: unknown) => node === destination })
  await page.fire('pointerdown', '云，120 帧', { pointerId: 3, clientX: 200, clientY: 120 })
  await page.fire('pointerup', '云，120 帧', { pointerId: 3, clientX: 200 + 10 * timelineFitScale(192, 960), clientY: 60 })
  expect(props.onChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ overlays: [{ ...overlay, lane: 2, start: 58 }] }))
})

it('reveals a collapsed track on external selection and follows a playhead beyond the viewport', async () => {
  const { page, props } = render()
  await page.click('折叠 A1 对白')
  expect(page.text()).not.toContain('父亲录音')
  await page.fire('scroll', 'film-timeline-scroll', {}, { clientWidth: 400, scrollLeft: 0, getBoundingClientRect: () => ({ left: 0 }) })
  page.show(<Timeline {...props} selected="voice" frame={140} />)
  expect(page.scrolled().map(({ attrs }) => attrs['aria-label'])).toEqual(['父亲录音'])
  await page.fire('pointerdown', 'film-ruler', { clientX: 188, altKey: true })
  const left = vi.mocked(props.onSeek).mock.calls[0]![0]
  expect(left).toBeLessThanOrEqual(140)
  expect(left + (400 - 188) / timelineFitScale(192, 960)).toBeGreaterThan(140)
})

it('edits either end of each layer in cut frames, including a left trim on the first picture', async () => {
  const overlay = { ...cut.clips[0]!, source: cut.clips[0]!.source!, id: 'v', name: '云', lane: 1, start: 48 }
  const { page, props } = render({ cut: { ...cut, overlays: [overlay] } })
  const drag = async (name: string, frames: number) => {
    await page.fire('pointerdown', name, { clientX: 100, pointerId: 1 })
    await page.fire('pointerup', name, { clientX: 100 + frames * timelineFitScale(192, 960), pointerId: 1, altKey: true })
  }
  await drag('调整 防波堤 入点', 8)
  await drag('调整 云 入点', 7)
  await drag('调整 云 时长', 5)
  await drag('调整 父亲录音 入点', 6)
  await drag('调整 等潮水退去。 时长', -8)
  expect(vi.mocked(props.onEdit).mock.calls.map(([action]) => action)).toEqual([
    { type: 'trimStart', clip: 'shot-1', frames: 112 },
    { type: 'trimStart', clip: 'v', frames: 113 },
    { type: 'rippleTrim', clip: 'v', frames: 125 },
    { type: 'trimSound', sound: 'voice', start: 106 },
    { type: 'trimCaption', caption: 'caption', frames: 42 },
  ])
})

it('commits a volume drag just once and adds a local gain key where the waveform was double-clicked', async () => {
  const { page, props } = render()
  await page.fire('pointermove', 'film-gain', {}, { getBoundingClientRect: () => ({ left: 20, width: 160, height: 40 }) })
  await page.fire('pointerdown', 'film-volume-line', { pointerId: 1, clientX: 40, clientY: 100 })
  await page.fire('pointermove', 'film-volume-line', { pointerId: 1, clientX: 40, clientY: 94 })
  expect(props.onChange).not.toHaveBeenCalled()
  expect(page.text()).toContain('160%')
  await page.fire('pointerup', 'film-volume-line', { pointerId: 1, clientX: 40, clientY: 90 })
  expect(props.onChange).toHaveBeenCalledExactlyOnceWith({ ...cut, sounds: [{ ...cut.sounds[0]!, volume: 2 }] })
  await page.fire('dblclick', 'film-volume-line', { clientX: 100 })
  expect(props.onChange).toHaveBeenLastCalledWith({ ...cut, sounds: [{ ...cut.sounds[0]!, keyframes: [{ frame: 40, volume: 1 }] }] })
})

it('moves gain points without crossing neighbours or losing unrelated key channels, and can remove the point by keyboard', async () => {
  const sound = {
    ...cut.sounds[0]!,
    keyframes: [
      { frame: 10, volume: 1, x: 0.5 },
      { frame: 50, volume: 0 },
    ],
  }
  const { page, props } = render({ cut: { ...cut, sounds: [sound] }, selected: sound.id })
  await page.fire('pointermove', 'film-gain', {}, { getBoundingClientRect: () => ({ left: 20, width: 160, height: 40 }) })
  await page.fire('pointerdown', 'film-gain-key', { pointerId: 2, clientX: 40, clientY: 100 })
  await page.fire('pointerup', 'film-gain-key', { pointerId: 2, clientX: 160, clientY: 95 })
  expect(props.onChange).toHaveBeenCalledWith({
    ...cut,
    sounds: [
      {
        ...sound,
        keyframes: [
          { frame: 10, x: 0.5 },
          { frame: 49, volume: 1.5 },
          { frame: 50, volume: 0 },
        ],
      },
    ],
  })
  await page.fire('keydown', 'film-gain-key', { key: 'Delete' })
  expect(props.onChange).toHaveBeenLastCalledWith({
    ...cut,
    sounds: [
      {
        ...sound,
        keyframes: [
          { frame: 10, x: 0.5 },
          { frame: 50, volume: 0 },
        ],
      },
    ],
  })
})

it('places gain keys in the original sound even when its beginning lies before frame zero', async () => {
  const sound: Cut['sounds'][number] = { ...cut.sounds[0]!, start: ['shot-1', -20] }
  const { page, props } = render({ cut: { ...cut, sounds: [sound] }, selected: sound.id, frame: 12 })
  await page.fire('keydown', 'film-volume-line', { key: 'Enter' })
  expect(props.onChange).toHaveBeenCalledWith({ ...cut, sounds: [{ ...sound, keyframes: [{ frame: 32, volume: 1 }] }] })
})

it('blocks gain changes, cross-track moves and media drops to locked tracks', async () => {
  const onDropSource = vi.fn()
  const { page, props } = render({ cut: { ...cut, locked: ['dialogue', 'picture'] }, onDropSource })
  await page.fire('keydown', 'film-volume-line', { key: 'ArrowDown' })
  await page.fire('pointerdown', 'film-sound', { clientX: 100, pointerId: 1 })
  await page.fire('pointerup', 'film-sound', { clientX: 150, pointerId: 1 })
  await page.fire('drop', 'V1 画面 轨道', {
    clientX: 300,
    dataTransfer: { types: ['application/x-picreation-media'], getData: () => JSON.stringify(cut.clips[0]!.source) },
  })
  expect(props.onChange).not.toHaveBeenCalled()
  expect(props.onEdit).not.toHaveBeenCalled()
  expect(onDropSource).not.toHaveBeenCalled()
})
