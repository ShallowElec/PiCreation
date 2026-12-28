import { expect, it } from 'vitest'
import { makeVariants } from './cutVariants'
import { emptyEpisode } from './film'
import type { Variant } from './finish'
import { followCut, storedCut } from './followCut'
import { NOTHING_OFFERED } from './image'
import { motionAt } from './motion'
import { cutSchema, emptyCut, framesLeft, pictureLength, playedCut, type Cut, type FilmClip } from './timeline'

const picture = (id: string): FilmClip => ({
  id,
  name: id,
  source: { asset: `${id.repeat(64)}.mp4`, kind: 'video', duration: 8, name: id },
  inFrame: 5,
  frames: 30,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})
const source = (): Cut => ({ ...emptyCut('cut-1'), fps: 10, clips: [picture('a'), picture('b'), picture('c')] })
const choices: Variant[] = [
  { pace: 'calm', name: '舒缓' },
  { pace: 'brisk', name: '明快' },
  { pace: 'commercial', name: '广告' },
]
function variants(cut: Cut, requested = choices) {
  const episode = { ...emptyEpisode('episode', '日出'), cuts: [storedCut(cut)] }
  let serial = 1
  const next = makeVariants(episode, cut, requested, () => `cut-${++serial}`)
  expect(next.activeCut).toBe('cut-1')
  expect(next.cuts[0]).toEqual(episode.cuts[0])
  return next.cuts.slice(1).map((stored) => cutSchema.parse(followCut({ nodes: {}, edges: {} }, next, stored, NOTHING_OFFERED)))
}

it('builds distinct editable cuts from the original without borrowing unavailable outgoing video for a transition', () => {
  const cut = source()
  cut.clips[0]!.speed = 2.5
  const [calm, brisk, commercial] = variants(cut)
  expect(pictureLength(calm!)).toBeGreaterThan(pictureLength(cut))
  expect(pictureLength(brisk!)).toBeLessThan(pictureLength(cut))
  expect(commercial!.clips.at(-1)!.frames).toBeGreaterThan(commercial!.clips[0]!.frames)
  expect(commercial!.clips[1]!.transition).toBe('push')
  expect(calm!.clips[1]!.transition).toBe('fade')
  expect(brisk!.clips[1]!.transition).toBe('cut')
  for (const version of [calm!, brisk!, commercial!]) {
    for (const [index, clip] of version.clips.entries()) {
      const next = version.clips[index + 1]
      const tail = next && next.transition !== 'cut' && next.transition !== 'fade' ? next.transitionFrames : 0
      expect(clip.frames + tail).toBeLessThanOrEqual(framesLeft(clip, version.fps))
      expect(clip.source).toEqual(cut.clips[index]!.source)
    }
  }
  expect(cut.clips[0]).toEqual({ ...picture('a'), speed: 2.5 })
})

it('keeps protected shots, locked linked dialogue, reviewed words and their absolute times intact across alternatives', () => {
  const cut = source()
  cut.clips[1]!.protected = true
  cut.locked = ['dialogue', 'captions']
  cut.sounds = [
    { id: 'line', start: ['c', 0, 'cut', 'own'], cutEnd: true, track: 'dialogue', frames: 30, fadeIn: 0, fadeOut: 0, volume: 0.6 },
  ]
  cut.captions = [{ id: 'cue', soundId: 'line', text: '天亮了', start: ['line', 5], frames: 22, review: false }]
  const before = playedCut(cut)
  for (const version of variants(cut)) {
    const shown = playedCut(version)
    expect(version.locked).toEqual(cut.locked)
    expect(shown.clips[1]).toEqual(before.clips[1])
    expect(shown.sounds).toEqual(before.sounds)
    expect(shown.captions).toEqual(before.captions)
    expect(version.sounds).toEqual(cut.sounds)
  }
})

it('moves chapter boundaries inside a run even when the next protected shot stays at the same frame', () => {
  const cut = source()
  cut.clips[2]!.protected = true
  cut.chapters = [
    { id: 'scene', kind: 'chapter', name: '日出', start: 30, frames: 30 },
    { id: 'bell', kind: 'marker', name: '铃声', start: 30, frames: 1 },
    { id: 'end', kind: 'marker', name: '远景', start: 60, frames: 1 },
  ]
  const [brisk] = variants(cut, [choices[1]!])
  expect(brisk!.clips.map((clip) => clip.frames)).toEqual([23, 37, 30])
  expect(brisk!.chapters).toMatchObject([
    { id: 'scene', start: 23, frames: 37 },
    { id: 'bell', start: 23, frames: 1 },
    { id: 'end', start: 60, frames: 1 },
  ])
  expect(cut.chapters[0]).toMatchObject({ start: 30, frames: 30 })
})

it('keeps a spatially animated picture and its last pan in time when pacing the rest of the edit', () => {
  const cut = source()
  cut.clips[1]!.spatial = { pan: 0, distance: 0, keys: [{ frame: 29, pan: 1, distance: 0.5 }] }
  const [version] = variants(cut, [choices[1]!])
  const middle = playedCut(version!).clips[1]!
  expect(middle).toMatchObject({ start: 30, frames: 30, spatial: cut.clips[1]!.spatial })
  expect(pictureLength(version!)).toBeLessThan(pictureLength(cut))
})

it('offers different camera moves when one full-length source has no handles and a score leaves no room for a shorter picture', () => {
  const cut = source()
  cut.clips = [picture('a')]
  cut.clips[0]!.inFrame = 50
  cut.sounds = [
    { id: 'score', source: picture('b').source, inFrame: 0, track: 'music', start: 0, frames: 30, volume: 1, fadeIn: 0, fadeOut: 0 },
  ]
  const edits = variants(cut)
  const moves = edits.map(({ clips: [clip] }) => motionAt(clip!, 29).scale - motionAt(clip!, 0).scale)
  expect(moves[0]).toBeGreaterThan(0)
  expect(moves[1]).toBeLessThan(0)
  expect(moves[2]).toBeGreaterThan(moves[0]!)
  expect(edits.map(pictureLength)).toEqual([30, 30, 30])
})

it('refuses to manufacture duplicates, edit a locked track or change an entirely protected sequence', () => {
  const cut = source()
  expect(() => variants(cut, [choices[0]!, { ...choices[0]!, name: '另一个' }])).toThrow('不同')
  expect(() => variants({ ...cut, locked: ['picture'] })).toThrow('锁定')
  for (const clip of cut.clips) clip.protected = true
  expect(() => variants(cut)).toThrow('保护')
  cut.clips[0]!.inFrame = 75
  expect(() => variants(cut)).toThrow('素材不足')
})
