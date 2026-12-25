import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Versions, compareCuts } from './Versions'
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
    onChange: vi.fn().mockResolvedValue(true),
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

it('compares sounds by their speed too, which is 1 when they have none', () => {
  const at = (speed: number): Cut => ({ ...base, sounds: [{ ...base.sounds[0]!, speed }] })
  expect(compareCuts(base, at(1))).toEqual([])
  expect(compareCuts(base, at(2)).map(({ text }) => text)).toEqual(['父亲录音：时间不同'])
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
