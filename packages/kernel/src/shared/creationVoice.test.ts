import { expect, it } from 'vitest'
import type { CreateOf, MediaEntry } from './filmCreation'
import { localizeCut, storyboardCues, voiceCues } from './creationVoice'
import { editCut } from './editCut'
import { emptyEpisode } from './film'
import { motionAt } from './motion'
import {
  captionLines,
  cutSchema,
  emptyCut,
  endOf,
  playedCut,
  settled,
  type Cut,
  type FilmClip,
  type FilmSource,
  type SoundClip,
} from './timeline'

const video: FilmSource = { asset: 'a'.repeat(64) + '.mp4', kind: 'video', name: '车站', duration: 20 }
const recording: FilmSource = { asset: 'b'.repeat(64) + '.wav', kind: 'audio', name: '对白', duration: 20 }
const picture: FilmClip = {
  id: 'view',
  shotId: 'shot',
  name: '车站',
  source: video,
  frames: 80,
  inFrame: 10,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
}
const original: SoundClip = {
  id: 'original',
  source: recording,
  start: ['view', 0, 'cut'],
  track: 'dialogue',
  inFrame: 0,
  frames: 80,
  volume: 0.7,
  fadeIn: 2,
  fadeOut: 3,
}
const media: MediaEntry[] = [
  { ref: 'short', source: { ...recording, asset: 'c'.repeat(64) + '.wav', duration: 0.4 }, description: '', uses: [] },
  { ref: 'long', source: { ...recording, asset: 'd'.repeat(64) + '.wav', duration: 2.625 }, description: '', uses: [] },
]
const movie = (fields: Partial<Cut> = {}): Cut => ({ ...emptyCut('cut'), fps: 10, clips: [picture], ...fields })
const episode = (sound = '') => {
  const ep = emptyEpisode('episode', '车站')
  ep.story.shots.push({
    id: 'shot',
    number: '1',
    sound,
    action: '',
    scene: '',
    people: '',
    references: '',
    duration: '',
    imageIds: [],
    source: '',
  })
  return ep
}
function apply(cut: Cut, operation: Omit<CreateOf<'localize'>, 'type'>, ep = episode(), entries = media) {
  let n = 0
  return localizeCut(cut, ep, entries, { type: 'localize', ...operation }, () => `new-${++n}`)
}

it('uses performed words and times, not titles or effects, and finds the actor and delivery even when the cues are out of order', () => {
  const ep = episode('林（低声）：（犹豫）等我。\n音效：风声\n顾叔：再见。')
  const cut = movie({
    captions: [
      { id: 'title', lane: 1, start: 0, frames: 40, text: '片名' },
      { id: 'later', start: 45, frames: 10, text: '再见！' },
      { id: 'sfx', start: 1, frames: 6, text: '[车铃声]' },
      { id: 'first', start: 12, frames: 7, text: '等我。' },
      { id: 'explicit', start: 60, frames: 7, text: '路人: (quietly) Come in.' },
      { id: 'music', start: 68, frames: 12, text: '音乐：闭幕' },
    ],
  })
  expect(voiceCues(cut, ep)).toEqual([
    { id: 'first', speaker: '林', emotion: '低声、犹豫', text: '等我。', start: 12, frames: 7 },
    { id: 'later', speaker: '顾叔', text: '再见！', start: 45, frames: 10 },
    { id: 'explicit', speaker: '路人', emotion: 'quietly', text: 'Come in.', start: 60, frames: 7 },
  ])
})

it('counts a split shot once, leaves room for the next estimated line, and keeps it selectable after a partial translation', () => {
  const ep = episode('音乐：进站\n周：走\n肖：等一下\nSFX: wind')
  const cut = movie({
    clips: [
      { ...picture, frames: 6 },
      { ...picture, id: 'right', frames: 34 },
      { ...picture, id: 'out', excluded: true },
    ],
  })
  const cues = voiceCues(cut, ep)
  expect(cues).toMatchObject([
    { speaker: '周', text: '走', start: 0, frames: 10 },
    { speaker: '肖', text: '等一下', start: 10, frames: 30 },
  ])
  const text = 'Let us get going.'
  const next = apply(cut, { mode: 'translated', lines: [{ cue: cues[0]!.id, text }] }, ep).cut!
  expect(playedCut(next).captions).toMatchObject([{ text, review: true, start: 0, frames: 10 }])
  expect(voiceCues(next, ep)).toEqual([{ ...cues[0], id: next.captions[0]!.id, text }, cues[1]])
  const short = movie({ clips: [{ ...picture, frames: 1 }] })
  expect(voiceCues(short, ep)).toEqual([])
  expect(() => storyboardCues(playedCut(short).clips, ep)).toThrow('帧数不足')
})

it('wraps bilingual lines inside a portrait frame, preserving whole words, styled titles and the spoken window beneath extra reading time', () => {
  const title = { id: 'title', lane: 1, start: 4, frames: 30, text: '车站', style: { size: 12 } }
  const cut = settled(
    movie({
      width: 600,
      height: 1080,
      sounds: [original],
      captions: [
        title,
        {
          id: 'a',
          start: ['original', 8],
          soundId: 'original',
          frames: 7,
          lead: 2,
          trail: 1,
          text: '跟我来。',
          timings: [{ from: 0, to: 1, start: 2, end: 5 }],
          style: { x: 1, y: 2, color: '#FFEEEE' },
        },
        { id: 'b', start: 24, frames: 10, text: '好。' },
      ],
    }),
  )
  const text = 'Meet me at the lighthouse in twenty minutes.'
  const proposal = apply(cut, { mode: 'bilingual', language: 'en', lines: [{ cue: 'a', text }] })
  const next = cutSchema.parse(proposal.cut)
  const [kept, line, following] = playedCut(next).captions
  expect(kept).toEqual(title)
  expect(following).toEqual(playedCut(cut).captions[2])
  expect(next.language).toBe('en')
  expect(line).toMatchObject({ start: 6, frames: 18, style: { color: '#FFEEEE' }, soundId: 'original' })
  expect(line!.timings).toBeUndefined()
  expect(line!.style!.x).toBeGreaterThan(5)
  expect(line!.style!.y).toBeGreaterThan(5)
  const [source, ...lines] = line!.text.split('\n')
  expect(source).toBe('跟我来。')
  expect(lines.length).toBeGreaterThan(1)
  expect(lines.join(' ')).toBe(text)
  expect(voiceCues(next, episode())[0]).toMatchObject({ start: 8, frames: 7 })
  expect(proposal.notices.join('')).toContain('阅读时间不足')
})

it('places a dub and mutes only the spoken interval when the caption lead runs before frame zero', () => {
  const cut = movie({
    sounds: [{ ...original, start: ['view', -5, 'cut'] }],
    captions: [{ id: 'line', start: ['original', 6], soundId: 'original', frames: 24, lead: 12, trail: 3, text: '等我。' }],
  })
  expect(voiceCues(cut, episode())).toMatchObject([{ start: 1, frames: 24 }])
  const dub = apply(cut, { mode: 'voice', fit: 'fit', replaceAudio: true, lines: [{ cue: 'line', audio: 'long' }] })
  const after = playedCut(dub.cut!)
  expect(after.sounds[1]).toMatchObject({ start: 1, frames: 24 })
  expect([0, 1, 24, 25].map((frame) => motionAt(after.clips[0]!, frame).volume)).toEqual([1, 0, 0, 1])
})

it('translates both halves of a split linked line as one and keeps the links through the next voice pass', () => {
  const cut = movie({
    sounds: [original],
    captions: [{ id: 'words', soundId: 'original', start: ['original', 10], frames: 30, text: '走了。' }],
  })
  const split = editCut(cut, { type: 'split', clip: 'original', at: 23, nextId: 'second' })
  const next = apply(split, { mode: 'translated', lines: [{ cue: 'words', text: 'Let us go.' }] }).cut!
  expect(next.captions.map((c) => c.soundId)).toEqual(['original', 'second'])
  expect(captionLines(playedCut(next))).toMatchObject([{ text: 'Let us go.', start: 10, frames: 30 }])
  expect(voiceCues(next, episode())).toMatchObject([{ id: 'words', start: 10, frames: 30 }])
})

it('replaces only the selected lines including short-take tails, without touching picture motion, nearby gain curves or other tracks', () => {
  const keys = [
    { frame: 0, x: 0, volume: 0.4, ease: 'smooth' as const },
    { frame: 79, x: 1, volume: 1.2 },
  ]
  const { shotId: _shot, ...overlay } = picture
  const cut = settled(
    movie({
      clips: [{ ...picture, keyframes: keys }],
      overlays: [{ ...overlay, id: 'layer', source: video, lane: 1, start: 8, frames: 30 }],
      sounds: [
        { ...original, keyframes: keys },
        { ...original, id: 'music', track: 'music' },
      ],
      captions: [
        { id: 'a', start: ['original', 14], frames: 14, lead: 1, trail: 2, text: '等一等', soundId: 'original' },
        { id: 'b', start: ['original', 40], frames: 16, text: '好', soundId: 'original' },
      ],
    }),
  )
  const proposal = apply(cut, {
    mode: 'voice',
    fit: 'fit',
    replaceAudio: true,
    lines: [
      { cue: 'b', audio: 'long' },
      { cue: 'a', audio: 'short', text: 'Wait.' },
    ],
  })
  const next = cutSchema.parse(proposal.cut)
  const before = playedCut(cut)
  const after = playedCut(next)
  expect(after.captions).toEqual(before.captions)
  expect(after.sounds[1]).toEqual(before.sounds[1])
  expect(after.sounds.slice(2)).toMatchObject([
    { start: 14, frames: 4, track: 'dialogue', speed: 1, transcript: 'Wait.' },
    { start: 40, frames: 16, track: 'dialogue', speed: 26.25 / 16, transcript: '好' },
  ])
  for (const [a, b] of [
    [before.clips[0]!, after.clips[0]!],
    [before.sounds[0]!, after.sounds[0]!],
    [before.overlays![0]!, after.overlays![0]!],
  ] as const) {
    for (let i = 0; i < a.frames; i++) {
      const frame = i + a.start
      const muted = (frame >= 14 && frame < 28) || (frame >= 40 && frame < 56)
      expect(motionAt(b, i).volume).toBeCloseTo(muted ? 0 : motionAt(a, i).volume)
      expect(motionAt(b, i).x).toBeCloseTo(motionAt(a, i).x)
    }
  }
})

it('uses the original local clock of a detached J-cut and refuses to change a protected original', () => {
  const cut = movie({
    sounds: [{ id: 'own', start: ['view', -5, 'cut', 'own'], track: 'dialogue', frames: 60, volume: 1, fadeIn: 0, fadeOut: 0 }],
    captions: [{ id: 'a', text: '好', start: 7, frames: 6 }],
  })
  const localize = (cut: Cut) => apply(cut, { mode: 'voice', replaceAudio: true, lines: [{ cue: 'a', audio: 'short' }] })
  const next = playedCut(cutSchema.parse(localize(cut).cut))
  expect(next.clips[0]!.volume).toBe(0)
  expect([6, 7, 12, 13].map((i) => motionAt(next.sounds[0]!, i).volume)).toEqual([1, 0, 0, 1])
  expect(() => localize({ ...cut, clips: [{ ...picture, protected: true }] })).toThrow('保护')
})

it('places translated speech at natural speed on a new editable clip and keeps the fractional tail, without silencing by default', () => {
  const cut = movie({ sounds: [original], captions: [{ id: 'a', text: '来了', start: 7, frames: 9, group: 'pair' }] })
  const next = playedCut(
    cutSchema.parse(
      apply(cut, { mode: 'translated', fit: 'natural', lines: [{ cue: 'a', audio: 'long', speed: 1.5, text: 'Here!' }] }).cut,
    ),
  )
  const dub = next.sounds[1]!
  expect(next.sounds[0]).toEqual(playedCut(cut).sounds[0])
  expect(dub).toMatchObject({ start: 7, frames: 18, transcript: 'Here!', group: 'pair', source: media[1]!.source })
  expect(dub.speed * dub.frames).toBeCloseTo(26.25)
  expect(next.captions[0]).toMatchObject({ soundId: dub.id, text: 'Here!', group: 'pair' })
  expect(endOf(next.captions[0]!)).toBe(endOf(dub))
})

it('refuses stale or title IDs, non-audio refs, overlapping natural takes, duplicate takes and locked tracks', () => {
  const cut = movie({
    captions: [
      { id: 'a', start: 3, frames: 10, text: '来' },
      { id: 'b', start: 18, frames: 10, text: '去' },
      { id: 'title', start: 0, frames: 40, lane: 1, text: '尾声' },
    ],
  })
  const voice = (cut: Cut, cue = 'a', audio = 'short') => apply(cut, { mode: 'voice', fit: 'natural', lines: [{ cue, audio }] })
  expect(() => voice(cut, 'title')).toThrow('台词已变化')
  expect(() => voice(cut, 'gone')).toThrow('台词已变化')
  expect(() => voice(cut, 'a', recording.asset)).toThrow('音频素材')
  expect(() => voice(cut, 'a', 'long')).toThrow('下一句')
  expect(() => voice(voice(cut).cut!)).toThrow('重复')
  expect(() => voice({ ...cut, locked: ['dialogue'] })).toThrow('锁定')
  expect(() => voice({ ...cut, muted: ['dialogue'] })).toThrow('静音')
  expect(() => apply({ ...cut, locked: ['captions'] }, { mode: 'translated', lines: [{ cue: 'a', text: 'Come' }] })).toThrow('锁定')
  expect(() => apply(cut, { mode: 'voice', lines: [{ cue: 'a', audio: 'short' }] }, episode(), [{ ...media[0]!, source: video }])).toThrow(
    '音频素材',
  )
})
