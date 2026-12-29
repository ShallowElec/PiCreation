import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { maskAt, type Mask } from '../shared/effects'
import { readFilm } from '../shared/film'
import type { Box } from '../shared/finish'
import type { FollowMotionOp } from '../shared/followMotion'
import { NOTHING_OFFERED } from '../shared/image'
import { identity, motionAt } from '../shared/motion'
import { positionAt } from '../shared/textAnimation'
import { cutSchema, emptyCut, playedCut, type Cut, type FilmClip, type PlayedClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { fittedBox, followBox, followMotion, monitorPoint, sourceBox } from './followMotion'
import type { ProductionInput } from './productionInput'

const processes = localProcesses(() => {})
afterAll(() => processes.close())
const video = { name: 'Moving square', asset: `${'a'.repeat(64)}.mp4`, kind: 'video' } as const
const still = { name: 'Sticker', asset: `${'b'.repeat(64)}.png`, kind: 'image' } as const
const base: FilmClip = {
  id: 'head',
  source: still,
  name: 'Head',
  frames: 5,
  inFrame: 0,
  speed: 1,
  fit: 'contain',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
}
const mask: Mask = {
  shape: 'ellipse',
  x: 0.5,
  y: 0.6,
  width: 0.2,
  height: 0.11,
  feather: 0.2,
  invert: true,
  keys: [{ frame: 3, x: 0.1, y: 0.2 }],
}
function job(dir = tmpdir()): ProductionInput {
  const subject: FilmClip = {
    ...base,
    id: 'subject',
    source: video,
    frames: 8,
    inFrame: 3,
    speed: 2,
    transform: { ...identity, rotation: 90, scale: 1.2, y: 0.08 },
    keyframes: [
      { frame: 0, x: 0.04, volume: 1 },
      { frame: 7, x: 0.11, volume: 0.3 },
    ],
    effects: [
      { type: 'blur', amount: 0.3 },
      { type: 'mosaic', amount: 0.8, mask },
    ],
  }
  const cut: Cut = {
    ...emptyCut('cut'),
    width: 96,
    height: 96,
    fps: 12,
    clips: [base, subject],
    overlays: [
      {
        ...base,
        id: 'sticker',
        source: still,
        start: 2,
        lane: 1,
        frames: 14,
        keyframes: [
          { frame: 0, x: -0.2, y: 0.12, scale: 0.2, opacity: 0.7, rotation: 10, volume: 0.1, ease: 'smooth' },
          { frame: 7, x: 0.1, y: -0.1, volume: 0.9, ease: 'out', curves: { volume: ['in', 0.15, 0.9] } },
          { frame: 13, x: -0.15, y: 0.1, scale: 0.4, opacity: 1, rotation: 140, volume: 0.5 },
        ],
      },
    ],
    sounds: [{ id: 'voice', start: ['subject', 0, 'cut', 'own'], frames: 8, track: 'dialogue', volume: 0.7, fadeIn: 0, fadeOut: 0 }],
    captions: [
      {
        id: 'text',
        start: ['voice', 1],
        soundId: 'voice',
        frames: 6,
        lead: 1,
        trail: 1,
        text: '追',
        style: { x: 18, size: 5 },
        timings: [{ from: 0, to: 1, start: 1, end: 7 }],
        animation: { type: 'highlight' },
      },
    ],
  }
  const doc = { nodes: {}, edges: {} }
  const { film } = readFilm(doc.nodes)
  const unexpected = () => {
    throw new Error('Tracking must not submit or publish media')
  }
  return {
    doc,
    film,
    episode: film.episodes[0]!,
    offering: NOTHING_OFFERED,
    cut,
    dir,
    models: dir,
    local: true,
    signal: new AbortController().signal,
    media: () => [],
    newId: unexpected,
    progress: () => {},
    put: unexpected,
    deliver: unexpected,
    resolve: async (asset) => (asset === video.asset ? join(dir, asset) : undefined),
    runtime: async () => ({ process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
    room: async () => {},
  }
}

// The square's centre on the fourth local frame, after contain, the 90° turn and the animated pan.
const selection = { type: 'followMotion', id: 'subject', frame: 9, box: [0.4725, 0.315, 0.6125, 0.495] as Box } as const
const caption = { ...selection, action: 'caption', target: 'text' } as const
const sticker = { ...selection, action: 'sticker', target: 'sticker' } as const
const effect = { ...selection, action: 'effect', index: 1 } as const

it.each<[string, FollowMotionOp, (cut: Cut) => void, RegExp]>([
  ['locked caption', caption, (cut) => cut.locked.push('captions'), /解锁/],
  ['protected sticker', sticker, (cut) => (cut.overlays![0]!.protected = true), /保护/],
  ['protected effect', effect, (cut) => (cut.clips[1]!.protected = true), /保护/],
  ['non-overlapping target', sticker, (cut) => (cut.overlays![0]!.start = 13), /重叠/],
  ['out-of-shot frame', { ...effect, frame: 4 }, () => {}, /片段内/],
])('refuses a %s before opening the source', async (_name, op, setup, reason) => {
  const input = job()
  setup(input.cut)
  input.resolve = async () => {
    throw new Error('Unexpected read')
  }
  await expect(followMotion(input, op)).rejects.toThrow(reason)
})

it('maps a rotated, flipped monitor point through the selected local pose and panned crop into the original file', () => {
  const cut = { ...job().cut, width: 160, height: 120 }
  const clip: PlayedClip = {
    ...base,
    start: 12,
    fit: 'cover',
    zoom: 2,
    panX: 1,
    panY: -1,
    effects: [{ type: 'flipX' }],
    keyframes: [
      { frame: 0, x: 0.2 },
      { frame: 4, x: 0.05, y: -0.1, rotation: 90, scale: 1.2 },
    ],
  }
  const fitted = fittedBox(cut, clip, [0.325, 0.8, 0.325, 0.8], 16)
  const [x, y] = sourceBox(cut, clip, fitted, 2)
  expect(x).toBeCloseTo(0.75)
  expect(y).toBeCloseTo(0.375)
  const monitor = monitorPoint(cut, clip, { frame: 4, x: 0.25, y: 0.75 })
  expect(monitor.x).toBeCloseTo(0.325)
  expect(monitor.y).toBeCloseTo(0.8)
})

const missing = (command: string) => !!spawnSync(command, ['-version']).error
describe.skipIf(missing('ffmpeg') || missing('ffprobe'))('local subject tracking', () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-follow-'))
    const videoFilter =
      "color=black:s=192x96:r=12:d=3[bg];color=white:s=16x12:r=12:d=3[fg];[bg][fg]overlay=x=12+4*n:y=24+2*n:enable='lt(n,21)'"
    const output = await processes.run({
      name: 'FFmpeg',
      command: 'ffmpeg',
      args: ['-v', 'error', '-f', 'lavfi', '-i', videoFilter, '-c:v', 'mpeg4', join(dir, video.asset)],
    })
    expect(output.code, output.tail.join('\n')).toBe(0)
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it('tracks both ways through a rotated, retimed shot while retaining linked dialogue, word times and style', async () => {
    const input = job(dir)
    const result = await followMotion(input, { ...caption, offsetY: -0.06 })
    const cut = cutSchema.parse(result.cut)
    expect(result.points[0]).toMatchObject({ item: 'text', frame: 5, end: 13 })
    expect(cut.sounds).toEqual(input.cut.sounds)
    expect(cut.clips).toEqual(input.cut.clips)
    expect(cut.captions[0]).toMatchObject(input.cut.captions[0]!)
    expect(input.cut.captions[0]!.positions).toBeUndefined()
    const cue = playedCut(cut).captions[0]!
    for (const frame of [0, 4, 7]) {
      const at = positionAt(cue.positions!, frame)
      expect(Math.abs(at.x - (0.6025 - 0.015 * frame))).toBeLessThan(0.015)
      expect(Math.abs(at.y - (0.145 + 0.05 * frame))).toBeLessThan(0.015)
    }
  })

  it('keeps the hidden head of an already animated cue when the linked sound clips its first words', async () => {
    const input = job(dir)
    const cue = input.cut.captions[0]!
    cue.start = ['voice', -2]
    cue.positions = [
      { frame: 0, x: 0.1, y: 0.2 },
      { frame: 7, x: 0.8, y: 0.55 },
    ]
    const result = await followMotion(input, caption)
    const cut = cutSchema.parse(result.cut)
    const stored = cut.captions[0]!.positions!
    const shown = playedCut(cut).captions[0]!
    expect(shown.start).toBe(4)
    expect(positionAt(stored, 2).x).toBeCloseTo(0.3)
    expect(positionAt(shown.positions!, 0).x).toBeCloseTo(0.3)
    expect(positionAt(shown.positions!, 5).x).toBeCloseTo(0.5425)
  })

  it('replaces only the overlapping sticker position, preserving eased animation and gain even on shared keys', async () => {
    const input = job(dir)
    const before = input.cut.overlays![0]!
    const result = await followMotion(input, sticker)
    const after = cutSchema.parse(result.cut).overlays![0]!
    for (let i = 0; i < before.frames; i++) {
      const a = motionAt(before, i),
        b = motionAt(after, i)
      for (const channel of ['volume', 'opacity', 'rotation', 'scale'] as const) expect(b[channel]).toBeCloseTo(a[channel], 8)
      const local = i - 3
      const follows = local >= 0 && local <= 7
      const expected = follows ? { x: 0.1025 - 0.015 * local, y: -0.295 + 0.05 * local } : a
      expect(Math.abs(b.x - expected.x)).toBeLessThan(follows ? 0.015 : 1e-8)
      expect(Math.abs(b.y - expected.y)).toBeLessThan(follows ? 0.015 : 1e-8)
    }
  })

  it.each([0, 1])(
    'sets a pre-transform path on effect %i without replacing an existing mask shape or detached voice keys',
    async (index) => {
      const input = job(dir)
      const result = await followMotion(input, { ...effect, index })
      const subject = cutSchema.parse(result.cut).clips[1]!
      expect(subject.keyframes).toEqual(input.cut.clips[1]!.keyframes)
      expect(subject.effects![1 - index]).toEqual(input.cut.clips[1]!.effects![1 - index])
      const region = subject.effects![index]!.mask!
      expect(region).toMatchObject(
        index ? { shape: 'ellipse', width: mask.width, feather: mask.feather, invert: true } : { shape: 'rectangle' },
      )
      for (const frame of [0, 4, 7]) {
        const at = maskAt(region, frame)
        expect(Math.abs(at.x - (36 + 8 * frame) / 192)).toBeLessThan(0.015)
        expect(Math.abs(at.y - (86 + 4 * frame) / 192)).toBeLessThan(0.015)
      }
    },
  )

  it('keeps the selected frame and both ends when sampling a long slow-motion source for patching', async () => {
    const input = job(dir)
    const subject = input.cut.clips[1]!
    subject.frames = 80
    subject.speed = 0.1
    const keys = await followBox(input, 'subject', [0.18, 0.424, 0.32, 0.534], 42)
    expect(keys.length).toBeLessThanOrEqual(64)
    expect(keys[0]!.frame).toBe(0)
    expect(keys.at(-1)!.frame).toBe(79)
    expect(keys.find(({ frame }) => frame === 37)?.x).toBeCloseTo(0.25)
    expect(keys.at(-1)!.x - keys[0]!.x).toBeGreaterThan(0.1)
  })

  it.each(['flat', 'lost'])('leaves old keys untouched and reports where confidence failed for a %s subject', async (condition) => {
    const input = job(dir)
    const box: Box = condition === 'flat' ? [0.75, 0.7, 0.85, 0.8] : selection.box
    input.cut.clips[1]!.frames = 13
    const result = await followMotion(input, { ...effect, box })
    expect(result.cut).toBeUndefined()
    expect(result.notices.join('')).toMatch(condition === 'flat' ? /对比度/ : /可靠跟踪/)
    expect(result.points[0]!.frame).toBeGreaterThanOrEqual(selection.frame)
    expect(input.cut.clips[1]!.effects![1]!.mask!.keys).toEqual([{ frame: 3, x: 0.1, y: 0.2 }])
  })
})
