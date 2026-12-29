import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { neutralGrade } from '../shared/finish'
import { setKey, sliceKeys } from '../shared/motion'
import { emptyCut, playedCut, type FilmClip, type Overlay } from '../shared/timeline'
import { gainFilter, partsOf, pictureOf, picturesOf } from './composite'

const source = { kind: 'image', name: 'A', asset: 'a'.repeat(64) + '.png' } as const
const clip: FilmClip = {
  id: 'a',
  name: 'A',
  source,
  frames: 9,
  inFrame: 0,
  speed: 1,
  fit: 'contain',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
}
const fps = 8
const width = 96
const height = 48

/** Send synthetic source pixels through the export graph, avoiding codec loss when comparing with the preview. */
function render(main: FilmClip, colour: string, layer?: { overlay: Overlay; colour: string }) {
  const cut = playedCut({ ...emptyCut('cut'), width, height, fps, clips: [main], overlays: layer ? [layer.overlay] : [] })
  const range = { start: 0, end: main.frames }
  const inputs = picturesOf(cut, [...cut.clips, ...cut.overlays!], range).map((picture) => ({
    ...picture,
    path: picture.lane ? layer!.colour : colour,
    alpha: !!picture.lane,
    audio: false,
    mono: false,
    hd: false,
    pictureEnd: 0,
  }))
  const part = partsOf(inputs, range)[0]!
  const bytes = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-filter_complex_threads',
    '1',
    ...part.read.flatMap(({ path }) => ['-f', 'lavfi', '-i', `color=c=${path}:r=${fps}:d=1,format=rgba`]),
    '-filter_complex',
    pictureOf(part, cut, {}, [], false),
    '-map',
    '[picture]',
    '-frames:v',
    String(part.frames),
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    '-',
  ])
  return (frame: number, x: number, y: number) => {
    const offset = ((frame * height + y) * width + x) * 3
    return Array.from(bytes.subarray(offset, offset + 3))
  }
}

describe.skipIf(!!spawnSync('ffmpeg', ['-version']).error)('FFmpeg finishing', () => {
  it('grades both sources before padding and blends the layer with its original alpha', () => {
    const main = { ...clip, grade: { ...neutralGrade, exposure: 1, contrast: 0.5 } }
    const layer = { ...clip, source, id: 'b', start: 0, lane: 1, grade: { ...neutralGrade, contrast: 0.5, saturation: 0 } }
    const rgb = render(main, '0x406080:s=48x48', { overlay: layer, colour: '0x20a040@0.5:s=96x16' })
    const near = (x: number, y: number, expected: number[]) => {
      const pixel = rgb(0, x, y)
      for (const [i, value] of expected.entries()) expect(Math.abs(pixel[i]! - value)).toBeLessThan(6)
    }
    near(8, 6, [0, 0, 0])
    near(48, 6, [128, 160, 192])
    near(8, 24, [63, 63, 63])
    near(48, 24, [128, 143, 159])
  })

  it('reveals the backing when a pan eases ahead of its zoom between two fully covered frames', () => {
    const keys = [
      { frame: 0, scale: 1 },
      { frame: 8, scale: 2, x: 0.5 },
    ]
    const zoom = setKey(keys, 0, { scale: 1 }, 'in')
    const keyframes = setKey(zoom, 0, { x: 0 }, 'out')
    const rgb = render({ ...clip, keyframes }, 'white:s=96x48')
    expect(rgb(0, 16, 24)[0]).toBeGreaterThan(240)
    expect(rgb(4, 16, 24)[0]).toBeLessThan(8)
    expect(rgb(4, 32, 24)[0]).toBeGreaterThan(240)
    expect(rgb(8, 16, 24)[0]).toBeGreaterThan(240)
  })

  it('keeps the in-progress opacity of a smooth move after trimming both ends', () => {
    const keyframes = sliceKeys(
      [
        { frame: 0, opacity: 0, ease: 'smooth' },
        { frame: 16, opacity: 1 },
      ],
      2,
      9,
    )
    const rgb = render({ ...clip, keyframes }, 'white:s=96x48')
    expect(rgb(2, 48, 24)[0]).toBeCloseTo(40, -1)
    expect(rgb(6, 48, 24)[0]).toBeCloseTo(128, -1)
  })

  it('evaluates the retained part of a smooth gain ramp at audio sample times, not packet boundaries', () => {
    const keyframes = sliceKeys(
      [
        { frame: 0, volume: 0, ease: 'smooth' },
        { frame: 8, volume: 1 },
      ],
      3,
      6,
    )
    const samples = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=0.5:s=8000:d=1',
      '-af',
      gainFilter({ volume: 1, keyframes }, fps),
      '-f',
      'f32le',
      '-',
    ])
    for (const n of [0, 375, 1500, 4000, 5000, 6666]) {
      const t = Math.min(1, (3 + n / 1000) / 8)
      expect(samples.readFloatLE(4 * n)).toBeCloseTo(0.5 * t ** 2 * (3 - 2 * t), 5)
    }
  })
})
