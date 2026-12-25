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
