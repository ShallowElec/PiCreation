import { expect, it } from 'vitest'
import { editCut, withFrames } from './editCut'
import { copyItems, moveItems, placeClip, removeItems } from './montage'
import { spatialAt } from './soundSync'
import { positionAt } from './textAnimation'
import { captionLines, cutSchema, emptyCut, laidOut, playedCut, type Cut, type FilmClip } from './timeline'
import { arrangeRanges, editTranscript } from './transcriptEdit'

const picture = (id: string): FilmClip => ({
  id,
  name: id,
  source: { asset: 'a'.repeat(64) + '.mp4', name: id, kind: 'video', duration: 60 },
  inFrame: 10,
  frames: 12,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
  spatial: { pan: -1, distance: 0, keys: [{ frame: 10, pan: 1, distance: 1 }] },
})
const positions = [
  { frame: 0, x: 0, y: 1 },
  { frame: 10, x: 1, y: 0 },
]
const timings = [
  { from: 0, to: 1, start: 1, end: 4 },
  { from: 1, to: 2, start: 4, end: 7 },
  { from: 2, to: 3, start: 8, end: 11 },
]
const spoken = (): Cut => {
  const cut = editCut({ ...emptyCut('film'), clips: [picture('a')] }, { type: 'detachAudio', clip: 'a', nextId: 'sound' })
  cut.captions = [{ id: 'cue', start: ['sound', 2], soundId: 'sound', frames: 8, lead: 2, trail: 2, text: '甲乙丙', positions, timings }]
  return cut
}
const play = (cut: Cut) => playedCut(cutSchema.parse(cut))

it('keeps the same interpolated sound, text anchor and word on both sides of a linked cut through a syllable', () => {
  const cut = spoken()
  const split = play(editCut(cut, { type: 'split', clip: 'a', at: 6, nextId: 'b' }))
  for (const item of [...split.clips, ...split.sounds]) {
    for (const frame of [0, item.frames - 1]) {
      const value = spatialAt(item.spatial!, frame)
      expect(value.distance).toBeCloseTo(Math.min(1, (frame + item.start) / 10))
      expect(value.pan).toBeCloseTo(value.distance * 2 - 1)
    }
  }
  expect(split.captions.map((cue) => cue.timings)).toEqual([
    [timings[0], { ...timings[1], end: 6 }],
    [
      { ...timings[1], start: 0, end: 1 },
      { ...timings[2], start: 2, end: 5 },
    ],
  ])
  expect(positionAt(split.captions[0]!.positions!, 5).x).toBeCloseTo(0.5)
  expect(positionAt(split.captions[1]!.positions!, 0).x).toBeCloseTo(0.6)
  expect(captionLines(split)).toMatchObject([{ start: 0, frames: 12, timings }])
  expect(cut).toEqual(spoken())
})

it('projects a negative linked start once and does not reset the motion when a sound is shortened again', () => {
  const cut = spoken()
  cut.sounds[0]!.start = ['a', -3, 'cut', 'own']
  cut.sounds[0]!.frames = 15
  const cue = { id: 'cue', soundId: 'sound', frames: 12, text: '甲乙丙', timings, positions }
  cut.captions = [{ ...cue, start: ['sound', 0] }]
  const layout = laidOut(cut)
  expect(layout.captions.get('cue')!.offset).toBe(3)
  expect(layout.captions.get('cue')!.drawn.timings![0]).toEqual({ ...timings[0], start: 0, end: 1 })
  expect(spatialAt(layout.sounds.get('sound')!.drawn.spatial!, 0).distance).toBeCloseTo(0.3)
  const next = play(editCut(cut, { type: 'trimSound', sound: 'sound', start: 2, frames: 6 }))
  expect(spatialAt(next.sounds[0]!.spatial!, 0).distance).toBeCloseTo(0.5)
  expect(next.captions[0]!.positions![0]!.x).toBeCloseTo(0.5)
  expect(next.captions[0]!.timings).toEqual([
    { ...timings[1], start: 0, end: 2 },
    { ...timings[2], start: 3, end: 6 },
  ])
})

it('preserves explicit silent spans on a one-frame trim and invalidates word offsets only when the text changes', () => {
  const cut = spoken()
  const split = editCut(cut, { type: 'split', clip: 'cue', at: 7, nextId: 'later' })
  const cue = play(split).captions[1]!
  expect(cue.timings).toEqual([{ ...timings[2], start: 1, end: 4 }])
  expect(cue.positions![0]!.x).toBeCloseTo(0.7)
  const trimmed = editCut(split, { type: 'trimCaption', caption: 'later', start: 7, frames: 1 })
  expect(play(trimmed).captions[1]).toMatchObject({ frames: 1, timings: [], positions: [{ frame: 0, x: 0.7 }] })
  const checked = editCut(cut, { type: 'writeCaption', caption: 'cue', text: '甲乙丙' })
  expect(play(checked).captions[0]!.timings).toEqual(timings)
  const rewritten = play(editCut(checked, { type: 'writeCaption', caption: 'cue', text: '新' }))
  expect(rewritten.captions[0]!.timings).toBeUndefined()
  expect(rewritten.captions[0]!.positions).toEqual(positions)
})

it('rescales local spatial keys and spoken words with native audio without speeding up the display padding', () => {
  const cut = spoken()
  cut.chapters = [{ id: 'mark', name: '尾音', kind: 'marker', start: 11, frames: 1 }]
  const stored = editCut(cut, { type: 'setSpeed', clip: 'a', speed: 2 })
  const fast = play(stored)
  for (const item of [...fast.clips, ...fast.sounds]) expect(item.spatial?.keys).toEqual([{ frame: 5, pan: 1, distance: 1 }])
  expect(stored.captions[0]!.timings).toEqual([
    { ...timings[0], start: 1, end: 3 },
    { ...timings[1], start: 3, end: 5 },
    { ...timings[2], start: 5, end: 7 },
  ])
  expect(fast.chapters).toMatchObject([{ id: 'mark', start: 5, frames: 1 }])
})

const marked = (): Cut => ({
  ...emptyCut('film'),
  clips: [picture('a'), picture('b'), picture('c')],
  chapters: [
    { id: 'first', name: '开场', start: 0, frames: 12, kind: 'chapter' },
    { id: 'bridge', name: '穿场', start: 7, frames: 15, kind: 'marker' },
    { id: 'second', name: '归途', start: 12, frames: 18, kind: 'chapter' },
    { id: 'end', name: '片尾', start: 33, frames: 1, kind: 'marker' },
  ],
})
const ranges = (cut: Cut) => Object.fromEntries(play(cut).chapters!.map(({ id, start, frames }) => [id, [start, frames]]))

it('ripples chapter edges once across inserts, overwrites, trims and compound deletes', () => {
  const cut = marked()
  const insert = placeClip(cut, picture('intro'), 12, 'insert')
  expect(ranges(insert)).toEqual({ first: [0, 12], bridge: [7, 27], second: [24, 18], end: [45, 1] })
  expect(ranges(placeClip(cut, picture('overwrite'), 6, 'overwrite'))).toEqual(ranges(cut))
  expect(ranges(editCut(cut, { type: 'trimStart', clip: 'a', frames: 8 }))).toMatchObject({
    first: [0, 8],
    bridge: [3, 15],
    second: [8, 18],
  })
  expect(ranges(withFrames(cut, 'a', 8))).toMatchObject({ first: [0, 8], bridge: [7, 11], second: [8, 18] })
  expect(ranges(removeItems(cut, ['a', 'c']))).toEqual({ bridge: [0, 10], second: [0, 12] })
  expect(ranges(editCut(cut, { type: 'rippleDelete', clip: 'b' }))).toEqual({
    first: [0, 12],
    bridge: [7, 5],
    second: [12, 6],
    end: [21, 1],
  })
})

it('keeps a marker on audio past the last picture when covering that tail, but clips it when the audio itself ends sooner', () => {
  const cut: Cut = {
    ...emptyCut('tail'),
    clips: [picture('a')],
    sounds: [
      { id: 'tail', track: 'music', source: picture('a').source, start: 8, frames: 12, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 },
    ],
    chapters: [
      { id: 'out', name: '落幕', kind: 'chapter', start: 10, frames: 10 },
      { id: 'beat', name: '尾音', kind: 'marker', start: 17, frames: 1 },
    ],
  }
  expect(ranges(editCut(cut, { type: 'fixOverflow', sound: 'tail', fix: 'extendPicture' }))).toEqual(ranges(cut))
  expect(ranges(editCut(cut, { type: 'trimSound', sound: 'tail', frames: 7 }))).toEqual({ out: [10, 5] })
})

it('moves the chapter material with its shots and copies automation without inheriting an upstream template link', () => {
  const cut = marked()
  cut.clips[0]!.template = { id: 'link', source: 's', part: 'intro' }
  const copy = copyItems(cut, ['a'], 6, () => 'copy')
  expect(ranges(copy)).toEqual({ first: [0, 24], bridge: [19, 15], second: [24, 18], end: [45, 1] })
  expect(copy.clips[1]!.spatial).toEqual(cut.clips[0]!.spatial)
  expect(copy.clips[1]!.template).toBeUndefined()
  expect(copy.clips[0]!.template).toEqual(cut.clips[0]!.template)
  const moved = moveItems(cut, ['b'], 12)
  expect(
    play(moved)
      .chapters!.filter((chapter) => chapter.name === '归途')
      .map(({ start, frames }) => [start, frames]),
  ).toEqual([
    [12, 6],
    [24, 12],
  ])
})

it('extracts disjoint speech with independent anchor clocks and splits only the disjoint chapter pieces', () => {
  const cut = spoken()
  cut.chapters = [{ id: 'ch', name: '场', kind: 'chapter', start: 3, frames: 6 }]
  let serial = 0
  const result = play(
    arrangeRanges(
      cut,
      [
        { start: 7, end: 12 },
        { start: 0, end: 4 },
      ],
      () => `new-${++serial}`,
    ),
  )
  expect(result.chapters).toMatchObject([
    { start: 0, frames: 2 },
    { start: 8, frames: 1 },
  ])
  expect(result.chapters![0]!.id).not.toBe(result.chapters![1]!.id)
  expect(result.captions.map(({ start, timings }) => [start, timings])).toEqual([
    [0, [{ from: 2, to: 3, start: 1, end: 4 }]],
    [5, [timings[0]]],
  ])
  expect(result.captions[0]!.positions![0]!.x).toBeCloseTo(0.7)
  expect(captionLines(result).map((line) => line.timings?.[0]?.from)).toEqual([2, 0])
  expect(spatialAt(result.clips[0]!.spatial!, 0).distance).toBeCloseTo(0.7)
  for (const cue of result.captions) expect(result.sounds.find((sound) => sound.id === cue.soundId)!.start).toBe(cue.start)
})

it('removes a spoken interval from a moving title and drops markers wholly inside the removed interval', () => {
  const cut = spoken()
  cut.captions = [
    { id: 'cue', text: '删', start: 4, frames: 3 },
    { id: 'title', lane: 1, text: '片名', start: 0, frames: 12, positions },
  ]
  cut.chapters = [
    { id: 'gone', name: '删', start: 4, frames: 3, kind: 'marker' },
    { id: 'keep', name: '留', start: 1, frames: 11, kind: 'chapter' },
  ]
  let serial = 0
  const result = editTranscript(cut, { type: 'transcript', action: 'delete', ids: ['cue'] }, () => `new-${++serial}`).cut!
  expect(ranges(result)).toEqual({ keep: [1, 8] })
  expect(play(result).captions.map((cue) => [cue.start, cue.frames, cue.positions![0]!.x])).toEqual([
    [0, 4, 0],
    [4, 5, 0.7],
  ])
})
