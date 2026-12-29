import { describe, expect, it } from 'vitest'
import { changedLock, cutProblems, editCut, finishEdit, nextTimelineId, restoreTiming, type EditAction } from './editCut'
import { motionAt } from './motion'
import {
  captionLines,
  cutSchema,
  emptyCut,
  laidOut,
  pictureLength,
  playedCut,
  settled,
  shortBy,
  tied,
  type Cut,
  type FilmClip,
  type FilmSource,
  type SoundClip,
} from './timeline'
import { sourceAt } from './retime'
import { duplicateSound } from './clipProperties'
import { changeRate } from './assemble'

const asset = (ext: 'mp4' | 'wav') => 'a'.repeat(64) + '.' + ext
const video: FilmSource = { asset: asset('mp4'), kind: 'video', duration: 20, name: '画面' }
const audio: FilmSource = { asset: asset('wav'), kind: 'audio', duration: 20, name: '录音' }
const cut = (): Cut => ({
  id: 'cut',
  name: '剪辑 1',
  fps: 10,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'a',
      name: 'A',
      source: video,
      inFrame: 0,
      frames: 30,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
    {
      id: 'b',
      name: 'B',
      source: video,
      inFrame: 30,
      frames: 25,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
    {
      id: 'c',
      name: 'C',
      source: video,
      inFrame: 55,
      frames: 45,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
  ],
  sounds: [
    {
      id: 'voice',
      start: ['c', 0, 'cut'],
      frames: 58,
      track: 'dialogue',
      source: audio,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      transcript: '船快到岸的时候',
    },
  ],
  captions: [{ id: 'caption', start: ['voice', 0], frames: 58, text: '船快到岸的时候', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: ['captions', 'dialogue', 'effects'],
})

/** Where each sound and caption that is played begins. */
const starts = (value: Cut) => {
  const { sounds, captions } = playedCut(value)
  return Object.fromEntries([...sounds, ...captions].map(({ id, start }) => [id, start]))
}

it('gives something new in the timeline an id that nothing in it has', () => {
  expect(nextTimelineId(cut(), 'voice')).toBe('voice-1')
  expect(nextTimelineId({ ...cut(), captions: [{ ...cut().captions[0]!, id: 'voice-1' }] }, 'voice')).toBe('voice-2')
})

describe('editCut', () => {
  it('keeps a fractional audio offset at the same time when changing frame rate', () => {
    const value = cut()
    value.sounds[0]!.retime = { phase: 0.5 }
    const sound = playedCut(changeRate(value, 24)).sounds[0]!
    expect(sourceAt(sound, 0)).toBeCloseTo(1.2)
  })

  it('keeps reversed footage in source order across a split at frame four', () => {
    const value = cut()
    value.clips = [{ ...value.clips[0]!, frames: 10, retime: { reverse: true } }]
    value.sounds = []
    value.captions = []
    const split = editCut(value, { type: 'split', clip: 'a', at: 4, nextId: 'right' })
    const samples = split.clips.flatMap((part) => Array.from({ length: part.frames }, (_, i) => sourceAt(part, i)))
    expect(samples).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0])
  })

  it('pins a protected shot and allows only a plain release, not a release combined with another edit', () => {
    const initial = cut()
    initial.clips[1] = { ...initial.clips[1]!, shotId: 'shot', follows: true }
    const { follows: _, ...pinned } = initial.clips[1]!
    const protect = (clip: FilmClip) => ({ ...initial, clips: initial.clips.toSpliced(1, 1, clip) })
    const locked = finishEdit(initial, protect({ ...pinned, protected: true }))
    expect(changedLock(initial, protect({ ...pinned, protected: true, frames: 15 }))).toBe('picture')
    expect(changedLock(locked, { ...locked, width: 1024 })).toBe('picture')
    expect(changedLock(locked, { ...locked, fps: 24 })).toBe('picture')
    expect(changedLock(locked, protect({ ...pinned, excluded: true }))).toBe('picture')
    expect(() => editCut(locked, { type: 'followShot', clip: 'b', source: video })).toThrow('保护')
    expect(() => editCut(locked, { type: 'detachAudio', clip: 'b', nextId: 'own' })).toThrow('保护')
    const unlocked = finishEdit(locked, protect(pinned))
    expect(editCut(unlocked, { type: 'slip', clip: 'b', frames: 1 }).clips[1]).toMatchObject({ inFrame: 31 })
  })

  it('keeps the eased fader and mix on detached audio without leaving empty easing keys on the picture', () => {
    const initial = cut()
    const clip = initial.clips[1]!
    clip.master = { enhance: true, denoise: true, gain: 1.5 }
    clip.keyframes = [
      { frame: 0, volume: 0, ease: 'in' },
      { frame: 5, x: 0.1, ease: 'out' },
      { frame: 20, volume: 2, x: 0.6 },
    ]
    const detached = editCut(initial, { type: 'detachAudio', clip: 'b', nextId: 'own' })
    const sound = playedCut(detached).sounds.at(-1)!
    expect(sound.master).toEqual(clip.master)
    expect(motionAt(sound, 10).volume).toBeCloseTo(0.5)
    const deleted = cutSchema.parse(editCut(detached, { type: 'deleteSound', sound: 'own' }))
    expect(motionAt(deleted.clips[1]!, 10)).toMatchObject({ volume: 0, x: motionAt(clip, 10).x })
  })

  it('retimes automatic ducking through speed changes and splits even without manual keys', () => {
    const initial = cut()
    initial.clips[1]!.master = {
      enhance: false,
      denoise: false,
      gain: 1,
      duck: [
        { frame: 0, volume: 1 },
        { frame: 20, volume: 0 },
      ],
    }
    const detached = editCut(initial, { type: 'detachAudio', clip: 'b', nextId: 'own' })
    const fast = editCut(detached, { type: 'setSpeed', clip: 'b', speed: 2 })
    const split = cutSchema.parse(editCut(fast, { type: 'split', clip: 'b', at: 5, nextId: 'right' }))
    const right = playedCut(split).sounds.at(-1)!
    expect(right.master?.duck?.[0]).toEqual({ frame: 0, volume: 0.5 })
    expect(split.clips[2]!.master?.duck).toEqual(right.master?.duck)
    expect(motionAt({ volume: 1, keyframes: right.master?.duck }, 3).volume).toBeCloseTo(0.2)
  })

  it('keeps the local motion and detached gain curve on both sides of an edit', () => {
    const initial = cut()
    initial.clips[1]!.keyframes = [
      { frame: 0, x: 0, volume: 0 },
      { frame: 20, x: 1, volume: 2 },
    ]
    const detached = editCut(initial, { type: 'detachAudio', clip: 'b', nextId: 'own' })
    const split = editCut(detached, { type: 'split', clip: 'b', at: 10, nextId: 'right' })
    const played = playedCut(split)
    expect(motionAt(played.clips[1]!, 9)).toMatchObject({ x: 0.45, volume: 0 })
    expect(motionAt(played.clips[2]!, 0)).toMatchObject({ x: 0.5, volume: 0 })
    expect(motionAt(played.sounds[1]!, 9).volume).toBeCloseTo(0.9)
    expect(motionAt(played.sounds[2]!, 0).volume).toBeCloseTo(1)
    const short = editCut(split, { type: 'trimStart', clip: 'right', frames: 10 })
    expect(motionAt(short.clips[2]!, 0).x).toBeCloseTo(0.75)
    expect(motionAt(short.sounds[2]!, 0).volume).toBeCloseTo(1.5)
    const deleted = editCut(short, { type: 'deleteSound', sound: 'own' })
    expect(motionAt(deleted.clips[1]!, 5)).toMatchObject({ x: 0.25, volume: 0 })
  })

  it('keeps both halves of detached audio and their words together when the picture head is trimmed', () => {
    const detached = editCut({ ...cut(), sounds: [], captions: [] }, { type: 'detachAudio', clip: 'a', nextId: 'own' })
    const spoken = editCut(detached, {
      type: 'addCaption',
      caption: { id: 'words', start: 8, frames: 6, text: '船来了', soundId: 'own' },
    })
    const split = editCut(spoken, { type: 'split', clip: 'own', at: 10, nextId: 'second' })
    const next = playedCut(editCut(cutSchema.parse(split), { type: 'trimStart', clip: 'a', frames: 25 }))
    expect(next.sounds).toMatchObject([
      { id: 'own', start: 0, frames: 5, inFrame: 5 },
      { id: 'second', start: 5, frames: 20, inFrame: 10 },
    ])
    expect(next.captions).toMatchObject([
      { soundId: 'own', start: 3, frames: 2 },
      { soundId: 'second', start: 5, frames: 4 },
    ])
  })

  it('leaves an unsynchronised cue at its absolute time and associates it with the longer audible half', () => {
    const initial = cut()
    initial.sync = []
    const cue = { ...initial.captions[0]!, start: 50, frames: 40, timings: [{ from: 0, to: 1, start: 3, end: 9 }] }
    initial.captions = [cue, { id: 'free', start: 60, frames: 12, text: '独立字幕' }]
    const split = editCut(initial, { type: 'split', clip: 'voice', at: 15, nextId: 'second' })
    expect(split.captions).toEqual([{ ...cue, soundId: 'second' }, initial.captions[1]])
  })

  it('splits an independently positioned sound and its words at a visible frame, retaining the trimmed gain', () => {
    const initial = cut()
    initial.sounds[0]!.keyframes = [
      { frame: 0, volume: 0 },
      { frame: 50, volume: 1 },
    ]
    const shorter = editCut(initial, { type: 'trimSound', sound: 'voice', start: 60, frames: 30 })
    const split = editCut(shorter, { type: 'split', clip: 'voice', at: 10, nextId: 'second' })
    const { sounds, captions } = playedCut(cutSchema.parse(split))
    expect(sounds.map(({ start, frames, inFrame }) => [start, frames, inFrame])).toEqual([
      [60, 10, 5],
      [70, 20, 15],
    ])
    expect(motionAt(sounds[1]!, 0).volume).toBeCloseTo(0.3)
    expect(motionAt(sounds[1]!, 19).volume).toBeCloseTo(0.68)
    expect(captions.map(({ soundId, start, frames }) => [soundId, start, frames])).toEqual([
      ['voice', 60, 10],
      ['second', 70, 20],
    ])
  })

  it('cuts and trims an overlay in place without rippling the main track or losing motion', () => {
    const initial = cut()
    initial.overlays = [
      {
        ...initial.clips[1]!,
        source: video,
        id: 'layer',
        lane: 3,
        start: 50,
        keyframes: [
          { frame: 0, scale: 1 },
          { frame: 20, scale: 3 },
        ],
      },
    ]
    const split = editCut(initial, { type: 'split', clip: 'layer', at: 10, nextId: 'right' })
    const short = editCut(split, { type: 'trimStart', clip: 'right', frames: 12 })
    expect(short.overlays?.map(({ start, inFrame, frames }) => [start, inFrame, frames])).toEqual([
      [50, 30, 10],
      [63, 43, 12],
    ])
    expect(motionAt(short.overlays![1]!, 0).scale).toBeCloseTo(2.3)
    expect(short.clips).toEqual(initial.clips)
    expect(() => editCut({ ...short, locked: ['picture'] }, { type: 'exclude', clip: 'layer' })).toThrow('锁定')
    expect(() => editCut(short, { type: 'split', clip: 'a', at: 5, nextId: 'right' })).toThrow('ID')
  })

  it('replaces just a source interval in picture and sound, even on the same file', () => {
    const picture = editCut(cut(), { type: 'replaceTake', clip: 'a', source: video, inFrame: 75, frames: 17 })
    const next = editCut(picture, { type: 'replaceSound', sound: 'voice', source: audio, inFrame: 30, frames: 20 })
    expect(playedCut(next).clips[0]).toMatchObject({ inFrame: 75, frames: 17 })
    expect(playedCut(next).sounds[0]).toMatchObject({ inFrame: 30, frames: 20, start: 42 })
    expect(playedCut(next).captions[0]).toMatchObject({ start: 42, frames: 20, review: true })
    expect(() => editCut(next, { type: 'replaceTake', clip: 'a', source: video, inFrame: 198, frames: 4 })).toThrow('余量')
  })

  it.each([undefined, { preservePitch: true }])('starts an explicit video window at its selected frame with %j', (retime) => {
    const initial = cut()
    initial.clips[0] = { ...initial.clips[0]!, speed: 0.5, retime }
    const trimmed = editCut(initial, { type: 'trimStart', clip: 'a', frames: 29 })
    const source = { ...video, asset: 'b'.repeat(64) + '.mp4', duration: 1 }
    const next = editCut(trimmed, { type: 'replaceTake', clip: 'a', source, inFrame: 0, frames: 20 })
    expect(next.clips[0]).toMatchObject({ inFrame: 0, frames: 20, speed: 0.5 })
    expect(next.clips[0]!.retime).toEqual(retime)
    expect(sourceAt(trimmed.clips[0]!, 0)).toBe(0.5)
  })

  it('uses the entire selected recording after trimming the previous one between frames', () => {
    const initial = cut()
    initial.sounds[0]!.speed = 0.5
    const trimmed = editCut(initial, { type: 'trimSound', sound: 'voice', start: 56 })
    expect(sourceAt(playedCut(trimmed).sounds[0]!, 0)).toBe(0.5)
    const source = { ...audio, asset: 'b'.repeat(64) + '.wav', duration: 1 }
    const next = editCut(trimmed, { type: 'replaceSound', sound: 'voice', source, inFrame: 0, frames: 10 })
    expect(playedCut(next).sounds[0]).toMatchObject({ inFrame: 0, frames: 10, speed: 1 })
  })

  it('keeps sound and words beyond the last picture visible when split in the black tail', () => {
    const next = editCut(cut(), { type: 'split', clip: 'voice', nextId: 'tail', at: 50 })
    const played = playedCut(cutSchema.parse(next))
    expect(played.sounds[1]).toMatchObject({ start: 105, frames: 8, inFrame: 50 })
    expect(played.captions[1]).toMatchObject({ start: 105, frames: 8, soundId: 'tail' })
  })

  it('splits a styled title in place and keeps both pieces independent of picture ripple', () => {
    const initial = cut()
    initial.captions.push({ id: 'title', start: 75, lane: 2, frames: 20, text: '海边', style: { size: 10 } })
    const split = editCut(initial, { type: 'split', clip: 'title', nextId: 'end', at: 7 })
    const next = editCut(split, { type: 'rippleDelete', clip: 'a' })
    expect(playedCut(next).captions.slice(1)).toMatchObject([
      { id: 'title', start: 75, frames: 7, lane: 2 },
      { id: 'end', start: 82, frames: 13, lane: 2, text: '海边', style: { size: 10 } },
    ])
  })

  it('restores one shot with the requested motion and carries the current sound and captions', () => {
    const initial = editCut(cut(), { type: 'detachAudio', clip: 'b', nextId: 'own' })
    initial.clips[1]!.keyframes = [{ frame: 0, x: 0.5 }]
    const donor = { ...initial.clips[1]!, frames: 12, keyframes: [{ frame: 0, x: -0.5 }] }
    const next = restoreTiming(initial, 1, donor)
    expect(next.clips[1]).toEqual(donor)
    expect(playedCut(next).sounds.at(-1)).toMatchObject({ start: 30, inFrame: 30, frames: 12 })
    expect(starts(next)).toMatchObject({ voice: 42, caption: 42 })
  })

  it('detaches to the main audio lane when only an additional lane is occupied', () => {
    const initial = cut()
    initial.sounds[0]!.lane = 2
    const next = editCut(initial, { type: 'detachAudio', clip: 'c', nextId: 'own' })
    expect(next.sounds.at(-1)?.track).toBe('dialogue')
    expect(next.sounds.at(-1)?.lane).toBeUndefined()
  })

  it('splits a picture without changing the source window or the following timeline', () => {
    const before = {
      ...cut(),
      clips: cut().clips.map((clip) => (clip.id === 'b' ? { ...clip, transition: 'fade' as const, transitionFrames: 6 } : clip)),
    }
    const next = editCut(before, { type: 'split', clip: 'b', at: 10, nextId: 'b2' })
    expect(next.clips.map(({ id, inFrame, frames }) => [id, inFrame, frames])).toEqual([
      ['a', 0, 30],
      ['b', 30, 10],
      ['b2', 40, 15],
      ['c', 55, 45],
    ])
    expect(next.sounds).toEqual(before.sounds)
    expect(next.clips[2]).toMatchObject({ transition: 'cut', transitionFrames: 0 })
  })

  it('moves synchronised sound and captions when a picture is ripple deleted', () => {
    const next = editCut(cut(), { type: 'rippleDelete', clip: 'b' })
    expect(next.clips.map((clip) => clip.id)).toEqual(['a', 'c'])
    expect(starts(next)).toEqual({ voice: 30, caption: 30 })
    expect(pictureLength(next)).toBe(75)
  })

  it('leaves unsynchronised tracks in place and refuses to move a locked synchronised track', () => {
    const initial = {
      ...cut(),
      sounds: [...cut().sounds, { ...cut().sounds[0]!, id: 'music', track: 'music' as const, start: 60 }],
      muted: ['music' as const],
      solo: ['dialogue' as const],
    }
    const next = editCut(initial, { type: 'rippleDelete', clip: 'b' })
    expect(starts(next)).toEqual({ voice: 30, caption: 30, music: 60 })
    expect(next.muted).toEqual(['music'])
    expect(next.solo).toEqual(['dialogue'])
    expect(() => editCut({ ...initial, locked: ['dialogue' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
  })

  it('checks every moved linked track and captions before a ripple edit', () => {
    const initial = {
      ...cut(),
      sounds: [...cut().sounds, { ...cut().sounds[0]!, id: 'click', track: 'effects' as const, start: 70 }],
    }
    const next = editCut(initial, { type: 'rippleDelete', clip: 'b' })
    expect(starts(next)).toEqual({ voice: 30, caption: 30, click: 45 })
    expect(() => editCut({ ...initial, locked: ['effects' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
    expect(() => editCut({ ...initial, locked: ['captions' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
  })

  it('takes out with a clip what belongs to it or ends by its end, and starts there what goes on; without it for good or for now', () => {
    const sound = cut().sounds[0]!
    const caption = { frames: 12, text: '雾散了' }
    const initial: Cut = {
      ...cut(),
      sounds: [
        ...cut().sounds,
        { ...sound, id: 'b-voice', start: ['b', -5, 'cut'], frames: 40 },
        { ...sound, id: 'door', start: ['b', 20], frames: 5, track: 'effects' },
        { ...sound, id: 'waves', start: ['b', 10], frames: 16, track: 'effects' },
      ],
      captions: [
        ...cut().captions,
        { ...caption, id: 'b-words', start: ['b-voice', 28], soundId: 'b-voice' },
        { ...caption, id: 'typed', start: ['b', 13] },
        { ...caption, id: 'over', start: ['b', 14] },
      ],
    }
    const left = { voice: 30, caption: 30, waves: 30, over: 30 }
    expect(starts(editCut(initial, { type: 'rippleDelete', clip: 'b' }))).toEqual(left)
    const excluded = editCut(initial, { type: 'exclude', clip: 'b' })
    expect(starts(excluded)).toEqual(left)
    expect(editCut(excluded, { type: 'exclude', clip: 'b' })).toEqual(initial)
  })

  it.each([
    { kind: 'chapter' as const, start: 30, frames: 25 },
    { kind: 'marker' as const, start: 32, frames: 1 },
    { kind: 'chapter' as const, start: 25, frames: 30 },
    { kind: 'chapter' as const, start: 30, frames: 32 },
  ])('refuses to exclude a shot if it cannot restore a $kind at $start for $frames frames', (part) => {
    const initial = cut()
    initial.chapters = [{ ...part, id: 'fog', name: '起雾' }]
    expect(() => editCut(initial, { type: 'exclude', clip: 'b' })).toThrow('请先')
  })

  it('restores chapters spanning an excluded shot and markers touching either edge', () => {
    const initial = cut()
    initial.chapters = [
      { id: 'fog', kind: 'chapter', name: '起雾', start: 20, frames: 40 },
      { id: 'bell', kind: 'marker', name: '铃声', start: 29, frames: 1 },
      { id: 'boat', kind: 'marker', name: '靠岸', start: 55, frames: 1 },
    ]
    const hidden = editCut(initial, { type: 'exclude', clip: 'b', excluded: true })
    expect(hidden.chapters).toMatchObject([
      { start: 20, frames: 15 },
      { start: 29, frames: 1 },
      { start: 30, frames: 1 },
    ])
    expect(editCut(cutSchema.parse(hidden), { type: 'exclude', clip: 'b' }).chapters).toEqual(initial.chapters)
  })

  it('protects a marker over the last sound when excluding its picture would remove the black tail', () => {
    const initial = cut()
    initial.chapters = [{ id: 'end', kind: 'marker', name: '尾声', start: 110, frames: 1 }]
    expect(() => editCut(initial, { type: 'exclude', clip: 'c' })).toThrow('标记')
  })

  it('does not silently truncate overflow and offers explicit fixes', () => {
    const initial = cut()
    expect(cutProblems(playedCut(initial))).toEqual([
      { kind: 'audio-overflow', id: 'voice', end: 113, pictureEnd: 100 },
      { kind: 'caption-overflow', id: 'caption', end: 113, pictureEnd: 100 },
    ])
    const moved = editCut(initial, { type: 'fixOverflow', sound: 'voice', fix: 'moveEarlier' })
    expect(starts(moved)).toEqual({ voice: 42, caption: 42 })
    expect(moved.sounds[0]?.frames).toBe(58)
    const extended = editCut(initial, { type: 'fixOverflow', sound: 'voice', fix: 'extendPicture' })
    expect(extended.clips.at(-1)?.frames).toBe(58)
    expect(pictureLength(extended)).toBe(113)
    // The clip's own sound, which ended with the picture, goes on with it.
    const detached = editCut(initial, { type: 'detachAudio', clip: 'c', nextId: 'c-own' })
    const both = editCut(detached, { type: 'fixOverflow', sound: 'voice', fix: 'extendPicture' })
    expect(both.sounds.map(({ id, frames }) => [id, frames])).toEqual([
      ['voice', 58],
      ['c-own', 58],
    ])
    // One that the picture has only been trimmed down to does not.
    const short: EditAction[] = [
      { type: 'trimSound', sound: 'c-own', frames: 40 },
      { type: 'rippleTrim', clip: 'c', frames: 40 },
      { type: 'fixOverflow', sound: 'voice', fix: 'extendPicture' },
    ]
    expect(short.reduce(editCut, detached).sounds.map(({ frames }) => frames)).toEqual([58, 40])
    // One behind the picture that is not asked about stays where it is.
    const behind = ['near', 'far'].flatMap((id, i): EditAction[] => [
      {
        type: 'addSound',
        sound: { ...cut().sounds[0]!, id, start: 105 + 15 * i, frames: 10, track: 'effects', source: audio, inFrame: 0 },
      },
      { type: 'linkSound', sound: id, clip: 'c' },
    ])
    const far = [...behind, { type: 'fixOverflow', sound: 'far', fix: 'extendPicture' } as const].reduce<Cut>(editCut, initial)
    expect([pictureLength(far), starts(far)]).toEqual([130, expect.objectContaining({ near: 105, far: 120 })])
  })

  it('refuses any edit on a locked track', () => {
    const initial = { ...cut(), locked: ['picture' as const] }
    expect(() => editCut(initial, { type: 'slip', clip: 'b', frames: 1 })).toThrow('轨道已锁定')
  })

  it('keeps each edit non-destructive and validates source handles', () => {
    const initial = cut()
    const slipped = editCut(initial, { type: 'slip', clip: 'b', frames: 5 })
    expect(slipped.clips[1]).toMatchObject({ inFrame: 35, frames: 25 })
    expect(initial.clips[1]).toMatchObject({ inFrame: 30, frames: 25 })
    expect(() => editCut(initial, { type: 'slip', clip: 'a', frames: -1 })).toThrow('素材入点不能小于零')
  })

  it('rolls and slides trims while keeping the sequence duration', () => {
    const initial = cut()
    const rolled = editCut(initial, { type: 'roll', left: 'a', frames: 5 })
    expect(rolled.clips.slice(0, 2).map(({ inFrame, frames }) => [inFrame, frames])).toEqual([
      [0, 35],
      [35, 20],
    ])
    const slid = editCut(initial, { type: 'slide', clip: 'b', frames: 5 })
    expect(slid.clips.map(({ inFrame, frames }) => [inFrame, frames])).toEqual([
      [0, 35],
      [30, 25],
      [60, 40],
    ])
    expect(pictureLength(slid)).toBe(pictureLength(initial))
    // The voice is linked to the clip that begins later now.
    expect(starts(slid)).toEqual({ voice: 60, caption: 60 })
    expect(starts(rolled)).toEqual(starts(initial))
  })

  it.each([0.5, 0.75, 1.16, 1.5, 3])('cuts a clip that plays its file to the end at any place, at %f times the speed', (speed) => {
    const initial = cut()
    const fileEnd = 100 + 40 * speed
    initial.clips[2] = { ...initial.clips[2]!, inFrame: 100, frames: 40, speed, source: { ...video, duration: fileEnd / 10 } }
    const check = (after: number, action: EditAction) => {
      const { inFrame, frames } = editCut(initial, action).clips.at(-1)!
      expect(frames).toBe(40 - after)
      expect(inFrame + frames * speed).toBeLessThanOrEqual(fileEnd + 1e-9)
      expect(100 + after * speed - inFrame).toBeLessThan(1 - 1e-9)
    }
    for (let at = 1; at < 40; at++) check(at, { type: 'split', clip: 'c', at, nextId: 'c2' })
    for (let frames = -24; frames < 40; frames++) {
      check(frames, { type: 'roll', left: 'b', frames })
      check(frames, { type: 'slide', clip: 'b', frames })
    }
  })

  it('moves sound and captions independently while honouring locks and source bounds', () => {
    const initial = cut()
    const sound = editCut(initial, { type: 'moveSound', sound: 'voice', start: 30, inFrame: 3 })
    expect(playedCut(sound).sounds[0]).toMatchObject({ start: 30, inFrame: 3 })
    const caption = editCut(sound, { type: 'trimCaption', caption: 'caption', start: 31, frames: 12 })
    expect(playedCut(caption).captions[0]).toMatchObject({ start: 31, frames: 12 })
    expect(() => editCut({ ...initial, locked: ['dialogue' as const] }, { type: 'moveSound', sound: 'voice', start: 30 })).toThrow(
      '轨道已锁定',
    )
  })

  it('trims word times and motion to the visible caption and drops word times only when its text changes', () => {
    const initial = cut()
    const cue = initial.captions[0]!
    cue.timings = [
      { from: 0, to: 1, start: 0, end: 2 },
      { from: 1, to: 2, start: 2, end: 9 },
    ]
    cue.positions = [
      { frame: 0, x: 0, y: 0 },
      { frame: 8, x: 1, y: 1 },
    ]
    const trimmed = editCut(initial, { type: 'trimCaption', caption: cue.id, start: 57, frames: 5 })
    expect(trimmed.captions[0]!.positions?.map(({ frame, x }) => [frame, x])).toEqual([
      [0, 0.25],
      [4, 0.75],
    ])
    const write = (text: string) => editCut(trimmed, { type: 'writeCaption', caption: cue.id, text }).captions[0]!
    expect(write(cue.text).timings).toEqual([{ from: 1, to: 2, start: 0, end: 5 }])
    expect(write('船来了').timings).toBeUndefined()
  })

  it('moves only linked captions with a synchronised sound and keeps manual offsets', () => {
    const initial = {
      ...cut(),
      captions: [
        { ...cut().captions[0]!, start: 60 },
        { ...cut().captions[0]!, id: 'sooner', start: 52 },
        { id: 'other', start: 60, frames: 10, text: '不关联声音' },
      ],
    }
    const next = editCut(initial, { type: 'moveSound', sound: 'voice', start: 30 })
    expect(starts(next)).toEqual({ voice: 30, caption: 35, sooner: 27, other: 60 })
    expect(playedCut(next).captions.map(({ frames }) => frames)).toEqual(initial.captions.map(({ frames }) => frames))

    const unsynchronised = editCut({ ...initial, sync: ['dialogue' as const] }, { type: 'moveSound', sound: 'voice', start: 30 })
    expect(starts(unsynchronised)).toEqual({ voice: 30, caption: 60, sooner: 52, other: 60 })
  })

  it('marks linked captions only when a sound edit changes its content or trim', () => {
    const moved = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 30 })
    expect(playedCut(moved).captions[0]?.review).toBeUndefined()
    const sourceChanged = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 55, inFrame: 3 })
    expect(playedCut(sourceChanged).captions[0]).toMatchObject({ frames: 55, review: true })
  })

  it('shows the captions of a trimmed sound as far as their words are heard, and all of them again with those', () => {
    const words = { frames: 10, text: '船快到岸的时候', soundId: 'voice' }
    const initial: Cut = {
      ...cut(),
      captions: [
        ...[0, 10, 20, 30, 40].map((n): Cut['captions'][number] => ({ ...words, id: `at-${n}`, start: ['voice', n] })),
        { id: 'other', start: ['c', 0], frames: 58, text: '不关联声音' },
      ],
    }
    const next = editCut(initial, { type: 'trimSound', sound: 'voice', start: 70, frames: 20 })
    expect(playedCut(next).sounds[0]).toMatchObject({ start: 70, inFrame: 15, frames: 20 })
    expect(playedCut(next).captions).toEqual([
      { ...words, id: 'at-10', start: 70, frames: 5, review: true },
      { ...words, id: 'at-20', start: 75 },
      { ...words, id: 'at-30', start: 85, frames: 5, review: true },
      playedCut(initial).captions.at(-1),
    ])
    expect(editCut(next, { type: 'trimSound', sound: 'voice', start: 55, frames: 58 }).captions).toEqual(initial.captions)
  })

  it('replaces a sound with its real source length while preserving linked subtitle text for review', () => {
    const initial: Cut = { ...cut(), captions: [{ ...cut().captions[0]!, start: 55 }], sync: ['dialogue'] }
    const replacement: FilmSource = { asset: 'r'.repeat(64) + '.wav', kind: 'audio', duration: 6, name: '新配音' }
    const next = editCut(initial, { type: 'replaceSound', sound: 'voice', source: replacement })
    expect(playedCut(next).sounds[0]).toMatchObject({
      id: 'voice',
      source: replacement,
      track: 'dialogue',
      start: 55,
      inFrame: 0,
      frames: 60,
      volume: 1,
    })
    expect(next.captions[0]).toEqual({ ...initial.captions[0]!, review: true })
    expect(cutProblems(playedCut(next))).toContainEqual({ kind: 'audio-overflow', id: 'voice', end: 115, pictureEnd: 100 })
  })

  it('refuses a replacement that would alter locked linked captions or lacks a usable audio duration', () => {
    const replacement: FilmSource = { asset: 'r'.repeat(64) + '.wav', kind: 'audio', duration: 6, name: '新配音' }
    expect(() =>
      editCut({ ...cut(), locked: ['captions' as const] }, { type: 'replaceSound', sound: 'voice', source: replacement }),
    ).toThrow('轨道已锁定')
    expect(() => editCut(cut(), { type: 'replaceSound', sound: 'voice', source: { ...replacement, duration: undefined } })).toThrow(
      '素材没有可用时长',
    )
  })

  it('refuses a synchronised sound edit when its linked captions are locked', () => {
    const initial = { ...cut(), locked: ['captions' as const] }
    expect(() => editCut(initial, { type: 'moveSound', sound: 'voice', start: 30 })).toThrow('轨道已锁定')
    expect(() => editCut(initial, { type: 'trimSound', sound: 'voice', frames: 12 })).toThrow('轨道已锁定')
    expect(() => editCut(initial, { type: 'fixOverflow', sound: 'voice', fix: 'moveEarlier' })).toThrow('轨道已锁定')
  })

  it('adds and trims sound and captions without changing unrelated tracks', () => {
    const initial = cut()
    const withSound = editCut(initial, {
      type: 'addSound',
      sound: { id: 'waves', track: 'ambience', source: audio, start: 0, inFrame: 0, frames: 20, volume: 1, fadeIn: 0, fadeOut: 0 },
    })
    const trimmed = editCut(withSound, { type: 'trimSound', sound: 'waves', start: 3, frames: 12 })
    const withCaption = editCut(trimmed, {
      type: 'addCaption',
      caption: { id: 'subtitle-2', start: 3, frames: 12, text: '海浪声' },
    })
    expect(withCaption.sounds.find((sound) => sound.id === 'waves')).toMatchObject({ start: 3, inFrame: 3, frames: 12 })
    expect(withCaption.sounds.find((sound) => sound.id === 'voice')).toEqual(initial.sounds[0])
    expect(withCaption.captions.at(-1)).toMatchObject({ id: 'subtitle-2', text: '海浪声' })
  })

  it('preserves take timing when replacing it and refuses a shorter replacement', () => {
    const initial = cut()
    const take = { ...video, asset: 'b'.repeat(64) + '.mp4', name: '新版本', duration: 20 }
    expect(editCut(initial, { type: 'replaceTake', clip: 'b', source: take }).clips[1]).toMatchObject({
      source: take,
      inFrame: 30,
      frames: 25,
    })
    expect(() => editCut(initial, { type: 'replaceTake', clip: 'c', source: { ...take, duration: 1 } })).toThrow('源素材余量不足')
  })

  it('ripple replaces a video at its preserved in-point and moves only synchronised media', () => {
    const initial = { ...cut(), clips: cut().clips.map((clip) => (clip.id === 'b' ? { ...clip, speed: 2 } : clip)) }
    const replacement = { ...video, asset: 'd'.repeat(64) + '.mp4', duration: 10, name: '长版本' }
    const next = editCut(initial, { type: 'replaceTake', clip: 'b', source: replacement, ripple: true })
    expect(next.clips[1]).toMatchObject({ source: replacement, inFrame: 30, frames: 35, speed: 2 })
    expect(starts(next)).toEqual({ voice: 65, caption: 65 })
    expect(pictureLength(next)).toBe(110)
    expect(() =>
      editCut({ ...initial, locked: ['dialogue' as const] }, { type: 'replaceTake', clip: 'b', source: replacement, ripple: true }),
    ).toThrow('轨道已锁定')
  })

  it('keeps a still take at the existing duration and refuses a ripple take with no usable source range', () => {
    const initial = cut()
    const still: FilmSource = { asset: 'e'.repeat(64) + '.png', kind: 'image', name: '静帧' }
    expect(editCut(initial, { type: 'replaceTake', clip: 'b', source: still, ripple: true }).clips[1]?.frames).toBe(25)
    expect(() => editCut(initial, { type: 'replaceTake', clip: 'b', source: { ...video, duration: 3 }, ripple: true })).toThrow(
      '源素材余量不足',
    )
  })

  it('detaches the sound of a clip as the same part of its file, at its speed and loudness', () => {
    const initial = cut()
    initial.clips[1] = { ...initial.clips[1]!, speed: 1.5, volume: 0.6 }
    const next = editCut(initial, { type: 'detachAudio', clip: 'b', nextId: 'b-audio' })
    const stored = { id: 'b-audio', track: 'dialogue', frames: 25, volume: 0.6, fadeIn: 0, fadeOut: 0 }
    expect(next.sounds.at(-1)).toEqual({ ...stored, start: ['b', 0, 'cut', 'own'], cutEnd: true })
    expect(playedCut(next).sounds.at(-1)).toEqual({ ...stored, start: 30, source: video, inFrame: 30, speed: 1.5 })
    expect(() => editCut(next, { type: 'detachAudio', clip: 'b', nextId: 'again' })).toThrow('镜头原声已分离')
  })

  it('rescales word timings and position keys with the picture and its detached recording', () => {
    const value = cut()
    value.clips = [{ ...value.clips[0]!, frames: 24 }]
    const detached = editCut({ ...value, sounds: [], captions: [] }, { type: 'detachAudio', clip: 'a', nextId: 'own' })
    detached.captions = [
      {
        id: 'words',
        soundId: 'own',
        start: ['own', 0],
        frames: 24,
        text: '归航',
        timings: [{ from: 1, to: 2, start: 12, end: 24 }],
        positions: [{ frame: 20, x: 0.8, y: 0.5 }],
      },
    ]
    const next = editCut(detached, { type: 'setSpeed', clip: 'a', speed: 2 })
    expect(playedCut(next).captions[0]).toMatchObject({
      frames: 12,
      timings: [{ from: 1, to: 2, start: 6, end: 12 }],
      positions: [{ frame: 10, x: 0.8, y: 0.5 }],
    })
  })

  it('moves, trims and deletes a copy of detached audio starting between source frames', () => {
    const initial = cut()
    initial.clips[0]!.speed = 0.5
    const detached = editCut({ ...initial, sounds: [], captions: [] }, { type: 'detachAudio', clip: 'a', nextId: 'own' })
    const offset = editCut(detached, { type: 'trimSound', sound: 'own', start: 1 })
    const copied = editCut(offset, duplicateSound(offset, playedCut(offset).sounds[0]!)!)
    const sound = copied.sounds[1]!.id
    const moved = editCut(copied, { type: 'moveSound', sound, start: 40 })
    expect(sourceAt(playedCut(moved).sounds[1]!, 0)).toBe(0.5)
    const trimmed = editCut(moved, { type: 'trimSound', sound, start: 41 })
    expect(sourceAt(playedCut(trimmed).sounds[1]!, 0)).toBe(1)
    expect(editCut(trimmed, { type: 'deleteSound', sound })).toEqual(offset)
  })

  it('detaches the sound of a clip once, whatever else is linked to the clip', () => {
    const detach = (value: Cut, nextId: string) => editCut(value, { type: 'detachAudio', clip: 'c', nextId })
    const next = detach(cut(), 'c-audio')
    expect(next.sounds.at(-1)).toMatchObject({ id: 'c-audio', track: 'ambience', start: ['c', 0, 'cut', 'own'] })
    expect(() => detach(next, 'again')).toThrow('镜头原声已分离')
  })

  it('detaches the sound of a clip again when edits have left nothing of it, with what is said in it', () => {
    const initial = editCut({ ...cut(), sounds: [], captions: [] }, { type: 'detachAudio', clip: 'b', nextId: 'own' })
    const said: EditAction = { type: 'addCaption', caption: { id: 'said', start: 45, frames: 5, text: '到了', soundId: 'own' } }
    const lost: EditAction[] = [said, { type: 'trimSound', sound: 'own', start: 45 }, { type: 'rippleTrim', clip: 'b', frames: 12 }]
    const without = lost.reduce(editCut, initial)
    expect(playedCut(without)).toMatchObject({ clips: [{}, { volume: 0 }, {}], sounds: [], captions: [] })
    const again: EditAction[] = [
      { type: 'detachAudio', clip: 'b', nextId: 'again' },
      { type: 'rippleTrim', clip: 'b', frames: 25 },
    ]
    expect(again.reduce(editCut, without)).toEqual(editCut(initial, said))
  })

  it('detaches the sound of the second half of a split again when edits have left nothing of it', () => {
    const lost: EditAction[] = [
      { type: 'detachAudio', clip: 'b', nextId: 'own' },
      { type: 'split', clip: 'b', at: 10, nextId: 'b2' },
      { type: 'trimSound', sound: 'b2-1', start: 50 },
      { type: 'rippleTrim', clip: 'b2', frames: 8 },
    ]
    const without = lost.reduce(editCut, { ...cut(), sounds: [], captions: [] })
    expect(playedCut(without).sounds).toMatchObject([{ id: 'own' }])
    const again = editCut(without, { type: 'detachAudio', clip: 'b2', nextId: 'again' })
    expect(playedCut(again).sounds).toMatchObject([{ id: 'own' }, { id: 'b2-1', start: 40, frames: 8 }])
  })

  it('detaches no sound without an unlocked track for it, nor from a still or a muted clip', () => {
    const initial = cut()
    const detach = (value: Cut) => editCut(value, { type: 'detachAudio', clip: 'a', nextId: 'a-audio' })
    expect(() => detach({ ...initial, locked: ['dialogue', 'ambience', 'effects', 'music'] })).toThrow('轨道已锁定')
    const still = { ...initial.clips[0]!, source: { ...video, kind: 'image' as const } }
    expect(() => detach({ ...initial, clips: [still, ...initial.clips.slice(1)] })).toThrow('镜头没有可分离原声')
    const muted = { ...initial.clips[0]!, volume: 0 }
    expect(() => detach({ ...initial, clips: [muted, ...initial.clips.slice(1)] })).toThrow('镜头已静音')
  })

  it('keeps half-frame in-points when trimming and extending picture and sound one frame at a time', () => {
    const initial = cut()
    const slow = { inFrame: 10, frames: 12, speed: 0.5 }
    initial.clips = [{ ...initial.clips[0]!, ...slow }]
    initial.sounds = [{ ...initial.sounds[0]!, ...slow, start: 0 }]
    initial.captions = []
    initial.sync = []
    let next = initial
    const positions = [1, 2, 3, 4, 3, 2, 1, 0].map((start) => {
      next = editCut(next, { type: 'trimStart', clip: 'a', frames: 12 - start })
      next = cutSchema.parse(editCut(next, { type: 'trimSound', sound: 'voice', start }))
      const { clips, sounds } = playedCut(next)
      return [sourceAt(clips[0]!, 0), sourceAt(sounds[0]!, 0)]
    })
    expect(positions).toEqual([10.5, 11, 11.5, 12, 11.5, 11, 10.5, 10].map((at) => [at, at]))
    expect(next).toEqual(initial)
  })

  it('extends a fast recording to its first whole source frame but not past it', () => {
    const initial = cut()
    initial.sounds[0] = { ...initial.sounds[0]!, inFrame: 19, frames: 48, speed: 1.5 }
    const extend = (start: number) => editCut(initial, { type: 'trimSound', sound: 'voice', start })
    expect(playedCut(extend(42)).sounds[0]).toMatchObject({ start: 42, frames: 61, inFrame: 0 })
    expect(() => extend(41)).toThrow('素材入点不能小于零')
  })

  it('advances a linked recording and its words when a trim moves the picture by half a source frame', () => {
    const initial = cut()
    initial.clips[2]!.speed = 0.5
    initial.sounds[0]!.speed = 0.5
    const trim = { type: 'trimStart', clip: 'c', frames: 44 } as const
    expect(() => editCut({ ...initial, locked: ['dialogue'] }, trim)).toThrow('轨道已锁定')
    const next = editCut(initial, trim)
    const { sounds, captions } = playedCut(next)
    expect(sourceAt(sounds[0]!, 0)).toBe(0.5)
    expect(captions[0]).toMatchObject({ start: 55, frames: 57 })
    expect(editCut(next, { ...trim, frames: 45 })).toEqual(initial)
  })

  it('lets a sound go as far into its file as its speed takes it', () => {
    const initial = cut()
    initial.sounds[0] = { ...initial.sounds[0]!, speed: 1.5 }
    const trim = (frames: number) => editCut(initial, { type: 'trimSound', sound: 'voice', frames }).sounds[0]
    // The file has 200 frames, of which 133 at this speed play 199.5.
    expect(trim(133)).toMatchObject({ frames: 133, speed: 1.5 })
    expect(() => trim(134)).toThrow('源素材余量不足')
    const other = { ...audio, asset: 'r'.repeat(64) + '.wav' }
    const next = editCut(initial, { type: 'replaceSound', sound: 'voice', source: other })
    expect(playedCut(next).sounds[0]).toMatchObject({ frames: 200, speed: 1 })
  })
})

describe('an edit of a clip', () => {
  const clip: Omit<FilmClip, 'id' | 'inFrame'> = {
    ...{ name: '渡口', source: video, frames: 40, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
  }
  const sound = { track: 'effects', volume: 1, fadeIn: 0, fadeOut: 0 } as const
  /**
   * The second clip plays its file at one and a half times the speed. Its own sound begins and ends six frames before it, the one
   * as in a J-cut, the other at the end of the words, and a part of that, written out, is linked to it as well.
   */
  const scene = (): Cut => ({
    ...emptyCut('cut'),
    fps: 10,
    clips: [
      { ...clip, id: 'a', inFrame: 10 },
      { ...clip, id: 'b', inFrame: 30, speed: 1.5 },
      { ...clip, id: 'c', inFrame: 20 },
    ],
    sounds: [
      { ...sound, id: 'own', track: 'dialogue', start: ['b', -6, 'cut', 'own'], frames: 40 },
      { ...sound, id: 'slam', track: 'ambience', start: ['b', 20, 'picture'], frames: 10, source: video, inFrame: 60, speed: 1.5 },
      { ...sound, id: 'door', start: ['a', 10], frames: 10, source: audio, inFrame: 0 },
      { ...sound, id: 'waves', start: ['b', 30], frames: 20, source: audio, inFrame: 0 },
      { ...sound, id: 'music', track: 'music', start: 0, frames: 120, source: audio, inFrame: 0 },
    ],
    captions: [
      { id: 'words', start: ['own', 10], frames: 12, text: '船来了', soundId: 'own' },
      { id: 'typed', start: ['c', 10], frames: 15, text: '三天后' },
    ],
  })
  /** Where everything that is played begins, how long it is, and from which frame of its file. */
  const played = (value: Cut): Record<string, number[] | undefined> => {
    const { clips, sounds, captions } = playedCut(value)
    const windows = [...clips, ...sounds].map(({ id, start, frames, inFrame }): [string, number[]] => [id, [start, frames, inFrame]])
    return Object.fromEntries([...windows, ...captions.map(({ id, start, frames }): [string, number[]] => [id, [start, frames]])])
  }
  /** By how many frames of their file a clip and a sound linked to it are apart at most, wherever both are played. */
  const outOfStep = (value: Cut) => {
    const { clips, sounds } = laidOut(value)
    const apart = [...sounds.values()].flatMap(({ item, played: sound }) => {
      const clip = clips.get(tied(item.start)?.[0] ?? '')
      if (!clip || !sound) return []
      const frames = Array.from({ length: clip.frames }, (_, i) => clip.start + i).filter(
        (frame) => frame >= sound.start && frame < sound.start + sound.frames,
      )
      const [heard, seen] = [sound, clip].map((item) => (frame: number) => item.inFrame + (frame - item.start) * item.speed)
      return frames.map((frame) => Math.abs(heard!(frame) - seen!(frame)))
    })
    return Math.max(0, ...apart)
  }
  /** With words at the beginning of the slam and at its end, the first shown two frames sooner and the last three frames longer. */
  const spoken = () => {
    const initial = scene()
    const words = { text: '砰', soundId: 'slam' }
    initial.captions.push(
      { ...words, id: 'bang', start: ['slam', 0], frames: 4, lead: 2 },
      { ...words, id: 'echo', start: ['slam', 4], frames: 6, trail: 3 },
    )
    return initial
  }
  const longerTake: FilmSource = { ...video, asset: 'b'.repeat(64) + '.mp4', duration: 10.5 }

  it.each<[string, EditAction, Record<string, number[] | undefined>]>([
    [
      'split',
      { type: 'split', clip: 'b', at: 25, nextId: 'b2' },
      { b: [40, 25, 30], b2: [65, 15, 67], own: [34, 31, 21], 'b2-1': [65, 9, 67], slam: [60, 5, 60], 'b2-2': [65, 5, 67] },
    ],
    [
      'split across what is said',
      { type: 'split', clip: 'b', at: 10, nextId: 'b2' },
      { b: [40, 10, 30], b2: [50, 30, 45], own: [34, 16, 21], 'b2-1': [50, 24, 45], words: [44, 6], 'b2-2': [50, 6] },
    ],
    [
      'taken out',
      { type: 'rippleDelete', clip: 'b' },
      { b: undefined, c: [40, 40, 20], own: undefined, slam: undefined, waves: [40, 20, 0], words: undefined, typed: [50, 15] },
    ],
    [
      'shorter at its beginning',
      { type: 'trimStart', clip: 'b', frames: 30 },
      { b: [40, 30, 45], c: [70, 40, 20], own: [34, 30, 36], slam: [50, 10, 60], waves: [60, 20, 0], words: [34, 12], typed: [80, 15] },
    ],
    [
      'so much shorter that words and half of a sound are cut off',
      { type: 'trimStart', clip: 'b', frames: 15 },
      { b: [40, 15, 67], c: [55, 40, 20], own: [34, 15, 58], slam: [40, 5, 67], waves: [45, 20, 0], words: undefined, typed: [65, 15] },
    ],
    [
      'longer at its beginning',
      { type: 'trimStart', clip: 'b', frames: 50 },
      { b: [40, 50, 15], c: [90, 40, 20], own: [34, 50, 6], slam: [70, 10, 60], waves: [80, 20, 0], words: [54, 12], typed: [100, 15] },
    ],
    [
      'shorter at its end, after which its sounds ring out',
      { type: 'rippleTrim', clip: 'b', frames: 25 },
      { b: [40, 25, 30], c: [65, 40, 20], typed: [75, 15] },
    ],
    [
      'so much shorter that the picture is gone where a sound began',
      { type: 'rippleTrim', clip: 'b', frames: 15 },
      { b: [40, 15, 30], c: [55, 40, 20], slam: undefined, typed: [65, 15] },
    ],
    ['longer at its end', { type: 'rippleTrim', clip: 'b', frames: 50 }, { b: [40, 50, 30], c: [90, 40, 20], typed: [100, 15] }],
    ['rolled later', { type: 'roll', left: 'a', frames: 5 }, { a: [0, 45, 10], b: [45, 35, 37], own: [39, 35, 28] }],
    ['rolled sooner', { type: 'roll', left: 'b', frames: -5 }, { b: [40, 35, 30], c: [75, 45, 15] }],
    [
      'slid later',
      { type: 'slide', clip: 'b', frames: 5 },
      { a: [0, 45, 10], b: [45, 40, 30], c: [85, 35, 25], own: [39, 40, 21], slam: [65, 10, 60], waves: [75, 20, 0], words: [49, 12] },
    ],
    ['slipped', { type: 'slip', clip: 'b', frames: 9 }, { b: [40, 40, 39], own: [34, 34, 30], slam: [54, 10, 60], words: [38, 12] }],
    [
      'at twice its speed',
      { type: 'setSpeed', clip: 'b', speed: 3 },
      { b: [40, 20, 30], c: [60, 40, 20], own: [34, 23, 12], slam: [50, 5, 60], waves: [55, 20, 0], words: [42, 6], typed: [70, 15] },
    ],
    [
      'moved to the beginning, where less of its sound is heard',
      { type: 'moveClip', clip: 'b', to: 0 },
      { b: [0, 40, 30], a: [40, 40, 10], own: [0, 34, 30], slam: [20, 10, 60], door: [50, 10, 0], waves: [30, 20, 0], words: [4, 12] },
    ],
    [
      'another version of its shot, with all that has of it',
      { type: 'replaceTake', clip: 'b', source: longerTake, ripple: true },
      { b: [40, 50, 30], c: [90, 40, 20], typed: [100, 15] },
    ],
  ])('leaves everything where it belongs, and its linked sounds in step with it: %s', (_, action, changes) => {
    const next = editCut(scene(), action)
    expect(played(next)).toEqual({ ...played(scene()), ...changes })
    expect(outOfStep(next)).toBeLessThanOrEqual(1)
  })

  it.each<[string, EditAction, EditAction]>([
    ['exclude', { type: 'exclude', clip: 'b' }, { type: 'exclude', clip: 'b' }],
    ['slip', { type: 'slip', clip: 'b', frames: 10 }, { type: 'slip', clip: 'b', frames: -10 }],
    ['speed', { type: 'setSpeed', clip: 'b', speed: 3 }, { type: 'setSpeed', clip: 'b', speed: 1.5 }],
    ['trim of its beginning', { type: 'trimStart', clip: 'b', frames: 31 }, { type: 'trimStart', clip: 'b', frames: 40 }],
    ['trim of its end', { type: 'rippleTrim', clip: 'b', frames: 31 }, { type: 'rippleTrim', clip: 'b', frames: 40 }],
    ['roll', { type: 'roll', left: 'a', frames: 5 }, { type: 'roll', left: 'a', frames: -5 }],
    ['slide', { type: 'slide', clip: 'b', frames: 5 }, { type: 'slide', clip: 'b', frames: -5 }],
  ])('is undone by its opposite: %s', (_, there, back) => {
    expect(editCut(editCut(spoken(), there), back)).toEqual(spoken())
  })

  it.each<EditAction>([
    { type: 'trimStart', clip: 'b', frames: 30 },
    { type: 'rippleTrim', clip: 'b', frames: 50 },
    { type: 'slip', clip: 'b', frames: 9 },
    { type: 'setSpeed', clip: 'b', speed: 3 },
  ])('does the same to a clip that is left out meanwhile: $type', (action) => {
    const [out, back] = [true, false].map((excluded): EditAction => ({ type: 'exclude', clip: 'b', excluded }))
    expect([out!, action, back!].reduce(editCut, scene())).toEqual(editCut(scene(), action))
  })

  it.each<[string, EditAction, EditAction]>([
    ['slip later', { type: 'slip', clip: 'b', frames: 36 }, { type: 'slip', clip: 'b', frames: -36 }],
    ['slip sooner', { type: 'slip', clip: 'b', frames: -27 }, { type: 'slip', clip: 'b', frames: 27 }],
    ['trim of its beginning', { type: 'trimStart', clip: 'b', frames: 15 }, { type: 'trimStart', clip: 'b', frames: 40 }],
    ['trim of its end', { type: 'rippleTrim', clip: 'b', frames: 22 }, { type: 'rippleTrim', clip: 'b', frames: 40 }],
    ['roll', { type: 'roll', left: 'a', frames: 25 }, { type: 'roll', left: 'a', frames: -25 }],
  ])('brings back what of its sounds it has pushed over its beginning or end: %s', (_, there, back) => {
    const linked = ({ sounds, captions }: Cut) => [sounds.filter(({ start }) => tied(start)), captions.filter(({ soundId }) => soundId)]
    expect(linked(editCut(editCut(spoken(), there), back))).toEqual(linked(spoken()))
  })

  it('comes to the same frame by frame as at once', () => {
    const slips = Array.from({ length: 24 }, (): EditAction => ({ type: 'slip', clip: 'b', frames: 1 }))
    expect(slips.reduce(editCut, scene())).toEqual(editCut(scene(), { type: 'slip', clip: 'b', frames: 24 }))
    // On the way the call ends where the next clip's sound begins, which makes no L-cut of it.
    const initial = scene()
    initial.sounds.push({ ...sound, id: 'call', start: ['a', 5, 'picture'], frames: 25 })
    const trims = Array.from({ length: 10 }, (_, i): EditAction => ({ type: 'rippleTrim', clip: 'a', frames: 39 - i }))
    expect(trims.reduce(editCut, initial)).toEqual(editCut(initial, { type: 'rippleTrim', clip: 'a', frames: 30 }))
  })

  const waiting: EditAction = { type: 'trimStart', clip: 'b', frames: 15 }
  it('has a sound whose beginning it has cut away wait for it, and does not show what was said until then', () => {
    const next = editCut(spoken(), waiting)
    expect(played(next)).toMatchObject({ slam: [40, 5, 67], echo: [40, 8] })
    expect(playedCut(next).captions.filter(({ soundId }) => soundId === 'slam')).toMatchObject([{ id: 'echo', review: true }])
    expect(played(editCut(next, { type: 'trimStart', clip: 'b', frames: 13 }))).toMatchObject({ slam: [40, 3, 70], echo: [40, 6] })
  })

  it('leaves a caption where a person has put it before a sound that waits', () => {
    const sooner = [waiting, { type: 'moveCaption', caption: 'echo', start: 37 } as const].reduce<Cut>(editCut, spoken())
    expect(played(sooner).echo).toEqual([37, 8])
    expect(played(editCut(sooner, { type: 'rippleTrim', clip: 'b', frames: 10 })).echo).toEqual([37, 8])
  })

  it('keeps the speed of a linked sound of another file, and hears it to its end', () => {
    const initial = scene()
    initial.sounds.push({ ...sound, id: 'thunder', start: ['b', 30, 'picture'], frames: 25, source: audio, inFrame: 5 })
    const thunder = (action: EditAction) => playedCut(editCut(initial, action)).sounds.find(({ id }) => id === 'thunder')
    expect(thunder({ type: 'setSpeed', clip: 'b', speed: 3 })).toMatchObject({ start: 55, frames: 25, inFrame: 5, speed: 1 })
    // Shorter, longer, and at last as long as what is heard in it.
    for (const frames of [35, 45, 55])
      expect(thunder({ type: 'rippleTrim', clip: 'b', frames })).toMatchObject({ start: 70, frames: 25, inFrame: 5 })
    // Slowed down, the clip begins when it has rung out.
    const late = editCut(initial, { type: 'trimStart', clip: 'b', frames: 2 })
    expect(played(late).thunder).toEqual([40, 17, 13])
    expect(played(editCut(late, { type: 'setSpeed', clip: 'b', speed: 0.15 })).thunder).toBeUndefined()
  })

  /** The second clip's own sound begins, and the first one's ends, so many frames after the cut, each on a track of its own. */
  const met = (at: number, initial = scene()) => {
    const edits: EditAction[] = [
      { type: 'detachAudio', clip: 'a', nextId: 'first' },
      { type: 'trimSound', sound: 'own', start: 40 + at },
      { type: 'trimSound', sound: 'first', frames: 40 + at },
    ]
    return edits.reduce(editCut, initial)
  }
  it.each<[number, EditAction]>([
    [-7, { type: 'roll', left: 'a', frames: 7 }],
    [-7, { type: 'rippleTrim', clip: 'a', frames: 20 }],
    [-7, { type: 'slip', clip: 'a', frames: 5 }],
    [-7, { type: 'setSpeed', clip: 'b', speed: 3 }],
    [6, { type: 'roll', left: 'a', frames: -7 }],
    [6, { type: 'trimStart', clip: 'b', frames: 50 }],
    [6, { type: 'slip', clip: 'b', frames: 9 }],
  ])('has the sounds of two clips go on meeting where a person had them meet, %i frames from the cut: %j', (at, action) => {
    const { first, own, b } = played(editCut(met(at), action))
    expect([first![0]! + first![1]!, own![0]]).toEqual([b![0]! + at, b![0]! + at])
  })

  it('has the sounds of two clips go on meeting once one that was moved away is back, on whichever tracks they are', () => {
    const edits: EditAction[] = [
      { type: 'moveSound', sound: 'own', start: 47 },
      { type: 'moveSound', sound: 'own', start: 46 },
      { type: 'roll', left: 'a', frames: 5 },
    ]
    expect(played(edits.reduce(editCut, met(6)))).toMatchObject({ first: [0, 51, 10], own: [51, 23, 46] })
  })

  it.each<[string, EditAction]>([
    ['trimmed back', { type: 'trimSound', sound: 'first', frames: 40 }],
    ['moved', { type: 'moveSound', sound: 'first', start: 1 }],
    ['unlinked', { type: 'unlinkSound', sound: 'first' }],
    ['deleted', { type: 'deleteSound', sound: 'first' }],
    ['taken out with its clip', { type: 'rippleDelete', clip: 'a' }],
  ])('has a sound begin with its picture again once the one it met is %s', (_, action) => {
    const offset = (value: Cut) => {
      const { own, b } = played(editCut(value, { type: 'trimStart', clip: 'b', frames: 36 }))
      return own![0]! - b![0]!
    }
    expect([offset(met(6)), offset(editCut(met(6), action))]).toEqual([6, 2])
  })

  it('has a sound end with its picture again once the one it met is trimmed away', () => {
    const ends = (value: Cut) => played(editCut(value, { type: 'rippleTrim', clip: 'a', frames: 36 })).first![1]
    expect([ends(met(-7)), ends(editCut(met(-7), { type: 'trimSound', sound: 'own', start: 35 }))]).toEqual([29, 33])
  })

  it.each<[string, EditAction[], EditAction[], met: string]>([
    [
      'of another kind on another track',
      [{ type: 'deleteSound', sound: 'first' }],
      [
        { type: 'linkSound', sound: 'door', clip: 'a' },
        { type: 'moveSound', sound: 'door', start: 36 },
      ],
      'own',
    ],
    [
      'of a clip that is not beside its own',
      [
        { type: 'detachAudio', clip: 'c', nextId: 'third' },
        { type: 'trimSound', sound: 'third', start: 86 },
      ],
      [{ type: 'trimSound', sound: 'first', frames: 86 }],
      'third',
    ],
  ])('does not tie the beginning of a sound to the end of one %s', (_, before, actions, id) => {
    const initial = before.reduce(editCut, met(6))
    const next = actions.reduce(editCut, initial)
    const { [id]: sound, ...others } = played(next)
    expect(Object.values(others).map((other) => other![0]! + other![1]!)).toContain(sound![0])
    expect(next.sounds.find((item) => item.id === id)).toEqual(initial.sounds.find((item) => item.id === id))
  })

  it('changes nothing about a sound on a locked track when the one it met is trimmed away', () => {
    const initial: Cut = { ...met(-7), locked: ['ambience'] }
    const next = editCut(initial, { type: 'trimSound', sound: 'own', start: 35 })
    expect(next.sounds.at(-1)).toEqual(initial.sounds.at(-1))
  })

  it.each<[string, EditAction, EditAction]>([
    ['speed', { type: 'setSpeed', clip: 'b', speed: 6 }, { type: 'setSpeed', clip: 'b', speed: 1.5 }],
    ['trim of its end', { type: 'rippleTrim', clip: 'b', frames: 5 }, { type: 'rippleTrim', clip: 'b', frames: 40 }],
  ])('does not hear a sound that begins after its cut once the clip ends before that, and brings it back: %s', (_, there, back) => {
    // It ends with its words, or with the clip.
    for (const frames of [13, 25]) {
      const initial = editCut(met(15), { type: 'trimSound', sound: 'own', frames })
      const short = editCut(initial, there)
      expect(played(short).own).toBeUndefined()
      expect(editCut(short, back).sounds[0]).toEqual(initial.sounds[0])
    }
  })

  const split: EditAction = { type: 'split', clip: 'b', at: 10, nextId: 'b2' }
  it.each<[number, ...EditAction[]]>([
    [2, split],
    [3, split, { type: 'split', clip: 'b2', at: 3, nextId: 'b3' }],
  ])('exports spoken words as one line after splitting the shot into %i pieces', (pieces, ...actions) => {
    const parts = playedCut(actions.reduce(editCut, scene()))
    const voices = parts.captions.flatMap(({ soundId }) => (soundId ? [soundId] : []))
    expect(new Set(voices).size).toBe(pieces)
    expect(captionLines(parts)).toMatchObject([
      { start: 44, frames: 12, text: '船来了' },
      { start: 90, frames: 15, text: '三天后' },
    ])
  })

  it.each<[string, FilmSource]>([
    ['different sources', video],
    ['the same source twice', audio],
  ])('exports spoken words as two lines when repeated back to back from %s', (_, source) => {
    const initial = scene()
    const voice = { ...sound, track: 'dialogue', frames: 6, inFrame: 0 } as const
    initial.sounds = [
      { ...voice, id: 'first', start: 44, source: audio },
      { ...voice, id: 'second', start: 50, source },
    ]
    initial.captions = [
      { id: 'words', start: ['first', 0], frames: 6, text: '船来了', soundId: 'first' },
      { id: 'reply', start: ['second', 0], frames: 6, text: '船来了', soundId: 'second' },
    ]
    expect(captionLines(playedCut(initial))).toMatchObject([
      { start: 44, frames: 6, text: '船来了' },
      { start: 50, frames: 6, text: '船来了' },
    ])
  })

  const spokenLines = (value: Cut) =>
    captionLines(playedCut(value))
      .filter(({ text }) => text === '船来了')
      .map(({ start, frames }) => [start, frames])

  it('exports spoken words once per voice when a split crosses two identical lines at the same time', () => {
    const initial = scene()
    initial.sounds.push({ ...sound, id: 'echo', start: ['b', 0, 'cut'], frames: 40, source: audio, inFrame: 0 })
    initial.captions.push({ id: 'reply', start: ['echo', 4], frames: 12, text: '船来了', soundId: 'echo' })
    expect(spokenLines(editCut(initial, split))).toEqual([
      [44, 12],
      [44, 12],
    ])
  })

  it('exports spoken words as one line when the second of two joined cues is split', () => {
    const initial = scene()
    initial.captions.unshift({ id: 'first', start: ['own', 6], frames: 4, text: '船来了', soundId: 'own' })
    expect(spokenLines(editCut(initial, split))).toEqual([[40, 16]])
  })

  const withoutCaptionSync = (value: Cut) => settled({ ...value, sync: value.sync.filter((track) => track !== 'captions') })
  const linesAcrossSync = (value: Cut) => {
    const free = withoutCaptionSync(value)
    return [value, free, settled({ ...free, sync: value.sync })].map(spokenLines)
  }

  it('exports spoken words as one line after turning off caption sync following a split', () => {
    expect(spokenLines(withoutCaptionSync(editCut(scene(), split)))).toEqual([[44, 12]])
  })

  it('exports spoken words as one line across a split when a J-cut starts between source frames', () => {
    const initial = scene()
    initial.clips[1]!.speed = 1.2
    for (const lines of linesAcrossSync(editCut(initial, split))) expect(lines).toEqual([[44, 12]])
  })

  it.each([
    { clip: 'b', at: 10, speed: 2.4, start: 43, frames: 9 },
    { clip: 'b', at: 10, speed: 6, start: 41, frames: 8 },
    { clip: 'b', at: 15, speed: 4, start: 42, frames: 5 },
    { clip: 'b', at: 15, speed: 6, start: 41, frames: 4 },
    { clip: 'b2', at: 5, speed: 6, start: 44, frames: 4 },
  ])('exports spoken words across a split at $at when $clip plays at $speed times speed', ({ clip, at, speed, start, frames }) => {
    const changed = editCut(editCut(scene(), { ...split, at }), { type: 'setSpeed', clip, speed })
    expect(spokenLines(changed)).toEqual([[start, frames]])
  })

  it.each([
    { clip: 'b', at: 15, speed: 6, start: 44, frames: 13 },
    { clip: 'b2', at: 5, speed: 6, start: 44, frames: 13 },
    { clip: 'b', at: 15, speed: 4, start: 45, frames: 12 },
    { clip: 'b', at: 5, speed: 3, start: 44, frames: 13 },
  ])('preserves one phrase when restoring $clip from $speed after a split at $at', ({ clip, at, speed, start, frames }) => {
    const parts = editCut(scene(), { ...split, at })
    const fast = editCut(parts, { type: 'setSpeed', clip, speed })
    const restored = editCut(fast, { type: 'setSpeed', clip, speed: 1.5 })
    expect(spokenLines(restored)).toEqual([[start, frames]])
    expect(playedCut(restored).captions.filter(({ review }) => review)).toEqual([])
  })

  it.each([
    { padding: { trail: 6 }, trim: { frames: 16 } },
    { padding: { lead: 6 }, trim: { start: 50 } },
  ])('flags missing words even when $padding keeps the entire caption visible', ({ padding, trim }) => {
    const initial = scene()
    Object.assign(initial.captions[0]!, padding)
    const changed = editCut(initial, { type: 'trimSound', sound: 'own', ...trim })
    expect(playedCut(changed).captions[0]).toMatchObject({ start: 44, frames: 12, review: true })
  })

  it.each([
    { frames: 6, trim: 0 },
    { frames: 4, trim: 2 },
  ])('keeps neighbouring calls in one recording separate after trimming $trim frames off the reply', ({ frames, trim }) => {
    const actions: EditAction[] = [
      { type: 'detachAudio', clip: 'a', nextId: 'first' },
      { type: 'detachAudio', clip: 'b', nextId: 'second' },
      { type: 'addCaption', caption: { id: 'words', start: 30 - frames, frames, text: '船来了', soundId: 'first' } },
      { type: 'addCaption', caption: { id: 'reply', start: 30, frames, text: '船来了', soundId: 'second' } },
    ]
    if (trim) actions.push({ type: 'trimSound', sound: 'second', start: 30 + trim }, { type: 'moveSound', sound: 'second', start: 30 })
    for (const lines of linesAcrossSync(actions.reduce(editCut, cut()))) {
      expect(lines).toEqual([
        [30 - frames, frames],
        [30, frames - trim],
      ])
    }
  })

  it.each([10, 15])('does not extend an identical overlapping line that ends at split frame %i', (at) => {
    const initial = scene()
    initial.captions.unshift({ id: 'first', start: ['own', 6], frames: at, text: '船来了', soundId: 'own' })
    for (const lines of linesAcrossSync(editCut(initial, { ...split, at }))) {
      expect(lines).toEqual([
        [40, at],
        [44, 12],
      ])
    }
  })

  it('keeps a complete reply separate from a trimmed one-frame call', () => {
    const initial = scene()
    const voice = { ...sound, track: 'dialogue', source: audio, frames: 6, inFrame: 0 } as const
    initial.sounds = [
      { ...voice, id: 'first', start: 44 },
      { ...voice, id: 'second', start: 50 },
    ]
    initial.captions = initial.sounds.map(({ id }) => ({ id: `${id}-line`, start: [id, 0], frames: 6, soundId: id, text: '船来了' }))
    const trimmed = editCut(initial, { type: 'trimSound', sound: 'first', frames: 1 })
    expect(spokenLines(editCut(trimmed, { type: 'moveSound', sound: 'second', start: 45 }))).toEqual([
      [44, 1],
      [45, 6],
    ])
  })

  it('keeps both shortened voices under review when display padding brings their captions together', () => {
    const initial = scene()
    initial.captions[0]!.lead = 2
    initial.sounds.push({ ...sound, id: 'echo', start: 42, frames: 12, source: audio, inFrame: 0 })
    initial.captions.unshift({ id: 'first', start: ['echo', 0], frames: 12, text: '船来了', soundId: 'echo' })
    const trimmed = editCut(initial, { type: 'trimSound', sound: 'echo', frames: 6 })
    const next = editCut(trimmed, { type: 'trimSound', sound: 'own', start: 50 })
    expect(
      playedCut(next)
        .captions.filter(({ review }) => review)
        .map(({ id }) => id),
    ).toEqual(['first', 'words'])
  })

  const spokenWindows = (value: Cut) => {
    const owners = new Map(value.sounds.map(({ id, start }) => [id, tied(start)?.[0]]))
    const words = playedCut(value).captions.filter(({ text }) => text === '船来了')
    return words.map(({ soundId, start, frames }) => [owners.get(soundId!), start, frames])
  }

  it('exports spoken words on the longer audible half of a J-cut split out of sync', () => {
    const initial = scene()
    initial.clips[1]!.inFrame = 0
    initial.captions[0]!.start = ['own', 0]
    const next = editCut(withoutCaptionSync(initial), { ...split, at: 2 })
    expect(spokenWindows(next)).toEqual([['b2', 40, 6]])
  })

  it('exports spoken words on the sound retaining most of the visible words after another split out of sync', () => {
    const parts = editCut(scene(), split)
    const next = editCut(withoutCaptionSync(parts), { type: 'split', clip: 'b2', at: 2, nextId: 'b3' })
    expect(spokenWindows(next)).toEqual([
      ['b', 44, 6],
      ['b3', 50, 6],
    ])
    const synced = settled({ ...next, sync: parts.sync })
    expect(spokenLines(synced)).toEqual([[44, 12]])
    expect(playedCut(synced).captions.filter(({ review }) => review)).toEqual([])
  })

  it.each<[SoundClip['track'], number, FilmSource]>([
    ['effects', 0, audio],
    ['dialogue', 100, video],
    ['dialogue', 36, video],
  ])('exports spoken words without joining the other %s take at in-point %i', (track, inFrame, source) => {
    const initial = scene()
    initial.sounds.push({ ...sound, id: 'echo', track, start: 42, frames: 16, source, inFrame })
    initial.captions.unshift({ id: 'first', start: ['echo', 0], frames: 16, text: '船来了', soundId: 'echo' })
    const trimmed = editCut(initial, { type: 'trimSound', sound: 'echo', frames: 8 })
    expect(spokenLines(editCut(trimmed, split))).toEqual([
      [42, 8],
      [44, 12],
    ])
  })

  it('exports spoken words across a retimed split even when a later take ends on the same frame', () => {
    const changed = editCut(editCut(scene(), split), { type: 'setSpeed', clip: 'b', speed: 1.6 })
    changed.sounds.push({ ...sound, id: 'echo', track: 'dialogue', start: 45, frames: 8, source: video, inFrame: 41 })
    changed.captions.push({ id: 'reply', start: ['echo', 0], frames: 8, text: '船来了', soundId: 'echo' })
    const trimmed = editCut(changed, { type: 'trimSound', sound: 'echo', frames: 4 })
    expect(spokenLines(trimmed)).toEqual([
      [44, 11],
      [45, 4],
    ])
  })

  it('exports spoken words across a split when a J-cut begins before the first frame', () => {
    const initial = scene()
    initial.captions[0]!.start = ['own', 0]
    const first = editCut(initial, { type: 'moveClip', clip: 'b', to: 0 })
    const parts = editCut(first, { type: 'split', clip: 'b', at: 3, nextId: 'b2' })
    for (const lines of linesAcrossSync(parts)) expect(lines).toEqual([[0, 6]])
  })

  /** What is shown of the words after `actions`, and whether it is to be checked. */
  const halvesOf = (initial: Cut, ...actions: EditAction[]) => {
    const { captions } = playedCut(actions.reduce(editCut, initial))
    return captions.filter(({ id }) => id !== 'typed').map(({ start, frames, text, review }) => [start, frames, text, review ?? false])
  }
  const halves = (...actions: EditAction[]) => halvesOf(scene(), ...actions)
  it('shows both halves of what is said across a split, and has either checked without the other', () => {
    expect(halves(split)).toEqual([
      [44, 6, '船来了', false],
      [50, 6, '船来了', false],
    ])
    expect(halves(split, { type: 'rippleDelete', clip: 'b2' })).toEqual([[44, 6, '船来了', true]])
    expect(halves(split, { type: 'exclude', clip: 'b' })).toEqual([[40, 6, '船来了', true]])
    // Shortened before that, the clip ends with a part of the words.
    const short: EditAction = { type: 'rippleTrim', clip: 'b', frames: 14 }
    expect(halves({ type: 'trimSound', sound: 'own', frames: 46 }, short, split)).toEqual([
      [44, 6, '船来了', false],
      [50, 4, '船来了', true],
    ])
  })

  it.each<[string, boolean, ...EditAction[]]>([
    ['words are cut out between them', true, { type: 'split', clip: 'b2', at: 3, nextId: 'b3' }, { type: 'rippleDelete', clip: 'b2' }],
    ['the first ends sooner', true, { type: 'rippleTrim', clip: 'b', frames: 7 }],
    ['the second begins later', true, { type: 'trimStart', clip: 'b2', frames: 26 }],
    ['the second plays a later part', true, { type: 'slip', clip: 'b2', frames: 6 }],
    ['the cut between them is rolled', false, { type: 'roll', left: 'b', frames: 3 }],
    ['the first plays slower, which rounds a frame of the words away', false, { type: 'setSpeed', clip: 'b', speed: 1.2 }],
  ])('has both halves of what is said checked or not, though they meet, when %s: %s', (_, checked, ...actions) => {
    const [first, second, ...others] = halves(split, ...actions)
    expect([first![0] as number, others]).toEqual([(second![0] as number) - (first![1] as number), []])
    expect([first![3], second![3]]).toEqual([checked, checked])
  })

  it.each<[string, Partial<Cut>]>([
    ['locked', { locked: ['captions'] }],
    ['not in sync', { sync: [] }],
  ])('leaves what is said across a split in one piece on a track that is %s', (_, track) => {
    const initial = { ...scene(), ...track }
    initial.captions.push({ id: 'later', start: 58, frames: 6, text: '靠岸了', soundId: 'own' })
    expect(halvesOf(initial, split)).toEqual([
      [44, 12, '船来了', false],
      [58, 6, '靠岸了', false],
    ])
  })

  it.each([
    { at: 5, holds: 'b2' },
    { at: 15, holds: 'b' },
  ])('has a line out of sync go with the half of a split at $at that has more of its words', ({ at, holds }) => {
    const parts = editCut({ ...scene(), sync: [] }, { type: 'split', clip: 'b', at, nextId: 'b2' })
    const [other] = ['b', 'b2'].filter((id) => id !== holds)
    expect(halvesOf(parts)).toEqual([[44, 12, '船来了', false]])
    expect(halvesOf(parts, { type: 'rippleDelete', clip: other! })).toEqual([[44, 12, '船来了', false]])
    expect(halvesOf(parts, { type: 'rippleDelete', clip: holds })).toEqual([])
  })

  const ringing: EditAction = { type: 'rippleTrim', clip: 'b', frames: 25 }
  it.each<[string, EditAction[], string, number[]]>([
    ['its beginning trimmed', [waiting, { type: 'trimSound', sound: 'slam', start: 38 }], 'slam', [38, 7, 64]],
    [
      'its end trimmed',
      [ringing, { type: 'trimSound', sound: 'own', frames: 36 }, { type: 'rippleTrim', clip: 'b', frames: 20 }],
      'own',
      [34, 31, 21],
    ],
    [
      'trimmed past its clip and back',
      [
        { type: 'trimSound', sound: 'own', frames: 56 },
        { type: 'trimSound', sound: 'own', start: 82 },
        { type: 'trimSound', sound: 'own', start: 34 },
        { type: 'rippleTrim', clip: 'b', frames: 45 },
      ],
      'own',
      [34, 61, 21],
    ],
    ['moved', [waiting, { type: 'moveSound', sound: 'slam', start: 38 }], 'slam', [38, 5, 67]],
    ['linked to another clip', [waiting, { type: 'linkSound', sound: 'slam', clip: 'c' }], 'slam', [40, 5, 67]],
    ['given another file', [waiting, { type: 'replaceSound', sound: 'slam', source: audio }], 'slam', [40, 200, 0]],
    [
      'split, its first half',
      [ringing, { type: 'split', clip: 'b', at: 10, nextId: 'b2' }, { type: 'rippleTrim', clip: 'b', frames: 5 }],
      'own',
      [34, 11, 21],
    ],
    [
      'split, its second half',
      [waiting, { type: 'split', clip: 'b', at: 3, nextId: 'b2' }, { type: 'slip', clip: 'b2', frames: -6 }],
      'b2-2',
      [43, 6, 66],
    ],
  ])('has a sound begin and end where a person has put it since: %s', (_, actions, id, window) => {
    expect(played(actions.reduce(editCut, scene()))[id]).toEqual(window)
  })

  it.each<[string, EditAction]>([
    ['shortened', { type: 'trimSound', sound: 'waves', frames: 5 }],
    ['given a shorter file', { type: 'replaceSound', sound: 'waves', source: { ...audio, asset: 'r'.repeat(64) + '.wav', duration: 0.5 } }],
  ])('goes on hearing a sound that goes on past a clip that is left out when it is %s', (_, action) => {
    const initial = scene()
    initial.captions.push({ id: 'hush', start: ['waves', 0], frames: 4, text: '浪声', soundId: 'waves' })
    const next = [{ type: 'exclude', clip: 'b' } as const, action].reduce<Cut>(editCut, initial)
    expect(played(next)).toMatchObject({ waves: [40, 5, 0], hush: [40, 4] })
  })

  it('leaves a clip silent while its own sound stands on it, and for good once that sound has gone its own way', () => {
    const initial = { ...scene(), sounds: [] }
    const volume = (value: Cut) => playedCut(value).clips[1]!.volume
    const detach: EditAction = { type: 'detachAudio', clip: 'b', nextId: 'own' }
    const next = editCut(initial, detach)
    expect([volume(next), playedCut(next).sounds[0]!.volume]).toEqual([0, 1])
    // Taking the sound out again, as undoing the step beside somebody else's does, brings back the clip's.
    expect(volume({ ...next, sounds: [] })).toBe(1)
    for (const action of [
      { type: 'unlinkSound', sound: 'own' },
      { type: 'deleteSound', sound: 'own' },
    ] as const) {
      const { sounds: _, ...left } = editCut(next, action)
      expect(volume({ ...left, sounds: [] })).toBe(0)
    }
    const halves = [detach, { type: 'split', clip: 'b', at: 25, nextId: 'b2' } as const].reduce(editCut, initial)
    expect(playedCut(halves).clips.map((item) => item.volume)).toEqual([1, 0, 0, 1])
  })

  it.each([
    [80, [75, 25, 5]],
    [15, [5, 25, 5]],
  ])('takes a sound along in one piece that a person has put wholly beside its clip, at %i', (start, window) => {
    const initial = scene()
    initial.sounds.push({ ...sound, id: 'thunder', start: ['b', 0, 'picture'], frames: 25, source: audio, inFrame: 5 })
    const edits = [
      { type: 'moveSound', sound: 'thunder', start },
      { type: 'rippleTrim', clip: 'b', frames: 50 },
      { type: 'trimStart', clip: 'b', frames: 30 },
      { type: 'setSpeed', clip: 'b', speed: 1 },
      { type: 'rippleTrim', clip: 'a', frames: 30 },
    ] as const
    expect(played(edits.reduce<Cut>(editCut, initial)).thunder).toEqual(window)
  })

  it('shows a caption that a person has put wholly beside its sound, and takes it along there', () => {
    const beside = editCut(spoken(), { type: 'moveCaption', caption: 'echo', start: 75 })
    expect(cutSchema.parse(beside)).toEqual(beside)
    expect(played(editCut(beside, { type: 'trimStart', clip: 'b', frames: 30 }))).toMatchObject({ slam: [50, 10, 60], echo: [65, 9] })
  })

  it('is to be checked while a part of its words is not heard, unless a person has put it right', () => {
    const next = editCut(spoken(), waiting)
    const echo = (value: Cut) => playedCut(value).captions.find(({ id }) => id === 'echo')
    const corrected = editCut(next, { type: 'writeCaption', caption: 'echo', text: '轰' })
    expect(echo(corrected)).toEqual({ id: 'echo', start: 40, frames: 8, text: '轰', soundId: 'slam' })
    const other: EditAction = { type: 'replaceSound', sound: 'slam', source: audio }
    expect(echo(editCut(corrected, other))).toMatchObject({ review: true })
  })

  it('never lacks material of a still, which looks the same at any time', () => {
    const initial = scene()
    initial.clips[2] = { ...initial.clips[2]!, inFrame: 0, source: { asset: 'c'.repeat(64) + '.png', kind: 'image', name: '静帧' } }
    expect(played(editCut(initial, { type: 'roll', left: 'b', frames: -30 }))).toMatchObject({ b: [40, 10, 30], c: [50, 70, 0] })
    expect(played(editCut(initial, { type: 'slide', clip: 'b', frames: -30 }))).toMatchObject({ a: [0, 10, 10], c: [50, 70, 0] })
    expect(played(editCut(initial, { type: 'trimStart', clip: 'c', frames: 90 }))).toMatchObject({ c: [80, 90, 0] })
    expect(editCut(initial, { type: 'slip', clip: 'c', frames: -4 })).toEqual(initial)
  })

  it('hears of a linked sound what its file has, and when that is nothing brings it back with its words', () => {
    const initial = scene()
    const voice: SoundClip = {
      ...sound,
      id: 'voice',
      start: ['c', 0, 'cut'],
      frames: 40,
      cutEnd: true,
      source: { ...audio, duration: 4 },
      inFrame: 0,
    }
    initial.sounds.push(voice)
    initial.captions.push({ id: 'said', start: ['voice', 5], frames: 20, text: '到岸了', soundId: 'voice' })
    const longer = editCut(initial, { type: 'rippleTrim', clip: 'c', frames: 60 })
    expect(played(longer)).toMatchObject({ c: [80, 60, 20], voice: [80, 40, 0] })
    expect(played(editCut(longer, { type: 'rippleTrim', clip: 'c', frames: 30 }))).toMatchObject({ voice: [80, 30, 0], said: [85, 20] })
    const sooner = editCut(initial, { type: 'slip', clip: 'c', frames: -15 })
    expect(played(sooner)).toMatchObject({ c: [80, 40, 5], voice: [95, 25, 0], said: [100, 20] })
    const past = editCut(initial, { type: 'slip', clip: 'c', frames: 40 })
    expect(played(past)).not.toHaveProperty('voice')
    expect(played(past)).not.toHaveProperty('said')
    expect(editCut(past, { type: 'slip', clip: 'c', frames: -40 })).toEqual(initial)
    expect(editCut(past, { type: 'rippleDelete', clip: 'c' }).captions.map(({ id }) => id)).toEqual(['words'])
  })

  it('gives a clip as many frames at another speed as its file has, and refuses a speed out of range', () => {
    const initial = scene()
    initial.clips[1] = { ...initial.clips[1]!, speed: 1, frames: 25, source: { ...video, duration: 5.5 } }
    expect(played(editCut(initial, { type: 'setSpeed', clip: 'b', speed: 2 }))).toMatchObject({ b: [40, 12, 30] })
    for (const speed of [0, 0.09, 8.1, NaN])
      expect(() => editCut(initial, { type: 'setSpeed', clip: 'b', speed })).toThrow('速度范围为 0.1 到 8')
  })
})

describe('a clip of a shot', () => {
  const version = (name: string, duration: number): FilmSource => ({ ...video, asset: name.repeat(64) + '.mp4', name, duration })
  const [one, two] = [version('1', 20), version('2', 20)]
  /** It follows its shot, which shows version 1, in which it was trimmed to frame 30. */
  const following = (change: Partial<FilmClip> = {}): Cut => {
    const [first, , last] = cut().clips
    const clip: FilmClip = { ...first!, shotId: 's1', follows: true, source: one, inFrame: 30, trims: { [one.asset]: 30 }, frames: 40 }
    return { ...cut(), clips: [{ ...clip, ...change }, last!], captions: [{ id: 't', start: ['c', 5], frames: 5, text: '起雾了' }] }
  }
  const window = ({ clips: [clip] }: Cut) => [clip!.follows ?? false, clip!.source?.name, clip!.inFrame, clip!.frames]

  it.each<[string, EditAction[], unknown[]]>([
    ['kept as it is, with its trim', [{ type: 'lockVersion', clip: 'a' }], [false, '1', 30, 40]],
    ['in another version, from its beginning', [{ type: 'replaceTake', clip: 'a', source: two }], [false, '2', 0, 40]],
    [
      'back in the version it was trimmed in, from there',
      [
        { type: 'lockVersion', clip: 'a' },
        { type: 'slip', clip: 'a', frames: 12 },
        { type: 'replaceTake', clip: 'a', source: two },
        { type: 'replaceTake', clip: 'a', source: one },
      ],
      [false, '1', 42, 40],
    ],
    [
      'what its shot shows again',
      [
        { type: 'lockVersion', clip: 'a' },
        { type: 'followShot', clip: 'a', source: two },
      ],
      [true, '2', 0, 40],
    ],
    ['for as long as its file goes on', [{ type: 'replaceTake', clip: 'a', source: version('3', 2.5), ripple: true }], [false, '3', 0, 25]],
  ])('plays %s', (_, actions, expected) => {
    expect(window(actions.reduce(editCut, following()))).toEqual(expected)
  })

  it('keeps a split between source frames in the current and future versions of a shot', () => {
    const split = cutSchema.parse(editCut(following({ speed: 0.5 }), { type: 'split', clip: 'a', at: 3, nextId: 'a2' }))
    const replaced = editCut(split, { type: 'replaceTake', clip: 'a2', source: two })
    expect([split, replaced].map(({ clips }) => sourceAt(clips[1]!, 0))).toEqual([31.5, 1.5])
  })

  it('counts a fractional in-point when a split reaches a whole frame in another shot version', () => {
    const trimmed = editCut(following({ speed: 0.5 }), { type: 'trimStart', clip: 'a', frames: 39 })
    const split = editCut(trimmed, { type: 'split', clip: 'a', at: 1, nextId: 'a2' })
    expect(editCut(split, { type: 'replaceTake', clip: 'a2', source: two }).clips[1]!.inFrame).toBe(1)
  })

  it('goes on after a split where its first half ends, in a version still to come too', () => {
    const halves = editCut(following(), { type: 'split', clip: 'a', at: 10, nextId: 'a2' })
    expect(halves.clips.map(({ inFrame, frames }) => [inFrame, frames]).slice(0, 2)).toEqual([
      [30, 10],
      [40, 30],
    ])
    const inTwo = ['a', 'a2'].reduce((next, clip) => editCut(next, { type: 'replaceTake', clip, source: two }), halves)
    expect(inTwo.clips.map(({ inFrame }) => inFrame).slice(0, 2)).toEqual([0, 10])
  })

  it.each([
    ['begins as much sooner as it has to', 6, 1, 20, 0],
    ['holds its last picture for the rest', 3, 1, 0, 10],
    ['counts both at its speed', 7, 2, 0, 5],
  ])('in a version too short for it %s', (_, duration, speed, inFrame, short) => {
    const next = editCut(following({ speed }), { type: 'replaceTake', clip: 'a', source: { ...one, duration } })
    expect([next.clips[0]!.inFrame, shortBy(next.clips[0]!, 10)]).toEqual([inFrame, short])
    // It keeps its place and its length, and everything after it.
    expect(next.clips[0]!.frames).toBe(40)
    expect(starts(next)).toEqual(starts(following({ speed })))
  })

  it('that is longer than its file is trimmed as any other, never longer, and cut to the file with all after it', () => {
    const short = following({ source: { ...one, duration: 5 }, frames: 40 })
    expect(shortBy(short.clips[0]!, 10)).toBe(20)
    expect(window(editCut(short, { type: 'rippleTrim', clip: 'a', frames: 30 }))).toEqual([true, '1', 30, 30])
    expect(() => editCut(short, { type: 'rippleTrim', clip: 'a', frames: 41 })).toThrow('源素材余量不足')
    // Behind the end of the file there is nothing to begin with.
    expect(() => editCut(short, { type: 'split', clip: 'a', at: 25, nextId: 'a2' })).toThrow('源素材余量不足')
    const fitted = editCut(short, { type: 'cutToSource', clip: 'a' })
    expect([window(fitted), starts(fitted)['t']]).toEqual([[true, '1', 30, 20], 25])
  })
})
