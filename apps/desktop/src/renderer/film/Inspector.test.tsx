import { describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { editCut } from '@picreation/kernel/shared/editCut'
import { inPointAfter, playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { mount } from '../fakeDom'
import { Inspector } from './Inspector'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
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
      id: 'picture',
      shotId: 'shot-1',
      name: '防波堤',
      source: { asset, kind: 'image', name: '防波堤' },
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
      start: 10,
      frames: 36,
      track: 'dialogue',
      source: { asset, kind: 'audio', name: '父亲录音' },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      transcript: '等潮水退去。',
    },
  ],
  captions: [{ id: 'caption', start: 10, frames: 36, text: '等潮水退去。', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: ['dialogue', 'captions'],
}

const render = (over: Partial<ComponentProps<typeof Inspector>> = {}) => {
  const props = {
    cut,
    selected: 'picture',
    onChange: vi.fn(),
    onEdit: vi.fn(),
    readOnly: false,
    onShot: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  const page = mount(<Inspector {...props} />)
  /** Types into a number's field and leaves it. */
  const set = async (label: string, value: string) => {
    await page.type(label, value)
    await page.fire('change', label)
  }
  return { props, page, set }
}

it('shows only picture controls for a selected clip and links back to its storyboard shot', async () => {
  const { props, page } = render()
  expect(page.text()).toContain('画面')
  expect(page.text()).not.toContain('转写与字幕')
  await page.click('回到分镜')
  expect(props.onShot).toHaveBeenCalledWith('shot-1')
})

it('puts another version of its shot in the selected clip', async () => {
  const other = { asset: `${'b'.repeat(64)}.png`, kind: 'image' as const, name: '防波堤', nodeId: 'card' }
  const versions = [
    { source: cut.clips[0]!.source!, inUse: true },
    { source: other, inUse: false },
  ]
  const { props, page } = render({ versions })
  await page.fire('change', '版本', {}, { value: '1' })
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'replaceTake', clip: 'picture', source: other })
  await page.fire('change', '版本', {}, { value: 'follow' })
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'followShot', clip: 'picture', source: versions[0]!.source })
})

it('says by how much a version is too short for its clip, and cuts the clip to it', async () => {
  const source = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video' as const, name: '防波堤', duration: 0.8 }
  const { props, page } = render({ cut: { ...cut, clips: [{ ...cut.clips[0]!, source }] } })
  expect(page.text()).toContain('素材短 1.21s，停在最后一帧')
  await page.click('缩短到素材长度')
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith({ type: 'cutToSource', clip: 'picture' })
})

/** The cut with a video of `duration` seconds in a clip of `frames`, whose shot was 48 frames long when the cut took it. */
const taken = (frames: number, duration: number): Cut => {
  const source = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video' as const, name: '防波堤', duration }
  return { ...cut, board: [{ id: 'shot-1', frames: 48 }], clips: [{ ...cut.clips[0]!, frames, source }] }
}

it('says how much of a video longer than its shot is lost, and offers to play all of it', async () => {
  const { props, page } = render({ cut: taken(48, 3) })
  expect(page.text()).toContain('结尾 1s 没有播放')
  await page.click('延长到素材长度')
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith({ type: 'rippleTrim', clip: 'picture', frames: 72 })
})

it.each([
  ['a frame longer than its shot, as files are', 48, 2.05],
  ['whose clip somebody has made shorter', 40, 3],
])('says nothing of a loss for a video %s', (_, frames, duration) => {
  expect(render({ cut: taken(frames, duration) }).page.text()).not.toContain('没有播放')
})

it('uses a frame-accurate edit action for a clip trim', async () => {
  const { props, set } = render()
  await set('时长', '24')
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'rippleTrim', clip: 'picture', frames: 24 })
})

it('counts a typed number once it is entered, not digit by digit', async () => {
  const { props, page, set } = render()
  await page.type('时长', '9')
  expect(page.valueOf('时长')).toBe('9')
  await set('时长', '96')
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith({ type: 'rippleTrim', clip: 'picture', frames: 96 })
})

it('puts the number back on Escape and for an empty field', async () => {
  const { props, page, set } = render()
  await page.type('时长', '9')
  await page.press('时长', 'Escape')
  expect(page.valueOf('时长')).toBe('48')
  await set('时长', '')
  expect(props.onEdit).not.toHaveBeenCalled()
})

it('counts what is typed for the clip it was typed for when another item is selected', async () => {
  const { props, page } = render()
  await page.type('时长', '96')
  page.show(<Inspector {...props} selected="voice" />)
  expect(props.onEdit).toHaveBeenCalledExactlyOnceWith({ type: 'rippleTrim', clip: 'picture', frames: 96 })
  expect(page.valueOf('时长')).toBe('36')
})

it('trims a video and changes its speed by the edits that take along what is linked to it, one arrow at a time at any speed', async () => {
  const source = { asset: `${'c'.repeat(64)}.mp4`, kind: 'video' as const, duration: 9, name: '渡轮' }
  const at = (speed: number) => render({ cut: { ...cut, clips: [{ ...cut.clips[0]!, source, inFrame: 24, speed }] } })
  const fast = at(3)
  expect(fast.page.valueOf('源出')).toBe('168')
  await fast.set('源出', '169')
  expect(fast.props.onEdit).toHaveBeenLastCalledWith({ type: 'rippleTrim', clip: 'picture', frames: 49 })
  await fast.set('源入', '23')
  expect(fast.props.onEdit).toHaveBeenLastCalledWith({ type: 'trimStart', clip: 'picture', frames: 49 })
  await fast.set('速度', '2')
  expect(fast.props.onEdit).toHaveBeenLastCalledWith({ type: 'setSpeed', clip: 'picture', speed: 2 })
  const slow = at(0.5)
  await slow.set('源入', '30')
  expect(slow.props.onEdit).toHaveBeenLastCalledWith({ type: 'trimStart', clip: 'picture', frames: 36 })
})

it.each(['picture', 'voice'])('extends the %s when its source out is increased by one frame on a speed ramp', async (selected) => {
  const curve = [
    { frame: 0, speed: 1 },
    { frame: 10, speed: 1 },
    { frame: 20, speed: 3 },
  ]
  const part = { frames: 20, speed: 1, retime: { curve } }
  const clips = [{ ...taken(20, 3).clips[0]!, ...part }]
  const sounds = [{ ...cut.sounds[0]!, ...part, start: 0 }]
  let next: Cut = { ...cut, clips, sounds }
  const { page, set } = render({ cut: next, selected, onEdit: (action) => (next = editCut(next, action)) })
  expect(page.valueOf('源出')).toBe('30')
  await set('源出', '31')
  expect((selected === 'picture' ? next.clips : next.sounds)[0]!.frames).toBe(21)
})

it.each([
  ['源入', 'picture', 20, '0', [1, 92]],
  ['源入', 'picture', 19, '0', [0, 91]],
  ['源出', 'picture', 25, '216', [25, 215]],
  ['源出', 'voice', 25, '216', [25, 215]],
] as const)('takes as much of the file as fits at 1.5 times its speed when %s of the %s from %i is set to %s', async (...given) => {
  const [label, selected, inFrame, value, window] = given
  const part = { inFrame, frames: 48, speed: 1.5 }
  const source = { asset: `${'c'.repeat(64)}.mp4`, kind: 'video' as const, duration: 9, name: '渡轮' }
  const [clips, sounds] = [[{ ...cut.clips[0]!, ...part, source }], [{ ...cut.sounds[0]!, ...part, source }]]
  let next: Cut = { ...cut, clips, sounds }
  const { set } = render({ cut: next, selected, onEdit: (action) => (next = editCut(next, action)) })
  await set(label, value)
  const played = playedCut(next)
  const edited = (selected === 'picture' ? played.clips : played.sounds)[0]!
  expect([edited.inFrame, inPointAfter(edited, edited.frames)]).toEqual(window)
})

it('offers no part of its file and no speed for a still', () => {
  const inputs = render().page.tagged('input')
  const disabled = (label: string) => inputs.find((input) => input['aria-label'] === label)?.disabled
  expect(['源入', '源出', '速度', '时长'].map(disabled)).toEqual(['', '', '', undefined])
})

it('changes crop magnification only on the selected clip', async () => {
  const { props, page } = render()
  await page.type('缩放', '104')
  expect(props.onChange).toHaveBeenCalledWith({ ...cut, clips: [{ ...cut.clips[0], zoom: 1.04 }] })
  expect(cut.clips[0]?.zoom).toBeUndefined()
})

it('keeps picture controls unavailable on a locked picture track', () => {
  const { props, page } = render({ cut: { ...cut, locked: ['picture'] } })
  expect(page.tagged('input').find((input) => input['aria-label'] === '源入')).toEqual(expect.objectContaining({ disabled: '' }))
  expect(props.onEdit).not.toHaveBeenCalled()
})

it('detaches audio only from an editable selected video clip', async () => {
  const onDetachAudio = vi.fn().mockResolvedValue(undefined)
  const video = { ...cut, clips: [{ ...cut.clips[0]!, source: { asset: `${'v'.repeat(64)}.mp4`, kind: 'video' as const, name: '渡轮' } }] }
  const { page } = render({ cut: video, onDetachAudio })
  await page.click('分离音频')
  expect(onDetachAudio).toHaveBeenCalledWith(expect.objectContaining(video.clips[0]!))

  const locked = render({ cut: { ...video, locked: ['picture'] }, onDetachAudio })
  await locked.page.click('分离音频')
  expect(onDetachAudio).toHaveBeenCalledTimes(1)

  const failed = render({ cut: video, onDetachAudio: vi.fn().mockRejectedValue(new Error('no audio')) })
  await failed.page.click('分离音频')
  await vi.waitFor(() => expect(failed.page.text()).toContain('分离音频失败，请重试'))
  expect(failed.page.text()).not.toContain('no audio')
  await failed.page.click('详情')
  expect(failed.page.text()).toContain('no audio')

  const named = render({ cut: video, onDetachAudio: vi.fn().mockRejectedValue(new Error('镜头「渡轮」无法读取')) })
  await named.page.click('分离音频')
  await vi.waitFor(() => expect(named.page.text()).toContain('镜头「渡轮」无法读取'))
})

it('preserves a revised transcript and marks its linked captions for review', async () => {
  const { props, page } = render({ selected: 'voice' })
  await page.type('转写', '潮水已经退去。')
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      sounds: [expect.objectContaining({ id: 'voice', transcript: '潮水已经退去。' })],
      captions: [expect.objectContaining({ id: 'caption', text: '等潮水退去。', review: true })],
    }),
  )
  const next = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Cut
  page.show(<Inspector {...props} cut={next} selected="voice" />)
  expect(page.text()).toContain('字幕待复核')
})

it('creates a review-marked caption from the actual voice transcript', async () => {
  const { props, page } = render({ selected: 'voice' })
  await page.click('创建字幕')
  expect(props.onEdit).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'addCaption',
      caption: expect.objectContaining({ text: '等潮水退去。', soundId: 'voice', review: true }),
    }),
  )
})

it('imports source-timed subtitles as linked review cues in one change', async () => {
  const { props, page } = render({ selected: 'voice' })
  await page.fire(
    'change',
    '字幕文件',
    {},
    {
      files: [
        {
          text: async () =>
            '1\n00:00:00,000 --> 00:00:00,500\n潮声\n\n2\n00:00:02,000 --> 00:00:02,500\n太晚\n\n3\n00:00:00,500 --> 00:00:00,900\n',
        },
      ],
    },
  )
  await page.settle()
  expect(page.text()).toContain('格式SRT条数1')
  expect(page.text()).toContain('超范围 1 条，未导入')
  expect(page.text()).toContain('无效 1 条，未导入')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('导入 1 条')
  expect(props.onChange).toHaveBeenCalledTimes(1)
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      captions: expect.arrayContaining([expect.objectContaining({ start: 10, frames: 12, soundId: 'voice', review: true })]),
    }),
  )
})

it('previews fragment-relative local transcription before importing it as subtitles', async () => {
  const trimmed = { ...cut, sounds: [{ ...cut.sounds[0]!, inFrame: 24, frames: 24 }] }
  const onTranscribe = vi.fn().mockResolvedValue('1\n00:00:00,500 --> 00:00:01,000\n潮声')
  const { props, page } = render({ cut: trimmed, selected: 'voice', onTranscribe })
  await page.click('本机转写')
  await page.settle()
  expect(onTranscribe).toHaveBeenCalledWith({ ...trimmed.sounds[0], speed: 1 }, 'auto', expect.any(AbortSignal))
  expect(page.text()).toContain('格式SRT条数1')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('导入 1 条')
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({ captions: expect.arrayContaining([expect.objectContaining({ start: 22, frames: 12, text: '潮声' })]) }),
  )
})

it('lets an editor correct a recognition error before inserting the timed cues together', async () => {
  const { page, props } = render({
    selected: 'voice',
    onTranscribe: async () => '0\n00:00:00,000 --> 00:00:00,250\n传\n\n1\n00:00:00,250 --> 00:00:00,500\n靠岸',
  })
  await page.click('本机转写')
  await page.settle()
  await page.type('字幕预览 1', '船')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('导入 2 条')
  expect(props.onChange).toHaveBeenCalledTimes(1)
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      captions: expect.arrayContaining([expect.objectContaining({ text: '船', review: true }), expect.objectContaining({ text: '靠岸' })]),
    }),
  )
})

it('cancels local transcription when the selection leaves its sound', async () => {
  let signal: AbortSignal | undefined
  const onTranscribe = vi.fn(
    (_sound: Cut['sounds'][number], _language: 'auto' | 'zh' | 'en', nextSignal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal = nextSignal
        nextSignal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
  )
  const { props, page } = render({ selected: 'voice', onTranscribe })
  await page.click('本机转写')
  expect(page.text()).toContain('取消转写')
  page.show(<Inspector {...props} selected="picture" />)
  await page.settle()
  expect(signal?.aborted).toBe(true)
  expect(page.text()).not.toContain('SRT ·')
})

it('lets the user cancel local transcription', async () => {
  let signal: AbortSignal | undefined
  const onTranscribe = vi.fn(
    (_sound: Cut['sounds'][number], _language: 'auto' | 'zh' | 'en', nextSignal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal = nextSignal
        nextSignal.addEventListener('abort', () => reject(new Error('aborted')))
      }),
  )
  const { page } = render({ selected: 'voice', onTranscribe })
  await page.click('本机转写')
  await page.click('取消转写')
  expect(signal?.aborted).toBe(true)
  expect(page.text()).toContain('本机转写')
})

it('shows the kernel transcription failure without replacing manual subtitles', async () => {
  const { props, page } = render({ selected: 'voice', onTranscribe: vi.fn().mockRejectedValue(new Error('本机模型不可用')) })
  await page.click('本机转写')
  await page.settle()
  expect(page.text()).toContain('本机模型不可用')
  expect(props.onChange).not.toHaveBeenCalled()
})

it('requires confirmation before replacing a voice with a project audio source', async () => {
  const replacement = { asset: `${'b'.repeat(64)}.wav`, kind: 'audio' as const, duration: 2, name: '新配音' }
  const { props, page } = render({ selected: 'voice', soundSources: [replacement] })
  // Chosen again after another, which React works out only once the event is over.
  for (const value of [replacement.asset, asset, replacement.asset]) await page.fire('change', '配音素材', {}, { value })
  expect(props.onEdit).not.toHaveBeenCalled()
  expect(page.text()).toContain('更换后关联字幕需要复核')
  await page.click('确认更换')
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'replaceSound', sound: 'voice', source: replacement })
})

it('shows the video a detached sound plays as its source, and where in it the sound ends at its speed', async () => {
  const source = { asset: `${'c'.repeat(64)}.mp4`, kind: 'video' as const, duration: 5, name: '渡轮' }
  const { props, page, set } = render({
    cut: { ...cut, sounds: [{ ...cut.sounds[0]!, source, inFrame: 24, speed: 1.5 }] },
    selected: 'voice',
  })
  expect(page.tagged('option').map((option) => option.value)).toContain(source.asset)
  expect(page.valueOf('源出')).toBe('78')
  await set('源出', '51')
  expect(props.onEdit).toHaveBeenCalledWith({ type: 'trimSound', sound: 'voice', frames: 18 })
})

it('keeps the current voice selected when a pending library replacement disappears', async () => {
  const replacement = { asset: `${'b'.repeat(64)}.wav`, kind: 'audio' as const, duration: 2, name: '新配音' }
  const { props, page } = render({ selected: 'voice', soundSources: [replacement] })
  await page.fire('change', '配音素材', {}, { value: replacement.asset })
  page.show(<Inspector {...props} soundSources={[]} selected="voice" />)
  expect(page.text()).not.toContain('确认更换')
  expect(props.onEdit).not.toHaveBeenCalled()
})

it('does not offer a replacement action when a linked caption is locked', () => {
  const replacement = { asset: `${'b'.repeat(64)}.wav`, kind: 'audio' as const, duration: 2, name: '新配音' }
  const { page } = render({ selected: 'voice', soundSources: [replacement], cut: { ...cut, locked: ['captions'] } })
  expect(page.tagged('select').find((select) => select['aria-label'] === '配音素材')).toEqual(expect.objectContaining({ disabled: '' }))
  expect(page.tagged('input').find((input) => input['aria-label'] === '字幕文件')).toEqual(expect.objectContaining({ disabled: '' }))
})

it('copies the selected sound into the first free gap on the same track without its picture link', async () => {
  const original = { ...cut.sounds[0]!, volume: 0.75, fadeOut: 8 }
  const sounds: Cut['sounds'] = [
    { ...original, start: ['picture', 10, 'picture'] },
    { ...original, id: 'later', start: 121 },
    { ...original, id: 'next', start: 48 },
    { ...original, id: 'other', start: 84, track: 'music' as const },
  ]
  const { props, page } = render({ selected: 'voice', cut: { ...cut, sounds } })
  await page.click('复制片段')
  const copy = vi.mocked(props.onEdit).mock.calls[0]?.[0]
  expect(copy).toMatchObject({ type: 'addSound', sound: { track: 'dialogue', start: 84, volume: 0.75, fadeOut: 8 } })
  if (copy?.type !== 'addSound') throw new Error('missing sound')
  expect(copy.sound.id).not.toEqual(original.id)
  expect(copy.sound).not.toHaveProperty('cutEnd')
})

it('offers to tie a sound only to a picture that is played', () => {
  const clips = [cut.clips[0]!, { ...cut.clips[0]!, id: 'out', name: '灯塔', excluded: true }]
  const { page } = render({ selected: 'voice', cut: { ...cut, clips } })
  expect(page.tagged('option').map(({ value }) => value)).toEqual(expect.arrayContaining(['picture']))
  expect(page.tagged('option').map(({ value }) => value)).not.toContain('out')
})

it('ties a sound to a picture, lets go of it and deletes it', async () => {
  const { props, page } = render({ selected: 'voice' })
  await page.fire('change', '关联画面', {}, { value: 'picture' })
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'linkSound', sound: 'voice', clip: 'picture' })
  page.show(<Inspector {...props} selected="voice" cut={{ ...cut, sounds: [{ ...cut.sounds[0]!, start: ['picture', 10, 'picture'] }] }} />)
  await page.fire('change', '关联画面', {}, { value: '' })
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'unlinkSound', sound: 'voice' })
  await page.click('删除声音')
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'deleteSound', sound: 'voice' })
})

it('shows a clip’s own sound without a file while the clip is a still, and copies nothing of it', async () => {
  const own = { id: 'own', track: 'dialogue' as const, frames: 48, volume: 1, fadeIn: 0, fadeOut: 0 }
  const { props, page } = render({ cut: { ...cut, sounds: [{ ...own, start: ['picture', 0, 'cut', 'own'] }] }, selected: 'own' })
  expect(page.text()).toContain('原声')
  expect(page.text()).toContain('无素材')
  await page.click('复制片段')
  expect(page.text()).toContain('声音缺少素材')
  expect(props.onEdit).not.toHaveBeenCalled()
})

it('writes a caption as it is shown, as far as its words are heard', async () => {
  const captions: Cut['captions'] = [{ ...cut.captions[0]!, start: ['voice', 30] }]
  const { props, page } = render({ cut: { ...cut, captions }, selected: 'caption' })
  expect(page.valueOf('时长')).toBe('6')
  await page.type('字幕文字', '潮退了。')
  expect(props.onEdit).toHaveBeenLastCalledWith({ type: 'writeCaption', caption: 'caption', text: '潮退了。' })
})

it.each([
  ['', 0, '声音在自己的轨道上，在那里调音量'],
  [', also when edits have left nothing of it', 60, '原声已被剪掉，点「分离音频」恢复'],
])('offers no volume of a clip whose own sound is on a track%s', (_, start, tip) => {
  const own = { id: 'own', track: 'dialogue' as const, frames: 48, volume: 1, fadeIn: 0, fadeOut: 0 }
  const { page } = render({ cut: { ...cut, sounds: [{ ...own, start: ['picture', start, 'cut', 'own'] }] } })
  expect(page.valueOf('音量')).toBe('0')
  expect(page.tagged('input').find((input) => input['aria-label'] === '音量')).toMatchObject({
    'aria-disabled': 'true',
    readOnly: '',
    'data-tip': tip,
  })
})

it('uses Chinese sound track names and shows seconds beside sound and caption timing', () => {
  const ambience = { ...cut, sounds: [{ ...cut.sounds[0]!, track: 'ambience' as const }] }
  const sound = render({ cut: ambience, selected: 'voice' })
  expect(sound.page.text()).toContain('环境')
  expect(sound.page.text()).not.toContain('ambience')
  expect(sound.page.text()).toContain('时间线 0.42 秒–1.92 秒')

  const caption = render({ selected: 'caption' })
  expect(caption.page.text()).toContain('时间线 0.42 秒–1.92 秒')
  expect(caption.page.text()).toContain('时间 · 帧 · 24 fps')
})

it('splits selected caption text with a visible action', async () => {
  const { props, page } = render({ selected: 'caption' })
  await page.fire('mouseup', '字幕文字', {}, { selectionStart: 3 })
  await page.click('拆分字幕')
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      captions: [expect.objectContaining({ text: '等潮水' }), expect.objectContaining({ text: '退去。' })],
    }),
  )
})

describe('a transition', () => {
  /** The cut with a clip of `frames` frames, the selected one, after one of `before`. */
  const after = (before: number, frames: number, change: Partial<Cut['clips'][number]> = {}): Cut => {
    const [clip] = cut.clips
    return {
      ...cut,
      sounds: [],
      captions: [],
      clips: [
        { ...clip!, id: 'before', frames: before },
        { ...clip!, frames, ...change },
      ],
    }
  }
  const chosen = (props: ReturnType<typeof render>['props']) => vi.mocked(props.onChange).mock.lastCall![0].clips[1]

  it.each([
    ['dissolve', 48, 48, 12],
    ['dissolve', 48, 5, 5],
    ['dissolve', 4, 48, 4],
    ['fade', 48, 48, 12],
    ['fade', 10, 48, 5],
  ])('%s from %i to %i frames begins %i frames long', async (transition, before, frames, transitionFrames) => {
    const { props, page } = render({ cut: after(before, frames) })
    await page.fire('change', '转场', {}, { value: transition })
    expect(chosen(props)).toMatchObject({ transition, transitionFrames })
  })

  it('offers no 淡入淡出 where a clip is too short for one', () => {
    const { page } = render({ cut: after(48, 1) })
    const greyed = page.tagged('option').filter((option) => option['disabled'] !== undefined)
    expect(greyed.map(({ value }) => value)).toEqual(['fade'])
  })

  it('of 0 frames is none', async () => {
    const { props, set } = render({ cut: after(48, 48, { transition: 'dissolve', transitionFrames: 12 }) })
    await set('转场帧', '0')
    expect(chosen(props)).toMatchObject({ transition: 'cut', transitionFrames: 0 })
  })

  it('keeps its length when it becomes another', async () => {
    const { props, page } = render({ cut: after(48, 48, { transition: 'dissolve', transitionFrames: 20 }) })
    await page.fire('change', '转场', {}, { value: 'fade' })
    expect(chosen(props)).toMatchObject({ transition: 'fade', transitionFrames: 20 })
  })
})

it('sets the size and the height of all captions beside the words of one', async () => {
  const caption = { id: 'line', start: 0, frames: 24, text: '潮水' }
  const { props, page, set } = render({ cut: { ...cut, captions: [caption] }, selected: 'line' })
  expect(page.valueOf('字幕高度')).toBe('8')
  await set('字幕高度', '40')
  expect(props.onChange).toHaveBeenLastCalledWith(expect.objectContaining({ captionHeight: 40 }))
  await set('字幕大小', '6')
  expect(props.onChange).toHaveBeenLastCalledWith(expect.objectContaining({ captionSize: 6 }))
})
