import { describe, expect, it } from 'vitest'
import { changedLock, editCut } from './editCut'
import { balanceAudio, copyItems, groupItems, moveItems, placeClip, removeItems, selectionOf } from './montage'
import { motionAt } from './motion'
import { cutSchema, emptyCut, pictureLength, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from './timeline'

const video: FilmSource = { asset: 'a'.repeat(64) + '.mp4', kind: 'video', duration: 20, name: '海边' }
const audio: FilmSource = { asset: 'b'.repeat(64) + '.wav', kind: 'audio', duration: 20, name: '对白' }
const picture = (id: string, frames = 20): FilmClip => ({
  id,
  name: id,
  source: video,
  inFrame: 5,
  frames,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})
const sound = (id: string, track: SoundClip['track'], start: SoundClip['start'], frames: number): SoundClip => ({
  id,
  track,
  start,
  frames,
  source: audio,
  inFrame: 10,
  volume: 1,
  fadeIn: 0,
  fadeOut: 0,
})
const scene = (): Cut => ({
  ...emptyCut('cut'),
  fps: 10,
  clips: [picture('a'), picture('b'), picture('c')],
  overlays: [{ ...picture('layer', 8), lane: 1, start: 24, source: video }],
  sounds: [sound('voice', 'dialogue', ['b', 0, 'cut'], 20), sound('score', 'music', 0, 70)],
  captions: [
    { id: 'words', start: ['voice', 4], frames: 12, soundId: 'voice', text: '到了' },
    { id: 'title', start: 21, lane: 1, frames: 10, text: '海边' },
  ],
})
const times = (cut: Cut) => {
  const played = playedCut(cutSchema.parse(cut))
  return Object.fromEntries(
    [...played.clips, ...(played.overlays ?? []), ...played.sounds, ...played.captions].map((item) => [item.id, item.start]),
  )
}

describe('placing footage', () => {
  it('inserts into a linked shot, leaving only the new interval between its pictures, sound and words', () => {
    const before = scene()
    const placed = placeClip(before, picture('new', 6), 30, 'insert')
    const { sounds, captions } = playedCut(cutSchema.parse(placed))
    expect(placed.clips.map(({ inFrame, frames }) => [inFrame, frames])).toEqual([
      [5, 20],
      [5, 10],
      [5, 6],
      [15, 10],
      [5, 20],
    ])
    expect(sounds.filter((s) => s.track === 'dialogue').map((s) => [s.start, s.inFrame, s.frames])).toEqual([
      [20, 10, 10],
      [36, 20, 10],
    ])
    expect(captions.filter((c) => c.soundId).map((c) => [c.start, c.frames])).toEqual([
      [24, 6],
      [36, 6],
    ])
    expect(times(placed)).toMatchObject({ c: 46, layer: 24, score: 0, title: 21 })
    expect(times(before)).toMatchObject({ b: 20, c: 40, words: 24 })
  })

  it('overwrites the middle of a shot with no ripple and keeps exact key and source times on both edges', () => {
    const before = scene()
    before.clips[1]!.keyframes = [
      { frame: 0, x: 0 },
      { frame: 15, x: 1.5 },
    ]
    before.sounds[0]!.keyframes = [
      { frame: 0, volume: 0 },
      { frame: 15, volume: 1.5 },
    ]
    const next = placeClip(before, picture('new', 6), 27, 'overwrite')
    const { clips, sounds, captions } = playedCut(cutSchema.parse(next))
    expect(clips.map(({ start, frames, inFrame }) => [start, frames, inFrame])).toEqual([
      [0, 20, 5],
      [20, 7, 5],
      [27, 6, 5],
      [33, 7, 18],
      [40, 20, 5],
    ])
    expect(motionAt(clips[3]!, 0).x).toBeCloseTo(1.3)
    expect(sounds.filter((s) => s.track === 'dialogue').map((s) => [s.start, s.frames])).toEqual([
      [20, 7],
      [33, 7],
    ])
    expect(motionAt(sounds[1]!, 0).volume).toBeCloseTo(1.3)
    expect(captions.filter((c) => c.soundId).map((c) => [c.start, c.frames])).toEqual([
      [24, 3],
      [33, 3],
    ])
  })

  it('reserves incoming and layer IDs before splitting a linked take', () => {
    const initial = scene()
    initial.overlays![0]!.id = 'split-1'
    const insert = () => placeClip(initial, picture('split-2-1'), 30, 'insert')
    const next = insert()
    expect(next).toEqual(insert())
    expect(times(next)).toMatchObject({ 'split-1': 24, 'split-2-1': 30 })
    expect(playedCut(next).captions.find((caption) => caption.start === 50)?.soundId).toBe(playedCut(next).sounds[1]!.id)
  })

  it('retains the absolute placement of unlinked effects and captions inside a replaced section', () => {
    const initial = scene()
    initial.sounds.push(sound('click', 'effects', 33, 5))
    initial.captions.push({ id: 'note', start: 32, text: '停靠', frames: 10 })
    const next = placeClip(initial, picture('new', 30), 15, 'overwrite')
    expect(times(next)).toMatchObject({ click: 33, note: 32, layer: 24, score: 0 })
  })

  it('overwrites across boundaries and extends only by the excess beyond the picture end', () => {
    const before = scene()
    const next = placeClip(before, picture('new', 40), 15, 'overwrite')
    expect(next.clips.map(({ frames, inFrame }) => [frames, inFrame])).toEqual([
      [15, 5],
      [40, 5],
      [5, 20],
    ])
    expect(times(next)).toMatchObject({ score: 0, layer: 24, title: 21 })
    expect(next.sounds.map((s) => s.id)).toEqual(['score'])
    expect(next.captions.map((c) => c.id)).toEqual(['title'])
    expect(pictureLength(placeClip(before, picture('new', 40), 45, 'overwrite'))).toBe(85)
    expect(() => placeClip(before, picture('new'), 61, 'insert')).toThrow()
    expect(() => placeClip(before, picture('layer'), 0, 'insert')).toThrow('ID')
    expect(() => placeClip({ ...before, locked: ['dialogue'] }, picture('new'), 5, 'insert')).toThrow('锁定')
  })
})

describe('editing a selection', () => {
  it('moves the whole group to a magnetic boundary only once, including linked dialogue and title', () => {
    const grouped = groupItems(scene(), ['b', 'layer', 'voice', 'words', 'title'], 'together')
    expect(new Set(selectionOf(grouped, ['layer', 'layer']))).toEqual(new Set(['b', 'layer', 'voice', 'words', 'title']))
    const moved = moveItems(grouped, ['layer', 'voice'], 17)
    expect(times(moved)).toMatchObject({ c: 20, b: 40, layer: 44, voice: 40, words: 44, title: 41, score: 0 })
    const ungrouped = groupItems(moved, ['title'], null)
    expect(times(moveItems(ungrouped, ['layer'], -7))).toMatchObject({ layer: 37, title: 41, b: 40 })
    expect(times(editCut(grouped, { type: 'moveClip', clip: 'a', to: 2 }))).toMatchObject({ b: 0, layer: 4, title: 1 })
  })

  it('copies a group to the playhead with new internal links and no link to the originals', () => {
    const before = groupItems(scene(), ['b', 'layer', 'title'], 'together')
    let i = 0
    const copy = copyItems(before, ['layer'], 60, () => `new-${++i}`)
    const shot = copy.clips.at(-1)!
    const voice = copy.sounds.at(-1)!
    const words = copy.captions.find((c) => c.soundId === voice.id)!
    expect(voice.start).toEqual([shot.id, 0, 'cut'])
    expect(shot.group).not.toBe('together')
    expect(selectionOf(copy, [shot.id])).not.toContain('layer')
    expect(times(copy)).toMatchObject({ [shot.id]: 60, [voice.id]: 60, [words.id]: 64, [copy.overlays!.at(-1)!.id]: 64 })
    expect(times(removeItems(copy, [shot.id]))).toEqual(times(before))
    expect(() => copyItems(before, ['b'], 0, () => 'layer')).toThrow('ID')
  })

  it('moves a sound and a selected linked caption once and makes a standalone copy of a detached source playable', () => {
    const initial = editCut(scene(), { type: 'detachAudio', clip: 'a', nextId: 'own' })
    const moved = moveItems(initial, ['voice', 'words'], 4)
    expect(times(moved)).toMatchObject({ voice: 24, words: 28 })
    const next = copyItems(moved, ['own'], 73, () => 'copy')
    expect(playedCut(cutSchema.parse(next)).sounds.at(-1)).toMatchObject({ source: video, start: 73, inFrame: 5, frames: 20 })
  })

  it('pastes only the audible part of a standalone sound, without delaying the copied words', () => {
    const initial = scene()
    initial.sounds[0]!.start = ['a', -4, 'cut']
    initial.captions[0]!.start = ['voice', 6]
    let id = 0
    const next = copyItems(initial, ['voice'], 50, () => `paste-${++id}`)
    expect(times(next)).toMatchObject({ 'paste-1': 50, 'paste-2': 52 })
    expect(playedCut(next).sounds.at(-1)).toMatchObject({ inFrame: 14, frames: 16 })
  })

  it('blocks protected pictures from ripple, overwrite, deletion and indirect grouped movement', () => {
    const cut = groupItems(scene(), ['b', 'layer'], 'group')
    cut.clips[1]!.protected = true
    expect(() => editCut(cut, { type: 'rippleTrim', clip: 'a', frames: 16 })).toThrow('保护')
    expect(() => placeClip(cut, picture('new'), 20, 'overwrite')).toThrow('保护')
    expect(() => removeItems(cut, ['layer'])).toThrow('保护')
    const protectedLayer = groupItems(scene(), ['b', 'layer'], 'group')
    protectedLayer.overlays![0]!.protected = true
    expect(() => moveItems(protectedLayer, ['a'], 40)).toThrow('保护')
    expect(() => editCut(protectedLayer, { type: 'split', clip: 'layer', at: 4, nextId: 'end' })).toThrow('保护')
  })

  it('protects locked layers and items moved as side effects, even when a different track is selected', () => {
    const group = groupItems(scene(), ['b', 'layer', 'title'], 'group')
    expect(changedLock({ ...group, locked: ['picture'] }, { ...group, overlays: [] })).toBe('picture')
    expect(() => removeItems({ ...group, locked: ['captions'] }, ['layer'])).toThrow('锁定')
    expect(() => moveItems({ ...group, locked: ['dialogue'] }, ['c'], -40)).toThrow('锁定')
    expect(() => groupItems({ ...group, locked: ['picture'] }, ['layer'], null)).toThrow('锁定')
  })
})

it('ducks the score only while audible dialogue plays, preserving quieter custom keys and recovering between lines', () => {
  const initial = scene()
  initial.sounds[1]!.keyframes = [
    { frame: 0, volume: 1 },
    { frame: 30, volume: 0.05 },
    { frame: 35, volume: 1 },
  ]
  initial.sounds.push(sound('second', 'dialogue', 52, 8), sound('room', 'ambience', 50, 20))
  const mixed = balanceAudio(initial)
  const score = mixed.sounds[1]!
  expect(motionAt(score, 0).volume).toBe(1)
  expect(motionAt(score, 30).volume).toBe(0.05)
  expect(motionAt(score, 35).volume).toBeLessThan(0.5)
  expect(motionAt(score, 45).volume).toBe(1)
  expect(motionAt(mixed.sounds[3]!, 4).volume).toBeLessThan(0.5)
  expect(motionAt(mixed.sounds[3]!, 15).volume).toBe(1)
  expect(balanceAudio(mixed)).toEqual(mixed)
  expect(balanceAudio({ ...initial, muted: ['dialogue'] }).sounds).toEqual(initial.sounds)
  expect(() => balanceAudio({ ...initial, locked: ['music'] })).toThrow('锁定')
})
