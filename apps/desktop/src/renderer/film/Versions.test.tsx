import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Versions, compareCuts } from './Versions'
import { restored } from './restoreVersion'
import type { Episode } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import type { Cut, StoredCut } from '@picreation/kernel/shared/timeline'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const asset = `${'a'.repeat(64)}.png`
const base: Cut = {
  id: 'cut-a',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'shot',
      name: '防波堤',
      source: { asset, kind: 'image' as const, name: '防波堤' },
      inFrame: 0,
      frames: 48,
      speed: 1,
      fit: 'cover' as const,
      transition: 'cut' as const,
      transitionFrames: 0,
      volume: 1,
    },
  ],
  sounds: [
    {
      id: 'voice',
      start: 12,
      frames: 24,
      track: 'dialogue' as const,
      source: { asset, kind: 'audio' as const, name: '父亲录音' },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ],
  captions: [{ id: 'caption', start: 12, frames: 24, text: '等潮水退去。' }],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}
const episode: Episode = {
  id: 'episode',
  name: '第 1 集',
  story: { title: '', script: '', shots: [] },
  activeCut: 'cut-a',
  cuts: [
    storedCut(base),
    storedCut({
      ...base,
      id: 'cut-b',
      name: '精剪',
      clips: [{ ...base.clips[0]!, frames: 36, source: { ...base.clips[0]!.source!, asset: `${'b'.repeat(64)}.png` } }],
      sounds: [{ ...base.sounds[0]!, volume: 0.7 }],
      captions: [{ ...base.captions[0]!, text: '等海水退去。' }],
    }),
  ],
  shots: [],
  history: [],
  exports: [],
  reviews: [
    { id: 'review', cutId: 'cut-a', created: 1, time: 0.5, text: '对白晚一点', author: '导演', assignee: '剪辑', status: 'open' },
    { id: 'other', cutId: 'cut-b', created: 1, time: 4 / 24, text: '另一版', author: '导演', assignee: '', status: 'approved' },
  ],
}

const seen = (cut: StoredCut) => followCut({ nodes: {}, edges: {} }, episode, cut, NOTHING_OFFERED)

const render = (over: Partial<ComponentProps<typeof Versions>> = {}) => {
  const props = {
    store: new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' }),
    episode,
    seen,
    frame: 12,
    author: '我',
    readOnly: false,
    onChange: vi.fn<ComponentProps<typeof Versions>['onChange']>().mockResolvedValue(true),
    onSeek: vi.fn(),
    onClose: vi.fn(),
    ...over,
  }
  return { props, page: mount(<Versions {...props} />) }
}

it('tells captions that stand at another height', () => {
  expect(compareCuts(base, { ...base, captionHeight: 40 })).toEqual([expect.objectContaining({ kind: '字幕', text: '字幕样式不同' })])
})

it('compares real trim, picture, sound and caption changes at their timeline locations', () => {
  const alternate: Cut = {
    ...seen(episode.cuts[1]!),
    fps: 30,
    width: 1080,
    height: 1920,
    captionSize: 1.3,
    muted: ['dialogue'],
    clips: [{ ...seen(episode.cuts[1]!).clips[0]!, fit: 'contain', panX: 0.2, panY: -0.1, volume: 0.6 }],
    sounds: [
      ...episode.cuts[1]!.sounds,
      { ...base.sounds[0]!, id: 'b-only-sound', start: 30, source: { ...base.sounds[0]!.source!, name: 'B 独有声音' } },
    ],
    captions: [...episode.cuts[1]!.captions, { id: 'b-only-caption', start: 15, frames: 12, text: 'B 独有字幕' }],
  }
  const differences = compareCuts(base, alternate)
  expect(differences).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: '画面', frame: 0, text: '画幅不同' }),
      expect.objectContaining({ kind: '剪辑', frame: 0, text: '帧率不同' }),
      expect.objectContaining({ kind: '字幕', frame: 0, text: '字幕样式不同' }),
      expect.objectContaining({ kind: '声音', frame: 0, text: '静音不同' }),
      expect.objectContaining({ kind: '画面', frame: 0, text: expect.stringContaining('素材不同') }),
      expect.objectContaining({ kind: '剪辑', frame: 0, text: expect.stringContaining('剪辑点不同') }),
      expect.objectContaining({ kind: '画面', frame: 0, text: expect.stringContaining('适配或构图不同') }),
      expect.objectContaining({ kind: '声音', frame: 0, text: expect.stringContaining('源音量不同') }),
      expect.objectContaining({ kind: '声音', frame: 12, text: expect.stringContaining('混音不同') }),
      expect.objectContaining({ kind: '字幕', frame: 12, text: expect.stringContaining('文字或时间不同') }),
      expect.objectContaining({ kind: '声音', frame: 24, text: expect.stringContaining('B 新增声音') }),
      expect.objectContaining({ kind: '字幕', frame: 12, text: expect.stringContaining('B 新增字幕') }),
    ]),
  )
})

it('restores only the requested production clocks and keeps target bounds on a shorter version', () => {
  const donor: Cut = {
    ...base,
    chapters: [{ id: 'ch', name: '序', start: 0, frames: 48, kind: 'chapter' }],
    sounds: [{ ...base.sounds[0]!, frames: 48, spatial: { pan: 0, distance: 0, keys: [{ frame: 46, pan: 1, distance: 1 }] } }],
    captions: [
      {
        ...base.captions[0]!,
        text: '潮',
        frames: 48,
        timings: [{ from: 0, to: 1, start: 2, end: 45 }],
        positions: [
          { frame: 0, x: 0, y: 0 },
          { frame: 46, x: 1, y: 1 },
        ],
      },
    ],
  }
  const differences = compareCuts(base, donor)
  const apply = (name: string) =>
    restored(
      base,
      differences.find((difference) => difference.text.includes(name))!,
    )
  expect(apply('章节').chapters).toEqual(donor.chapters)
  expect(apply('空间位置').sounds[0]!.spatial!.keys).toEqual([{ frame: 23, pan: 0.5, distance: 0.5 }])
  expect(apply('文字或时间').captions[0]).toMatchObject({ text: '潮', frames: 48, timings: donor.captions[0]!.timings })
  const tracked = apply('文字跟踪').captions[0]!
  expect(tracked.positions).toEqual([
    { frame: 0, x: 0, y: 0 },
    { frame: 23, x: 0.5, y: 0.5 },
  ])
  expect(tracked.text).toBe(base.captions[0]!.text)
})

it('compares sounds by their speed too, which is 1 when they have none', () => {
  const at = (speed: number): Cut => ({ ...base, sounds: [{ ...base.sounds[0]!, speed }] })
  expect(compareCuts(base, at(1))).toEqual([])
  expect(compareCuts(base, at(2)).map(({ text }) => text)).toEqual(['父亲录音：时间不同'])
})

const comparing = (a: Cut, b: Cut) => {
  const cuts = [storedCut(a), storedCut({ ...b, id: 'cut-b', name: '精剪' })]
  const view = render({ episode: { ...episode, cuts } })
  const save = vi.mocked(view.props.onChange)
  return { ...view, save, cuts, next: () => save.mock.lastCall![0] }
}

const grade = { exposure: 0.2, temperature: -0.3, contrast: 1.1, saturation: 0.85 }
const master = { gain: 0.8, enhance: true, denoise: true }

it('takes an entire picture at A’s frame rate and identity without copying protection or unrelated tracks', async () => {
  const picture = {
    ...base.clips[0]!,
    frames: 72,
    fit: 'contain' as const,
    volume: 0.7,
    grade,
    master,
    keyframes: [
      { frame: 0, x: 0, ease: 'smooth' as const },
      { frame: 48, x: 0.5 },
    ],
  }
  const donor: Cut = {
    ...base,
    fps: 48,
    locked: ['picture'],
    clips: [{ ...picture, id: 'independent', protected: true }],
    captions: [{ ...base.captions[0]!, text: '不同的对白' }],
    sounds: [],
  }
  const { page, next, cuts } = comparing(base, donor)
  await page.click('从 B 采用整段 防波堤')
  expect(next()).toEqual({
    ...episode,
    cuts: [
      {
        ...cuts[0],
        clips: [{ ...picture, frames: 36, keyframes: [picture.keyframes[0], { frame: 24, x: 0.5 }] }],
      },
      cuts[1],
    ],
  })
})

it('can take the grade alone or the complete sound with its processing and eased gain', async () => {
  const voice = {
    ...base.sounds[0]!,
    master,
    volume: 0.5,
    keyframes: [
      { frame: 0, volume: 0.1, ease: 'in' as const },
      { frame: 20, volume: 1 },
    ],
  }
  const { page, next, cuts } = comparing(base, { ...base, sounds: [voice], clips: [{ ...base.clips[0]!, grade, master, volume: 0.5 }] })
  await page.click('从 B 恢复 防波堤：调色不同')
  expect(next().cuts[0]).toEqual({ ...cuts[0], clips: [{ ...base.clips[0], grade }] })
  await page.click('从 B 恢复 父亲录音：声音处理不同')
  expect(next().cuts[0]).toEqual({ ...cuts[0], sounds: [{ ...base.sounds[0], master }] })
  await page.click('从 B 采用整段 父亲录音')
  expect(next().cuts[0]).toEqual({ ...cuts[0], sounds: [voice] })
})

it('trims A’s existing gain and ducking to the adopted sound duration without replacing its mix', async () => {
  const curve = [
    { frame: 0, volume: 1 },
    { frame: 20, volume: 0 },
  ]
  const sound = { ...base.sounds[0]!, keyframes: curve, master: { ...master, duck: curve } }
  const { page, next } = comparing({ ...base, sounds: [sound] }, { ...base, sounds: [{ ...base.sounds[0]!, frames: 11 }] })
  await page.click('从 B 恢复 父亲录音：时间不同')
  const shortened = [curve[0], { frame: 10, volume: 0.5 }]
  expect(next().cuts[0]!.sounds[0]).toEqual({ ...sound, frames: 11, keyframes: shortened, master: { ...master, duck: shortened } })
})

it('blocks a protected picture change and a whole take that would ripple into it', async () => {
  const protectedShot = { ...base.clips[0]!, id: 'pin', name: '固定镜头', protected: true as const }
  const { page, save } = comparing(
    { ...base, clips: [...base.clips, protectedShot] },
    {
      ...base,
      clips: [
        { ...base.clips[0]!, frames: 8 },
        { ...protectedShot, grade },
      ],
    },
  )
  expect(page.said()).not.toContain('从 B 采用整段 固定镜头')
  await page.click('从 B 恢复 固定镜头：调色不同')
  await page.click('从 B 采用整段 防波堤')
  expect(save).not.toHaveBeenCalled()
  expect(page.text()).toContain('「固定镜头」已保护')
})

it('restores only one timing change in the active version and preserves its media, reviews and other edits', async () => {
  const first = { ...base, clips: [{ ...base.clips[0]!, volume: 0.45 }] }
  const { page, next, cuts } = comparing(first, seen(episode.cuts[1]!))
  await page.click('从 B 恢复 防波堤：剪辑点不同')
  expect(next()).toEqual({ ...episode, cuts: [{ ...cuts[0], clips: [{ ...cuts[0]!.clips[0], frames: 36 }] }, cuts[1]] })
})

it('carries a detached sound’s end when restoring a picture, and refuses to retime a locked sound', async () => {
  const source = { kind: 'video' as const, name: '渡轮', asset: `${'c'.repeat(64)}.mp4`, duration: 5 }
  const clip = { ...base.clips[0]!, source }
  const a: Cut = {
    ...base,
    clips: [clip],
    sounds: [
      { id: 'voice', track: 'dialogue', start: ['shot', 0, 'cut', 'own'], cutEnd: true, frames: 48, volume: 0.6, fadeIn: 0, fadeOut: 0 },
    ],
  }
  const b = { ...a, clips: [{ ...clip, frames: 24 }] }
  const free = comparing(a, b)
  await free.page.click('从 B 恢复 防波堤：剪辑点不同')
  expect(free.next().cuts[0]!.sounds[0]).toEqual({ ...a.sounds[0], frames: 24 })
  const locked = comparing({ ...a, locked: ['dialogue'] }, b)
  await locked.page.click('从 B 恢复 防波堤：剪辑点不同')
  expect(locked.save).not.toHaveBeenCalled()
  expect(locked.page.text()).toContain('轨道已锁定')
})

it('restores a missing overlay at the current rate while leaving a locked donor and the main edit intact', async () => {
  const layer = {
    ...base.clips[0]!,
    source: base.clips[0]!.source!,
    id: 'layer',
    name: '浪花',
    start: 16,
    lane: 3,
    keyframes: [{ frame: 20, x: 0.3 }],
  }
  const a = { ...base, clips: [{ ...base.clips[0]!, frames: 17 }] }
  const { page, next, cuts } = comparing(a, { ...base, fps: 48, locked: ['picture'], overlays: [layer] })
  await page.click('从 B 恢复 浪花：B 新增叠加画面')
  expect(next().cuts).toEqual([{ ...cuts[0], overlays: [{ ...layer, start: 8, frames: 24, keyframes: [{ frame: 10, x: 0.3 }] }] }, cuts[1]])
})

it('uses the borrowed overlay’s source window without moving it to the donor’s track or position', async () => {
  const source = { kind: 'video' as const, name: '浪花', asset: `${'c'.repeat(64)}.mp4`, duration: 20 }
  const layer = { ...base.clips[0]!, id: 'foam', name: '浪花', source, start: 5, lane: 1, frames: 24 }
  const a = { ...layer, inFrame: 240, trims: { [source.asset]: 240 }, from: 120 }
  const b = { ...layer, source: { ...source, asset: `${'d'.repeat(64)}.mp4`, duration: 2 }, start: 12, lane: 2, inFrame: 6 }
  const { page, next, cuts } = comparing({ ...base, overlays: [a] }, { ...base, overlays: [b] })
  await page.click('从 B 恢复 浪花：素材不同')
  expect(next().cuts).toEqual([{ ...cuts[0], overlays: [{ ...layer, source: b.source, inFrame: 6 }] }, cuts[1]])
})

it('restores an overlay curve independently of lane and time, and confirms removing a local-only layer', async () => {
  const a = { ...base.clips[0]!, source: base.clips[0]!.source!, id: 'layer', name: '浪花', start: 5, lane: 1 }
  const b = { ...a, start: 20, lane: 3, keyframes: [{ frame: 12, rotation: 30 }] }
  const view = comparing({ ...base, overlays: [a] }, { ...base, overlays: [b] })
  await view.page.click('从 B 恢复 浪花：关键帧不同')
  expect(view.next().cuts[0]!.overlays).toEqual([{ ...a, keyframes: b.keyframes }])
  await view.page.click('从 B 恢复 浪花：叠加时间或轨道不同')
  expect(view.next().cuts[0]!.overlays).toEqual([{ ...a, start: 20, lane: 3 }])
  const removing = comparing({ ...base, overlays: [a] }, base)
  await removing.page.click('从 A 移除 浪花：B 缺少叠加画面')
  expect(removing.save).not.toHaveBeenCalled()
  await removing.page.click('确认移除')
  expect(removing.next().cuts[0]).toEqual(storedCut(base))
})

it('restores which of two overlapping pictures on the same lane is on top', async () => {
  const upper = { ...base.clips[0]!, source: base.clips[0]!.source!, id: 'foam', name: '浪花', start: 0, lane: 2 }
  const lower = { ...upper, id: 'waves', name: '海浪' }
  const { page, next } = comparing({ ...base, overlays: [upper, lower] }, { ...base, overlays: [lower, upper] })
  await page.click('从 B 恢复 浪花：叠放顺序不同')
  expect(next().cuts[0]!.overlays).toEqual([lower, upper])
})

it('restores a title style or sound lane without changing timing, links or unrelated fields', async () => {
  const title = { ...base.captions[0]!, lane: 1, style: { color: '#FFFFFF' } }
  const donor = { ...title, lane: 2, style: { color: '#123456' }, start: 6 }
  const a = { ...base, captions: [title] }
  const b = { ...base, sounds: [{ ...base.sounds[0]!, volume: 0.4, lane: 3 }], captions: [donor] }
  const { page, next } = comparing(a, b)
  await page.click('从 B 恢复 等潮水退去。：文字样式不同')
  expect(next().cuts[0]!.captions).toEqual([{ ...title, style: donor.style }])
  await page.click('从 B 恢复 等潮水退去。：文字轨不同')
  expect(next().cuts[0]!.captions).toEqual([{ ...title, lane: 2 }])
  await page.click('从 B 恢复 父亲录音：音轨编号不同')
  expect(next().cuts[0]!.sounds).toEqual([{ ...base.sounds[0], lane: 3 }])
})

it('compares pictures by identity across a deleted shot and restores missing links only once', async () => {
  const shot = { ...base.clips[0]!, id: 'extra', name: '灯塔' }
  const b: Cut = {
    ...base,
    clips: [shot, ...base.clips],
    sounds: [{ ...base.sounds[0]!, start: ['extra', 0, 'cut'] }],
    captions: [{ ...base.captions[0]!, soundId: 'voice', start: ['voice', 0] }],
    sync: ['captions'],
  }
  const { page, next } = comparing({ ...base, sounds: [], captions: [], sync: ['captions'] }, b)
  await page.click('从 B 恢复 灯塔：B 多出镜头')
  expect(next().cuts[0]).toEqual(storedCut(b))
})

it('keeps the playhead when switching an active version and can locate comparison differences', async () => {
  const { props, page } = render()
  await page.click('切到 B')
  const switched = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Episode
  expect(switched).toEqual(expect.objectContaining({ activeCut: 'cut-b' }))
  page.show(<Versions {...props} episode={switched} />)
  await page.click('定位 00:00:00:00')
  expect(props.onSeek).toHaveBeenCalledWith(0)
})

it('swaps A and B when switching cuts and keeps an unsaved name with its original cut', async () => {
  const { props, page } = render()
  await page.type('版本名称', '初剪未提交名称')
  await page.click('切到 B')
  const toB = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Episode
  page.show(<Versions {...props} episode={toB} />)
  expect(page.valueOf('版本名称')).toBe('精剪')
  await page.click('切到 B')
  const toA = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Episode
  expect(toA.activeCut).toBe('cut-a')
  page.show(<Versions {...props} episode={toA} />)
  expect(page.valueOf('版本名称')).toBe('初剪未提交名称')
})

it('leaves the language someone else gave a version since as it is when only its name was changed', async () => {
  const { props, page } = render()
  await page.type('版本名称', '定剪')
  page.show(<Versions {...props} episode={{ ...episode, cuts: [storedCut({ ...base, language: '国语' }), episode.cuts[1]!] }} />)
  await page.click('保存名称')
  expect(vi.mocked(props.onChange).mock.lastCall![0].cuts[0]).toMatchObject({ name: '定剪', language: '国语' })
})

it('uses the former A as B after switching to a third version and disables B without another version', async () => {
  const third = storedCut({ ...base, id: 'cut-c', name: '定剪' })
  const three = { ...episode, cuts: [...episode.cuts, third] }
  const { props, page } = render({ episode: three })
  await page.fire('change', 'B 版本', {}, { value: 'cut-c' })
  await page.click('切到 B')
  const toC = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Episode
  expect(toC.activeCut).toBe('cut-c')
  page.show(<Versions {...props} episode={toC} />)
  await page.click('切到 B')
  expect((props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ activeCut: 'cut-a' }))

  const one = { ...episode, cuts: [storedCut(base)] }
  const { page: single } = render({ episode: one })
  expect(single.tagged('select').find((item) => item['aria-label'] === 'B 版本')).toEqual(expect.objectContaining({ disabled: '' }))
})

it('leaves Cmd or Ctrl Shift S to the parent save-copy binding', async () => {
  const { props, page } = render()
  await page.tell('keydown', { metaKey: true, ctrlKey: false, shiftKey: true, key: 's', preventDefault: vi.fn() })
  expect(props.onChange).not.toHaveBeenCalled()
})

it('makes only the chosen alternate edits in one change and compares the first against the unchanged active cut', async () => {
  const onCompare = vi.fn()
  const { props, page } = render({ onCompare })
  await page.click('紧凑版')
  await page.click('广告版')
  expect(props.onChange).not.toHaveBeenCalled()
  await page.click('生成备选剪辑')
  expect(props.onChange).toHaveBeenCalledOnce()
  const made = vi.mocked(props.onChange).mock.lastCall![0]
  expect(made.activeCut).toBe(episode.activeCut)
  expect(made.cuts.slice(0, 2)).toEqual(episode.cuts)
  const added = made.cuts.slice(2)
  expect(added.map(({ name }) => name)).toEqual(['舒缓版 · 初剪', '广告版 · 初剪'])
  expect(added[0]!.clips).not.toEqual(added[1]!.clips)
  for (const other of added) expect(other.clips).not.toEqual(episode.cuts[0]!.clips)
  expect(onCompare).toHaveBeenCalledExactlyOnceWith({ left: 'cut-a', right: added[0]!.id, mode: 'split' })
})

it('explains when a locked picture prevents new alternatives and never starts a comparison', async () => {
  const onCompare = vi.fn()
  const { page, props } = render({ onCompare, episode: { ...episode, cuts: [storedCut({ ...base, locked: ['picture'] })] } })
  await page.click('生成备选剪辑')
  expect(page.text()).toContain('画面轨已锁定')
  expect(props.onChange).not.toHaveBeenCalled()
  expect(onCompare).not.toHaveBeenCalled()
})

it('lets a viewer switch comparison mode and B, without opening an edit or changing A', async () => {
  const onCompare = vi.fn()
  const third = storedCut({ ...base, id: 'third', name: '另一版' })
  const { props, page } = render({
    readOnly: true,
    onCompare,
    compare: { left: 'cut-a', right: 'cut-b', mode: 'split' },
    episode: { ...episode, cuts: [...episode.cuts, third] },
  })
  expect(page.said()).not.toContain('生成备选剪辑')
  await page.fire('change', 'B 版本', {}, { value: 'third' })
  expect(onCompare).toHaveBeenLastCalledWith({ left: 'cut-a', right: 'third', mode: 'split' })
  page.show(<Versions {...props} compare={{ left: 'cut-a', right: 'third', mode: 'split' }} />)
  await page.click('滑动对比')
  expect(onCompare).toHaveBeenLastCalledWith({ left: 'cut-a', right: 'third', mode: 'wipe' })
  await page.click('退出对比')
  expect(onCompare).toHaveBeenLastCalledWith(undefined)
  expect(props.onChange).not.toHaveBeenCalled()
})

it('creates a separately identified version only after an explicit duplicate command', async () => {
  const { props, page } = render()
  await page.type('版本名称', '国语配音版')
  await page.type('语言', '国语')
  await page.click('复制为新版本')
  const next = (props.onChange as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as Episode
  expect(next.cuts).toHaveLength(3)
  expect(next.activeCut).not.toBe('cut-a')
  expect(next.cuts.at(-1)).toEqual(expect.objectContaining({ name: '国语配音版', language: '国语' }))
})

it('adds timecoded reviews to the active version and keeps other versions filtered out', async () => {
  const { props, page } = render()
  expect(page.text()).toContain('对白晚一点')
  expect(page.text()).not.toContain('另一版')
  await page.type('审阅意见', '海浪压住台词')
  await page.type('指派', '声音')
  await page.click('在 00:00:00:12 请求修改')
  expect(props.onChange).toHaveBeenCalledWith(
    expect.objectContaining({
      reviews: expect.arrayContaining([
        expect.objectContaining({ cutId: 'cut-a', time: 0.5, author: '我', assignee: '声音', status: 'open' }),
      ]),
    }),
  )
})

it.each<[string, string[], number]>([
  ['stays where its words were begun, wherever the playhead goes', [], 0.5],
  ['goes to the playhead on 改到', ['改到 00:00:02:00'], 2],
])('a comment %s', async (_, presses, time) => {
  const { props, page } = render()
  await page.type('审阅意见', '海浪')
  page.show(<Versions {...props} frame={48} />)
  await page.type('审阅意见', '海浪压住台词')
  for (const button of presses) await page.click(button)
  await page.click(page.said().find((name) => name.endsWith('请求修改'))!)
  expect(vi.mocked(props.onChange).mock.lastCall![0].reviews.at(-1)).toMatchObject({ text: '海浪压住台词', time })
})

it('keeps a comment on its picture as the clips before that get longer, also one that is still being written', async () => {
  const cutOf = (first: number) => storedCut({ ...base, clips: [{ ...base.clips[0]!, id: 'before', frames: first }, ...base.clips] })
  const { props, page } = render({ episode: { ...episode, cuts: [cutOf(24), episode.cuts[1]!] }, frame: 36 })
  await page.type('审阅意见', '海浪')
  await page.click('在 00:00:01:12 请求修改')
  const next = vi.mocked(props.onChange).mock.lastCall![0]
  await page.type('审阅意见', '再亮一点')
  page.show(<Versions {...props} episode={{ ...next, cuts: [cutOf(72), episode.cuts[1]!] }} />)
  await page.click('定位审阅 初剪 · 00:00:03:12')
  expect(props.onSeek).toHaveBeenCalledExactlyOnceWith(84)
  expect(page.said()).toContain('在 00:00:03:12 请求修改')
})

it('shows every review in the version and frame rate that created it, then delegates another cut to the editor', async () => {
  const onReview = vi.fn()
  const { page } = render({ onReview })
  await page.fire('change', '审阅范围', {}, { value: 'all' })
  expect(page.text()).toContain('初剪 · 00:00:00:12')
  expect(page.text()).toContain('精剪 · 00:00:00:04')
  await page.click('定位审阅 精剪 · 00:00:00:04')
  expect(onReview).toHaveBeenCalledWith(episode.reviews[1], seen(episode.cuts[1]!))
})

it.each([
  [24, '00:00:00:12'],
  [30, '00:00:00:15'],
  [48, '00:00:00:24'],
])('shows and opens a review at the same time in a cut of %i frames a second', async (fps, shown) => {
  const { props, page } = render({ episode: { ...episode, cuts: [storedCut({ ...base, fps }), episode.cuts[1]!] } })
  await page.click(`定位审阅 初剪 · ${shown}`)
  expect(props.onSeek).toHaveBeenCalledExactlyOnceWith(fps / 2)
})

it('switches to another review cut before locating it when the editor does not take over review navigation', async () => {
  const { props, page } = render()
  await page.fire('change', '审阅范围', {}, { value: 'all' })
  await page.click('定位审阅 精剪 · 00:00:00:04')
  expect(props.onChange).toHaveBeenCalledWith(expect.objectContaining({ activeCut: 'cut-b' }))
  expect(props.onSeek).toHaveBeenCalledWith(4)
})

it('routes an automatic finding to finishing instead of offering manual review status changes', async () => {
  const finding = { ...episode.reviews[0]!, finding: { code: 'light' as const, item: 'shot' } }
  const onReview = vi.fn()
  const { page, props } = render({ onReview, episode: { ...episode, reviews: [finding] } })
  expect(page.said()).not.toContain('通过')
  expect(page.said()).not.toContain('已修改')
  await page.click('在精修中查看')
  expect(onReview).toHaveBeenCalledExactlyOnceWith(finding, seen(episode.cuts[0]!))
  expect(props.onChange).not.toHaveBeenCalled()
})

it('marks all editing controls unavailable to viewers without removing review context', () => {
  const { page } = render({ readOnly: true })
  expect(page.text()).toContain('对白晚一点')
  expect(page.tagged('input').find((input) => input['aria-label'] === '版本名称')).toEqual(expect.objectContaining({ disabled: '' }))
})

it('lets a viewer open another version, as what is open is their own view', async () => {
  const { props, page } = render({ readOnly: true })
  await page.click('切到 B')
  expect(props.onChange).toHaveBeenCalledExactlyOnceWith({ ...episode, activeCut: 'cut-b' })
})
