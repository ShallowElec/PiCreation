import { execFileSync, spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadSharp } from '../loadSharp'
import { creationMedia, refOf } from '../shared/creationMedia'
import { emptyEpisode, type Film } from '../shared/film'
import type { Box } from '../shared/finish'
import { NOTHING_OFFERED } from '../shared/image'
import { matteSchema } from '../shared/matte'
import { cutSchema, emptyCut, playedCut, type FilmClip } from '../shared/timeline'
import { localProcesses } from '../testing'
import { inputOf, partsOf, pictureOf, picturesOf } from './composite'
import { matte } from './matte'
import type { ProductionInput } from './productionInput'
import { probe } from './render'

const width = 128,
  height = 96,
  fps = 12,
  frames = 6
const movie = 'a'.repeat(64) + '.mp4',
  still = 'b'.repeat(64) + '.png',
  paint = 'c'.repeat(64) + '.png'
const box: Box = [24 / width, 20 / height, 64 / width, 64 / height]
const selected = { type: 'matte', id: 'shot', frame: 2, box, feather: 0 } as const
const seed = { x: 40 / width, y: 30 / height }
const shot: FilmClip = {
  id: 'shot',
  name: 'T',
  source: { kind: 'video', name: 'T', asset: movie },
  frames,
  inFrame: 0,
  speed: 1,
  fit: 'contain',
  volume: 1,
  transition: 'cut',
  transitionFrames: 0,
}
const pixel = (bytes: Buffer, frame: number, x: number, y: number) => {
  const i = ((frame * height + y) * width + x) * 4
  return { r: bytes[i]!, g: bytes[i + 1]!, b: bytes[i + 2]!, a: bytes[i + 3]! }
}

// A moving two-colour T, a separate red island, one frame of confusing blue scenery, then a hole in the T.
function picture(frame: number, alpha = 255) {
  const pixels = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = x - 20 - 4 * frame
      const hole = frame === 5 && u >= 16 && u < 24 && y >= 28 && y < 36
      const red = (!hole && u >= 0 && u < 28 && y >= 24 && y < 40) || (u >= 26 && u < 32 && y >= 52 && y < 58)
      const blue = (u >= 8 && u < 20 && y >= 40 && y < 60) || (frame === 4 && u >= 2 && u < 14 && y >= 16 && y < 20)
      pixels.set(red ? [235, 30, 30, 255] : blue ? [25, 35, 230, 255] : [40, 150, 70, alpha], (y * width + x) * 4)
    }
  return pixels
}
const ffmpeg = (args: string[], input?: Buffer) =>
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-threads', '1', '-filter_complex_threads', '1', ...args], { input })
const encoders = spawnSync('ffmpeg', ['-encoders'], { encoding: 'utf8' }).stdout
const installed = encoders?.includes('libvpx-vp9') && encoders.includes('libopus') && !spawnSync('ffprobe', ['-version']).error

it('rejects a seed outside the selected region and cannot turn a removal into a repaint', () => {
  expect(matteSchema.safeParse({ ...selected, action: 'foreground', seed: { x: 0, y: 0 } }).success).toBe(false)
  expect(matteSchema.safeParse({ ...selected, action: 'remove', ref: refOf(paint) }).success).toBe(false)
})

describe.skipIf(!installed)('local matte production', () => {
  const process = localProcesses(() => {})
  const runtime = { process, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: [] }
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-matte-'))
    ffmpeg(
      [
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${width}x${height}`,
        '-framerate',
        String(fps),
        '-i',
        'pipe:0',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=430:duration=0.5',
        '-c:a',
        'aac',
        '-c:v',
        'libvpx-vp9',
        '-threads',
        '1',
        '-lossless',
        '1',
        '-pix_fmt',
        'yuv420p',
        join(dir, movie),
      ],
      Buffer.concat(Array.from({ length: frames }, (_, n) => picture(n))),
    )
    const sharp = await loadSharp()
    await sharp(picture(2, 120), { raw: { width, height, channels: 4 } })
      .png()
      .toFile(join(dir, still))
    await sharp(Buffer.from([245, 240, 20, 255, 245, 240, 20, 0]), { raw: { width: 2, height: 1, channels: 4 } })
      .png()
      .toFile(join(dir, paint))
  })
  afterAll(async () => {
    await process.close()
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  function job(clip = shot): ProductionInput {
    const episode = emptyEpisode('ep', 'Film')
    const doc = { nodes: {}, edges: {} }
    const film: Film = {
      episodes: [episode],
      entities: [],
      materials: [
        { id: 'paint', source: { asset: paint, kind: 'image', name: 'Patch' }, tags: [], collection: '', origin: '', created: 1 },
      ],
    }
    return {
      dir,
      doc,
      film,
      episode,
      cut: { ...emptyCut('cut'), width, height, fps, clips: [clip] },
      offering: NOTHING_OFFERED,
      signal: new AbortController().signal,
      local: true,
      models: dir,
      newId: () => 'id',
      progress: () => {},
      room: async () => {},
      media: () => creationMedia(doc, film, NOTHING_OFFERED),
      runtime: async () => runtime,
      resolve: async (asset) => join(dir, asset),
      deliver: async () => {
        throw new Error('Unexpected delivery')
      },
      put: async (path) => {
        const asset = 'd'.repeat(64) + extname(path)
        await copyFile(path, join(dir, asset))
        return asset
      },
    }
  }
  it('follows the seeded component both ways and preserves a changing silhouette, transparent holes and audio in the export path', async () => {
    const input = job()
    const result = await matte(input, { ...selected, action: 'foreground', seed })
    const cut = playedCut(cutSchema.parse(result.cut))
    const source = cut.clips[0]!.source!
    const path = join(dir, source.asset)
    expect(result.materials?.[0]?.asset).toBe(source.asset)
    const file = await probe(runtime, path, input.signal, true)
    expect(file).toMatchObject({ alpha: true, audio: true, frames, fps, width, height })
    const range = { start: 0, end: frames }
    const pictures = picturesOf(cut, cut.clips, range).map((p) => ({
      ...p,
      path,
      alpha: file!.alpha,
      audio: true,
      mono: false,
      hd: false,
      pictureEnd: 0,
    }))
    const part = partsOf(pictures, range)[0]!
    const bytes = ffmpeg([
      ...inputOf(part.read[0]!, cut),
      '-filter_complex',
      pictureOf(part, cut, { alpha: true }, [], false),
      '-map',
      '[picture]',
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      '-',
    ])
    for (const n of [0, 2, 4, 5]) {
      const x = 20 + 4 * n
      expect(pixel(bytes, n, x + 10, 30).a).toBeGreaterThan(235)
      expect(pixel(bytes, n, x + 14, 50).a).toBeGreaterThan(235)
      expect(pixel(bytes, n, x + 4, 52).a).toBeLessThan(16)
      expect(pixel(bytes, n, x + 29, 55).a).toBeLessThan(16)
      expect(pixel(bytes, n, 120, 12).a).toBeLessThan(16)
    }
    const hole = (n: number) => pixel(bytes, n, 40 + 4 * n, 32).a
    for (const n of [0, 2, 4]) expect(hole(n)).toBeGreaterThan(235)
    expect(hole(5)).toBeLessThan(16)
  })
  const image = { ...shot, frames: 1, source: { name: 'Still', asset: still, kind: 'image' as const } }
  it('removes only the seeded island from a still, retaining translucent background and feathering its outline', async () => {
    const result = await matte(job(image), {
      ...selected,
      frame: 0,
      action: 'background',
      feather: 2,
      seed: { x: 57 / width, y: 55 / height },
    })
    const bytes = ffmpeg(['-c:v', 'libvpx-vp9', '-i', join(dir, result.materials![0]!.asset), '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
    expect(pixel(bytes, 0, 57, 55).a).toBeLessThan(25)
    expect(pixel(bytes, 0, 40, 30).a).toBeGreaterThan(235)
    expect(Math.abs(pixel(bytes, 0, 90, 30).a - 120)).toBeLessThan(12)
    const edge = pixel(bytes, 0, 54, 54).a
    expect(edge).toBeGreaterThan(28)
    expect(edge).toBeLessThan(180)
  })
  it('inpaints the tracked hole from the current frame instead of obscuring it with a fixed patch', async () => {
    const result = await matte(job(), { ...selected, action: 'remove' })
    const bytes = ffmpeg(['-i', join(dir, result.materials![0]!.asset), '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
    for (const n of [0, 5]) {
      const x = 20 + 4 * n
      expect(pixel(bytes, n, x + 12, 34).g).toBeGreaterThan(125)
      expect(pixel(bytes, n, x + 12, 50).b).toBeLessThan(100)
      expect(pixel(bytes, n, x + 12, 34).r).toBeLessThan(65)
    }
  })
  it('uses only a project still as a replacement and keeps the old picture under transparent paint', async () => {
    const input = job()
    const unknown = { ...selected, action: 'repaint', ref: 'file:///outside.png' } as const
    await expect(matte(input, unknown)).rejects.toThrow('项目素材库')
    const result = await matte(input, { ...unknown, ref: refOf(paint) })
    const bytes = ffmpeg(['-i', join(dir, result.materials![0]!.asset), '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
    for (const n of [0, 5]) {
      const x = 20 + 4 * n
      expect(pixel(bytes, n, x + 4, 32).g).toBeGreaterThan(190)
      expect(pixel(bytes, n, x + 24, 26).g).toBeLessThan(70)
      expect(pixel(bytes, n, x - 10, 32).r).toBeLessThan(65)
    }
  })
  it('does not paint the corners of a rotated selection’s bounding box or flatten the unselected source alpha', async () => {
    const input = job({ ...image, transform: { rotation: 45, scale: 1, opacity: 1, x: 0, y: 0 } })
    const result = await matte(input, {
      ...selected,
      frame: 0,
      action: 'repaint',
      ref: refOf(paint),
      box: [48 / width, 32 / height, 80 / width, 64 / height],
    })
    const bytes = ffmpeg(['-c:v', 'libvpx-vp9', '-i', join(dir, result.materials![0]!.asset), '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'])
    expect(pixel(bytes, 0, 51, 47).g).toBeGreaterThan(200)
    expect(pixel(bytes, 0, 45, 29).g).toBeLessThan(65)
    expect(Math.abs(pixel(bytes, 0, 110, 70).a - 120)).toBeLessThan(12)
  })
  it('does not publish a box-shaped foreground when the seed is indistinguishable from its surroundings', async () => {
    const input = job(image)
    input.put = async () => {
      throw new Error('Unexpected publish')
    }
    await expect(matte(input, { ...selected, action: 'foreground', frame: 0, box: [0.68, 0.2, 0.93, 0.75] })).rejects.toThrow(
      '无法分辨主体',
    )
  })
})
