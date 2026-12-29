import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { exportMedia } from '../shared/filmExport'
import { identity } from '../shared/motion'
import { emptyCut, filmLength, playedCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { partsOf, pictureOf, picturesOf } from './composite'

const width = 128
const height = 64
const fps = 10
const cut = { ...emptyCut('cut'), width, height, fps }

function clip(id: string, colour: string, draw = ''): FilmClip & { source: FilmSource } {
  const name = `color=${colour}:s=${width}x${height}:r=${fps}:d=6,format=rgba${draw}`
  return {
    id,
    name: id,
    source: { kind: 'image', asset: `${id.repeat(64)}.png`, name, width, height },
    frames: 12,
    inFrame: 0,
    speed: 1,
    fit: 'cover',
    transition: 'cut',
    transitionFrames: 0,
    volume: 0,
  }
}

/** The same range selection and partitioning as movie export and single-frame continuity checks, without codec losses. */
function draw(input: Cut, start = 0, end?: number) {
  const played = playedCut(input)
  const range = { start, end: end ?? filmLength(played) }
  const sources = picturesOf(played, exportMedia(played, range).pictures, range).map((picture) => ({
    ...picture,
    path: picture.clip.source!.name,
    alpha: picture.clip.source!.name.includes('@'),
    audio: false,
    mono: false,
    hd: false,
    pictureEnd: 0,
  }))
  const parts = partsOf(sources, range).map((part) => {
    const bytes = execFileSync('ffmpeg', [
      ...['-v', 'error', '-filter_complex_threads', '1'],
      ...part.read.flatMap(({ path }) => ['-f', 'lavfi', '-i', path]),
      ...['-filter_complex', pictureOf(part, played, {}, [], false), '-map', '[picture]', '-frames:v', String(part.frames)],
      ...['-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    ])
    expect(bytes).toHaveLength(part.frames * width * height * 3)
    return bytes
  })
  const output = parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  return (frame: number, x: number, y = height / 2) => {
    const offset = (((frame - start) * height + y) * width + x) * 3
    return Array.from(output.subarray(offset, offset + 3))
  }
}

function difference(pixel: number[], rgb: readonly number[]) {
  return Math.max(...rgb.map((expected, i) => Math.abs(pixel[i]! - expected)))
}

const black = [0, 0, 0]
const red = [255, 0, 0]
const blue = [0, 0, 255]
const white = [255, 255, 255]

describe.skipIf(!!spawnSync('ffmpeg', ['-version']).error)('FFmpeg programme composition', () => {
  it('moves and flips a cutout before the clip transform, retaining partial alpha over black even in a one-frame export', () => {
    const image = clip('a', 'white@0.5')
    image.transform = { ...identity, x: 0.125 }
    image.effects = [
      { type: 'mask', mask: { shape: 'rectangle', x: 0.25, y: 0.5, width: 0.25, height: 1, keys: [{ frame: 8, x: 0.75, y: 0.5 }] } },
      { type: 'flipX' },
    ]
    const timeline = { ...cut, clips: [image] }
    const full = draw(timeline)
    expect(difference(full(0, 120), [128, 128, 128])).toBeLessThan(10)
    expect(difference(full(0, 48), black)).toBeLessThan(10)
    expect(difference(full(8, 48), [128, 128, 128])).toBeLessThan(10)
    expect(difference(full(8, 24), black)).toBeLessThan(10)
    expect(difference(draw(timeline, 6, 7)(6, 72), full(6, 72))).toBeLessThan(10)
  })

  it('blends a short transformed overlay before overlapping adjustments and restores the unmodified picture at both ends', () => {
    const layer = { ...clip('b', 'blue@0.5'), start: 2, frames: 6, lane: 1, transform: { ...identity, x: 0.25, scale: 0.5 } }
    const flip = { type: 'flipX' } as const
    const timeline: Cut = {
      ...cut,
      clips: [clip('a', 'red')],
      overlays: [{ ...layer, blend: 'screen' }],
      adjustments: [
        { id: 'first', name: 'First', start: 3, frames: 4, effects: [flip] },
        { id: 'second', name: 'Second', start: 4, frames: 1, effects: [flip] },
        { id: 'off', name: 'Off', start: 1, frames: 10, effects: [flip], disabled: true },
      ],
    }
    const full = draw(timeline)
    const mixed = [255, 0, 128]
    for (const frame of [1, 8, 11]) expect(difference(full(frame, 96), red)).toBeLessThan(10)
    for (const frame of [2, 4, 7]) expect(difference(full(frame, 96), mixed)).toBeLessThan(10)
    for (const frame of [3, 5, 6]) {
      expect(difference(full(frame, 32), mixed)).toBeLessThan(10)
      expect(difference(full(frame, 96), red)).toBeLessThan(10)
      expect(difference(full(frame, 32, 6), red)).toBeLessThan(10)
    }
    const range = draw(timeline, 4, 8)
    for (const frame of [4, 5, 6, 7]) expect(difference(range(frame, 32), full(frame, 32))).toBeLessThan(10)
  })

  it('samples the moving adjustment mask in layer time rather than delivery time', () => {
    const image = clip('a', 'red', ',drawbox=x=64:w=64:h=64:c=blue:t=fill')
    const mask = { shape: 'rectangle' as const, x: 0.25, y: 0.5, width: 0.4, height: 1, keys: [{ frame: 4, x: 0.75, y: 0.5 }] }
    const timeline: Cut = {
      ...cut,
      clips: [image],
      adjustments: [{ id: 'a1', name: 'Move', start: 3, frames: 5, effects: [{ type: 'flipX', mask }] }],
    }
    const range = draw(timeline, 7, 9)
    expect(difference(range(7, 32), red)).toBeLessThan(10)
    expect(difference(range(7, 96), red)).toBeLessThan(10)
    expect(difference(range(8, 96), blue)).toBeLessThan(10)
  })

  function join(transition: FilmClip['transition'], a = clip('a', 'red'), b = clip('b', 'blue')) {
    const timeline = {
      ...cut,
      clips: [
        { ...a, frames: 4 },
        { ...b, transition, transitionFrames: 8 },
      ],
    }
    const full = draw(timeline)
    const single = draw(timeline, 8, 9)
    for (const x of [12, 32, 63, 64, 96]) expect(difference(single(8, x), full(8, x))).toBeLessThan(10)
    return { full, single }
  }

  const purple = [128, 0, 128]
  it.each([
    ['wipe', blue, red],
    ['flash', white, white],
    ['dissolve', purple, purple],
    ['push', red, blue],
    ['pull', blue, red],
  ] as const)('resumes the %s transition on a single preview frame', (transition, left, right) => {
    const { full } = join(transition)
    expect(difference(full(8, 32), left)).toBeLessThan(10)
    expect(difference(full(8, 96), right)).toBeLessThan(10)
  })

  it('blurs an edge most at the midpoint and restores it when the transition finishes', () => {
    const edge = ',drawbox=x=64:w=64:h=64:c=white:t=fill'
    const { full } = join('blur', clip('a', 'black', edge), clip('b', 'black', edge))
    expect(full(8, 63)[0]).toBeGreaterThan(30)
    expect(full(5, 63)[0]).toBeLessThan(full(8, 63)[0]! - 10)
    expect(full(8, 64)[0]).toBeLessThan(225)
    expect(difference(full(12, 63), black)).toBeLessThan(10)
  })

  it('zooms the incoming stripe towards its final position', () => {
    const stripe = ',drawbox=x=16:w=8:h=64:c=white:t=fill'
    const { full } = join('zoom', clip('a', 'black'), clip('b', 'black', stripe))
    expect(difference(full(8, 12), [128, 128, 128])).toBeLessThan(20)
    expect(difference(full(12, 12), black)).toBeLessThan(10)
    expect(difference(full(12, 20), white)).toBeLessThan(10)
  })

  it('cuts immediately at a matched frame without carrying over the previous picture', () => {
    const { full, single } = join('match')
    expect(difference(full(3, 32), red)).toBeLessThan(10)
    expect(difference(full(4, 32), blue)).toBeLessThan(10)
    expect(difference(single(8, 32), blue)).toBeLessThan(10)
  })

  it.each([
    ['wipe', [0, 0, 64], black],
    ['zoom', [0, 0, 48], [0, 0, 48]],
    ['blur', [0, 0, 48], [0, 0, 48]],
    ['flash', [24, 24, 48], [24, 24, 48]],
  ] as const)('clips the %s entrance to a translucent overlay without flashing its backing', (transition, left, right) => {
    const overlay = {
      ...clip('b', 'blue@0.5'),
      start: 2,
      frames: 9,
      lane: 1,
      transition,
      transitionFrames: 8,
      transform: { ...identity, x: 0.25, scale: 0.5, opacity: 0.5 },
    }
    const timeline = { ...cut, clips: [clip('a', 'black')], overlays: [overlay] }
    const full = draw(timeline)
    expect(difference(full(1, 80), black)).toBeLessThan(10)
    expect(difference(full(8, 32), black)).toBeLessThan(10)
    expect(difference(full(8, 80), left)).toBeLessThan(10)
    expect(difference(full(8, 112), right)).toBeLessThan(10)
    expect(difference(full(10, 80), [0, 0, 64])).toBeLessThan(10)
    expect(difference(full(11, 80), black)).toBeLessThan(10)
    expect(difference(draw(timeline, 8, 9)(8, 80), full(8, 80))).toBeLessThan(10)
  })

  it.each([1, 2])('holds the preceding composite through a %i-frame shot between dissolves, also in a sampled range', (frames) => {
    const timeline: Cut = {
      ...cut,
      clips: [
        { ...clip('a', 'red'), frames: 4 },
        { ...clip('b', 'blue'), frames, transition: 'dissolve', transitionFrames: frames },
        { ...clip('c', 'white'), transition: 'dissolve', transitionFrames: 4 },
      ],
    }
    const full = draw(timeline)
    const edge = 4 + frames
    const held = full(edge - 1, 64)
    expect(held[0]).toBeGreaterThan(100)
    expect(difference(full(edge, 64), held)).toBeLessThan(10)
    const single = draw(timeline, edge + 1, edge + 2)
    expect(difference(single(edge + 1, 64), full(edge + 1, 64))).toBeLessThan(10)
  })

  it.each([8, 16])('preserves the held picture through %i consecutive dissolves across parts and sampled frames', (count) => {
    const shot: FilmClip = { ...clip('b', 'blue'), frames: 1, transition: 'dissolve', transitionFrames: 1 }
    const timeline: Cut = {
      ...cut,
      clips: [
        { ...clip('a', 'red'), frames: 4 },
        ...Array.from({ length: count }, (_, i) => ({ ...shot, id: String(i) })),
        { ...clip('c', 'white'), transition: 'dissolve', transitionFrames: 4 },
      ],
    }
    const full = draw(timeline)
    const edge = 4 + count
    expect(difference(full(edge, 64), red)).toBeLessThan(10)
    expect(difference(full(edge + 2, 64), [255, 128, 128])).toBeLessThan(10)
    for (const frame of [edge, edge + 2]) {
      expect(difference(draw(timeline, frame, frame + 1)(frame, 64), full(frame, 64))).toBeLessThan(10)
    }
  })

  it('continues into spare footage instead of holding the previous dissolve when a video rolls on', () => {
    const video = clip('b', 'blue', ",drawbox=c=green:t=fill:enable='gte(n,2)'")
    video.source.kind = 'video'
    const timeline: Cut = {
      ...cut,
      clips: [
        { ...clip('a', 'red'), frames: 4 },
        { ...video, frames: 2, transition: 'dissolve', transitionFrames: 2 },
        { ...clip('c', 'white'), transition: 'dissolve', transitionFrames: 4 },
      ],
    }
    const full = draw(timeline)
    expect(difference(full(6, 64), [0, 128, 0])).toBeLessThan(10)
    expect(difference(draw(timeline, 6, 7)(6, 64), full(6, 64))).toBeLessThan(10)
  })

  it('keeps moving outgoing footage and the elapsed dissolve across bounded reverse reads', () => {
    const a = clip('a', 'black', ",drawbox=c=red:t=fill:enable='gte(n,4)'")
    const b = clip('b', 'blue')
    a.source.kind = 'video'
    b.source.kind = 'video'
    a.keyframes = [
      { frame: 0, opacity: 1 },
      { frame: 40, opacity: 0 },
    ]
    const timeline: Cut = {
      ...cut,
      clips: [
        { ...a, frames: 4 },
        { ...b, frames: 40, retime: { reverse: true }, transition: 'dissolve', transitionFrames: 40 },
      ],
    }
    const full = draw(timeline)
    expect(difference(full(3, 64), black)).toBeLessThan(10)
    // The source advances past frame three, but the trimmed opacity is held there.
    expect(difference(full(4, 64), [236, 0, 0])).toBeLessThan(10)
    for (const frame of [20, 35, 36, 43]) {
      const f = (frame - 4) / 40
      expect(difference(full(frame, 64), [236 * (1 - f), 0, 255 * f])).toBeLessThan(10)
    }
  })
})
