import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { loadSharp } from '../loadSharp'
import { identity } from '../shared/motion'
import { emptyCut, playedCut, type Cut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { focusCheck } from './focusCheck'
import type { RenderFilm } from './render'

let dir: string
const processes = localProcesses(() => {})
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-focus-'))
})
afterAll(async () => {
  await processes.close()
  await rm(dir, { recursive: true, force: true })
})

const clip: FilmClip = {
  id: 'shot',
  name: '画面',
  frames: 24,
  inFrame: 0,
  speed: 1,
  volume: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  source: { name: '原图', asset: 'a'.repeat(64) + '.png', kind: 'image' },
}
const film = (shot: Partial<FilmClip> = {}): Cut => ({
  ...emptyCut('film'),
  width: 120,
  height: 120,
  fps: 12,
  clips: [{ ...clip, ...shot }],
})

async function picture(name: string, x: number, y: number, sky = false) {
  const data = Buffer.alloc(120 * 120 * 3, 32)
  for (let j = 0; j < 120; j++) {
    for (let i = 0; i < 120; i++) {
      const p = (j * 120 + i) * 3
      if (sky && i < 60 && j < 72) data.fill(148, p, p + 3)
      if (Math.hypot(i - x, j - y) < 5) data.fill(250, p, p + 3)
    }
  }
  const path = join(dir, `${name}.png`)
  await (
    await loadSharp()
  )(data, { raw: { width: 120, height: 120, channels: 3 } })
    .png()
    .toFile(path)
  return path
}

const inspect = (path: string, cut: Cut, extra: Partial<RenderFilm> = {}) => {
  const options: RenderFilm = {
    cut,
    dir,
    format: 'mp4',
    captions: 'burn',
    resolve: () => path,
    runtime: { process: processes, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] },
    ...extra,
  }
  const played = { ...playedCut(cut), ...options.size }
  const item = played.clips.at(-1)!
  const range = options.range ?? { start: item.start, end: item.start + item.frames }
  const video = item.source?.kind === 'video'
  return focusCheck(options, played, range, [
    {
      clip: item,
      path,
      width: video ? 160 : 120,
      height: video ? 90 : 120,
      lane: 0,
      hd: false,
      alpha: false,
      pictureEnd: video ? 1 : 0,
    },
  ])
}

it('locates a small bright detail against a larger sky and tests the original crop before camera motion', async () => {
  const image = await picture('beacon', 86, 18, true)
  const cut = film({
    keyframes: [
      { frame: 0, scale: 1 },
      { frame: 23, scale: 1.06 },
    ],
  })
  cut.clips.unshift({ ...clip, id: 'intro', frames: 12 })
  const size = { width: 160, height: 90 }
  const range = { start: 6, end: 30 }
  expect(await inspect(image, cut, { size, range })).toMatchObject([{ code: 'subject-crop', start: 0.5, end: 2 }])
  cut.clips[1]!.transform = { ...identity, y: 0.4 }
  expect(await inspect(image, cut, { size, range })).toMatchObject([{ code: 'subject-crop' }])
  delete cut.clips[1]!.transform
  cut.clips[1]!.panY = -1
  expect(await inspect(image, cut, { size, range })).toEqual([])
})

it('times a partial crop to the moving camera, not the intentional entrance or a transparent tail', async () => {
  const image = await picture('camera', 60, 60)
  const cut = film({
    transition: 'push',
    transitionFrames: 3,
    keyframes: [
      { frame: 0, x: 0, opacity: 1 },
      { frame: 5, x: 0 },
      { frame: 6, x: 0.49 },
      { frame: 11, opacity: 1 },
      { frame: 12, opacity: 0 },
    ],
  })
  cut.clips.unshift({ ...clip, id: 'before' })
  expect(await inspect(image, cut)).toMatchObject([{ code: 'subject-crop', start: 0.5, end: 1 }])
})

it('does not treat a change of aspect alone as evidence of a cropped subject', async () => {
  const image = await picture('blank', -10, -10)
  const cut = film()
  cut.captions = [{ id: 'line', text: '字幕', start: 0, frames: 24 }]
  expect(await inspect(image, cut, { size: { width: 160, height: 90 } })).toEqual([])
})

it('reports the intersection with a burned line only for the time it appears in the delivered file', async () => {
  const image = await picture('low', 60, 107)
  const cut = film()
  cut.captions = [{ id: 'line', text: '海上来信', start: 9, frames: 12 }]
  const range = { start: 6, end: 18 }
  expect(await inspect(image, cut, { range })).toMatchObject([{ code: 'caption-cover', start: 0.25, end: 1 }])
  for (const captions of ['srt', 'embedded', 'none'] as const) expect(await inspect(image, cut, { captions })).toEqual([])
  cut.captions[0]!.style = { x: 15 }
  expect(await inspect(image, cut)).toEqual([])
})

it('compares an animated title on its original clock with the rotated picture even when subtitles are off', async () => {
  const image = await picture('turn', 90, 60)
  const cut = film({ transform: { ...identity, rotation: 90 } })
  cut.captions = [
    {
      id: 'title',
      text: '片名',
      lane: 1,
      start: 3,
      frames: 15,
      positions: [
        { frame: 0, x: 0.1, y: 0.78 },
        { frame: 6, x: 0.5, y: 0.78 },
        { frame: 14, x: 0.9, y: 0.78 },
      ],
    },
  ]
  const options = { range: { start: 9, end: 10 }, captions: 'none' as const }
  expect(await inspect(image, cut, options)).toMatchObject([{ code: 'caption-cover', start: 0, end: 1 / 12 }])
  cut.muted = ['captions']
  expect(await inspect(image, cut, options)).toEqual([])
})

it('separates an unavailable local measurement from cancellation and never exposes a path', async () => {
  const path = join(dir, 'missing.png')
  const options = { size: { width: 160, height: 90 } }
  const warnings = await inspect(path, film(), options)
  expect(warnings).toMatchObject([{ code: 'visual-unchecked', start: 0, end: 2 }])
  expect(warnings[0]!.message).not.toContain(path)
  const controller = new AbortController()
  controller.abort(new Error('cancelled'))
  await expect(inspect(path, film(), { ...options, signal: controller.signal })).rejects.toThrow('cancelled')
})

const hasVideo = (process.env['PATH'] ?? '').split(delimiter).some((folder) => existsSync(join(folder, 'ffmpeg')))
it.skipIf(!hasVideo)('samples a moving source at the actual in-point instead of using its poster or first frame', async () => {
  const path = join(dir, 'move.mp4')
  const scene = 'color=0x181818:s=160x90:r=12:d=1[bg];color=white:s=12x12:r=12:d=1[fg];[bg][fg]overlay=x=6*n:y=40'
  const result = await processes.run({
    name: 'ffmpeg',
    command: 'ffmpeg',
    args: ['-v', 'error', '-f', 'lavfi', '-i', scene, '-c:v', 'mpeg4', path],
  })
  expect(result.code, result.tail.join('\n')).toBe(0)
  const source = { kind: 'video' as const, asset: 'b'.repeat(64) + '.mp4', name: '视频' }
  expect(await inspect(path, film({ source, frames: 4 }))).toMatchObject([{ code: 'subject-crop', start: 0, end: 4 / 12 }])
  expect(await inspect(path, film({ source, inFrame: 6, frames: 4 }))).toEqual([])
})
