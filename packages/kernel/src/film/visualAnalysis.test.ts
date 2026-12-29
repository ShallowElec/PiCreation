import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { loadSharp } from '../loadSharp'
import { emptyEpisode } from '../shared/film'
import { gradeMatrix } from '../shared/grade'
import { identity, motionAt } from '../shared/motion'
import { cutSchema, emptyCut, playedCut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { inputOf, partsOf, pictureOf, picturesOf } from './composite'
import { VIDEO_ENCODERS } from './encoders'
import type { FinishInput } from './finish'
import { gradeCut, inspectLight, reframeCut } from './visualAnalysis'

let dir: string
const processService = localProcesses(() => {})
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-analysis-'))
})
afterAll(async () => {
  await processService.close()
  await rm(dir, { recursive: true, force: true })
})

const clip = (id: string, video = false): FilmClip => ({
  id,
  name: id,
  frames: 12,
  inFrame: 0,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  source: { name: id, asset: id.repeat(64) + (video ? '.mp4' : '.png'), kind: video ? 'video' : 'image' },
})
const input = (...clips: FilmClip[]): FinishInput => ({
  cut: { ...emptyCut('cut'), width: 96, height: 96, fps: 12, clips },
  episode: emptyEpisode('episode', 'Film'),
  resolve: async (asset) => (existsSync(join(dir, asset)) ? join(dir, asset) : undefined),
  runtime: async () => ({ process: processService, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }),
  signal: new AbortController().signal,
  dir,
  room: async () => {},
})

async function still(id: string, width: number, height: number, rgb: (x: number, y: number) => number[]) {
  const shot = clip(id)
  const data = Buffer.from(Array.from({ length: width * height }, (_, n) => rgb(n % width, Math.floor(n / width))).flat())
  await (
    await loadSharp()
  )(data, { raw: { width, height, channels: 3 } })
    .png()
    .toFile(join(dir, shot.source!.asset))
  return shot
}

it('matches the visible crops rather than the cropped-away halves, and reports only measured cuts inside the range', async () => {
  const warm = await still('a', 192, 96, (x) => (x < 96 ? [10, 10, 10] : [180, 130, 80]))
  const cool = await still('b', 192, 96, (x) => (x < 96 ? [230, 230, 230] : [48, 64, 88]))
  const job = input({ ...warm, panX: 1 }, { ...cool, panX: 1 }, { ...warm, panX: 1, id: 'third' })
  const range = { start: 11, end: 24 }
  expect((await inspectLight(job, range)).findings).toMatchObject([
    { code: 'light', frame: 12, item: 'b', reference: 'a' },
    { code: 'colour', frame: 12, item: 'b', reference: 'a' },
  ])
  const { cut } = await gradeCut(job, { type: 'grade', ids: ['a', 'b'] })
  const [a, b, third] = cut.clips
  expect(a!.grade!.exposure).toBeLessThan(0)
  expect(a!.grade!.temperature).toBeLessThan(0)
  expect(b!.grade!.exposure).toBeGreaterThan(0)
  expect(b!.grade!.temperature).toBeGreaterThan(0)
  expect(third!.grade).toBeUndefined()
  expect((await inspectLight({ ...job, cut }, range)).findings).toEqual([])
})

it('automatically balances a single shot without accumulating another correction on repeat', async () => {
  const job = input(await still('8', 64, 48, () => [88, 65, 44]))
  const first = await gradeCut(job, { type: 'grade' })
  expect(first.cut.clips[0]!.grade!.exposure).toBeGreaterThan(0)
  expect(first.cut.clips[0]!.grade!.temperature).toBeLessThan(0)
  const again = await gradeCut({ ...job, cut: first.cut }, { type: 'grade' })
  expect(again.cut).toEqual(first.cut)
})

it('reproduces contrast, saturation and white balance from a protected graded reference outside the selection', async () => {
  const source = await still('c', 96, 96, (x) => (x < 48 ? [72, 100, 80] : [122, 140, 162]))
  const grade = { exposure: 0.22, contrast: 1.15, saturation: 1.3, temperature: -0.2 }
  const reference = { ...source, id: 'ref', protected: true as const, grade }
  const job = input(reference, source)
  const { cut } = await gradeCut(job, { type: 'grade', reference: 'ref', ids: ['c'] })
  const result = cut.clips[1]!.grade!
  expect(result.saturation).toBeCloseTo(1.3, 2)
  expect(result.contrast).toBeCloseTo(1.15, 2)
  expect(result.temperature).toBeCloseTo(-0.2, 2)
  expect(result.exposure).toBeCloseTo(0.22, 2)
  expect(cut.clips[0]).toEqual(reference)
  expect(gradeMatrix(result).slice(-5)).toEqual([0, 0, 0, 1, 0])
  expect((await reframeCut(job, { type: 'reframe', width: 90, height: 160 })).cut).toEqual(job.cut)
})

it('does not invent an automatic subject in a flat image or substitute a different reference for a missing one', async () => {
  const grey = await still('d', 128, 96, () => [100, 100, 100])
  const job = input(grey, clip('e'))
  const result = await reframeCut(job, { type: 'reframe', width: 90, height: 160 })
  expect(result.cut).toEqual(job.cut)
  expect(result.notices.join(' ')).toMatch(/主体.*找不到素材/)
  expect((await gradeCut(job, { type: 'grade', reference: 'e' })).cut).toEqual(job.cut)
})

it('maps a monitor box through the original pan, zoom and transform to an ultra-wide source before a portrait crop', async () => {
  const panorama = await still('f', 384, 96, (x) => (x >= 300 && x < 308 ? [255, 255, 255] : [10, 10, 10]))
  const job = input({ ...panorama, panX: 0.8, zoom: 2, transform: { ...identity, x: -0.1, scale: 1.25 } })
  job.cut.width = 192
  const { cut } = await reframeCut(job, { type: 'reframe', width: 90, height: 160, frame: 0, box: [0.29, 0.1, 0.43, 0.9] })
  const shot = cut.clips[0]!
  const span = (4 * shot.zoom! * cut.height) / cut.width
  const projected = (span * 304) / 384 + ((1 - span) * (1 + shot.panX!)) / 2
  expect(projected).toBeCloseTo(0.5, 1)
  expect(shot.fit).toBe('cover')
  expect(shot.transform).toMatchObject({ scale: 1, x: 0, y: 0 })
})

it('keeps a portrait subject in a landscape crop, but does not mistake the original letterbox for a selectable subject', async () => {
  const portrait = await still('7', 90, 160, (x, y) => (x > 28 && x < 64 && y > 18 && y < 46 ? [255, 190, 130] : [20, 20, 20]))
  const job = input({ ...portrait, fit: 'contain', zoom: 3, panY: 1 })
  const result = await reframeCut(job, { type: 'reframe', width: 160, height: 90 })
  const shot = result.cut.clips[0]!
  const span = (160 / 90) ** 2
  const projected = (span * 32) / 160 + ((1 - span) * (1 + shot.panY!)) / 2
  expect(projected).toBeCloseTo(0.5, 1)
  const rejected = await reframeCut(job, { type: 'reframe', width: 160, height: 90, box: [0, 0, 0.1, 0.2], frame: 4 })
  expect(rejected.cut).toEqual(job.cut)
  expect(rejected.notices.join(' ')).toContain('选框')
})

const available = (name: string) => (process.env['PATH'] ?? '').split(delimiter).some((folder) => existsSync(join(folder, name)))
const canReadVideo = available('ffmpeg') && available('ffprobe')
async function run(args: string[]) {
  const result = await processService.run({ name: 'ffmpeg', command: 'ffmpeg', args: ['-v', 'error', ...args] })
  expect(result.code, result.tail.join('\n')).toBe(0)
}

it.skipIf(!canReadVideo)('reframes phone video using the displayed orientation, not the coded dimensions', async () => {
  const shot = clip('2', true)
  const raw = join(dir, 'wide.mp4')
  await run(['-f', 'lavfi', '-i', 'color=black:s=192x108:r=12:d=1,drawbox=x=16:y=38:w=32:h=32:c=white:t=fill', '-c:v', 'mpeg4', raw])
  await run(['-display_rotation:v:0', '90', '-i', raw, '-c:v', 'copy', join(dir, shot.source!.asset)])
  const { cut } = await reframeCut(input(shot), { type: 'reframe', width: 192, height: 108 })
  expect(Math.abs(cut.clips[0]!.panY!)).toBeGreaterThan(0.85)
})

it.skipIf(!canReadVideo)('follows the boxed moving subject in both directions in preview and encoded frames', async () => {
  const shot = clip('1', true)
  const path = join(dir, shot.source!.asset)
  const backdrop = 'color=0x181818:s=192x108:r=12:d=2,drawbox=x=122:y=74:w=52:h=32:c=yellow:t=fill'
  await run(['-f', 'lavfi', '-i', `${backdrop}[bg];color=white:s=16x16:r=12:d=2[fg];[bg][fg]overlay=x=4+7*n:y=38`, '-c:v', 'mpeg4', path])
  const moving: FilmClip = {
    ...shot,
    frames: 10,
    inFrame: 2,
    speed: 2,
    keyframes: [
      { frame: 0, volume: 0.25, ease: 'in' },
      { frame: 5, x: 0, opacity: 1 },
      { frame: 9, volume: 0.8 },
    ],
  }
  const job = input(moving)
  job.cut.width = 192
  job.cut.height = 108
  const { cut, notices } = await reframeCut(job, { type: 'reframe', width: 54, height: 96, frame: 5, box: [0.46, 0.28, 0.64, 0.55] })
  expect(notices).toEqual([])
  const played = playedCut(cutSchema.parse(cut))
  const camera = played.clips[0]!
  expect(camera.fit).toBe('contain')
  for (let frame = 0; frame < moving.frames; frame++) {
    const { scale, x, volume } = motionAt(camera, frame)
    const visible = 0.5 + x + ((33 + 14 * frame) / 192 - 0.5) * scale
    expect(Math.abs(visible - 0.5)).toBeLessThan(0.16)
    expect(volume).toBeCloseTo(motionAt(moving, frame).volume, 6)
  }
  const range = { start: 0, end: moving.frames }
  const inputs = picturesOf(played, [camera], range).map((part) => ({
    ...part,
    path,
    pictureEnd: 2,
    audio: false,
    mono: false,
    hd: false,
    alpha: false,
  }))
  const part = partsOf(inputs, range)[0]!
  const graph = pictureOf(
    part,
    played,
    VIDEO_ENCODERS.mp4.find((entry) => !entry.upload)!,
    [],
    false,
  )
  const output = join(dir, 'crop.rgb')
  await run([
    ...inputOf(part.read[0]!, played),
    '-filter_complex',
    graph,
    '-map',
    '[picture]',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    output,
  ])
  const pixels = await readFile(output)
  for (let frame = 0; frame < moving.frames; frame++) {
    const offset = 3 * ((frame * cut.height + 41) * cut.width + 27)
    expect(pixels[offset]!, `subject missing at frame ${frame}`).toBeGreaterThan(160)
  }
  // The same source cannot cross this narrower viewport within the transform model's limits.
  const narrow = await reframeCut(job, { type: 'reframe', width: 36, height: 216 })
  expect(narrow.notices.join(' ')).toContain('固定裁切')
  expect(cutSchema.parse(narrow.cut).clips[0]).toMatchObject({ fit: 'cover', zoom: 1 })
})
