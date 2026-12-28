import { expect, it } from 'vitest'
import { editCut } from './editCut'
import { motionAt } from './motion'
import {
  captionLines,
  cutSchema,
  emptyCut,
  filmLength,
  ownSounds,
  playedCut,
  settled,
  type Cut,
  type FilmClip,
  type FilmSource,
} from './timeline'

const video: FilmSource = { asset: `${'a'.repeat(64)}.mp4`, kind: 'video', duration: 10, name: '渡轮' }
const audio: FilmSource = { asset: `${'b'.repeat(64)}.wav`, kind: 'audio', duration: 60, name: '潮声' }
const clip = (id: string, over: Partial<FilmClip> = {}): FilmClip => {
  const plain = { inFrame: 24, frames: 48, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 } as const
  return { id, name: id, source: video, ...plain, ...over }
}
const sound = { id: 's', track: 'dialogue', frames: 20, volume: 1, fadeIn: 0, fadeOut: 0 } as const
/** A sound with a file of its own. */
const recorded = { ...sound, source: audio, inFrame: 5 }
const caption = { id: 't', frames: 5, text: '到岸了' }
/** Three clips of two seconds, the second at one and a half times the speed. */
const cut = (over: Partial<Cut>): Cut => ({ ...emptyCut('cut-1'), clips: [clip('a'), clip('b', { speed: 1.5 }), clip('c')], ...over })

it('ends at the last playing item, including one beyond the main picture or without a main picture', () => {
  const top = { ...clip('top'), source: video, start: 48, lane: 2 }
  const bottom = { ...top, id: 'bottom', lane: 1, start: 25 }
  const visual = cut({ clips: [clip('a')], overlays: [top, bottom, { ...top, id: 'hidden', start: 120, excluded: true }] })
  expect(playedCut(visual).overlays?.map(({ id }) => id)).toEqual(['bottom', 'top'])
  expect(filmLength(playedCut(visual))).toBe(96)
  const voice = { ...visual, sounds: [{ ...recorded, lane: 2, start: 90 }] }
  expect(filmLength(playedCut(voice))).toBe(110)
  const title = { ...caption, lane: 1, start: 115 }
  const full = settled({ ...voice, captions: [title, { ...caption, id: 'words', start: 30 }] })
  expect(full.captions[0]?.start).toBe(115)
  expect(filmLength(playedCut(full))).toBe(120)
  expect(captionLines(playedCut(full)).map(({ id }) => id)).toEqual(['words'])
  expect(filmLength(playedCut(cut({ clips: [], sounds: voice.sounds })))).toBe(110)
})

it('retains a style change across adjacent cues with the same words', () => {
  const first = { ...caption, start: 0, style: { color: '#FFFFFF' } }
  const second = { ...caption, id: 'next', start: 5, style: { color: '#FFF0BE' } }
  expect(captionLines({ captions: [first, second] })).toEqual([first, second])
})

it('rejoins a linked cue split twice through a word, retaining its original text clock and position keys', () => {
  const timings = [{ from: 0, to: 3, start: 1, end: 9 }]
  const positions = [
    { frame: 0, x: 0, y: 1 },
    { frame: 9, x: 1, y: 0 },
  ]
  const original = cut({
    sounds: [{ ...recorded, start: ['a', 0, 'cut'] }],
    captions: [{ ...caption, start: ['s', 3], soundId: 's', frames: 10, timings, positions }],
  })
  const split = editCut(original, { type: 'split', clip: 'a', at: 8, nextId: 'middle' })
  const parts = editCut(split, { type: 'split', clip: 'middle', at: 2, nextId: 'last' })
  const played = playedCut(parts)
  const lines = captionLines(played)
  expect(lines).toMatchObject([{ id: 't', start: 3, frames: 10, timings }])
  expect(lines[0]!.positions?.map((key) => key.frame)).toEqual([0, 4, 5, 6, 7, 9])
  expect(played.captions.map((line) => line.frames)).toEqual([5, 2, 3])
  const free = settled({ ...parts, sync: [] })
  expect(captionLines(playedCut(free))).toEqual(lines)
  expect(captionLines(playedCut(settled({ ...free, sync: parts.sync })))).toEqual(lines)
})

it.each([
  ['independent cues on successive parts of one recording', false, audio, 10, [5, 5]],
  ['clipped cues on separate recordings', true, { ...audio, asset: `${'c'.repeat(64)}.wav` }, 10, [5, 5]],
  ['clipped cues on disjoint parts of one recording', true, audio, 20, [5, 5]],
  ['clipped cues on the two halves of one recording', true, audio, 10, [10]],
] as const)('keeps the correct cue boundaries for %s', (_, clipped, source, inFrame, expected) => {
  const played = playedCut(
    cut({
      sounds: [
        { ...recorded, start: 0, frames: 5 },
        { ...recorded, id: 'second', start: 5, frames: 5, source, inFrame },
      ],
      captions: [
        { ...caption, soundId: 's', start: ['s', 0], frames: clipped ? 10 : 5 },
        { ...caption, id: 'next', soundId: 'second', start: ['second', clipped ? -5 : 0], frames: clipped ? 10 : 5 },
      ],
    }),
  )
  expect(captionLines(played).map((line) => line.frames)).toEqual(expected)
})

it('pairs simultaneous split lines with the matching style, not with a title or another lane of the same recording', () => {
  const first = { ...caption, frames: 10, soundId: 's', style: { color: '#FFFFFF' } }
  const second = { ...first, id: 'next', soundId: 'second' }
  const played = playedCut(
    cut({
      sounds: [
        { ...recorded, start: 0, frames: 5 },
        { ...recorded, id: 'second', start: 5, frames: 5, inFrame: 10 },
        { ...recorded, id: 'other', start: 5, frames: 5, inFrame: 10, lane: 2 },
      ],
      captions: [
        { ...first, start: ['s', 0] },
        { ...second, id: 'title', start: ['second', -5], lane: 1 },
        { ...second, id: 'alternate', start: ['other', -5], soundId: 'other' },
        { ...second, id: 'accent', start: ['second', -5], style: { color: '#FFF0BE' } },
        { ...second, start: ['second', -5] },
      ],
    }),
  )
  expect(captionLines(played).map(({ id, frames }) => [id, frames])).toEqual([
    ['t', 10],
    ['alternate', 5],
    ['accent', 5],
  ])
})

it.each([
  ['forward', false, 5, 15],
  ['backward', true, 15, 5],
] as const)('reads the original source boundary when joining a %s ramp', (_, reverse, left, right) => {
  const retime = { reverse, curve: [{ frame: 0, speed: 2 }] }
  const played = playedCut(
    cut({
      sounds: [
        { ...recorded, start: 0, frames: 5, inFrame: left, retime },
        { ...recorded, id: 'second', start: 5, frames: 5, inFrame: right, retime },
      ],
      captions: [
        { ...caption, soundId: 's', start: ['s', 0], frames: 10 },
        { ...caption, id: 'next', soundId: 'second', start: ['second', -5], frames: 10 },
      ],
    }),
  )
  expect(captionLines(played)).toMatchObject([{ id: 't', start: 0, frames: 10 }])
})

it.each([
  ['overlap by one frame', 6, [3]],
  ['only touch', 5, [2, 1]],
] as const)('preserves cue boundaries when reversed source windows %s after rounding hides one cut edge', (_, inFrame, expected) => {
  const voice = { ...recorded, retime: { reverse: true } }
  const played = playedCut(
    cut({
      clips: [clip('a', { frames: 3 }), clip('b', { frames: 4 })],
      sounds: [
        { ...voice, start: ['a', 0, 'cut'], frames: 3, inFrame: 10, cutEnd: true },
        { ...voice, id: 'reply', start: ['b', 0, 'cut'], frames: 4, inFrame },
      ],
      captions: [
        { ...caption, start: ['s', 1], soundId: 's', frames: 2 },
        { ...caption, id: 'next', start: ['reply', -1], soundId: 'reply', frames: 2 },
      ],
    }),
  )
  expect(captionLines(played).map((line) => line.frames)).toEqual(expected)
})

it('keeps words in text order when two parts on the same sound meet', () => {
  const part = { ...caption, soundId: 's' }
  const first = { ...part, start: 0, timings: [{ from: 1, to: 3, start: 0, end: 5 }] }
  const second = { ...part, id: 'next', start: 5, timings: [{ from: 0, to: 1, start: 0, end: 5 }] }
  expect(captionLines({ captions: [first, second] })).toEqual([first, second])
})

it('never plays keyed gain twice after detaching audio, even when the new sound starts before frame zero', () => {
  const keyframes = [
    { frame: 0, volume: 0, x: 0.25 },
    { frame: 12, volume: 2 },
  ]
  const played = playedCut(
    cut({
      clips: [clip('picture', { keyframes })],
      sounds: [{ ...sound, start: ['picture', -6, 'cut', 'own'], keyframes }],
    }),
  )
  expect(motionAt(played.clips[0]!, 12)).toMatchObject({ volume: 0, x: 0.25 })
  expect(motionAt(played.sounds[0]!, 0).volume).toBe(1)
})

it('gives everything its frame of the cut, and a clip’s own sound the file of its clip, in step with the picture', () => {
  const played = playedCut(
    cut({
      sounds: [
        { ...sound, start: ['b', -6, 'cut', 'own'] },
        { ...recorded, id: 'music', track: 'music', start: 10 },
      ],
      captions: [
        { ...caption, start: ['s', 3], soundId: 's' },
        { ...caption, id: 'typed', start: ['c', 2] },
      ],
    }),
  )
  expect(played.clips.map(({ id, start }) => [id, start])).toEqual([
    ['a', 0],
    ['b', 48],
    ['c', 96],
  ])
  expect(played.sounds).toEqual([
    { ...sound, start: 42, source: video, inFrame: 15, speed: 1.5 },
    { ...recorded, id: 'music', track: 'music', start: 10, speed: 1 },
  ])
  expect(played.captions).toEqual([
    { ...caption, start: 45, soundId: 's' },
    { ...caption, id: 'typed', start: 98 },
  ])
})

it.each<[string, Cut['sounds'][number], object]>([
  ['before the cut begins', { ...sound, start: ['a', -6, 'cut', 'own'] }, { start: 0, inFrame: 24, frames: 14 }],
  ['before the file of its clip begins', { ...sound, start: ['b', -20, 'cut', 'own'] }, { start: 32, inFrame: 0, frames: 16 }],
  ['before its own file begins', { ...recorded, start: 10, inFrame: -8, speed: 2 }, { start: 14, inFrame: 0, frames: 16 }],
  ['after its file ends', { ...sound, start: ['b', 0, 'cut', 'own'], frames: 200 }, { start: 48, inFrame: 24, frames: 144 }],
])('plays nothing of a sound %s', (_, item, played) => {
  expect(playedCut(cut({ sounds: [item] })).sounds).toMatchObject([played])
})

it.each<[string, Partial<FilmClip>, (string | undefined)[]]>([
  ['with the video it comes from', {}, [video.asset]],
  ['without one while its clip shows a still', { source: { ...video, kind: 'image' } }, [undefined]],
  ['not while its clip is left out', { excluded: true }, []],
  ['not while its clip has no media', { source: undefined }, []],
])('lists the own sound of a clip %s', (_, over, assets) => {
  const own = ownSounds(cut({ clips: [clip('a', over)], sounds: [{ ...sound, start: ['a', 0, 'cut', 'own'] }] }))
  expect(own.map(({ source }) => source?.asset)).toEqual(assets)
})

it.each<[string, Partial<Cut>, Cut['sounds'][number]['start']]>([
  ['on the clip it begins over', { captions: [{ ...caption, start: 95 }] }, ['b', 47]],
  ['on the last clip, when it begins after that', { captions: [{ ...caption, start: 150 }] }, ['c', 54]],
  ['on the clip it belongs to, however far from it', { sounds: [{ ...recorded, start: ['b', 60, 'apart'] }] }, ['b', 60, 'apart']],
  ['on the sound it belongs to', { sounds: [{ ...recorded, start: 40 }], captions: [{ ...caption, start: 50, soundId: 's' }] }, ['s', 10]],
  ['at a frame of the cut, on a track that is not in sync', { sounds: [{ ...recorded, start: ['b', 2] }], sync: [] }, 50],
  ['at a frame of the cut, while no clip is played', { clips: [clip('a', { excluded: true })], captions: [{ ...caption, start: 7 }] }, 7],
  ['before the cut, until the clip it began over is back', { sounds: [{ ...recorded, start: ['a', -3] }] }, ['a', -3]],
  [
    'on a clip that is left out, also when it is played',
    { clips: [clip('a'), clip('b', { excluded: true }), clip('c')], sounds: [{ ...recorded, start: ['b', 40] }] },
    ['b', 40],
  ],
])('has a sound or a caption stand %s', (_, over, place) => {
  const value = settled(cut(over))
  expect((value.captions[0] ?? value.sounds[0])!.start).toEqual(place)
  expect(playedCut(value)).toEqual(playedCut(cut(over)))
  expect(settled(value)).toEqual(value)
})

it.each<[string, Partial<Cut>, string]>([
  ['a sound on a clip that is not there', { sounds: [{ ...recorded, start: ['z', 0] }] }, '找不到所在片段'],
  ['a caption on a sound that is not there', { captions: [{ ...caption, start: ['s', 0] }] }, '找不到所在片段'],
  [
    'a sound on another',
    {
      sounds: [
        { ...recorded, start: 0 },
        { ...recorded, id: 's2', start: ['s', 0] },
      ],
    },
    '找不到所在片段',
  ],
  ['a sound with nothing to play', { sounds: [{ ...sound, start: ['a', 0] }] }, '声音缺少素材'],
  ['a sound without a file on a clip whose own it does not say it is', { sounds: [{ ...sound, start: ['a', 0, 'cut'] }] }, '声音缺少素材'],
  ['a clip’s own sound with another file', { sounds: [{ ...recorded, start: ['a', 0, 'cut', 'own'] }] }, '声音缺少素材'],
  ['two things of one id', { sounds: [{ ...recorded, id: 'a', start: 0 }] }, '时间线片段重复'],
  ['an overlay with the id of a main clip', { overlays: [{ ...clip('a'), source: video, start: 0, lane: 1 }] }, '时间线片段重复'],
  [
    'duplicate motion keys',
    {
      clips: [
        clip('a', {
          keyframes: [
            { frame: 0, x: 0 },
            { frame: 0, x: 1 },
          ],
        }),
      ],
    },
    '关键帧必须按时间排列且不能重复',
  ],
])('refuses a cut with %s', (_, over, message) => {
  expect(cutSchema.safeParse(cut(over)).error?.issues).toEqual([expect.objectContaining({ message })])
})
