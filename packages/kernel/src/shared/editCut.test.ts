import { describe, expect, it } from 'vitest'
import { cutProblems, editCut, nextTimelineId, type EditAction } from './editCut'
import { pictureLength, playedCut, type Cut, type FilmSource } from './timeline'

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
      shotId: 'shot-a',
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
      shotId: 'shot-b',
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
      shotId: 'shot-c',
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
      start: ['c', 0],
      frames: 58,
      track: 'dialogue',
      source: audio,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      linked: true,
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
    const { linked: _, ...sound } = cut().sounds[0]!
    const caption = { frames: 12, text: '雾散了' }
    const initial: Cut = {
      ...cut(),
      sounds: [
        ...cut().sounds,
        { ...sound, id: 'b-voice', start: ['b', -5], frames: 40, linked: true },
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
    expect(starts(slid)).toEqual(starts(initial))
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

  it('moves only linked captions with a synchronised sound and keeps manual offsets', () => {
    const initial = {
      ...cut(),
      captions: [
        { ...cut().captions[0]!, start: 60 },
        { id: 'other', start: 60, frames: 10, text: '不关联声音' },
      ],
    }
    const next = editCut(initial, { type: 'moveSound', sound: 'voice', start: 30 })
    expect(starts(next)).toEqual({ voice: 30, caption: 35, other: 60 })

    const unsynchronised = editCut({ ...initial, sync: ['dialogue' as const] }, { type: 'moveSound', sound: 'voice', start: 30 })
    expect(starts(unsynchronised)).toEqual({ voice: 30, caption: 60, other: 60 })
  })

  it('marks linked captions only when a sound edit changes its content or trim', () => {
    const moved = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 30 })
    expect(moved.captions[0]?.review).toBeUndefined()
    const sourceChanged = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 55, inFrame: 3 })
    expect(sourceChanged.captions[0]).toMatchObject({ review: true })
  })

  it('keeps the captions of a trimmed sound with their words: cut off they go, cut in two they get shorter', () => {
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
      { ...words, id: 'at-20', start: 75, review: true },
      { ...words, id: 'at-30', start: 85, frames: 5, review: true },
      playedCut(initial).captions.at(-1),
    ])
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
    expect(next.clips[1]).toEqual({ ...initial.clips[1], volume: 0 })
    const stored = { id: 'b-audio', track: 'dialogue', frames: 25, volume: 0.6, fadeIn: 0, fadeOut: 0, linked: true }
    expect(next.sounds.at(-1)).toEqual({ ...stored, start: ['b', 0] })
    expect(playedCut(next).sounds.at(-1)).toEqual({ ...stored, start: 30, source: video, inFrame: 30, speed: 1.5 })
    expect(() => editCut(next, { type: 'detachAudio', clip: 'b', nextId: 'again' })).toThrow('镜头已静音')
  })

  it('detaches the sound of a clip once, whatever else is linked to the clip', () => {
    const detach = (value: Cut, nextId: string) => editCut(value, { type: 'detachAudio', clip: 'c', nextId })
    const next = detach(cut(), 'c-audio')
    expect(next.sounds.at(-1)).toMatchObject({ id: 'c-audio', track: 'ambience', start: ['c', 0] })
    const loud = { ...next, clips: next.clips.map((clip) => ({ ...clip, volume: 1 })) }
    expect(() => detach(loud, 'again')).toThrow('镜头原声已分离')
  })

  it('detaches no sound without an unlocked track for it, nor from a still', () => {
    const initial = cut()
    const detach = (value: Cut) => editCut(value, { type: 'detachAudio', clip: 'a', nextId: 'a-audio' })
    expect(() => detach({ ...initial, locked: ['dialogue', 'ambience', 'effects', 'music'] })).toThrow('轨道已锁定')
    const still = { ...initial.clips[0]!, source: { ...video, kind: 'image' as const } }
    expect(() => detach({ ...initial, clips: [still, ...initial.clips.slice(1)] })).toThrow('镜头没有可分离原声')
  })

  it('lets a sound go as far into its file as its speed takes it', () => {
    const initial = cut()
    initial.sounds[0] = { ...initial.sounds[0]!, speed: 1.5 }
    const trim = (frames: number) => editCut(initial, { type: 'trimSound', sound: 'voice', frames }).sounds[0]
    // The file has 200 frames, of which 133 at this speed play 199.5.
    expect(trim(133)).toMatchObject({ frames: 133, speed: 1.5 })
    expect(() => trim(134)).toThrow('源素材余量不足')
    const other = { ...audio, asset: 'r'.repeat(64) + '.wav' }
    expect(editCut(initial, { type: 'replaceSound', sound: 'voice', source: other }).sounds[0]).toMatchObject({ frames: 200, speed: 1 })
  })

  it('takes along what stands on a clip that is moved', () => {
    const next = editCut(cut(), { type: 'moveClip', clip: 'c', to: 0 })
    expect(next.clips.map((clip) => clip.id)).toEqual(['c', 'a', 'b'])
    expect(starts(next)).toEqual({ voice: 0, caption: 0 })
  })
})
