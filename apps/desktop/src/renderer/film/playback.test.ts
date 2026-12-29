import { expect, it } from 'vitest'
import { playedCut, type Cut } from '@picreation/kernel/shared/timeline'
import { activeCaptions, activeSounds, activeVisuals, mediaVolume, previewLength, soundSourceTime, visualSource } from './playback'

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

it('dissolves over the outgoing video past its trim, without extending its sound or changing cut time', () => {
  const timeline = cut()
  expect(previewLength(timeline)).toBe(84)
  const layers = activeVisuals(timeline, 54)
  expect(layers.map((layer) => [layer.clip.id, layer.opacity, layer.volume])).toEqual([
    ['first', 0.5, 0],
    ['second', 0.5, 1],
  ])
  expect(visualSource(layers[0]!, 54, 24)).toEqual({ time: 120 / 24, held: false })
})

it('seeks pictures and independent sounds on the same reversed ramp, and holds a freeze at its in-point', () => {
  const timeline = cut()
  const picture = timeline.clips[0]!
  const sound = timeline.sounds[0]!
  const retime = {
    reverse: true,
    curve: [
      { frame: 0, speed: 0.5 },
      { frame: 48, speed: 1.5 },
    ],
  }
  picture.retime = sound.retime = retime
  const layer = activeVisuals(timeline, 23)[0]!
  expect(visualSource(layer, 23, 24)).toEqual({ time: (12 + 48 - 18) / 24, held: false })
  expect(soundSourceTime(sound, 35, 24)).toBe((24 + 48 - 18) / 24)
  picture.retime = { freeze: true }
  expect(visualSource(layer, 30, 24)).toEqual({ time: 0.5, held: true })
})

it.each([0, 24, 120])('holds a freeze at its in-point at frame %i without playing its detached sound', (frame) => {
  const value = stored()
  value.clips[0] = { ...value.clips[0]!, frames: 240, retime: { freeze: true } }
  value.sounds = [{ id: 'own', start: ['first', 0, 'cut', 'own'], frames: 240, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 }]
  const timeline = playedCut(value)
  expect(visualSource(activeVisuals(timeline, frame)[0]!, frame, 24)).toEqual({ time: 0.5, held: true })
  expect(activeSounds(timeline, frame)).toEqual([])
})

it('holds a short reversed video at the start of the clip, not the end', () => {
  const timeline = cut()
  const clip = timeline.clips[0]!
  clip.retime = { reverse: true }
  clip.source!.duration = 2
  const layer = activeVisuals(timeline, 0)[0]!
  expect(visualSource(layer, 0, 24)).toEqual({ time: 47 / 24, held: true })
  expect(visualSource(layer, 47, 24)).toEqual({ time: 0.5, held: false })
})

it('holds an outgoing video only after its spare frames have played at the clip speed', () => {
  const timeline = cut()
  timeline.clips[0]!.source!.duration = 116 / 24
  const outgoing = activeVisuals(timeline, 48)[0]!
  expect(visualSource(outgoing, 51, 24)).toEqual({ time: 114 / 24, held: false })
  expect(visualSource(outgoing, 52, 24)).toEqual({ time: 114 / 24, held: true })
})

it.each([
  ['push', -0.25, 0.75],
  ['pull', 0.25, -0.75],
] as const)('slides the adjoining pictures in the same direction for %s but not an overlay', (transition, out, incoming) => {
  const timeline = cut()
  timeline.clips[1]!.transition = transition
  const top = timeline.clips[0]!
  timeline.overlays = [{ ...top, source: top.source!, id: 'top', lane: 1, start: 50 }]
  expect(activeVisuals(timeline, 51).map(({ slide }) => slide)).toEqual([out, incoming, 0])
})

it('uses each overlay’s start for its motion, gain and transition even after the main picture ends', () => {
  const timeline = cut()
  const source = timeline.clips[0]!.source!
  timeline.overlays = [
    {
      ...timeline.clips[1]!,
      id: 'sign',
      lane: 1,
      source,
      start: 90,
      frames: 24,
      keyframes: [
        { frame: 0, x: -0.5, opacity: 0, volume: 0 },
        { frame: 12, x: 0.5, opacity: 1, volume: 3 },
      ],
    },
  ]
  expect(previewLength(timeline)).toBe(114)
  expect(activeVisuals(timeline, 84)).toEqual([])
  expect(activeVisuals(timeline, 96)).toMatchObject([
    { clip: { id: 'sign' }, opacity: 0.5, transform: { x: 0, opacity: 0.5 }, volume: 1.5 },
  ])
  expect(activeVisuals(timeline, 114)).toEqual([])
})

it('limits an overlay fade to half the picture and lets a dissolve use its full duration', () => {
  const timeline = cut()
  const first = timeline.clips[0]!
  const top = { ...first, source: first.source!, start: 48, lane: 1, id: 'title', frames: 12, transitionFrames: 12 }
  timeline.overlays = [
    { ...top, transition: 'fade' },
    { ...top, id: 'sign', lane: 2, transition: 'dissolve' },
  ]
  expect(
    activeVisuals(timeline, 54)
      .slice(-2)
      .map(({ opacity }) => opacity),
  ).toEqual([1, 0.5])
})

it('holds an outgoing picture at the decoder’s end when its asset has no stored duration', () => {
  const timeline = cut()
  delete timeline.clips[0]!.source!.duration
  expect(visualSource(activeVisuals(timeline, 54)[0]!, 54, 24, 116 / 24)).toEqual({ time: 114 / 24, held: true })
})

it('multiplies interpolated local sound gain by fades without dropping the opening silent frame', () => {
  const timeline = cut()
  timeline.sounds[0]!.keyframes = [
    { frame: 0, volume: 0 },
    { frame: 12, volume: 4 },
  ]
  expect(activeSounds(timeline, 12)[0]?.volume).toBe(0)
  expect(activeSounds(timeline, 18)[0]?.volume).toBe(1)
  expect(activeSounds(timeline, 54)[0]?.volume).toBe(2)
  expect(activeSounds(timeline, 60)).toEqual([])
})

it('multiplies automatic ducking by a hand-keyed fader and both overlapping fades on the local sound clock', () => {
  const timeline = cut()
  const sound = timeline.sounds[0]!
  sound.track = 'music'
  sound.fadeIn = sound.fadeOut = 48
  sound.keyframes = [
    { frame: 0, volume: 0 },
    { frame: 24, volume: 2 },
  ]
  sound.master = {
    gain: 3,
    denoise: false,
    enhance: false,
    duck: [
      { frame: 0, volume: 1 },
      { frame: 24, volume: 0.2 },
    ],
  }
  // MonitorAudio applies the separate master gain once, after this per-frame value.
  expect(activeSounds(timeline, 24)[0]!.volume).toBeCloseTo(1 * 0.6 * 0.25 * 0.75)
  expect(activeSounds(timeline, 36)[0]!.volume).toBeCloseTo(2 * 0.2 * 0.5 * 0.5)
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
  expect(activeCaptions(timeline, 24).map(({ text }) => text)).toEqual(['潮水正在上涨'])
  expect(activeCaptions({ ...timeline, muted: ['captions'] }, 24)).toEqual([])
  expect(activeCaptions({ ...timeline, solo: ['dialogue'] }, 24)).toEqual(activeCaptions(timeline, 24))
})

it.each([
  { phase: 0, at: 1 },
  { phase: 0.5, at: 0 },
])('keeps the picture and its detached audio in sync at half speed with a $phase-frame phase', ({ phase, at }) => {
  const value = stored()
  value.clips[0] = { ...value.clips[0]!, inFrame: 6, speed: 0.5, ...(phase && { retime: { phase } }) }
  value.sounds = [{ id: 'voice', start: ['first', at, 'cut', 'own'], frames: 24, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 }]
  const timeline = playedCut(value)
  expect(visualSource(activeVisuals(timeline, at)[0]!, at, 24).time).toBe(6.5 / 24)
  expect(soundSourceTime(timeline.sounds[0]!, at, 24)).toBe(6.5 / 24)
})

it('keeps cut duration free of excluded clips and clamps browser gain without changing export gain', () => {
  const { clips } = stored()
  const timeline = playedCut({ ...stored(), clips: [...clips, { ...clips[1]!, id: 'excluded', excluded: true, frames: 120 }] })
  expect(previewLength(timeline)).toBe(84)
  expect(mediaVolume(2.5)).toBe(1)
  expect(mediaVolume(-1)).toBe(0)
  expect(activeSounds({ ...timeline, sounds: [{ ...timeline.sounds[0]!, volume: 2.5 }] }, 18)[0]?.volume).toBe(1.25)
})
