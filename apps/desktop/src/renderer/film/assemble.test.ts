import { cutProblems, editCut } from '@picreation/kernel/shared/editCut'
import {
  emptyCut,
  fitsSource,
  pictureLength,
  playedCut,
  type Cut,
  type FilmClip,
  type FilmSource,
  type SoundClip,
} from '@picreation/kernel/shared/timeline'
import { expect, it } from 'vitest'
import { changeRate } from '@picreation/kernel/shared/assemble'
import { makePicture } from './assemble'

// A take of 121 frames at 24 frames per second, which is not a whole number of them at any other rate.
const take: FilmSource = { asset: 'a'.repeat(64) + '.mp4', kind: 'video', name: '渡轮', duration: 121 / 24 }
const wav: FilmSource = { asset: 'b'.repeat(64) + '.wav', kind: 'audio', name: '旁白', duration: 200 }
const clip = (id: string, inFrame = 0, frames = 121, speed = 1): FilmClip => ({
  ...{ id, name: id, source: take, inFrame, frames, speed, volume: 1 },
  ...{ fit: 'contain', transition: 'cut', transitionFrames: 0 },
})
const sound = { track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 } as const
const film = (clips: FilmClip[], sounds: SoundClip[]): Cut => ({ ...emptyCut('cut'), clips, sounds })

it('keeps the source time and animated masks, adjustment layers and titles in seconds across a rate change', () => {
  const edit: Cut = {
    ...film(
      [
        {
          ...clip('a', 6, 24),
          retime: {
            phase: 0.5,
            curve: [
              { frame: 0, speed: 0.5 },
              { frame: 12, speed: 1.5 },
            ],
          },
        },
      ],
      [],
    ),
    adjustments: [
      {
        id: 'l',
        name: 'glow',
        start: 5,
        frames: 12,
        effects: [
          {
            type: 'blur',
            amount: 1,
            mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.1, height: 0.1, keys: [{ frame: 4, x: 0.6, y: 0.4 }] },
          },
        ],
      },
    ],
    overlays: [{ ...clip('layer', 0, 24), start: 240, lane: 1, source: take }],
    chapters: [{ id: 'bell', kind: 'marker', name: '铃声', start: 240, frames: 1 }],
    captions: [{ id: 'title', start: 0, lane: 1, text: '海面', frames: 24, animation: { type: 'rise', frames: 8 } }],
  }
  const changed = changeRate(edit, 48)
  expect(changed.clips[0]).toMatchObject({
    inFrame: 13,
    retime: {
      curve: [
        { frame: 0, speed: 0.5 },
        { frame: 24, speed: 1.5 },
      ],
    },
  })
  expect(changed.adjustments?.[0]).toMatchObject({ start: 10, frames: 24, effects: [{ mask: { keys: [{ frame: 8, x: 0.6, y: 0.4 }] } }] })
  expect(changed.overlays?.[0]).toMatchObject({ start: 480, frames: 48 })
  expect(changed.chapters?.[0]).toMatchObject({ start: 480, frames: 2 })
  expect(changed.captions[0]?.animation?.frames).toBe(16)
})

it('coalesces spatial and tracking keys at the actual local clock and keeps last-frame words and markers visible', () => {
  const spatial = {
    pan: 0,
    distance: 0,
    keys: [
      { frame: 1, pan: -1, distance: 0 },
      { frame: 2, pan: 1, distance: 0.5 },
      { frame: 11, pan: 0, distance: 1 },
    ],
  }
  const cut: Cut = {
    ...film([{ ...clip('a', 0, 12), spatial }], [{ ...sound, id: 'own', start: ['a', 0, 'cut', 'own'], frames: 12, spatial }]),
    overlays: [{ ...clip('layer', 0, 11), start: 1, lane: 1, source: take, spatial: { ...spatial, keys: spatial.keys.slice(0, 2) } }],
    captions: [
      {
        id: 'cue',
        start: ['own', 2],
        frames: 8,
        lead: 2,
        trail: 2,
        soundId: 'own',
        text: '海风',
        timings: [
          { from: 0, to: 1, start: 1, end: 2 },
          { from: 1, to: 2, start: 11, end: 12 },
        ],
        positions: [
          { frame: 1, x: 0, y: 0 },
          { frame: 2, x: 0.5, y: 1 },
          { frame: 11, x: 1, y: 0 },
        ],
      },
    ],
    chapters: [
      { id: 'chapter', name: '序', kind: 'chapter', start: 0, frames: 12 },
      { id: 'mark', name: '末帧', kind: 'marker', start: 11, frames: 1 },
    ],
    templateLinks: [
      { id: 'receipt', source: 'other', sourceCut: 'other-cut', part: 'sound', offset: 6, stamp: 'a'.repeat(43), items: ['own'] },
    ],
  }
  const next = playedCut(changeRate(cut, 12))
  for (const item of [next.clips[0]!, next.sounds[0]!])
    expect(item.spatial?.keys).toEqual([
      { frame: 1, pan: 1, distance: 0.5 },
      { frame: 5, pan: 0, distance: 1 },
    ])
  expect(next.overlays![0]!.spatial!.keys).toEqual([
    { frame: 0, pan: -1, distance: 0 },
    { frame: 1, pan: 1, distance: 0.5 },
  ])
  expect(next.captions[0]).toMatchObject({
    frames: 6,
    positions: [
      { frame: 1, x: 0.5, y: 1 },
      { frame: 5, x: 1, y: 0 },
    ],
    timings: [
      { from: 0, to: 1, start: 1, end: 2 },
      { from: 1, to: 2, start: 5, end: 6 },
    ],
  })
  expect(next.chapters).toMatchObject([
    { start: 0, frames: 6 },
    { start: 5, frames: 1 },
  ])
  expect(next.templateLinks?.[0]?.offset).toBe(3)
})

it('takes a file into the cut to its last whole frame, where its length times the rate falls a hair short of that', () => {
  expect(makePicture(25, { ...take, duration: 1.16 }).frames).toBe(29)
})

it.each([25, 30, 60])('leaves a film of whole takes fit for export at %i frames per second, and back at 24', (fps) => {
  const ids = Array.from({ length: 20 }, (_, i) => `clip-${i}`)
  const own = ids.map((id): SoundClip => ({ ...sound, id: `own-${id}`, start: [id, 0, 'cut', 'own'], frames: 121, cutEnd: true }))
  const initial: Cut = {
    ...film(
      ids.map((id) => clip(id)),
      [
        ...own,
        { ...sound, id: 'voice', start: ['clip-18', 60], frames: 182, source: wav, inFrame: 0 },
        { ...sound, id: 'music', track: 'music', start: 0, frames: 2420, source: wav, inFrame: 0 },
      ],
    ),
    captions: own.map(({ id }) => ({ id: `said-${id}`, start: [id, 0], frames: 121, text: '船来了', soundId: id })),
  }
  const there = changeRate(initial, fps)
  for (const next of [there, changeRate(there, 24)]) {
    const { clips, sounds, captions } = playedCut(next)
    expect(cutProblems(playedCut(next))).toEqual([])
    expect(clips.filter((item) => !fitsSource(item, next.fps))).toEqual([])
    const windows = (items: { start: number; frames: number }[]) => items.map(({ start, frames }) => [start, start + frames])
    expect(windows(sounds.slice(0, 20))).toEqual(windows(clips))
    expect(windows(captions)).toEqual(windows(clips))
    expect(windows(sounds.slice(20)).map(([, end]) => end)).toEqual([pictureLength(next), pictureLength(next)])
  }
})

it.each([25, 30, 60])('leaves no gap where a clip and its sounds were split, at %i frames per second', (fps) => {
  const initial = film(
    [clip('first', 0, 13), clip('second', 10, 80)],
    [
      { ...sound, id: 'own', start: ['second', -6, 'cut', 'own'], frames: 80 },
      { ...sound, id: 'slam', start: ['second', 5, 'picture'], frames: 50, source: take, inFrame: 15 },
    ],
  )
  const { clips, sounds } = playedCut(changeRate(editCut(initial, { type: 'split', clip: 'second', at: 31, nextId: 'third' }), fps))
  const [, second, third] = clips
  const [own, own2, slam, slam2] = sounds
  for (const [before, after] of [
    [second!, third!],
    [own!, own2!],
    [slam!, slam2!],
  ] as const)
    expect([after.start, after.inFrame]).toEqual([before.start + before.frames, before.inFrame + before.frames])
  expect(slam!.inFrame - second!.inFrame).toBe(slam!.start - second!.start)
})

it.each([
  [25, 1.5],
  [30, 0.5],
  [60, 3],
])('keeps a linked sound in step with a picture at another speed: %i frames per second, speed %d', (fps, speed) => {
  // The clip goes on to the end of its file, so that it begins a little sooner in it at some rates.
  const frames = Math.floor(114 / speed)
  const initial = film(
    [clip('first', 0, 13), clip('second', 7, frames, speed)],
    [{ ...sound, id: 'slam', start: ['second', 4, 'picture'], frames: 10, source: take, inFrame: 7 + 4 * speed, speed }],
  )
  const { clips, sounds } = playedCut(changeRate(initial, fps))
  const [picture, slam] = [clips[1]!, sounds[0]!]
  expect(Math.abs(slam.inFrame - picture.inFrame - (slam.start - picture.start) * speed)).toBeLessThanOrEqual(0.5)
})

it('retimes an overlay and preserves independent motion and gain keys when their frames merge', () => {
  const keyframes = [
    { frame: 1, scale: 1.1 },
    { frame: 2, volume: 0.5 },
    { frame: 24, scale: 2 },
  ]
  const overlay = { ...clip('logo', 12, 48), source: take, start: 24, lane: 1, keyframes }
  const next = changeRate({ ...film([], []), overlays: [overlay] }, 12)
  expect(next.overlays).toMatchObject([
    {
      start: 12,
      inFrame: 6,
      frames: 24,
      keyframes: [
        { frame: 1, scale: 1.1, volume: 0.5 },
        { frame: 12, scale: 2 },
      ],
    },
  ])
})

it('keeps the ducked interval in real time independently of the music fader and its easing', () => {
  const master = {
    gain: 1.25,
    denoise: false,
    enhance: false,
    duck: [
      { frame: 12, volume: 0.3 },
      { frame: 24, volume: 1 },
    ],
  }
  const start = film(
    [],
    [
      {
        ...sound,
        track: 'music',
        start: 0,
        id: 'bed',
        frames: 72,
        source: wav,
        inFrame: 0,
        master,
        keyframes: [
          { frame: 2, volume: 0, ease: 'smooth' },
          { frame: 60, volume: 1 },
        ],
      },
    ],
  )
  const next = changeRate(start, 48)
  expect(next.sounds[0]!.master?.duck).toEqual([
    { frame: 24, volume: 0.3 },
    { frame: 48, volume: 1 },
  ])
  expect(changeRate(next, 24).sounds).toEqual(start.sounds)
})

it('keeps what a cut says of its sounds and captions besides their places', () => {
  const at = (n: number): Cut => ({
    ...film(
      [clip('first', 0, 24 * n), { ...clip('second', 0, 48 * n), volume: 0.6 }],
      [
        { ...sound, id: 'own', start: ['second', 0, 'cut', 'own'], frames: 48 * n, cutEnd: true },
        { ...sound, id: 'behind', start: ['second', 12 * n, 'apart'], frames: 24 * n, source: wav, inFrame: 4 * n },
      ],
    ),
    fps: 24 * n,
    captions: [
      { id: 'said', start: ['own', 12 * n], frames: 24 * n, lead: 6 * n, trail: 4 * n, text: '船来了', soundId: 'own' },
      { id: 'after', start: ['own', 48 * n], frames: 0, lead: -12 * n, trail: 36 * n, text: '到岸了', soundId: 'own' },
    ],
  })
  expect(changeRate(at(1), 60)).toEqual(at(2.5))
})

it('changes what stands on a clip that is left out as it would with the clip', () => {
  const initial = film(
    [clip('first', 10, 41), clip('second', 10, 36), clip('third')],
    [
      { ...sound, id: 'own', start: ['second', 0, 'cut', 'own'], frames: 36, cutEnd: true },
      { ...sound, id: 'voice', start: ['second', 20], frames: 60, source: wav, inFrame: 5 },
    ],
  )
  const without = editCut(initial, { type: 'exclude', clip: 'second' })
  const back = editCut(changeRate(without, 30), { type: 'exclude', clip: 'second', excluded: false })
  expect(playedCut(back)).toEqual(playedCut(editCut(changeRate(initial, 30), { type: 'exclude', clip: 'second', excluded: false })))
})
