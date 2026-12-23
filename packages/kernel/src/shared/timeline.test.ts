import { expect, it } from 'vitest'
import { cutSchema, emptyCut, ownSounds, playedCut, settled, type Cut, type FilmClip, type FilmSource } from './timeline'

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
])('refuses a cut with %s', (_, over, message) => {
  expect(cutSchema.safeParse(cut(over)).error?.issues).toEqual([expect.objectContaining({ message })])
})
