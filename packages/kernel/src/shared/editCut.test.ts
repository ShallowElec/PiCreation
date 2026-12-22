import { describe, expect, it } from 'vitest'
import { cutProblems, editCut, pictureEnd, planClipRanges, type EditAction } from './editCut'
import type { Cut, FilmSource } from './timeline'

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
      start: 55,
      frames: 58,
      track: 'dialogue',
      source: audio,
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      linkedClip: 'c',
      transcript: '船快到岸的时候',
    },
  ],
  captions: [{ id: 'caption', start: 55, frames: 58, text: '船快到岸的时候', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: ['captions', 'dialogue', 'effects'],
})

describe('editCut', () => {
  it('plans contiguous visible ranges and gives excluded clips no hidden duration', () => {
    const initial = cut()
    expect(planClipRanges(initial)).toEqual([
      { id: 'a', start: 0, end: 30, excluded: false },
      { id: 'b', start: 30, end: 55, excluded: false },
      { id: 'c', start: 55, end: 100, excluded: false },
    ])
    expect(planClipRanges(editCut(initial, { type: 'exclude', clip: 'b', excluded: true }))).toEqual([
      { id: 'a', start: 0, end: 30, excluded: false },
      { id: 'b', start: 30, end: 30, excluded: true },
      { id: 'c', start: 30, end: 75, excluded: false },
    ])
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
    expect(next.sounds[0]?.start).toBe(30)
    expect(next.captions[0]?.start).toBe(30)
    expect(pictureEnd(next)).toBe(75)
  })

  it('leaves unsynchronised tracks in place and refuses to move a locked synchronised track', () => {
    const initial = {
      ...cut(),
      sounds: [...cut().sounds, { ...cut().sounds[0]!, id: 'music', track: 'music' as const, start: 60, linkedClip: undefined }],
      muted: ['music' as const],
      solo: ['dialogue' as const],
    }
    const next = editCut(initial, { type: 'rippleDelete', clip: 'b' })
    expect(next.sounds.map(({ id, start }) => [id, start])).toEqual([
      ['voice', 30],
      ['music', 60],
    ])
    expect(next.muted).toEqual(['music'])
    expect(next.solo).toEqual(['dialogue'])
    expect(() => editCut({ ...initial, locked: ['dialogue' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
  })

  it('checks every moved linked track and captions before a ripple edit', () => {
    const initial = {
      ...cut(),
      sounds: [...cut().sounds, { ...cut().sounds[0]!, id: 'click', track: 'effects' as const, start: 70, linkedClip: 'c' }],
    }
    const next = editCut(initial, { type: 'rippleDelete', clip: 'b' })
    expect(next.sounds.map(({ id, start }) => [id, start])).toEqual([
      ['voice', 30],
      ['click', 45],
    ])
    expect(() => editCut({ ...initial, locked: ['effects' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
    expect(() => editCut({ ...initial, locked: ['captions' as const] }, { type: 'rippleDelete', clip: 'b' })).toThrow('轨道已锁定')
  })

  it('keeps linked media visible at the deletion point instead of silently deleting it', () => {
    const initial = {
      ...cut(),
      sounds: [...cut().sounds, { ...cut().sounds[0]!, id: 'b-voice', start: 35, frames: 12, linkedClip: 'b' }],
      captions: [...cut().captions, { id: 'b-caption', start: 35, frames: 12, text: '留在切点', soundId: 'b-voice' }],
    }
    const next = editCut(initial, { type: 'rippleDelete', clip: 'b' })
    expect(next.sounds.find((sound) => sound.id === 'b-voice')?.start).toBe(30)
    expect(next.captions.find((caption) => caption.id === 'b-caption')?.start).toBe(30)
  })

  it('does not silently truncate overflow and offers explicit fixes', () => {
    const initial = cut()
    expect(cutProblems(initial)).toEqual([
      { kind: 'audio-overflow', id: 'voice', end: 113, pictureEnd: 100 },
      { kind: 'caption-overflow', id: 'caption', end: 113, pictureEnd: 100 },
    ])
    const moved = editCut(initial, { type: 'fixOverflow', sound: 'voice', fix: 'moveEarlier' })
    expect(moved.sounds[0]?.start).toBe(42)
    expect(moved.sounds[0]?.frames).toBe(58)
    expect(moved.captions[0]?.start).toBe(42)
    const extended = editCut(initial, { type: 'fixOverflow', sound: 'voice', fix: 'extendPicture' })
    expect(extended.clips.at(-1)?.frames).toBe(58)
    expect(pictureEnd(extended)).toBe(113)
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
    expect(pictureEnd(slid)).toBe(pictureEnd(initial))
    expect(slid.sounds).toEqual(initial.sounds)
    expect(rolled.captions).toEqual(initial.captions)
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
    expect(sound.sounds[0]).toMatchObject({ start: 30, inFrame: 3 })
    const caption = editCut(sound, { type: 'trimCaption', caption: 'caption', start: 31, frames: 12 })
    expect(caption.captions[0]).toMatchObject({ start: 31, frames: 12 })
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
    expect(next.captions.map(({ id, start }) => [id, start])).toEqual([
      ['caption', 35],
      ['other', 60],
    ])

    const unsynchronised = editCut({ ...initial, sync: ['dialogue' as const] }, { type: 'moveSound', sound: 'voice', start: 30 })
    expect(unsynchronised.captions[0]?.start).toBe(60)
  })

  it('marks linked captions only when a sound edit changes its content or trim', () => {
    const moved = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 30 })
    expect(moved.captions[0]).toMatchObject({ start: 30 })
    expect(moved.captions[0]?.review).toBeUndefined()

    const sourceChanged = editCut(cut(), { type: 'moveSound', sound: 'voice', start: 55, inFrame: 3 })
    expect(sourceChanged.captions[0]).toMatchObject({ start: 55, review: true })
  })

  it('marks linked captions for review when a sound trim no longer covers them', () => {
    const initial = {
      ...cut(),
      captions: [
        { ...cut().captions[0]!, text: '保留原文' },
        { id: 'other', start: 55, frames: 58, text: '不关联声音' },
      ],
    }
    const next = editCut(initial, { type: 'trimSound', sound: 'voice', frames: 12 })
    expect(next.captions).toEqual([{ ...initial.captions[0]!, review: true }, initial.captions[1]])
  })

  it('replaces a sound with its real source length while preserving linked subtitle text for review', () => {
    const initial = { ...cut(), sync: ['dialogue' as const] }
    const replacement: FilmSource = { asset: 'r'.repeat(64) + '.wav', kind: 'audio', duration: 6, name: '新配音' }
    const next = editCut(initial, { type: 'replaceSound', sound: 'voice', source: replacement })
    expect(next.sounds[0]).toMatchObject({
      id: 'voice',
      source: replacement,
      track: 'dialogue',
      start: 55,
      inFrame: 0,
      frames: 60,
      volume: 1,
    })
    expect(next.captions[0]).toEqual({ ...initial.captions[0]!, review: true })
    expect(cutProblems(next)).toContainEqual({ kind: 'audio-overflow', id: 'voice', end: 115, pictureEnd: 100 })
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
      sound: { ...initial.sounds[0]!, id: 'waves', track: 'ambience', start: 0, frames: 20, linkedClip: undefined },
    })
    const trimmed = editCut(withSound, { type: 'trimSound', sound: 'waves', start: 3, inFrame: 2, frames: 12 })
    const withCaption = editCut(trimmed, {
      type: 'addCaption',
      caption: { id: 'subtitle-2', start: 3, frames: 12, text: '海浪声' },
    })
    expect(withCaption.sounds.find((sound) => sound.id === 'waves')).toMatchObject({ start: 3, inFrame: 2, frames: 12 })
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
    expect(next.sounds[0]?.start).toBe(65)
    expect(next.captions[0]?.start).toBe(65)
    expect(pictureEnd(next)).toBe(110)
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
    expect(next.sounds.at(-1)).toEqual({
      id: 'b-audio',
      source: video,
      track: 'dialogue',
      start: 30,
      inFrame: 30,
      frames: 25,
      speed: 1.5,
      volume: 0.6,
      fadeIn: 0,
      fadeOut: 0,
      linkedClip: 'b',
    })
    expect(() => editCut(next, { type: 'detachAudio', clip: 'b', nextId: 'again' })).toThrow('镜头已静音')
  })

  it('detaches the sound of a clip once, whatever else is linked to the clip', () => {
    const detach = (value: Cut, nextId: string) => editCut(value, { type: 'detachAudio', clip: 'c', nextId })
    const next = detach(cut(), 'c-audio')
    expect(next.sounds.at(-1)).toMatchObject({ id: 'c-audio', track: 'ambience', linkedClip: 'c' })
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

  it('moves a clip without changing its linked media or changing a locked sequence', () => {
    const next = editCut(cut(), { type: 'moveClip', clip: 'c', to: 0 })
    expect(next.clips.map((clip) => clip.id)).toEqual(['c', 'a', 'b'])
    expect(next.sounds[0]).toEqual(cut().sounds[0])
  })

  it('excludes a clip and restores it by rippling only synchronised media', () => {
    const initial = cut()
    const excluded = editCut(initial, { type: 'exclude', clip: 'b', excluded: true })
    expect(pictureEnd(excluded)).toBe(75)
    expect(excluded.sounds[0]?.start).toBe(30)
    const restored = editCut(excluded, { type: 'exclude', clip: 'b', excluded: false })
    expect(pictureEnd(restored)).toBe(100)
    expect(restored.sounds[0]?.start).toBe(55)
  })
})
