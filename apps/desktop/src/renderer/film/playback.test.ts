import { expect, it } from 'vitest'
import { playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import {
  activeCaptions,
  activeSounds,
  activeVisuals,
  mediaVolume,
  previewLength,
  shotToShow,
  soundSourceTime,
  visualSourceTime,
} from './playback'

const asset = (extension: string) => `${'a'.repeat(64)}.${extension}`
const stored = (): Cut => ({
  id: 'cut',
  name: '剪辑',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    {
      id: 'first',
      name: '第一镜',
      source: { asset: asset('mp4'), kind: 'video', duration: 10, name: '第一镜' },
      inFrame: 12,
      frames: 48,
      speed: 2,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 0.5,
    },
    {
      id: 'second',
      name: '第二镜',
      source: { asset: asset('png'), kind: 'image', name: '第二镜' },
      inFrame: 0,
      frames: 36,
      speed: 1,
      fit: 'contain',
      transition: 'dissolve',
      transitionFrames: 12,
      volume: 1,
    },
  ],
  sounds: [
    {
      id: 'voice',
      start: 12,
      frames: 48,
      track: 'dialogue',
      source: { asset: asset('wav'), kind: 'audio', duration: 10, name: '录音' },
      inFrame: 24,
      volume: 0.8,
      fadeIn: 12,
      fadeOut: 12,
    },
  ],
  captions: [{ id: 'caption', start: 24, frames: 18, text: '潮水正在上涨', soundId: 'voice' }],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
})
const cut = () => playedCut(stored())

it('keeps picture length while dissolving the next clip over the previous clip final frame', () => {
  const timeline = cut()
  expect(previewLength(timeline)).toBe(84)
  const layers = activeVisuals(timeline, 54)
  expect(layers.map((layer) => [layer.clip.id, layer.opacity, layer.frozen])).toEqual([
    ['first', 0.5, true],
    ['second', 0.5, false],
  ])
  expect(visualSourceTime(layers[0]!, 54, 24, true)).toBe(106 / 24)
})

it('uses the configured dip-to-black length at the first and later cuts', () => {
  const timeline = cut()
  timeline.clips[0] = { ...timeline.clips[0]!, transition: 'fade', transitionFrames: 12 }
  timeline.clips[1] = { ...timeline.clips[1]!, transition: 'fade', transitionFrames: 12 }
  expect(activeVisuals(timeline, 0)[0]?.opacity).toBe(0)
  expect(activeVisuals(timeline, 6)[0]?.opacity).toBe(0.5)
  expect(activeVisuals(timeline, 42)[0]?.opacity).toBe(0.5)
  expect(activeVisuals(timeline, 48)[0]?.opacity).toBe(0)
})

it('mixes only audible sounds with fade gain and keeps captions in absolute timeline time', () => {
  const timeline = cut()
  expect(activeSounds(timeline, 18)).toEqual([{ sound: timeline.sounds[0], volume: 0.4 }])
  expect(soundSourceTime(timeline.sounds[0]!, 18, 24)).toBe(1.25)
  expect(soundSourceTime({ ...timeline.sounds[0]!, speed: 2 }, 18, 24)).toBe(1.5)
  expect(activeCaptions(timeline, 24)).toEqual(['潮水正在上涨'])
  expect(activeCaptions({ ...timeline, muted: ['captions'] }, 24)).toEqual([])
  expect(activeCaptions({ ...timeline, solo: ['dialogue'] }, 24)).toEqual(activeCaptions(timeline, 24))
})

it('keeps cut duration free of excluded clips and clamps browser gain without changing export gain', () => {
  const { clips } = stored()
  const timeline = playedCut({ ...stored(), clips: [...clips, { ...clips[1]!, id: 'excluded', excluded: true, frames: 120 }] })
  expect(previewLength(timeline)).toBe(84)
  expect(mediaVolume(2.5)).toBe(1)
  expect(mediaVolume(-1)).toBe(0)
  expect(activeSounds({ ...timeline, sounds: [{ ...timeline.sounds[0]!, volume: 2.5 }] }, 18)[0]?.volume).toBe(1.25)
})

it.each<[string, string | null | undefined, number, string | undefined, string | null]>([
  ['the shot the page was opened at, not cut in yet, while nobody moved the playhead', 's9', 0, undefined, 's9'],
  ['none where the page was opened at none, as from a reference card', null, 0, undefined, null],
  ['the shot under the playhead of an episode opened on the page', undefined, 0, undefined, 's1'],
  ['the shot under a playhead that moved', 's9', 24, undefined, 's1'],
  ['the shot of the chosen clip', 's9', 0, 's3', 's3'],
])('hands on %s', (_, asked, frame, chosen, shot) => {
  const clip = (shotId: string) => ({ ...cut().clips[0]!, shotId })
  expect(shotToShow({ shot: asked, frame: 0 }, frame, chosen ? clip(chosen) : undefined, clip('s1'))).toBe(shot)
})
