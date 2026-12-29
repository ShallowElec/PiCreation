import { expect, it } from 'vitest'
import { editEvents, eventSamples } from './editEvents'
import { emptyEpisode } from './film'
import { emptyCut, playedCut, type Cut, type FilmClip, type SoundClip } from './timeline'

const episode = emptyEpisode('episode', '渡口')
const crossing = { number: '', source: '', action: '', sound: '', duration: '', references: '', imageIds: [], scene: '渡口' }
episode.story.shots = [
  { ...crossing, id: 'a', people: '女儿（常服）', scene: '家', action: '追出门', camera: '跟拍' },
  { ...crossing, id: 'b', people: '父亲' },
  { ...crossing, id: 'c', people: '女儿（雨衣）、女儿' },
]
function picture(id: string, frames: number, fields: Partial<FilmClip> = {}): FilmClip {
  return {
    id,
    shotId: id,
    name: id,
    frames,
    inFrame: 0,
    speed: 1,
    volume: 1,
    source: { asset: 'a'.repeat(64) + '.mp4', kind: 'video', name: '过河' },
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    ...fields,
  }
}
const cut = (clips: FilmClip[], fields: Partial<Cut> = {}) => playedCut({ ...emptyCut('cut'), clips, ...fields })

it('pairs the actual outgoing and incoming shots, clamps both sides of a dip, and links a distant return across scenes', () => {
  const clips = [
    picture('a', 7),
    picture('removed', 6, { excluded: true }),
    picture('b', 5, { transition: 'fade', transitionFrames: 20 }),
    picture('c', 1, { transition: 'match' }),
    picture('tail', 2, { transition: 'dissolve', transitionFrames: 20 }),
  ]
  const played = cut(clips)
  const events = editEvents(played, episode)
  expect(events.map((e) => e.frame)).toEqual(events.map((e) => e.frame).sort((a, b) => a - b))
  expect(events.some((event) => event.item === 'removed')).toBe(false)
  expect(events.filter((event) => event.kind === 'shot').map((e) => e.item)).toEqual(['a', 'b', 'c', 'tail'])
  expect(events.find((e) => e.kind === 'shot' && e.item === 'a')).toMatchObject({ shotId: 'a', scene: '家', expected: '跟拍 · 追出门' })
  expect(events.filter((e) => e.kind === 'transition')).toMatchObject([
    { item: 'b', related: ['a'], frame: 7, start: 5, end: 9, label: expect.stringContaining('换场'), frames: [4, 5, 6, 7, 8, 9] },
    { item: 'tail', related: ['c'], frame: 13, start: 13, end: 15, frames: [12, 13, 14] },
  ])
  expect(events.find((e) => e.kind === 'cut')).toMatchObject({ item: 'c', frame: 12, related: ['b'], frames: [10, 11, 12] })
  expect(events.filter((e) => e.kind === 'character')).toMatchObject([{ item: 'c', related: ['a'], character: '女儿', frames: [0, 12] }])
  expect(eventSamples(events, played.clips[0]!, { start: 0, end: 15 }, 2)).toEqual([0, 4])
  expect(eventSamples(events, played.clips[1]!, { start: 0, end: 15 }, 2)).toEqual([9, 11])
  const moved = editEvents(cut([picture('prefix', 4), ...clips]), episode)
  for (const event of events) expect(moved.find((e) => e.id === event.id)?.frame).toBe(event.frame + 4)
  const swapped = editEvents(cut([picture('x', 7), ...clips.slice(2)]), episode)
  expect(swapped.find((e) => e.kind === 'transition')!.id).not.toBe(events.find((e) => e.kind === 'transition')!.id)
})

it('does not count a split shot as a return or reduce an entirely selected blend to a single pose', () => {
  const played = cut([
    picture('a', 8),
    picture('split', 8, { shotId: 'a' }),
    picture('b', 10, { transition: 'dissolve', transitionFrames: 6 }),
    picture('c', 12),
  ])
  const events = editEvents(played, episode)
  expect(events.filter((event) => event.kind === 'character')).toMatchObject([{ item: 'c', related: ['split'] }])
  expect(eventSamples(events, played.clips[2]!, { start: 17, end: 21 }, 3)).toEqual([17, 19, 20])
  expect(eventSamples(events, played.clips[2]!, { start: 14, end: 21 }, 2)).toEqual([20])
})

it('uses the played J-cut, displayed caption and audible automation, including an isolated one-frame effect', () => {
  const voice: SoundClip = {
    id: 'voice',
    start: ['b', -2, 'cut'],
    frames: 6,
    inFrame: 0,
    track: 'dialogue',
    volume: 1,
    fadeIn: 2,
    fadeOut: 1,
    keyframes: [
      { frame: 0, volume: 0 },
      { frame: 3, volume: 1 },
    ],
    source: { asset: 'b'.repeat(64) + '.wav', kind: 'audio', name: '说话' },
  }
  const played = cut([picture('a', 8), picture('b', 10)], {
    captions: [{ id: 'line', soundId: 'voice', start: ['voice', 1], lead: 2, trail: 1, frames: 3, text: '回来吧' }],
    sounds: [
      voice,
      { ...voice, id: 'drop', track: 'effects', start: 12, frames: 1, keyframes: [] },
      { ...voice, id: 'muted', track: 'music' },
      { ...voice, id: 'silent', volume: 0, keyframes: [] },
    ],
    muted: ['music'],
  })
  const events = editEvents(played, episode)
  expect(events.filter((e) => e.kind === 'dialogue')).toMatchObject([
    { item: 'voice', start: 6, end: 12, frame: 6, related: ['line', 'a', 'b'], frames: expect.arrayContaining([5, 6, 7, 8, 9, 11, 12]) },
  ])
  expect(events.find((e) => e.kind === 'caption')).toMatchObject({ item: 'line', start: 5, end: 11, related: ['voice', 'a', 'b'] })
  expect(events.filter((e) => e.kind === 'sound')).toMatchObject([{ item: 'drop', frame: 12, start: 12, end: 13, frames: [11, 12, 13] }])
  const solo = editEvents({ ...played, solo: ['dialogue'], muted: ['captions'] }, episode)
  expect(solo.some((e) => e.kind === 'sound' || e.kind === 'caption')).toBe(false)
  expect(solo.find((e) => e.kind === 'dialogue')!.related).toEqual(['a', 'b'])
})

it('reserves a pose for an off-centre camera key, not a gain key, and keeps frame budgets within the confirmed intersection', () => {
  const played = cut([
    picture('a', 7),
    picture('b', 50, {
      keyframes: [
        { frame: 0, x: 0 },
        { frame: 3, volume: 0 },
        { frame: 11, x: 0.3 },
        { frame: 49, x: 0 },
        { frame: 52, x: 0.1 },
      ],
    }),
  ])
  const events = editEvents(played, episode)
  const motion = events.find((e) => e.kind === 'motion')!
  expect(motion).toMatchObject({ frame: 18, item: 'b', frames: [7, 17, 18, 19, 56] })
  const clip = played.clips[1]!
  expect(eventSamples(events, clip, { start: 0, end: 57 }, 3)).toEqual([7, 18, 56])
  expect(eventSamples(events, clip, { start: 8, end: 36 }, 1)).toEqual([18])
  expect(eventSamples(events, clip, { start: 18, end: 19 }, 3)).toEqual([18])
  expect(eventSamples(events, clip, { start: 0, end: 7 }, 3)).toEqual([])
  expect(eventSamples(events, clip, { start: 0, end: 57 }, 0)).toEqual([])
})

it('pins short overlays, titles and markers, while a featureless imported clip alone can fall back to an interior pose', () => {
  const base = picture('external', 90)
  const played = cut([base], {
    overlays: [{ ...base, id: 'insert', start: 5, frames: 1, source: base.source!, lane: 1 }],
    captions: [{ id: 'flash', lane: 1, text: '闪回', start: 32, frames: 1 }],
    chapters: [
      { id: 'here', name: '撞击', kind: 'marker', start: 74, frames: 1 },
      { id: 'past', name: '片外', kind: 'chapter', start: 90, frames: 1 },
    ],
  })
  const events = editEvents(played, episode)
  expect(events.filter((e) => e.kind === 'marker')).toMatchObject([{ frame: 74, frames: [74] }])
  const clip = played.clips[0]!
  expect(eventSamples(events, clip, { start: 0, end: 30 }, 3)).toEqual([0, 5, 29])
  expect(eventSamples(events, clip, { start: 30, end: 70 }, 3)).toEqual([30, 32, 69])
  expect(eventSamples(events, clip, { start: 70, end: 90 }, 3)).toEqual([70, 74, 89])
  expect(eventSamples([], clip, { start: 8, end: 24 }, 3)).toEqual([8, 16, 23])
  expect(eventSamples([], { ...clip, retime: { freeze: true } }, { start: 8, end: 24 }, 3)).toEqual([8])
})

it.each(['image', 'freeze'])('samples distinct caption events over a static %s without repeating the background', (kind) => {
  const base = picture('still', 100)
  const played = cut([kind === 'image' ? { ...base, source: { ...base.source!, kind: 'image' } } : { ...base, retime: { freeze: true } }], {
    captions: [
      { id: 'first', start: 10, frames: 1, text: '一' },
      { id: 'next', start: 70, frames: 1, text: '二' },
    ],
  })
  const events = editEvents(played, episode)
  const clip = played.clips[0]!
  expect(eventSamples(events, clip, { start: 0, end: 100 }, 3)).toEqual([10, 70])
  expect(eventSamples(events, clip, { start: 0, end: 100 }, 3, 'picture')).toEqual([10])
  expect(eventSamples(events, clip, { start: 0, end: 100 }, 1)).toEqual([10])
  expect(eventSamples(events, clip, { start: 11, end: 71 }, 3)).toEqual([70])
})

it.each([true, false])('uses extra evidence for changing text positions, not static caption handles (tracked: %s)', (tracked) => {
  const frozen = picture('still', 100, { retime: { freeze: true } })
  const positions = [
    { frame: 0, x: 0.2, y: 0.5 },
    { frame: 50, x: 0.5, y: 0.5 },
    { frame: 99, x: 0.8, y: 0.5 },
  ]
  const played = cut([frozen], {
    captions: [{ id: 'title', start: 0, frames: 100, text: '渡口', positions: tracked ? positions : undefined }],
  })
  const samples = eventSamples(editEvents(played, episode), played.clips[0]!, { start: 0, end: 100 }, 3)
  expect(samples).toEqual(tracked ? [0, 50, 99] : [0])
})

it('keeps long keyed motion bounded and does not invent poses or sounds beyond the programme', () => {
  const played = cut(
    [picture('external', 3000, { keyframes: Array.from({ length: 3000 }, (_, frame) => ({ frame, scale: (frame % 2) + 1 })) })],
    {
      adjustments: [
        { id: 'disabled', name: '关闭', start: 10, frames: 1, disabled: true, effects: [{ type: 'flipY' }] },
        {
          id: 'grade',
          name: '横移',
          start: 2990,
          frames: 100,
          effects: [
            {
              type: 'blur',
              amount: 1,
              mask: {
                shape: 'ellipse',
                width: 1,
                height: 1,
                x: 0,
                y: 0,
                keys: [
                  { frame: 1, x: 0.5, y: 0.5 },
                  { frame: 25, x: 1, y: 1 },
                ],
              },
            },
          ],
        },
      ],
    },
  )
  const events = editEvents(played, episode)
  expect(events.filter((e) => e.kind === 'motion').map((e) => e.item)).toEqual(['external', 'grade'])
  expect(events.some((e) => e.item === 'disabled')).toBe(false)
  for (const event of events) {
    expect(event.frames.length).toBeLessThanOrEqual(12)
    expect(event.frames).toContain(event.frame)
    expect(event.frames).toEqual([...new Set(event.frames)].sort((a, b) => a - b))
    expect(event.frames.every((frame) => frame >= 0 && frame < 3000)).toBe(true)
    expect(event.end).toBeLessThanOrEqual(3000)
  }
})
