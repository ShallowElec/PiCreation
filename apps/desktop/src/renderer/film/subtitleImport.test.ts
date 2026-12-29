import { expect, it } from 'vitest'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { parseSubtitles } from '@picreation/kernel/shared/subtitles'
import { applyCaptionImport, isCaptionImportCurrent, prepareCaptionImport } from '@picreation/kernel/shared/subtitleImport'

const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'picture',
      name: '防波堤',
      inFrame: 0,
      frames: 120,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
  ],
  sounds: [],
  captions: [],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}

it('parses UTF-8 SRT without changing multiline cue text or time', () => {
  expect(parseSubtitles('1\n00:00:01,500 --> 00:00:03,000\n潮水正在\n退去。')).toEqual({
    format: 'srt',
    cues: [{ start: 1.5, end: 3, text: '潮水正在\n退去。' }],
    skipped: 0,
  })
})

it('parses common WebVTT identifiers and timing settings', () => {
  expect(parseSubtitles('WEBVTT\n\nchapter-a\n00:00.500 --> 00:01.500 align:start\n潮声')).toEqual({
    format: 'vtt',
    cues: [{ start: 0.5, end: 1.5, text: '潮声' }],
    skipped: 0,
  })
})

it('rejects malformed subtitle timing instead of creating a shifted cue', () => {
  expect(() => parseSubtitles('1\n00:00:03,000 --> 00:00:01,000\n倒放')).toThrow('结束时间必须晚于开始时间')
})

it.each(['', 'WEBVTT\n\n'])('keeps the words that follow a line of spaces within a cue', (header) => {
  const text = `${header}00:00:00.160 --> 00:00:02.869\n \n潮水退了\n\n00:00:02.869 --> 00:00:05.110\n潮水退了\n船靠岸了`
  expect(parseSubtitles(text)).toMatchObject({ cues: [{ text: ' \n潮水退了' }, { text: '潮水退了\n船靠岸了' }], skipped: 0 })
})

it.each([
  ['{\\an8}<i>潮水</i>正在\n<font color="#ffffff">退去</font>', '潮水正在\n退去'],
  ['<v 林晚>走<00:00:00.480><c.loud> 吧</c>', '走 吧'],
  ['1 < 2 <3 {笑} <船名>', '1 < 2 <3 {笑} <船名>'],
])('takes the formatting out of %s and leaves its words', (text, words) => {
  expect(parseSubtitles(`1\n00:00:00,000 --> 00:00:01,000\n${text}`).cues).toMatchObject([{ text: words }])
})

it.each([
  ['WEBVTT\n\n', '>> 汤姆 & <i>杰瑞</i>'],
  ['', '&gt;&gt; 汤姆 &amp; &lt;i&gt;杰瑞&lt;/i&gt;'],
])('reads the characters that WebVTT writes by name, and leaves them in SRT: %j', (header, text) => {
  const { cues } = parseSubtitles(`${header}00:00:01.000 --> 00:00:02.000\n&gt;&gt; 汤姆 &amp; &lt;i&gt;杰瑞&lt;/i&gt;`)
  expect(cues).toMatchObject([{ text }])
})

it.each(['WEBVTT\n', 'WEBVTT - 潮声\nKind: captions\n', 'WEBVTT\n1\n', 'WEBVTT\n\nNOTE 初稿\n\n'])(
  'finds the first cue after the header %j',
  (header) => {
    expect(parseSubtitles(`${header}00:00.500 --> 00:01.500\n潮声\n\n00:02.000 --> 00:03.000\n风声`)).toMatchObject({
      cues: [{ start: 0.5, text: '潮声' }, { text: '风声' }],
      skipped: 0,
    })
  },
)

it('checks caption locks and picture bounds before an import can modify the cut', () => {
  expect(() => prepareCaptionImport({ ...cut, locked: ['captions'] }, '1\n00:00:00,000 --> 00:00:01,000\n潮声')).toThrow('字幕轨已锁定')
  expect(() => prepareCaptionImport(cut, '1\n00:00:05,000 --> 00:00:06,000\n潮声')).toThrow('超出画面时长')
})

it('shortens a cue to the end of the picture and leaves out only the cues that cannot be used', () => {
  const cues = [
    '1\n00:00:00,000 --> 00:00:01,000\n第一句',
    '2\n00:00:01,000 --> 00:00:02,000',
    '3\n00:00:03,000 --> 00:00:02,000\n倒放',
    '4\n00:00:04,500 --> 00:00:05,500\n最后一句',
    '5\n00:00:05,000 --> 00:00:06,000\n太晚',
  ]
  expect(prepareCaptionImport(cut, cues.join('\n \n'))).toMatchObject({
    captions: [
      { start: 0, frames: 24, text: '第一句' },
      { start: 108, frames: 12, text: '最后一句' },
    ],
    skipped: 3,
  })
})

it('adds review-marked captions with unique ids or explicitly replaces the prior caption list', () => {
  const text = '1\n00:00:00,000 --> 00:00:01,000\n第一句\n\n2\n00:00:01,000 --> 00:00:02,000\n第二句'
  const first = prepareCaptionImport(cut, text)
  const existing = { ...cut, captions: [{ ...first.captions[0]!, id: 'subtitle-1' }] }
  const appended = applyCaptionImport(existing, prepareCaptionImport(existing, text), 'append')
  expect(appended.captions).toHaveLength(3)
  expect(new Set(appended.captions.map((caption) => caption.id)).size).toBe(3)
  expect(appended.captions.slice(1)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: '第一句', review: true }),
      expect.objectContaining({ text: '第二句', review: true }),
    ]),
  )
  const replacement = prepareCaptionImport(appended, text)
  expect(applyCaptionImport(appended, replacement, 'replace').captions).toEqual(
    expect.arrayContaining([expect.objectContaining({ text: '第一句' }), expect.objectContaining({ text: '第二句' })]),
  )
})

it('keeps titles intact when replacing dialogue on a cut that ends with a title card', () => {
  const title = { id: 'title', lane: 1, start: 120, frames: 48, text: '尾声' }
  const original = { ...cut, captions: [title, { id: 'old', start: 0, frames: 24, text: '旧字幕' }] }
  const cues = prepareCaptionImport(original, '1\n00:00:05,000 --> 00:00:06,000\n新字幕')
  expect(applyCaptionImport(original, cues, 'replace').captions).toEqual([
    title,
    expect.objectContaining({ start: 120, frames: 24, text: '新字幕' }),
  ])
})

it('reports cues that need frame alignment instead of hiding their timing conversion', () => {
  expect(prepareCaptionImport(cut, '1\n00:00:00,010 --> 00:00:01,010\n潮声').rounded).toBe(1)
})

it('rejects a preview after its cut, frame clock, picture length, captions or caption lock changes', () => {
  const prepared = prepareCaptionImport(cut, '1\n00:00:00,000 --> 00:00:01,000\n潮声')
  const changed: Cut[] = [
    { ...cut, id: 'other' },
    { ...cut, fps: 30 },
    { ...cut, clips: [{ ...cut.clips[0]!, frames: 48 }] },
    { ...cut, captions: [{ id: 'old', start: 0, frames: 24, text: '旧字幕' }] },
    { ...cut, locked: ['captions'] },
  ]
  for (const next of changed) {
    expect(isCaptionImportCurrent(next, prepared)).toBe(false)
    expect(() => applyCaptionImport(next, prepared, 'append')).toThrow('字幕预览已失效')
  }
})
